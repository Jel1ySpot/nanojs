import { trackStream, debug } from "./metrics.js";
import { account } from "./memory.js";
import { constants, HTTP2_HEADER_STATUS } from "./constants.js";
import {
    kId,
    kStreams,
    kServer,
    kHeadersSeen,
    kHeadersSent,
    kAdditionalHeaders,
    kEnded,
    kProtocolClosed,
    kWriteCallback,
    kResetSent,
    kRequestMethod,
    kSuppressBody,
    kResponseHeaders,
} from "./symbols.js";
import { headerMap, buildHeaderPairs, headersSentError, statusCode } from "./headers.js";
import { toBuffer, resetTimeout, setIdleTimeout } from "./helpers.js";
import { streamChannel, created, bodyChunk } from "./diagnostics.js";
import { subscribed } from "../diagnostics.js";
import { getBuiltin } from "../../registry.js";
import { initResource, destroyResource } from "../async_context.js";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { validateInteger, validateFunction } from "../validators.js";
import { Duplex } from "../stream/index.js";
import native from "njs:native/http2";
import { Buffer as BufferCtor } from "../buffer.js";
const nextTick = process.nextTick;

class Http2Stream extends Duplex {
    constructor(session, id, serverInitiated) {
        super({ autoDestroy: false, allowHalfOpen: true, decodeStrings: false });
        this[kServer] = Boolean(serverInitiated);
        this[kHeadersSent] = false;
        this[kHeadersSeen] = false;
        this[kAdditionalHeaders] = {};
        this[kEnded] = false;
        this[kProtocolClosed] = false;
        this[kResetSent] = false;
        this[kRequestMethod] = null;
        this[kSuppressBody] = false;
        this[kResponseHeaders] = null;
        this.session = session;
        this._resource = initResource("HTTP2STREAM", this);
        this.id = id;
        this.streamId = id;
        trackStream(this);
        this.rstCode = 0;
        this.aborted = false;
        this.pending = false;
        this.headers = {};
        this.sentHeaders = undefined;
        this.endAfterHeaders = false;
        this._waitForTrailers = false;
        this._trailersReady = false;
    }

    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        return (
            "Http2Stream " +
            inspect(
                {
                    id: this.id,
                    closed: this.closed,
                    destroyed: this.destroyed,
                    state: this.state,
                    readableState: this._readableState,
                    writableState: this._writableState,
                },
                options
            )
        );
    }
    get closed() {
        return this[kProtocolClosed] || this[kResetSent] || super.closed;
    }
    get state() {
        return this.session ? native._state(this.session[kId], this.id) : {};
    }
    get bufferSize() {
        return this.writableLength;
    }
    get headRequest() {
        return this[kRequestMethod] === "HEAD";
    }

    get responseHeaders() {
        return this[kResponseHeaders];
    }

    get headersSent() {
        return this[kHeadersSent];
    }

    read(size) {
        const chunk = super.read(size);
        if (chunk !== null && this._memory) account(this.session, this);
        return chunk;
    }
    _read() {
        if (this._logName) debug(this._logName + " reading starting");
        if (this._unconsumed && !this[kProtocolClosed]) {
            this.session._consume(this.id, this._unconsumed);
            this._unconsumed = 0;
        }
    }
    _receive(bytes) {
        const stats = this._metrics;
        if (stats) {
            if (!stats.bytesRead) stats.timeToFirstByte = performance.now() - stats.start;
            stats.bytesRead += bytes.length;
        }
        if (this.readableFlowing && this._readableState.sync) this.read(0);
        if (this.push(BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)))
            this.session._consume(this.id, bytes.length);
        else this._unconsumed = (this._unconsumed || 0) + bytes.length;
        account(this.session, this);
    }

    _writev(chunks, callback) {
        if (!this[kServer]) bodyChunk(this, chunks);
        this._sendData(
            BufferCtor.concat(chunks.map(({ chunk, encoding }) => toBuffer(chunk, encoding))),
            "buffer",
            callback
        );
    }

    _write(chunk, encoding, callback) {
        if (!this[kServer])
            subscribed("http2.client.stream.bodyChunkSent")?.publish({
                stream: this,
                writev: false,
                data: chunk,
                encoding,
            });
        this._sendData(chunk, encoding, callback);
    }
    _sendData(chunk, encoding, callback) {
        try {
            if (this[kServer] && !this[kHeadersSent]) {
                this.respond({ [HTTP2_HEADER_STATUS]: 200 });
            }
            if (this[kSuppressBody]) {
                callback();
                return;
            }
            resetTimeout(this);
            resetTimeout(this.session);
            const bytes = encoding === "buffer" ? toBuffer(chunk) : toBuffer(chunk, encoding);
            if (!bytes.length) return callback();
            const last =
                this.writableEnded &&
                !this._waitForTrailers &&
                this.writableLength === chunk.length;
            if (!native._write(this.session[kId], this.id, bytes, last)) {
                throw codedError("ERR_STREAM_DESTROYED", "Cannot write after the stream closed");
            }
            const stats = this._metrics;
            if (stats) {
                if (!stats.bytesWritten)
                    stats.timeToFirstByteSent = performance.now() - stats.start;
                stats.bytesWritten += bytes.length;
            }
            this._sentEnd = last;
            const session = this.session;
            session._queued += bytes.length;
            this[kWriteCallback] = (error) => {
                session._queued -= bytes.length;
                callback(error);
            };
            this.session._schedule();
        } catch (error) {
            callback(error);
        }
    }

    end(chunk, encoding, callback) {
        if (this._sendingFile) {
            const done =
                typeof chunk === "function"
                    ? chunk
                    : typeof encoding === "function"
                      ? encoding
                      : callback;
            if (done) this.once("finish", done);
            return this;
        }
        const result = super.end(chunk, encoding, callback);
        if (
            this[kWriteCallback] &&
            !this._waitForTrailers &&
            !this._writableState.bufferedRequestCount &&
            !this._headerOnly &&
            !this.session.destroyed &&
            !this.closed
        ) {
            this._sentEnd = native._write(this.session[kId], this.id, new Uint8Array(0), true);
        }
        return result;
    }
    _final(callback) {
        if (this[kProtocolClosed]) return callback();
        if (
            this[kServer] &&
            this.readableFlowing === null &&
            !this.readableDidRead &&
            !this.listenerCount("readable")
        )
            this.resume();
        if (!this[kServer]) subscribed("http2.client.stream.bodySent")?.publish({ stream: this });
        if (this._sentEnd || (this._headerOnly && !this[kHeadersSent])) return callback();
        try {
            if (this[kServer] && !this[kHeadersSent]) {
                this.respond({ [HTTP2_HEADER_STATUS]: 200 });
            }
            if (this._headerOnly) {
                callback();
                return;
            }
            if (this._waitForTrailers) {
                callback();
                nextTick(() => {
                    if (this.destroyed || this[kProtocolClosed]) return;
                    this._trailersReady = true;
                    if (!this.emit("wantTrailers")) this.sendTrailers({});
                });
                return;
            }
            const accepted = native._write(this.session[kId], this.id, new Uint8Array(0), true);
            this.session._schedule();
            if (!accepted && !this[kProtocolClosed]) {
                throw codedError("ERR_STREAM_DESTROYED", "Cannot end a closed HTTP/2 stream");
            }
            callback();
        } catch (error) {
            callback(error);
        }
    }

    _abortUnfinished() {
        if (!this.aborted && !this.writableEnded) {
            this.aborted = true;
            this.emit("aborted");
        }
    }
    _destroy(error, callback) {
        this._abortUnfinished();
        if (this._logName) debug(this._logName + " tearing down stream");
        account(this.session, this);
        destroyResource(this._resource);
        if (this._timer) clearTimeout(this._timer);
        const pending = this[kWriteCallback];
        this[kWriteCallback] = null;
        if (pending)
            pending(
                error ?? codedError("ERR_STREAM_DESTROYED", "Cannot write after the stream closed")
            );
        if (this[kResetSent] && !this._submittedReset) this._reset();
        if (!this[kProtocolClosed] && !this[kResetSent] && !this.session.destroyed) {
            this[kResetSent] = true;
            this.rstCode = error
                ? error.code === "ABORT_ERR"
                    ? constants.NGHTTP2_CANCEL
                    : constants.NGHTTP2_INTERNAL_ERROR
                : constants.NGHTTP2_NO_ERROR;
            if (this[kHeadersSent] && !this.pending) nextTick(() => this._reset());
            else this._reset();
        }
        callback(error);
        if (!this._closePublished) {
            this._closePublished = true;
            streamChannel(this[kServer], "close")?.publish({ stream: this });
        }
        if (error) streamChannel(this[kServer], "error")?.publish({ stream: this, error });
    }

    _checkHeaderSize(pairs) {
        let size = 0;
        for (const [name, value] of pairs) {
            size += name.length + value.length;
            if (size <= 65536) continue;
            this.emit(
                "frameError",
                constants.NGHTTP2_HEADERS,
                constants.NGHTTP2_FRAME_SIZE_ERROR,
                this.id
            );
            this.close(constants.NGHTTP2_FRAME_SIZE_ERROR);
            this.session.close();
            return false;
        }
        return true;
    }
    sendTrailers(headers) {
        if (this.destroyed || this[kProtocolClosed])
            throw codedError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
        if (this.sentTrailers)
            throw codedError("ERR_HTTP2_TRAILERS_ALREADY_SENT", "Trailers have already been sent");
        if (!this._trailersReady)
            throw codedError("ERR_HTTP2_TRAILERS_NOT_READY", "Trailers are not ready");
        headers = headerMap(headers);
        const pairs = buildHeaderPairs(headers, []);
        if (!this._checkHeaderSize(pairs)) return;
        native._trailers(this.session[kId], this.id, pairs);
        this.sentTrailers = headers;
        this.session._schedule();
    }

    _reset() {
        if (this[kProtocolClosed] || this.session.destroyed) return;
        if (this.pending) {
            this.once("ready", () => this._reset());
            return;
        }
        if (this._submittedReset) return;
        this._submittedReset = true;
        if (!native._closeStream(this.session[kId], this.id, this.rstCode)) {
            this.session[kStreams].delete(this.id);
            this[kProtocolClosed] = true;
            if (!this.destroyed) this.destroy();
        }
        this.session._schedule();
    }
    close(code = 0, callback) {
        validateInteger(code, "code", 0, 0xffffffff);
        if (callback !== undefined) {
            validateFunction(callback, "callback");
            this.once("close", callback);
        }
        if (this[kProtocolClosed] || this[kResetSent] || this.destroyed) return;
        this[kResetSent] = true;
        this.rstCode = code;
        this._abortUnfinished();
        if (!code && this.writableEnded && !this.writableFinished)
            this.once("finish", () => nextTick(() => this._reset()));
        else if (!code && this[kWriteCallback]) {
            const done = this[kWriteCallback];
            this[kWriteCallback] = (err) => {
                done(err);
                this._reset();
            };
        } else this._reset();
    }

    abort() {
        return this.close(constants.NGHTTP2_CANCEL);
    }

    setTimeout(msecs, callback) {
        return setIdleTimeout(this, msecs, callback);
    }

    priority() {
        if (this.destroyed || this[kProtocolClosed])
            throw codedError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
    }
}

