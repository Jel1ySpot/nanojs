import {
    HTTP2_HEADER_METHOD,
    HTTP2_HEADER_PATH,
    HTTP2_HEADER_SCHEME,
    HTTP2_HEADER_AUTHORITY,
} from "./constants.js";
import { kResetSent, kSuppressBody } from "./symbols.js";
import {
    validateHeaderName,
    validateHeaderValue,
    headersSentError,
    statusCode,
    regularName,
} from "./headers.js";
import { account } from "./memory.js";
import { earlyHints } from "../http/headers.js";
import { socketError } from "./helpers.js";
import { codedError, invalidArgValue } from "../errors.js";
import { validateFunction, validateString } from "../validators.js";
import { Readable } from "../stream/index.js";
import EventEmitter from "../events.js";
const nextTick = process.nextTick;

const streamProperties = new Set([
    "destroyed",
    "readable",
    "writable",
    "on",
    "once",
    "emit",
    "end",
    "destroy",
]);
function compatibilitySocket(stream) {
    if (!stream._compatSocket) {
        const targetFor = (key) =>
            streamProperties.has(key)
                ? stream
                : key === "setTimeout"
                  ? stream.session
                  : stream.session.socket;
        stream._compatSocket = new Proxy(stream.session.socket, {
            get(target, key) {
                if (["read", "write", "pause", "resume"].includes(key)) throw socketError();
                const owner = targetFor(key);
                const value = owner[key];
                return typeof value === "function" ? value.bind(owner) : value;
            },
            set(target, key, value) {
                if (["read", "write", "pause", "resume"].includes(key)) throw socketError();
                targetFor(key)[key] = value;
                return true;
            },
        });
    }
    return stream._compatSocket;
}

class Http2ServerRequest extends Readable {
    constructor(stream, headers, options) {
        super({ autoDestroy: false });
        options = options || {};
        this.stream = stream;
        stream._request = this;
        compatibilitySocket(stream);
        this.headers = headers || stream.headers || {};
        this.rawHeaders = stream.rawHeaders ? stream.rawHeaders.slice() : [];
        this.trailers = Object.create(null);
        this.rawTrailers = [];
        this.httpVersion = "2.0";
        this.httpVersionMajor = 2;
        this.httpVersionMinor = 0;
        this._method = this.headers[HTTP2_HEADER_METHOD];
        this.url = this.headers[HTTP2_HEADER_PATH];
        this.authority = this.headers[HTTP2_HEADER_AUTHORITY] ?? this.headers.host;
        this.scheme = this.headers[HTTP2_HEADER_SCHEME];
        this.aborted = false;
        this.complete = false;
        this._timeoutMs = 0;
        stream.on("data", (chunk) => {
            if (!this.push(chunk)) stream.pause();
        });
        stream.on("end", () => {
            this.complete = true;
            this.push(null);
            if (!this.readableLength) this.read(0);
        });
        stream.on("timeout", () => this.emit("timeout"));
        stream.on("trailers", (trailers, flags, raw) => {
            this.rawTrailers = raw;
            this.trailers = trailers || Object.create(null);
        });
        stream.on("aborted", () => {
            this.complete = true;
            this.aborted = true;
            this.emit("aborted");
        });
        stream.on("error", (error) => {
            if (!this.aborted) this.destroy(error);
        });
        stream.on("close", () => {
            this.complete = true;
            if (!this.readableEnded) this.push(null);
            this.emit("close");
        });
    }

    get method() {
        return this._method;
    }
    set method(value) {
        validateString(value, "method");
        if (!value.trim()) throw invalidArgValue("method", value);
        this._method = value;
    }

    read(size) {
        const chunk = super.read(size);
        if (chunk !== null && this.stream?._memory) account(this.stream.session, this.stream);
        return chunk;
    }
    _read() {
        if (this.stream && typeof this.stream.resume === "function") {
            this.stream.resume();
        }
    }

    get socket() {
        return compatibilitySocket(this.stream);
    }

    get connection() {
        return this.socket;
    }

    setTimeout(msecs, callback) {
        this.stream.setTimeout(msecs);
        if (typeof callback === "function") this.once("timeout", callback);
        return this;
    }
}

