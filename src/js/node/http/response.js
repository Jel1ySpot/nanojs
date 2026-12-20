import { Buffer } from "../buffer.js";
import { subscribed } from "../diagnostics.js";
import { codedError, inspectArgument } from "../errors.js";
import { validateInteger } from "../validators.js";
import { entries, applyHeaders, headerText, headerPairs } from "./outgoing_headers.js";
import { earlyHints, validateHeaderName, INVALID_HEADER_CHARS } from "./headers.js";
import { OutgoingMessage, toBuffer } from "./outgoing.js";
import { flushChunks } from "./body.js";
import { STATUS_CODES } from "./constants.js";
export class ServerResponse extends OutgoingMessage {
    constructor(req, options) {
        super();
        this.statusCode = 200;
        this._sent100 = false;
        this.statusMessage = undefined;

        this.req = req;
        this._relaxedHeaders =
            options?.httpValidation === "relaxed" || options?.httpValidation === "insecure";
        this._rejectBody = !!options?.rejectNonStandardBodyWrites;
        this._header = null;
        this.sendDate = true;

        this._writeCallbacks = [];
        this._ended = false;
        this._closed = false;
        subscribed("http.server.response.created")?.publish({ request: req, response: this });
    }

    setTimeout(value, callback) {
        this._timeoutMs = value;
        this.socket?.setTimeout(value);
        if (callback) this.on("timeout", callback);
        return this;
    }
    get writableLength() {
        return super.writableLength + (this._queuedConnection?._httpQueuedBytes ?? 0);
    }
    _finish() {
        if (!this.writableEnded) this.end();
    }

    _implicitHeader() {
        if (!this.headersSent) this.writeHead(this.statusCode);
    }

    assignSocket(socket) {
        if (socket._httpMessage)
            throw codedError(
                "ERR_HTTP_SOCKET_ASSIGNED",
                "ServerResponse has an already assigned socket"
            );
        this._queuedConnection = null;
        socket._httpMessage = this;
        this.socket = socket;
        this.connection = socket;
        if (this._pendingWrites) {
            for (const bytes of this._pendingWrites) socket.write(bytes);
            this._pendingWrites = null;
        }
        if (this._timeoutMs != null) socket.setTimeout?.(this._timeoutMs);
        if (this._pendingResponse) this._writeToSocket(this._pendingResponse);
        else if (this._chunks.length && !this._corked) flushChunks(this);
        return true;
    }

    detachSocket(socket) {
        if (socket._httpMessage === this) socket._httpMessage = null;
        if (this.socket === socket) {
            this.socket = null;
            this.connection = null;
        }
    }

    writeInformation(code, headers, callback) {
        if (this.headersSent)
            throw codedError(
                "ERR_HTTP_HEADERS_SENT",
                "Cannot write headers after they are sent to the client"
            );
        validateInteger(code, "code", 100, 199);
        const status = code;
        if (status === 101) {
            throw codedError(
                "ERR_HTTP_INVALID_STATUS_CODE",
                "Invalid status code: " + code,
                RangeError
            );
        }
        const lines = ["HTTP/1.1 " + status + " " + (STATUS_CODES[status] || "unknown")];
        for (const [name, value] of entries(headers || {})) {
            validateHeaderName(name);
            lines.push(name + ": " + headerText(name, value, this._relaxedHeaders));
        }
        this._writeHeadBytes(lines.join("\r\n") + "\r\n\r\n");
        if (typeof callback === "function") process.nextTick(callback);
    }

    _writeHeadBytes(head) {
        this._writeBytes(Buffer.from(head, "latin1"));
    }

    _writeBytes(bytes) {
        if (this.socket) this.socket.write(bytes);
        else (this._pendingWrites ??= []).push(bytes);
    }

    flushHeaders() {
        if (this._flushed || this.finished) return;
        this._implicitHeader();
        this._writeHeadBytes(this._header ?? this._serializeHeader());
        this._flushed = true;
    }

    writeContinue(callback) {
        this._sent100 = true;
        this.writeInformation(100, null, callback);
    }

    writeProcessing() {
        this.writeInformation(102);
    }

