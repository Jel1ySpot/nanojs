import { subscribed } from "../diagnostics.js";
import { initResource, destroyResource } from "../async_context.js";
import { Buffer } from "../buffer.js";
import Stream from "../stream/index.js";
import { getBuiltin } from "../../registry.js";
import { codedError, invalidArgType } from "../errors.js";
import { validateInteger, validateString } from "../validators.js";
import { validateHeaderName } from "./headers.js";
import { normalizeRequestArgs, formatHost, validateClientTimeout } from "./options.js";
import {
    entries,
    applyHeaders,
    headerPairs,
    headerText,
    uniqueHeaders,
} from "./outgoing_headers.js";
import { OutgoingMessage, toBuffer } from "./outgoing.js";
import { bindRequest, openSocket, sendPending } from "./connection.js";
function normalizeError(error) {
    if (error instanceof Error) return error;
    const result = new Error(
        error && typeof error.message === "string" ? error.message : String(error)
    );
    if (error && typeof error.code === "string") result.code = error.code;
    return result;
}

function requestAbortError(reason) {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    if (reason !== undefined) error.cause = reason;
    return error;
}

function highWaterMark(options) {
    const value = options?.highWaterMark ?? Stream.getDefaultHighWaterMark(false);
    validateInteger(value, "options.highWaterMark", 0);
    return value;
}

