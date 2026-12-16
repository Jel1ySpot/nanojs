import { Buffer } from "../buffer.js";
import { codedError, invalidArgType } from "../errors.js";
import EventEmitter from "../events.js";
import Stream from "../stream/index.js";
import { validateHeaderName, INVALID_HEADER_CHARS } from "./headers.js";
import { entries, outgoingHeaders } from "./outgoing_headers.js";
import { validateClientTimeout } from "./options.js";
function trailerText(name, value) {
    const text = String(value);
    if (INVALID_HEADER_CHARS.test(text))
        throw codedError(
            "ERR_INVALID_CHAR",
            'Invalid character in trailer content ["' + name + '"]',
            TypeError
        );
    return text;
}
export function toBuffer(chunk, encoding) {
    if (typeof chunk === "string") {
        return Buffer.from(chunk, encoding || "utf8");
    }
    if (Buffer.isBuffer(chunk)) return chunk;
    if (chunk instanceof Uint8Array) return Buffer.from(chunk);
    if (chunk === null)
        throw codedError(
            "ERR_STREAM_NULL_VALUES",
            "May not write null values to stream",
            TypeError
        );
    throw invalidArgType("chunk", ["string", "Buffer", "Uint8Array"], chunk);
}

export class OutgoingMessage extends EventEmitter {
    constructor() {
        super();
        this._headers = new Map();
        this.writable = true;
        this._chunks = [];
        this._trailers = [];
        this._closed = false;
        this._defaultKeepAlive = true;
        this._removedConnection = false;
        this._removedContLen = false;
        this._destroyed = false;
        this._destroyError = null;
        this._corked = 0;
        this._length = 0;
        this._needDrain = false;
        this._finishEmitted = false;
        this.socket = null;
        this.finished = false;
        this.headersSent = false;

        this._timeoutMs = null;
        this._timeoutTimer = null;
    }

    [EventEmitter.captureRejectionSymbol](error) {
        this.destroy(error);
    }
    get connection() {
        return this.socket;
    }
    set connection(value) {
        this.socket = value;
    }
    get closed() {
        return this._closed;
    }
    get destroyed() {
        return this._destroyed;
    }
    get errored() {
        return this._destroyError;
    }
    get writableObjectMode() {
        return false;
    }
    get writableEnded() {
        return this.finished;
    }
    get writableFinished() {
        return this.finished && this._finishEmitted;
    }
    get writableHighWaterMark() {
        return (
            this._highWaterMark ??
            this.socket?.writableHighWaterMark ??
            Stream.getDefaultHighWaterMark(false)
        );
    }
    get outputData() {
        return this._chunks;
    }
    get outputSize() {
        return this._length;
    }
    get writableLength() {
        return this._length + (this.socket?.writableLength || 0);
    }
    get writableNeedDrain() {
        return !this.finished && !this.destroyed && this._needDrain;
    }
    get writableCorked() {
        return this._corked;
    }

    cork() {
        this._corked++;
    }
    uncork() {
        if (this._corked > 0 && --this._corked === 0) this._scheduleDrain();
    }

    _scheduleDrain() {
        if (!this._needDrain || this._corked || this._draining) return;
        this._draining = true;
        queueMicrotask(() => {
            this._draining = false;
            if (!this.writableNeedDrain || this._corked) return;
            if (this.writableLength !== 0 || this._queuedConnection) return;
            this._needDrain = false;
            this.emit("drain");
        });
    }

    _buffer(buffer) {
        this._chunks.push(buffer);
        this._length += buffer.length;
        if (buffer.length && this.chunkedEncoding)
            this._length += buffer.length.toString(16).length + 4;
        if (this.writableLength >= this.writableHighWaterMark) {
            this._needDrain = true;
            this._scheduleDrain();
        }
        return !this._needDrain;
    }

    destroy(error) {
        if (this.destroyed) return this;
        this._destroyed = true;
        this._destroyError = error;
        this.socket?.destroy(error);
        queueMicrotask(() => {
            if (!this.closed) {
                this._closed = true;
                this.emit("close");
            }
        });
        return this;
    }

    pipe() {
        this.emit("error", codedError("ERR_STREAM_CANNOT_PIPE", "Cannot pipe, not readable"));
    }

    write(chunk, encoding, callback) {
        if (typeof encoding === "function") {
            callback = encoding;
            encoding = undefined;
        }
        if (this.writableEnded) {
            throw codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
        }
        if (this.destroyed) {
            if (typeof callback === "function")
                queueMicrotask(() =>
                    callback(codedError("ERR_STREAM_DESTROYED", "Cannot write after destroy"))
                );
            return false;
        }
        const buffer = toBuffer(chunk, encoding);
        if (!this._header) this._implicitHeader();
        if (this.socket?._httpMessage === this) return this.socket.write(buffer, callback);
        if (callback) process.nextTick(callback);
        return this._buffer(buffer);
    }

    end(chunk, encoding, callback) {
        if (typeof chunk === "function") {
            callback = chunk;
            chunk = undefined;
            encoding = undefined;
        } else if (typeof encoding === "function") {
            callback = encoding;
            encoding = undefined;
        }
        if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
        if (!this.writableEnded) {
            if (this.socket?._httpMessage === this) this.socket.write(Buffer.alloc(0));
            this._corked = 0;
            this.finished = true;
            queueMicrotask(() => {
                this._length = 0;
                this._finishEmitted = true;
                this.emit("finish");
                this._closed = true;
                this.emit("close");
            });
        }
        if (typeof callback === "function") queueMicrotask(callback);
        return this;
    }

    setTimeout(msecs, callback) {
        const value = validateClientTimeout(msecs);
        if (callback) this.on("timeout", callback);
        if (this.socket) this.socket.setTimeout(value);
        else this.once("socket", (socket) => socket.setTimeout(value));
        return this;
    }

    _implicitHeader() {
        throw codedError(
            "ERR_METHOD_NOT_IMPLEMENTED",
            "The _implicitHeader() method is not implemented"
        );
    }
    flushHeaders() {
        this.headersSent = true;
    }

    addTrailers(headers) {
        const trailers = [];
        for (const [name, value] of entries(headers)) {
            validateHeaderName(name, "Trailer name");
            const values = (Array.isArray(value) ? value : [value]).map((item) =>
                trailerText(name, item)
            );
            if (this._unique?.has(name.toLowerCase())) trailers.push([name, values.join("; ")]);
            else for (const item of values) trailers.push([name, String(item)]);
        }
        this._trailers = trailers;
    }

    _finish() {
        if (!this.writableEnded) this.end();
    }
}
Object.assign(OutgoingMessage.prototype, outgoingHeaders);