let statusWarned = false;
function warnStatus() {
    if (!statusWarned) {
        statusWarned = true;
        process.emitWarning(
            "Status message is not supported by HTTP/2 (RFC7540 8.1.2.4)",
            "UnsupportedWarning"
        );
    }
}
class Http2ServerResponse extends EventEmitter {
    constructor(stream) {
        super();
        this.stream = stream;
        this._headers = Object.create(null);
        this._trailers = Object.create(null);
        this.statusCode = 200;

        this.sendDate = true;

        this.writableEnded = false;
        this.finished = false;
        this._closed = false;
        stream.on("timeout", () => this.emit("timeout"));
        stream.on("drain", () => this.emit("drain"));
        stream.once("close", () => {
            this._closed = true;
            if (!this._finished) {
                this._finished = true;
                this.emit("finish");
            }
            this.emit("close");
        });
        stream.once("finish", () => {
            this._finished = true;
            this.emit("finish");
            // The compatibility request owns the readable queue. An early
            // response must release flow control for an untouched body.
            const request = stream._request;
            if (
                request &&
                !request.complete &&
                request.readableFlowing === null &&
                !request.readableDidRead &&
                !request.listenerCount("readable")
            )
                request.resume();
        });
    }

    get headersSent() {
        return this.stream.headersSent;
    }
    get _header() {
        return this.headersSent;
    }
    get statusCode() {
        return this._statusCode;
    }
    set statusCode(value) {
        this._statusCode = statusCode(value);
    }
    get statusMessage() {
        warnStatus();
        return "";
    }
    set statusMessage(value) {
        warnStatus();
    }

    get socket() {
        return this._finished ? undefined : compatibilitySocket(this.stream);
    }

    get connection() {
        return this.socket;
    }

    get writableCorked() {
        return this.stream ? this.stream.writableCorked : 0;
    }

    get writableHighWaterMark() {
        return this.stream ? this.stream.writableHighWaterMark : 16384;
    }

    get writableObjectMode() {
        return false;
    }

    get writableFinished() {
        return this.stream.writableFinished;
    }

    get writableLength() {
        return this.stream ? this.stream.writableLength : 0;
    }

    get writableNeedDrain() {
        return this.stream ? this.stream.writableNeedDrain : false;
    }

    setHeader(name, value) {
        if (this.headersSent) throw headersSentError();
        const key = regularName(name);
        for (const item of Array.isArray(value) ? value : [value]) {
            if (item == null)
                throw codedError(
                    "ERR_HTTP2_INVALID_HEADER_VALUE",
                    'Invalid value "' + item + '" for header "' + key + '"',
                    TypeError
                );
            validateHeaderValue(key, item);
        }
        if (key === "connection") {
            if (value === "close") this.stream.session.close();
            else
                process.emitWarning(
                    "The provided connection header is not valid, the value will be dropped from the header and will never be in use.",
                    "UnsupportedWarning"
                );
            return this;
        }
        this._headers[key] = value;
        return this;
    }

    appendHeader(name, value) {
        if (this.headersSent) throw headersSentError();
        const existing = this.getHeader(name);
        return this.setHeader(name, existing === undefined ? value : [].concat(existing, value));
    }

    getHeader(name) {
        return this._headers[regularName(name)];
    }

    getHeaders() {
        return Object.assign(Object.create(null), this._headers);
    }

    getHeaderNames() {
        return Object.keys(this._headers);
    }

    hasHeader(name) {
        return Object.hasOwn(this._headers, regularName(name));
    }

    removeHeader(name) {
        if (this.headersSent) throw headersSentError();
        const key = regularName(name);
        if (key === "date") this.sendDate = false;
        delete this._headers[key];
        return this;
    }

    setTrailer(name, value) {
        const key = regularName(name);
        validateHeaderValue(key, value);
        this._trailers[key] = value;
        return this;
    }

    addTrailers(headers) {
        if (headers && typeof headers === "object") {
            for (const name of Object.keys(headers)) {
                this.setTrailer(name, headers[name]);
            }
        }
        return this;
    }