    writeEarlyHints(hints, callback) {
        const headers = earlyHints(hints);
        if (headers) this.writeInformation(103, headers, callback);
    }

    writeHeader(statusCode, statusMessage, headers) {
        return this.writeHead(statusCode, statusMessage, headers);
    }

    writeHead(statusCode, statusMessage, headers) {
        if (this.headersSent) {
            throw codedError(
                "ERR_HTTP_HEADERS_SENT",
                "Cannot write headers after they are sent to the client"
            );
        }
        if (statusMessage && typeof statusMessage === "object") {
            headers = statusMessage;
            statusMessage = undefined;
        }
        const code = statusCode | 0;
        if (!Number.isInteger(code) || code < 100 || code > 999) {
            throw codedError(
                "ERR_HTTP_INVALID_STATUS_CODE",
                "Invalid status code: " +
                    (typeof statusCode === "string" ? statusCode : inspectArgument(statusCode)),
                RangeError
            );
        }
        this.statusCode = code;
        this.statusMessage =
            typeof statusMessage === "string"
                ? statusMessage
                : this.statusMessage || STATUS_CODES[code] || "unknown";
        if (headers) applyHeaders(this, headers);
        if (
            this.hasHeader("transfer-encoding") &&
            (this.hasHeader("content-length") ||
                String(this.getHeader("transfer-encoding")).toLowerCase() !== "chunked")
        )
            throw codedError("ERR_INVALID_ARG_VALUE", "Invalid HTTP response framing");
        this._hasBody = this.req?.method !== "HEAD" && code >= 200 && code !== 204 && code !== 304;
        this.chunkedEncoding =
            this._hasBody &&
            (this.req?.httpVersion !== "1.0" ||
                this.hasHeader("transfer-encoding") ||
                /\bchunked\b/i.test(this.req.headers?.te ?? "")) &&
            !this.hasHeader("content-length") &&
            !this._removedTransfer &&
            !this._ending;
        if (
            this._hasBody &&
            !this.chunkedEncoding &&
            (!this._ending || this._removedContLen) &&
            !this.hasHeader("content-length")
        )
            this.shouldKeepAlive = false;
        if (!this.chunkedEncoding && this.hasHeader("trailer"))
            throw codedError(
                "ERR_HTTP_TRAILER_INVALID",
                "Trailers are invalid with this transfer encoding"
            );
        if ((code === 204 || code === 304) && this.hasHeader("transfer-encoding"))
            this.shouldKeepAlive = false;
        if (INVALID_HEADER_CHARS.test(this.statusMessage))
            throw codedError("ERR_INVALID_CHAR", "Invalid character in statusMessage");
        this._serializeHeader();
        this.headersSent = true;
        return this;
    }

    _serializeHeader() {
        const lines = ["HTTP/1.1 " + this.statusCode + " " + this.statusMessage];
        for (const [name, value] of headerPairs(this._headers, this._unique, this._relaxedHeaders))
            lines.push(name + ": " + value);
        if (this.sendDate && !this.hasHeader("date"))
            lines.push("Date: " + new Date().toUTCString());
        if (!this.hasHeader("connection") && !this._removedConnection)
            lines.push(
                "Connection: " +
                    (this.shouldKeepAlive === false || this._last ? "close" : "keep-alive")
            );
        if (
            this.shouldKeepAlive &&
            this._keepAliveTimeout &&
            !this.hasHeader("keep-alive") &&
            !this.hasHeader("connection") &&
            !this._removedConnection &&
            !this._last
        )
            lines.push(
                "Keep-Alive: timeout=" +
                    Math.floor(this._keepAliveTimeout / 1000) +
                    (this._maxRequests ? ", max=" + this._maxRequests : "")
            );
        if (
            this._ending &&
            this._hasBody &&
            !this._removedContLen &&
            !this.hasHeader("content-length") &&
            !this.hasHeader("transfer-encoding")
        )
            lines.push("Content-Length: " + this._contentLength);
        if (this.chunkedEncoding && !this.hasHeader("transfer-encoding"))
            lines.push("Transfer-Encoding: chunked");
        this._header = lines.join("\r\n") + "\r\n\r\n";
        return this._header;
    }