class ClientHttp2Stream extends Http2Stream {
    constructor(session, id) {
        super(session, id, false);
    }
}

class ServerHttp2Stream extends Http2Stream {
    constructor(session, id) {
        super(session, id, true);
    }

    get pushAllowed() {
        return (
            !this.destroyed &&
            !this.closed &&
            !this[kProtocolClosed] &&
            this.id % 2 === 1 &&
            this.session.remoteSettings.enablePush
        );
    }

    pushStream(headers, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = {};
        }
        validateFunction(callback, "callback");
        if (this.id % 2 === 0)
            throw codedError(
                "ERR_HTTP2_NESTED_PUSH",
                "A push stream cannot initiate another push stream"
            );
        if (!this.pushAllowed)
            throw codedError("ERR_HTTP2_PUSH_DISABLED", "HTTP/2 client has disabled push streams");
        const input = headerMap(headers);
        input[":method"] ??= "GET";
        input[":path"] ??= "/";
        input[":scheme"] ??= this.headers[":scheme"];
        input[":authority"] ??= this.headers[":authority"] ?? this.headers.host;
        const pairs = buildHeaderPairs(input, [":method", ":path", ":scheme", ":authority"]);
        const id = native._push(this.session[kId], this.id, pairs);
        this.session._schedule();
        const stream = new ServerHttp2Stream(this.session, id);
        stream[kRequestMethod] = input[":method"];
        stream.headers = input;
        stream.endAfterHeaders = true;
        this.session[kStreams].set(id, stream);
        created(stream, true, input);
        this.session._endStream(stream);
        if (stream.headRequest) {
            stream.cork();
            stream._headerOnly = true;
        }
        nextTick(() => {
            if (stream.headRequest) stream.end();
            callback(null, stream, input, 0);
        });
    }

    respondWithFile(path, headers = {}, options = {}) {
        this._sendFile(path, null, headers, options);
    }

    respondWithFD(fd, headers = {}, options = {}) {
        const number = typeof fd === "object" ? fd?.fd : fd;
        if (typeof number !== "number") throw invalidArgType("fd", ["number", "FileHandle"], fd);
        validateInteger(number, "fd", 0);
        this._sendFile(null, number, headers, options);
    }

    _sendFile(path, fd, headers, options) {
        if (this.destroyed || this.closed)
            throw codedError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
        if (this.headersSent) throw headersSentError();
        for (const key of ["offset", "length", "statCheck"])
            if (
                options[key] !== undefined &&
                typeof options[key] !== (key === "statCheck" ? "function" : "number")
            )
                throw invalidArgValue("options." + key, options[key]);
        const status = Number(headers[":status"]);
        if (status === 204 || status === 205 || status === 304)
            throw codedError(
                "ERR_HTTP2_PAYLOAD_FORBIDDEN",
                "Responses with " + status + " status must not have a payload"
            );
        const fs = getBuiltin("node:fs");
        const offset = options.offset ?? 0;
        const length = options.length ?? -1;
        validateInteger(offset, "offset", 0);
        validateInteger(length, "length", -1);
        if (options.onError !== undefined) validateFunction(options.onError, "onError");
        if (options.statCheck !== undefined) validateFunction(options.statCheck, "statCheck");
        const directoryError = () =>
            codedError("ERR_HTTP2_SEND_FILE", "Directories cannot be sent");
        this._sendingFile = true;
        const send = async () => {
            const file =
                fd === null
                    ? await new Promise((resolve, reject) =>
                          fs.open(path, "r", (err, value) => {
                              if (err?.code === "EISDIR") reject(directoryError());
                              else if (err) reject(err);
                              else resolve(value);
                          })
                      )
                    : null;
            try {
                const descriptor = file ?? fd;
                const stat = await new Promise((resolve, reject) =>
                    fs.fstat(descriptor, (err, stats) => (err ? reject(err) : resolve(stats)))
                );
                if (this.destroyed || this[kResetSent]) return;
                if (stat.isDirectory()) throw directoryError();
                if (
                    !stat.isFile() &&
                    (options.offset !== undefined || options.length !== undefined)
                )
                    throw codedError(
                        "ERR_HTTP2_SEND_FILE_NOSEEK",
                        "Offset or length can only be specified for regular files"
                    );
                const out = { ...headers };
                const range = { offset, length };
                if (options.statCheck) {
                    this._sendingFile = false;
                    if (options.statCheck(stat, out, range) === false || this.headersSent) return;
                    this._sendingFile = true;
                }
                let position = range.offset;
                let remaining = stat.isFile() ? Math.max(0, stat.size - position) : Infinity;
                if (range.length >= 0) remaining = Math.min(remaining, range.length);
                if (file !== null && stat.isFile()) out["content-length"] ??= remaining;
                this.respond(out, options);
                while (remaining && !this[kSuppressBody] && !this.destroyed && !this[kResetSent]) {
                    const buffer = BufferCtor.alloc(Math.min(remaining, 65536));
                    const count = await new Promise((resolve, reject) =>
                        fs.read(
                            descriptor,
                            buffer,
                            0,
                            buffer.length,
                            stat.isFile() ? position : null,
                            (err, n) => (err ? reject(err) : resolve(n))
                        )
                    );
                    if (!count) break;
                    if (this.destroyed || this[kResetSent]) return;
                    await new Promise((resolve, reject) =>
                        this.write(buffer.subarray(0, count), (err) =>
                            err ? reject(err) : resolve()
                        )
                    );
                    position += count;
                    remaining -= count;
                }
                this._sendingFile = false;
                if (!this.destroyed && !this[kResetSent]) this.end();
            } finally {
                if (file !== null)
                    await new Promise((resolve, reject) =>
                        fs.close(file, (err) => (err ? reject(err) : resolve()))
                    );
            }
        };
        send().catch((error) => {
            this._sendingFile = false;
            if (options.onError && !this.headersSent) options.onError(error);
            else if (fd !== null && error.code === "EBADF" && !this.headersSent) {
                this.respond(headers, options);
                nextTick(() => this.close(constants.NGHTTP2_INTERNAL_ERROR));
            } else this.destroy(error);
        });
    }

    respond(headers, options) {
        if (this.destroyed || this[kProtocolClosed])
            throw codedError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
        if (!this[kServer]) {
            throw codedError(
                "ERR_HTTP2_INVALID_SESSION",
                "respond() is only available on server streams"
            );
        }
        if (this[kHeadersSent]) {
            throw codedError("ERR_HTTP2_HEADERS_SENT", "Response headers have already been sent");
        }
        const opts = options || {};
        this._waitForTrailers = !!opts.waitForTrailers;
        const merged = headerMap(headers);
        for (const [key, value] of Object.entries(this[kAdditionalHeaders]))
            if (!(key in merged)) merged[key] = value;
        if (merged[HTTP2_HEADER_STATUS] === undefined) {
            merged[HTTP2_HEADER_STATUS] = opts.statusCode === undefined ? 200 : opts.statusCode;
        }
        statusCode(merged[HTTP2_HEADER_STATUS]);
        if (
            opts.sendDate !== false &&
            !Object.keys(merged).some((key) => key.toLowerCase() === "date")
        )
            merged.date = new Date().toUTCString();
        const pairs = buildHeaderPairs(merged, [HTTP2_HEADER_STATUS], this.session._strictSingle);
        if (!this._checkHeaderSize(pairs)) return;
        const noBody = [204, 205, 304].includes(merged[":status"]);
        this._headerOnly =
            this.headRequest || noBody || (!!opts.endStream && !this._waitForTrailers);
        if (!native._respond(this.session[kId], this.id, pairs, this._headerOnly)) {
            throw codedError("ERR_HTTP2_SESSION_ERROR", "The HTTP/2 stream is already closed");
        }
        this[kHeadersSent] = true;
        this.session._schedule();
        this.sentHeaders = merged;
        streamChannel(true, "finish")?.publish({
            stream: this,
            headers: merged,
            flags:
                constants.NGHTTP2_FLAG_END_HEADERS |
                (this._headerOnly ? constants.NGHTTP2_FLAG_END_STREAM : 0),
        });
        const status = Number(merged[HTTP2_HEADER_STATUS]);
        this[kSuppressBody] =
            this[kRequestMethod] === "HEAD" ||
            status === 204 ||
            status === 304 ||
            (status >= 100 && status < 200);
        if ((opts.endStream || noBody || this.headRequest) && !this.writableEnded) this.end();
        return this;
    }

    additionalHeaders(headers) {
        if (this.closed || this.destroyed)
            throw codedError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
        if (this[kHeadersSent]) {
            throw codedError(
                "ERR_HTTP2_HEADERS_AFTER_RESPOND",
                "Cannot specify additional headers after response initiated"
            );
        }
        if (headers?.[HTTP2_HEADER_STATUS] === undefined) {
            buildHeaderPairs(headers, [HTTP2_HEADER_STATUS]);
            Object.assign(this[kAdditionalHeaders], headers);
            return this;
        }
        const status = Number(headers[HTTP2_HEADER_STATUS]);
        if (status === 101)
            throw codedError(
                "ERR_HTTP2_STATUS_101",
                "HTTP status code 101 (Switching Protocols) is forbidden in HTTP/2"
            );
        if (!Number.isInteger(status) || status < 100 || status > 199)
            throw codedError(
                "ERR_HTTP2_INVALID_INFO_STATUS",
                "Invalid informational status code: " + status,
                RangeError
            );
        native._additionalHeaders(
            this.session[kId],
            this.id,
            buildHeaderPairs(headers, [HTTP2_HEADER_STATUS])
        );
        this.session._schedule();
        (this.sentInfoHeaders ??= []).push({ ...headers });
        return this;
    }
}
export { Http2Stream, ClientHttp2Stream, ServerHttp2Stream };