    writeHead(statusCode, statusMessage, headers) {
        if (statusMessage && typeof statusMessage === "object") {
            headers = statusMessage;
            statusMessage = undefined;
        }
        if (this._closed || this.stream.destroyed || this.finished) return this;
        if (this.headersSent) throw headersSentError();
        if (typeof statusMessage === "string") warnStatus();
        this.statusCode = statusCode;
        if (Array.isArray(headers)) {
            const list = Array.isArray(headers[0]) ? headers.flat() : headers;
            if (list.length % 2) throw invalidArgValue("headers", headers);
            const seen = new Set();
            for (let i = 0; i < list.length; i += 2) {
                const key = regularName(list[i]);
                if (seen.has(key)) this.appendHeader(key, list[i + 1]);
                else this.setHeader(key, list[i + 1]);
                seen.add(key);
            }
        } else if (headers)
            for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
        this._sendHeaders();
        return this;
    }

    _sendHeaders() {
        if (this.headersSent || this._closed || this.stream.destroyed) return;
        this._headers[":status"] = this.statusCode;
        this.stream.respond(
            { ...this._headers, ":status": this.statusCode },
            { sendDate: this.sendDate, waitForTrailers: true }
        );
        this.stream.once("wantTrailers", () => this.stream.sendTrailers(this._trailers));
    }

    flushHeaders() {
        this._sendHeaders();
    }

    write(chunk, encoding, callback) {
        if (typeof encoding === "function") {
            callback = encoding;
            encoding = undefined;
        }
        if (this._explicitDestroy) return false;
        if (this.stream.destroyed || this.stream[kResetSent] || this.finished) {
            const error = this.finished
                ? codedError("ERR_STREAM_WRITE_AFTER_END", "write after end")
                : codedError("ERR_HTTP2_INVALID_STREAM", "The stream is closed");
            if (callback) nextTick(() => callback(error));
            else if (this.finished) nextTick(() => this.emit("error", error));
            return false;
        }
        this._sendHeaders();
        if (this.stream[kResetSent]) return false;
        if (this.stream[kSuppressBody]) {
            if (callback) nextTick(callback);
            return true;
        }
        return this.stream.write(chunk, encoding, callback);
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
        if (this.writableEnded || this.stream.destroyed || this.stream.writableEnded) {
            this.writableEnded = this.finished = true;
            if (typeof callback === "function") nextTick(callback);
            return this;
        }
        this._sendHeaders();
        if (this.stream[kResetSent]) return this;
        this.writableEnded = true;
        this.finished = true;
        this.stream.end(this.stream[kSuppressBody] ? undefined : chunk, encoding, callback);
        return this;
    }

    destroy(error) {
        if (this._closed) return this;
        this._explicitDestroy = true;
        this._closed = true;
        if (this.stream && typeof this.stream.destroy === "function") {
            this.stream.destroy(error);
        }
        return this;
    }

    setTimeout(msecs, callback) {
        this.stream.setTimeout(msecs);
        if (typeof callback === "function") this.once("timeout", callback);
        return this;
    }

    createPushResponse(headers, callback) {
        validateFunction(callback, "callback");
        if (this._closed || this.stream.destroyed) {
            nextTick(() =>
                callback(codedError("ERR_HTTP2_INVALID_STREAM", "The stream is closed"))
            );
            return;
        }
        this.stream.pushStream(headers, (error, stream) =>
            callback(error, error ? undefined : new Http2ServerResponse(stream))
        );
    }

    writeInformation(code, headers) {
        const status = code;
        if (!Number.isInteger(status) || status < 100 || status > 199 || status === 101) {
            throw codedError(
                "ERR_HTTP2_STATUS_INVALID",
                "Invalid status code: " + code,
                RangeError
            );
        }
        if (headers && typeof headers === "object") {
            for (const name of Object.keys(headers)) {
                validateHeaderName(name);
                validateHeaderValue(name, headers[name]);
            }
        }
        this.stream.additionalHeaders({ ...headers, ":status": status });
    }

    writeContinue() {
        if (this.headersSent || this.stream.destroyed || this.finished) return false;
        this.writeInformation(100);
        return true;
    }

    writeEarlyHints(hints) {
        const headers = earlyHints(hints);
        if (headers) this.writeInformation(103, headers);
    }

    cork() {
        if (this.stream && typeof this.stream.cork === "function") this.stream.cork();
    }

    uncork() {
        if (this.stream && typeof this.stream.uncork === "function") this.stream.uncork();
    }
}
export { Http2ServerRequest, Http2ServerResponse };