    _send(data, encoding, callback) {
        const result = this.write(data, encoding, callback);
        if (!this._corked && !this._autoCorked) {
            this._autoCorked = true;
            this.cork();
            process.nextTick(() => {
                this._autoCorked = false;
                this.uncork();
            });
        }
        this.flushHeaders();
        return result;
    }

    _writeToSocket(body) {
        if (this._pendingResponse) {
            this._sendFinal(this._pendingResponse);
            this._pendingResponse = null;
            return;
        }
        const parts = this._flushed ? [] : [Buffer.from(this._header, "latin1")];
        if (this._hasBody) {
            if (this.chunkedEncoding) {
                for (const chunk of this._chunks)
                    if (chunk.length)
                        parts.push(
                            Buffer.from(chunk.length.toString(16) + "\r\n"),
                            chunk,
                            Buffer.from("\r\n")
                        );
                parts.push(
                    Buffer.from(
                        "0\r\n" +
                            this._trailers
                                .map(([name, value]) => name + ": " + value + "\r\n")
                                .join("") +
                            "\r\n",
                        "latin1"
                    )
                );
            } else parts.push(body);
        }
        const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        if (!this.socket) this._pendingResponse = bytes;
        else this._sendFinal(bytes);
    }
    _sendFinal(bytes) {
        const socket = this.socket;
        // A FIN after the request body still permits a response from the parser or end handler.
        if (
            socket?.server &&
            !socket.server.httpAllowHalfOpen &&
            !socket.parser?.busy &&
            !this.req?.readableEnded &&
            !this._pendingResponse &&
            !socket.encrypted &&
            !socket.readableLength &&
            !socket.readableEnded &&
            socket._handle?.peerEnded?.()
        ) {
            socket.destroy();
            return;
        }
        if (this.socket?.writableEnded || this.socket?.destroyed) {
            this._emitClose();
            return;
        }
        if (this._writeFailure) {
            this._flushWriteCallbacks(this._writeFailure);
            return;
        }
        this.socket.write(bytes, (error) => {
            this._flushWriteCallbacks(error ?? null);
            if (error) {
                if (this.listenerCount("error")) this.emit("error", error);
                else this.destroy(error);
            } else
                process.nextTick(() => {
                    if (!this.destroyed && !this.socket?.destroyed) this.emit("finish");
                });
        });
    }

    write(chunk, encoding, callback) {
        if (typeof encoding === "function") {
            callback = encoding;
            encoding = undefined;
        }
        if (this.destroyed && !this._ended) {
            if (callback)
                process.nextTick(
                    callback,
                    codedError(
                        "ERR_STREAM_DESTROYED",
                        "Cannot call write after a stream was destroyed"
                    )
                );
            return false;
        }
        if (this._ended) {
            const error = codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
            process.nextTick(() => {
                callback?.(error);
                if (!this.destroyed) this.emit("error", error);
            });
            return false;
        }
        const buffer = toBuffer(chunk, encoding);
        if (!this.headersSent) this._implicitHeader();
        if (!this._hasBody) {
            if (this._rejectBody)
                throw codedError(
                    "ERR_HTTP_BODY_NOT_ALLOWED",
                    "Adding content for this request method or response status is not allowed."
                );
            if (callback) process.nextTick(callback);
            return true;
        }
        if (typeof callback === "function") {
            this._writeCallbacks.push(callback);
        }
        this._checkLength(buffer.length, false);
        this._written = (this._written ?? 0) + buffer.length;
        const ok = this._buffer(buffer);
        if (this.socket && !this._flushPending) {
            this._flushPending = true;
            process.nextTick(() => {
                this._flushPending = false;
                if (!this.finished && !this.destroyed && this._hasBody && !this._corked)
                    flushChunks(this);
            });
        }
        return ok;
    }

    cork() {
        super.cork();
        this.socket?.cork?.();
    }
    uncork() {
        this.socket?.uncork?.();
        super.uncork();
        if (
            this.socket &&
            !this._corked &&
            !this.finished &&
            !this.destroyed &&
            this._chunks.length
        )
            flushChunks(this, true);
    }