export function clientClass({ protocol: protocolName, secure, defaultPort }, Agent, globalAgent) {
    class ClientRequest extends OutgoingMessage {
        constructor(url, input, callback) {
            super();
            const {
                target,
                options,
                callback: listener,
            } = normalizeRequestArgs(url, input, callback, protocolName, globalAgent().defaultPort);
            if (typeof listener === "function") this.once("response", listener);
            this._relaxedHeaders = options.httpValidation !== "strict";
            this.joinDuplicateHeaders = options.joinDuplicateHeaders;
            this.maxHeadersCount = null;
            this._unique = uniqueHeaders(options.uniqueHeaders);
            this.method = target.method;
            this.path = target.path;
            this.host = target.hostname;
            this.protocol = protocolName;
            this.res = null;
            this._writeCallbacks = [];
            this.reusedSocket = false;
            this.upgradeOrConnect = false;
            this.aborted = false;
            this._target = target;
            this.useChunkedEncodingByDefault = ![
                "GET",
                "HEAD",
                "DELETE",
                "TRACE",
                "OPTIONS",
                "CONNECT",
            ].includes(this.method);
            this._highWaterMark = highWaterMark(options);

            this._customConnection = !options.agent && options.createConnection;
            this._hasBody = false;
            this._ended = false;
            this._errorEmitted = false;
            this._finishEmitted = false;
            this._closeEmitted = false;
            this._sent = false;
            this._completed = false;
            this._destroyed = false;
            this._destroyError = null;
            this.timeout = undefined;
            this._timeoutMs = null;
            this._timeoutTimer = null;
            this._signal = null;
            this._signalListener = null;
            this.agent =
                options.agent === false
                    ? new Agent()
                    : (options.agent ?? (this._customConnection ? undefined : globalAgent()));
            if (!this._customConnection && typeof this.agent?.addRequest !== "function")
                throw invalidArgType(
                    "options.agent",
                    ["Agent-like Object", "undefined", "false"],
                    options.agent
                );
            this._agent = this.agent;
            this._keepAlive =
                !!this.agent && (this.agent.keepAlive || this.agent.maxSockets !== Infinity);
            this.shouldKeepAlive = this._keepAlive;
            this._defaultHeaders = options.setDefaultHeaders !== false;
            this._asyncFrame = initResource("HTTPCLIENTREQUEST", this);

            const headers = options.headers;
            if (headers && !Array.isArray(headers)) {
                for (const name of Object.keys(headers))
                    if (name.toLowerCase() === "host")
                        validateString(headers[name], "options.headers.host");
                applyHeaders(this, headers);
            } else if (Array.isArray(headers)) {
                this._rawHeaders = [];
                for (const [name, value] of entries(headers)) {
                    validateHeaderName(name);
                    const items = Array.isArray(value) ? value : [value];
                    if (name.toLowerCase() === "cookie")
                        this._rawHeaders.push([
                            name,
                            headerText(name, items.join("; "), this._relaxedHeaders),
                        ]);
                    else
                        for (const v of items)
                            this._rawHeaders.push([
                                name,
                                headerText(name, v, this._relaxedHeaders),
                            ]);
                }
            }
            if (
                !this.hasHeader("host") &&
                !Array.isArray(headers) &&
                (options.setHost === undefined ? this._defaultHeaders : options.setHost)
            ) {
                this.setHeader(
                    "Host",
                    formatHost(this.host) +
                        (target.port ===
                        (options.defaultPort ??
                            (target.tunnel ? defaultPort : this.agent?.defaultPort))
                            ? ""
                            : ":" + target.port)
                );
            }
            const auth =
                options.auth !== undefined && options.auth !== null ? options.auth : target.auth;
            if (auth && !this.hasHeader("authorization") && !Array.isArray(headers)) {
                this.setHeader(
                    "Authorization",
                    "Basic " + Buffer.from(String(auth)).toString("base64")
                );
            }
            if (options.timeout !== undefined) {
                this.setTimeout(validateClientTimeout(options.timeout, "timeout"));
                // Node only reflects request options on the public property;
                // setTimeout() leaves it undefined.
                this.timeout = this._timeoutMs;
            }
            if (this._rawHeaders) this._implicitHeader();
            const signal = options.signal;
            if (signal !== undefined && signal !== null) {
                if (
                    typeof signal !== "object" ||
                    typeof signal.addEventListener !== "function" ||
                    typeof signal.removeEventListener !== "function" ||
                    typeof signal.aborted !== "boolean"
                ) {
                    throw codedError(
                        "ERR_INVALID_ARG_TYPE",
                        'The "options.signal" property must be an instance of AbortSignal',
                        TypeError
                    );
                }
                this._signal = signal;
                if (signal.aborted) {
                    this._destroyed = true;
                    this._destroyError = requestAbortError(signal.reason);
                    queueMicrotask(() => {
                        if (this._closed) return;
                        this._completed = true;
                        this._cleanup();
                        this._emitError(this._destroyError);
                        this._emitClose();
                    });
                } else {
                    this._signalListener = () => {
                        this.destroy(requestAbortError(signal.reason));
                    };
                    signal.addEventListener("abort", this._signalListener, {
                        once: true,
                    });
                }
            }
            const connectOptions = {
                __proto__: null,
                ...this.agent?.options,
                ...options,
                host: this.host,
                port: target.port,
                noDelay: options.noDelay ?? true,
            };
            delete connectOptions.agent;
            delete connectOptions.signal;
            if (options.socketPath) connectOptions.path = options.socketPath;
            else delete connectOptions.path;
            if (
                (secure || this.agent?.protocol === "https:") &&
                connectOptions.servername === undefined
            ) {
                const host = this.getHeader("host") || this.host;
                const name = host.startsWith("[")
                    ? host.slice(1, host.indexOf("]"))
                    : host.split(":")[0];
                connectOptions.servername = getBuiltin("net").isIP(name) ? "" : name;
            }
            if (this.agent?.options?.timeout && this._timeoutMs == null)
                this._timeoutMs = this.agent.options.timeout;
            this._options = connectOptions;
            connectOptions.secureEndpoint = secure;
            this._perRequestCheck = !!options.checkServerIdentity;
            subscribed("http.client.request.created")?.publish({ request: this });
            if (this._destroyed) return;
            if (this._customConnection)
                openSocket(this._customConnection, connectOptions, (error, socket) =>
                    this.onSocket(socket, error)
                );
            else this.agent.addRequest(this, connectOptions);
            if (this.hasHeader("expect")) this.flushHeaders();
        }

        write(chunk, encoding, callback) {
            if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (this.destroyed) {
                if (typeof callback === "function")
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
                throw codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
            }
            const buffer = toBuffer(chunk, encoding);
            if (
                this.method === "DELETE" &&
                !this.hasHeader("content-length") &&
                !this.hasHeader("transfer-encoding")
            ) {
                if (callback) process.nextTick(callback);
                return true;
            }
            this._implicitHeader();
            this._hasBody = true;
            if (typeof callback === "function") this._writeCallbacks.push(callback);
            const ok = this._buffer(buffer);
            if (!this._ending) {
                if (!this._sent) {
                    this._streaming = this.method !== "CONNECT";
                    this._send();
                } else sendPending(this);
            }
            return ok;
        }

        _cancelBody() {
            if (this.socket?._httpMessage === this) this.socket.destroy();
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
            if (this._ended) {
                if (typeof callback === "function") process.nextTick(callback, this._writeFailure);
                return this;
            }
            this._ending = true;
            if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
            this._ended = true;

            this._corked = 0;
            this.finished = true;
            if (this._destroyed || this.aborted) {
                if (typeof callback === "function") queueMicrotask(callback);
                return this;
            }
            if (!this._sent) this._send(callback);
            else {
                this._sendCallback = callback;
                sendPending(this);
            }
            return this;
        }

        setTimeout(msecs, callback) {
            if (callback !== undefined && typeof callback !== "function") {
                throw codedError(
                    "ERR_INVALID_ARG_TYPE",
                    'The "callback" argument must be of type function',
                    TypeError
                );
            }
            const value = validateClientTimeout(msecs);
            this._timeoutMs = value;
            if (callback !== undefined) this.once("timeout", callback);
            if (this.socket && !this._completed && !this._closed && this.timeoutCb) {
                this.socket.off("timeout", this.timeoutCb);
                if (value) this.socket.on("timeout", this.timeoutCb);
                if (this._completed) return this;
                if (!this.socket.connecting) this.socket.setTimeout?.(value);
            }
            return this;
        }

        abort() {
            if (this.aborted || this.closed || this._completed) return this;
            this.aborted = true;
            const immediate = !this._headerWritten;
            if (!immediate) process.nextTick(() => this.emit("abort"));
            this.destroy();
            if (immediate) process.nextTick(() => this.emit("abort"));
            return this;
        }
        destroy(error) {
            if (this.closed || this._destroyed) return this;
            this._destroyed = true;
            this._destroyError = error ?? null;
            if (
                !error &&
                !this.res &&
                (!this.aborted || this._headerWritten) &&
                !this._customConnection
            )
                this._destroyError = codedError("ECONNRESET", "socket hang up");
            if (this.res && this._destroyError) this._emitError(this._destroyError);
            if (this._headerWritten && !this.res && this.socket?._httpMessage === this)
                this.socket.destroy();
            if (this.res && this.aborted) this.res.pause();
            if (this.res && !this.res.complete) {
                this.res.pause();
                const aborted = codedError("ECONNRESET", "aborted");
                if (error || this._handlingError)
                    Object.defineProperty(aborted, "cause", {
                        value: error ?? this._handlingError,
                        writable: true,
                        configurable: true,
                    });
                this.res.destroy(aborted);
            }
            process.nextTick(() => {
                if (this._destroyError) this._emitError(this._destroyError);
                else if (this.socket?.errored) this._emitError(this.socket.errored);
                this._emitClose();
            });
            return this;
        }
        _finish() {
            this._emitFinish();
        }

        flushHeaders() {
            if (!this._sent) {
                this._streaming = ![
                    "GET",
                    "HEAD",
                    "DELETE",
                    "OPTIONS",
                    "TRACE",
                    "CONNECT",
                ].includes(this.method);
                this._send();
            }
        }
        _implicitHeader() {
            if (!this.headersSent) this.headersSent = true;
        }

        onSocket(socket, error) {
            if (error) return process.nextTick(() => this.destroy(error));
            if (this.destroyed) {
                socket.destroy();
                return;
            }
            if (this._target.tunnel && !socket.encrypted) {
                socket.destroy();
                return process.nextTick(() =>
                    this.destroy(
                        codedError("ERR_INVALID_PROTOCOL", "HTTPS agent must provide a TLS socket")
                    )
                );
            }
            bindRequest(this, socket);
        }
        _deferToConnect(method, ...args) {
            const invoke = () => {
                if (typeof this[method] === "function") this[method](...args);
            };
            if (!this.socket || this.socket.connecting !== true) {
                invoke();
            } else {
                this.socket.once("connect", invoke);
            }
        }

        clearTimeout() {
            if (this.socket?._httpMessage === this) this.socket.setTimeout?.(0);
            return this;
        }

        _socketOption(method, ...args) {
            const apply = (socket) => socket[method]?.(...args);
            if (this.socket) apply(this.socket);
            else if (!this.destroyed) this.once("socket", apply);
            return this;
        }
        setNoDelay(noDelay = true) {
            return this._socketOption("setNoDelay", noDelay);
        }
        setSocketKeepAlive(enable, initialDelay) {
            return this._socketOption("setKeepAlive", Boolean(enable), initialDelay || 0);
        }

        _cleanup() {
            if (this.socket?._httpMessage === this) this.socket.setTimeout?.(0);
            if (this._signal !== null && this._signalListener !== null) {
                this._signal.removeEventListener("abort", this._signalListener);
                this._signalListener = null;
            }
        }

        _emitFinish() {
            if (this._finishEmitted || this._destroyed || this._closed) return;
            this._finishEmitted = true;
            this._length = 0;
            this.emit("finish");
        }

        _emitError(error) {
            if (this._errorEmitted || this._closed) return;
            this._errorEmitted = true;
            const normalized = normalizeError(error);
            subscribed("http.client.request.error")?.publish({ request: this, error: normalized });
            this.emit("error", normalized);
        }

        _emitClose() {
            if (this._closeEmitted) return;
            this._closeEmitted = true;
            this._releaseSlot(false);
            this._destroyed = true;
            this._closed = true;
            this._cleanup();
            this.emit("close");
            destroyResource(this._asyncFrame);
        }

        get _header() {
            if (!this._wireHeaders) return null;
            const lines = [this.method + " " + this.path + " HTTP/1.1"];
            for (const [name, value] of this._wireHeaders) lines.push(name + ": " + value);
            return lines.join("\r\n") + "\r\n\r\n";
        }

        _collectHeaders() {
            const pairs =
                this._rawHeaders?.slice() ??
                headerPairs(this._headers, this._unique, this._relaxedHeaders);
            const has = (name) =>
                this._rawHeaders
                    ? this._rawHeaders.some(([field]) => field.toLowerCase() === name)
                    : this.hasHeader(name);
            if (!this._defaultHeaders) return pairs;
            if (!has("connection") && !this._removedConnection) {
                pairs.push(["Connection", this._keepAlive ? "keep-alive" : "close"]);
            }
            if (
                this.hasHeader("transfer-encoding") &&
                (this.hasHeader("content-length") ||
                    String(this.getHeader("transfer-encoding")).toLowerCase() !== "chunked")
            )
                throw codedError("ERR_INVALID_ARG_VALUE", "Invalid HTTP request framing");
            if (
                (this._streaming ||
                    this._trailers.length ||
                    (this._rawHeaders &&
                        !["GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"].includes(
                            this.method
                        ))) &&
                !this._removedTransfer &&
                !has("transfer-encoding") &&
                !has("content-length")
            )
                pairs.push(["Transfer-Encoding", "chunked"]);
            else if (
                (this._length ||
                    !["GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"].includes(
                        this.method
                    )) &&
                this.method !== "CONNECT" &&
                !this._removedContLen &&
                !has("transfer-encoding") &&
                !has("content-length")
            )
                pairs.push([
                    "Content-Length",
                    String(this._chunks.reduce((size, chunk) => size + chunk.length, 0)),
                ]);
            return pairs;
        }

        _releaseSlot(reusable) {
            const queue = this._agent?.requests?.[this._agentKey];
            if (queue?.includes(this)) {
                queue.splice(queue.indexOf(this), 1);
                if (!queue.length) delete this._agent.requests[this._agentKey];
            }
            const socket = this.socket;
            if (!socket || socket._httpMessage !== this) return;
            this._detach();
            if (
                !this._headerWritten &&
                !socket.destroyed &&
                this._agent?.keepAlive &&
                !this._destroyError?.cause
            )
                reusable = true;
            if (reusable && this.agent) socket.emit("free");
            else if (
                this._completed &&
                socket.writableEnded &&
                !socket.writableFinished &&
                !socket.destroyed
            )
                socket.once("finish", () => socket.destroy());
            else socket.destroy();
        }
        _send(callback) {
            try {
                this._wireHeaders = this._collectHeaders();
            } catch (error) {
                this.abort();
                throw error;
            }
            this.chunkedEncoding = this._wireHeaders.some(
                ([k, v]) => k.toLowerCase() === "transfer-encoding" && /chunked/i.test(v)
            );
            this.headersSent = true;
            this._sent = true;
            this._sendCallback = callback;
            sendPending(this);
        }
    }

    Object.defineProperty(ClientRequest.prototype, "path", {
        configurable: true,
        enumerable: true,
        get() {
            return this._path;
        },
        set(value) {
            if (/[^\u0021-\u00ff]/.test(value))
                throw codedError(
                    "ERR_UNESCAPED_CHARACTERS",
                    "Request path contains unescaped characters",
                    TypeError
                );
            this._path = value;
        },
    });

    return ClientRequest;
}