    _checkLength(extra, final) {
        if (
            !this.strictContentLength ||
            !this.hasHeader("content-length") ||
            this.chunkedEncoding ||
            this.req?.method === "HEAD"
        )
            return;
        const size = (this._written ?? 0) + extra;
        const length = Number(this.getHeader("content-length"));
        if (size > length || (final && size !== length))
            throw codedError(
                "ERR_HTTP_CONTENT_LENGTH_MISMATCH",
                "Response body's content-length of " +
                    size +
                    " byte(s) does not match the content-length of " +
                    length +
                    " byte(s) set in header"
            );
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
        if (this.destroyed) {
            if (callback) process.nextTick(callback, this._destroyError ?? this._writeFailure);
            return this;
        }
        if (this._writeFailure) {
            if (callback) process.nextTick(callback, this._writeFailure);
            return this;
        }
        if (this._ended) {
            if (chunk != null) {
                const error = codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
                process.nextTick(() => {
                    if (typeof callback === "function") callback(error);
                    if (!this.destroyed) this.emit("error", error);
                });
            } else if (typeof callback === "function") {
                if (this._finishEmitted)
                    process.nextTick(
                        callback,
                        codedError("ERR_STREAM_ALREADY_FINISHED", "Cannot call end after finish")
                    );
                else this._writeCallbacks.push(callback);
            }
            return this;
        }
        this._checkLength(chunk == null ? 0 : toBuffer(chunk, encoding).length, true);
        const code = Number(this.statusCode);
        if (!Number.isInteger(code) || code < 100 || code > 999) {
            throw codedError(
                "ERR_HTTP_INVALID_STATUS_CODE",
                "Invalid status code: " + this.statusCode,
                RangeError
            );
        }
        this.statusCode = code;
        if (!this.headersSent) {
            this._ending = !this.hasHeader("transfer-encoding") && !this._trailers.length;
            this._contentLength = chunk == null ? 0 : toBuffer(chunk, encoding).length;
        }
        if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
        if (!this.headersSent) this.writeHead(code);
        this._ended = true;
        this._wasCorked = this._corked > 0 && !this._flushed && !this._trailers.length;
        while (this._corked > 0) {
            this.socket?.uncork?.();
            this._corked--;
        }
        this.finished = true;
        this.headersSent = true;
        if (typeof callback === "function") {
            this._writeCallbacks.push(callback);
        }

        if (this.socket && this._chunks.length && this._wasCorked && this.chunkedEncoding) {
            const data = Buffer.concat(this._chunks);
            this.socket.cork();
            this._writeBytes(Buffer.from(this._header + data.length.toString(16), "latin1"));
            this._writeBytes(Buffer.from("\r\n"));
            this._writeBytes(data);
            this._writeBytes(Buffer.from("\r\n"));
            this._sendFinal(Buffer.from("0\r\n\r\n"));
            this.socket.uncork();
        } else this._writeToSocket(this.chunkedEncoding ? null : Buffer.concat(this._chunks));
        this._chunks.length = 0;
        return this;
    }
    destroy(error) {
        if (this._destroyed) return this;
        this._destroyed = true;
        this._destroyError = error;
        this._flushWriteCallbacks(error);
        this.socket?.destroy(error);
        process.nextTick(() => this._emitClose());
        return this;
    }
    _emitClose() {
        if (this._closed) return;
        this._closed = true;
        this._destroyed = true;
        if (this._timeoutTimer) clearTimeout(this._timeoutTimer);
        this.emit("close");
    }

    _flushWriteCallbacks(error) {
        this._length = 0;
        this._finishEmitted = !error;
        const callbacks = this._writeCallbacks.splice(0);
        // Keep write/end callbacks ahead of finish and socket detachment,
        // even when the transport completes during a nextTick drain.
        for (const callback of callbacks) process.nextTick(callback, error);
    }
}

ServerResponse.prototype.statusCode = 200;
ServerResponse.prototype.statusMessage = undefined;
