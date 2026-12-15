import { clusterIO } from "./ipc.js";
import native from "njs:native/net";
import { callableConstructor, normalizePort, listenPort } from "./compat_helpers.js";
import EventEmitter from "./events.js";
import { Duplex } from "./stream.js";
import { Buffer as BufferCtor } from "./buffer.js";

// TCP, TLS and UDP share the native error record and completion convention.
export function socketOperations(fallback = "socket operation failed") {
    function nodeError(info) {
        if (info instanceof Error) return info;
        const message =
            info && typeof info.message === "string" && info.message ? info.message : fallback;
        const error = new Error(message);
        if (info && typeof info === "object") {
            if (typeof info.code === "string") error.code = info.code;
            if (info.errno !== undefined) error.errno = info.errno;
            if (typeof info.syscall === "string") error.syscall = info.syscall;
            if (info.address !== undefined) error.address = info.address;
            if (info.port !== undefined) error.port = info.port;
        }
        return error;
    }

    function nativeCall(fn, args, onResolve, onReject) {
        try {
            fn(...args).then(onResolve, (info) => onReject(nodeError(info)));
        } catch (error) {
            onReject(error);
        }
    }
    async function nativePromise(fn, args) {
        try {
            return await fn(...args);
        } catch (info) {
            throw nodeError(info);
        }
    }

    return { nodeError, nativeCall, nativePromise };
}

const { nativeCall, nativePromise } = socketOperations();

function invalidArgument(message, code) {
    const error = new TypeError(message);
    error.code = code;
    return error;
}

function normalizeBacklog(value) {
    if (value === undefined || value === null) return 511;
    const backlog = Number(value);
    if (!Number.isInteger(backlog) || backlog < 0) {
        throw invalidArgument(
            "The backlog must be a non-negative integer",
            "ERR_INVALID_ARG_VALUE"
        );
    }
    return backlog;
}

function normalizeFamily(value) {
    if (value === undefined || value === null || value === 0 || value === "0") return 0;
    const family = Number(value);
    if (family !== 4 && family !== 6) {
        throw invalidArgument("The option 'family' must be 0, 4, or 6", "ERR_INVALID_ARG_VALUE");
    }
    return family;
}

function normalizeLocalPort(value) {
    if (value === undefined || value === null) return 0;
    return normalizePort(value, "options.localPort");
}

function normalizeConnectArgs(args) {
    let options;
    let callback;
    const first = args[0];
    if (first !== null && typeof first === "object") {
        options = {};
        for (const key of Object.keys(first)) options[key] = first[key];
        if (typeof args[1] === "function") callback = args[1];
    } else if (typeof first === "string" && !/^\d+$/.test(first)) {
        options = { path: first };
        if (typeof args[1] === "function") callback = args[1];
    } else {
        options = { port: first };
        let index = 1;
        if (typeof args[index] === "string") {
            options.host = args[index];
            index += 1;
        }
        if (typeof args[index] === "function") callback = args[index];
    }
    if (options.path !== undefined) {
        if (typeof options.path !== "string" || options.path.length === 0) {
            throw invalidArgument(
                "The option 'path' must be a non-empty string",
                "ERR_INVALID_ARG_VALUE"
            );
        }
        return { options: options, callback: callback };
    }
    if (options.port === undefined) {
        throw invalidArgument("The 'options.port' property is required", "ERR_MISSING_ARGS");
    }
    options.port = normalizePort(options.port, "options.port");
    options.host =
        options.host === undefined || options.host === null || options.host === ""
            ? "localhost"
            : String(options.host);
    options.family = normalizeFamily(options.family);
    options.localPort = normalizeLocalPort(options.localPort);
    if (options.localAddress !== undefined && options.localAddress !== null) {
        options.localAddress = String(options.localAddress);
    }
    return { options: options, callback: callback };
}

function normalizeListenArgs(args) {
    let options;
    let callback;
    const first = args[0];
    if (typeof first === "function") return normalizeListenArgs([0, first]);
    if (first !== null && typeof first === "object") {
        options = {};
        for (const key of Object.keys(first)) options[key] = first[key];
        if (typeof args[1] === "function") callback = args[1];
    } else if (typeof first === "string" && !/^\d+$/.test(first)) {
        options = { path: first };
        if (typeof args[1] === "function") callback = args[1];
    } else {
        options = { port: first ?? 0 };
        let index = 1;
        if (typeof args[index] === "string") {
            options.host = args[index];
            index += 1;
        }
        if (typeof args[index] === "number") {
            options.backlog = args[index];
            index += 1;
        }
        if (typeof args[index] === "function") callback = args[index];
    }
    if (options.path !== undefined) {
        if (typeof options.path !== "string" || options.path.length === 0) {
            throw invalidArgument(
                "The option 'path' must be a non-empty string",
                "ERR_INVALID_ARG_VALUE"
            );
        }
        return { options: options, callback: callback };
    }
    if (options.port === undefined) {
        throw invalidArgument("The 'options.port' property is required", "ERR_MISSING_ARGS");
    }
    options.port = listenPort(options.port);
    options.host =
        options.host === undefined || options.host === null || options.host === ""
            ? "127.0.0.1"
            : String(options.host);
    options.backlog = normalizeBacklog(options.backlog);
    return { options: options, callback: callback };
}

function toBuffer(chunk, encoding) {
    if (chunk instanceof BufferCtor) return chunk;
    if (typeof chunk === "string") {
        return BufferCtor.from(
            chunk,
            typeof encoding === "string" && encoding !== "buffer" ? encoding : "utf8"
        );
    }
    if (chunk instanceof ArrayBuffer) return BufferCtor.from(chunk);
    if (ArrayBuffer.isView(chunk)) {
        return BufferCtor.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    throw new TypeError(
        "The 'chunk' argument must be a string, Buffer, TypedArray, DataView, or ArrayBuffer"
    );
}

class Socket extends Duplex {
    constructor(options) {
        options = options && typeof options === "object" ? options : {};
        let self = null;
        super({
            allowHalfOpen: Boolean(options.allowHalfOpen),
            read: function (size) {
                return self._njsRead(size);
            },
            write: function (chunk, encoding, callback) {
                return self._njsWrite(chunk, encoding, callback);
            },
            final: function (callback) {
                return self._njsFinal(callback);
            },
            destroy: function (error, callback) {
                return self._njsDestroy(error, callback);
            },
        });
        self = this;

        this.allowHalfOpen = Boolean(options.allowHalfOpen);
        this._handle = options.handle === undefined ? null : options.handle;
        this._njsDestroyed = false;
        this._njsEOF = false;
        this._njsReadPending = false;
        this._njsWantRead = false;
        this._njsPendingWrite = null;
        this._njsPendingFinal = null;
        this.connecting = false;
        this.readyState = "closed";
        this.bytesRead = 0;
        this.bytesWritten = 0;
        this.remoteAddress = undefined;
        this.remoteFamily = undefined;
        this.remotePort = undefined;
        this.localAddress = undefined;
        this.localFamily = undefined;
        this.localPort = undefined;
        this.server = null;
        this.timeout = undefined;
        this._njsTimeout = null;
        this._njsRefed = true;
        this._njsKeepAlive = null;
        this._njsNoDelay = null;
        this._njsUnix = Boolean(options.unix);

        if (this.destroyed === undefined) {
            Object.defineProperty(this, "destroyed", {
                configurable: true,
                enumerable: false,
                get: function () {
                    return this._njsDestroyed === true;
                },
                set: function (value) {
                    this._njsDestroyed = Boolean(value);
                },
            });
        }

        if (options.fd !== undefined) {
            if (!native._openPipe)
                throw invalidArgument("Inherited pipes require Unix", "ERR_NANOJS_UNSUPPORTED");
            this._handle = native._openPipe(options.fd);
            this._njsUnix = true;
            this.readyState = "open";
            this.read(0);
        } else if (options.handle !== undefined) {
            this.readyState = "open";
            this._njsAttachAddresses(options);
        }
    }

    _njsIsDestroyed() {
        return this._njsDestroyed === true || this.destroyed === true;
    }

    _njsAttachAddresses(info) {
        if (!info) return;
        if (info.remoteAddress !== undefined) this.remoteAddress = info.remoteAddress;
        if (info.remoteFamily !== undefined) this.remoteFamily = info.remoteFamily;
        if (info.remotePort !== undefined) this.remotePort = info.remotePort;
        if (info.localAddress !== undefined) this.localAddress = info.localAddress;
        if (info.localFamily !== undefined) this.localFamily = info.localFamily;
        if (info.localPort !== undefined) this.localPort = info.localPort;
    }

    connect() {
        const parsed = normalizeConnectArgs(arguments);
        const options = parsed.options;
        if (this._handle !== null || this.connecting) {
            const error = new Error("Socket is already connected");
            error.code = "ERR_SOCKET_IS_CONNECTED";
            throw error;
        }
        if (this._njsIsDestroyed()) {
            const error = new Error("Socket has been destroyed");
            error.code = "ERR_SOCKET_CLOSED";
            throw error;
        }
        if (parsed.callback) this.once("connect", parsed.callback);
        if (options.allowHalfOpen !== undefined) {
            this.allowHalfOpen = Boolean(options.allowHalfOpen);
            this._allowHalfOpen = this.allowHalfOpen;
        }
        if (options.timeout !== undefined) {
            this.setTimeout(options.timeout);
        }
        if (options.keepAlive !== undefined || options.keepAliveInitialDelay !== undefined) {
            this._njsKeepAlive = {
                enable: options.keepAlive === undefined ? true : Boolean(options.keepAlive),
                delay: Number(options.keepAliveInitialDelay) || 0,
            };
        }
        if (options.noDelay !== undefined) {
            this._njsNoDelay = Boolean(options.noDelay);
        }
        this._njsRefed = options.ref === false ? false : true;

        const id = native._createSocket();
        this._handle = id;
        this.connecting = true;
        this.readyState = "connecting";

        const connected = (info) => {
            if (this._njsIsDestroyed() || this._handle !== id) return;
            this.connecting = false;
            this.readyState = "open";
            this._njsAttachAddresses(info);
            this._njsApplyConnectedOptions();
            this._njsFlushConnected();
            this.emit("connect");
            this.emit("ready");
            // Observe EOF even when callers only listen for close. read(0)
            // primes the readable side without consuming application bytes.
            this.read(0);
        };
        const failed = (error) => {
            if (this._njsIsDestroyed() || this._handle !== id) return;
            this.connecting = false;
            this.readyState = "closed";
            this._handle = null;
            this._njsPendingWrite = null;
            this._njsPendingFinal = null;
            this._njsWantRead = false;
            this.destroy(error);
        };
        if (options.path !== undefined) {
            this._njsUnix = true;
            nativeCall(native._connectPath, [id, options.path], connected, failed);
        } else {
            nativeCall(
                native._connect,
                [
                    id,
                    options.host,
                    options.port,
                    options.family || 0,
                    options.localAddress === undefined ? null : options.localAddress,
                    options.localPort || 0,
                ],
                connected,
                failed
            );
        }
        if (!this._njsRefed) native._setRef(id, false);
        return this;
    }

    _read(size) {
        return this._njsRead(size);
    }

    _write(chunk, encoding, callback) {
        return this._njsWrite(chunk, encoding, callback);
    }

    _final(callback) {
        return this._njsFinal(callback);
    }

    _destroy(error, callback) {
        return this._njsDestroy(error, callback);
    }

    _njsRead(size) {
        if (this._njsEOF) return;
        if (this._njsIsDestroyed() || this._handle === null) return;
        if (this.connecting) {
            this._njsWantRead = true;
            return;
        }
        if (this._njsReadPending) return;

        const id = this._handle;
        const limit = Number.isFinite(size) && size > 0 ? Math.min(Math.trunc(size), 65536) : 65536;
        this._njsReadPending = true;

        nativeCall(
            native._read,
            [id, limit],
            (result) => {
                this._njsReadPending = false;
                if (this._njsIsDestroyed() || this._handle !== id) return;
                this._njsTouch();
                if (result.eof) {
                    this._njsEOF = true;
                    this.push(null);
                    return;
                }
                const data = BufferCtor.from(result.data);
                this.bytesRead += data.length;
                this.push(data);
            },
            (error) => {
                this._njsReadPending = false;
                if (this._njsIsDestroyed() || this._handle !== id) return;
                this.destroy(error);
            }
        );
    }

    _njsWrite(chunk, encoding, callback) {
        let data;
        try {
            data = toBuffer(chunk, encoding);
        } catch (error) {
            callback(error);
            return;
        }
        if (this.connecting) {
            this._njsPendingWrite = { data: data, callback: callback };
            return;
        }
        if (this._njsIsDestroyed() || this._handle === null) {
            const error = new Error("Socket has been closed");
            error.code = "ERR_SOCKET_CLOSED";
            callback(error);
            return;
        }

        const id = this._handle;
        nativeCall(
            native._write,
            [id, data],
            () => {
                if (this._njsIsDestroyed()) {
                    callback();
                    return;
                }
                this._njsTouch();
                this.bytesWritten += data.length;
                this._bytesDispatched = (this._bytesDispatched || 0) + data.length;
                callback();
            },
            (error) => {
                if (this._njsIsDestroyed() && error.code === "ERR_SOCKET_CLOSED") {
                    callback();
                    return;
                }
                callback(error);
            }
        );
    }

    _njsFinal(callback) {
        if (this.connecting) {
            this._njsPendingFinal = callback;
            return;
        }
        this._njsDoFinal(callback);
    }

    _njsDoFinal(callback) {
        if (this._handle !== null) {
            try {
                native._shutdown(this._handle);
            } catch (_) {
                // The peer may already have reset the connection. `finish`
                // still reports the writable side as done, matching Node's
                // best-effort half-close.
            }
        }
        callback();
    }

    _njsFlushConnected() {
        if (this._njsPendingWrite !== null) {
            const pending = this._njsPendingWrite;
            this._njsPendingWrite = null;
            this._njsWrite(pending.data, "buffer", pending.callback);
        }
        if (this._njsPendingFinal !== null) {
            const callback = this._njsPendingFinal;
            this._njsPendingFinal = null;
            this._njsDoFinal(callback);
        }
        if (this._njsWantRead) {
            this._njsWantRead = false;
            this._njsRead(this.readableHighWaterMark);
        }
    }

    _njsDestroy(error, callback) {
        this._njsDestroyed = true;
        this._njsEOF = true;
        this.readyState = "closed";
        this._njsClearTimeout();
        this.connecting = false;
        this._njsPendingWrite = null;
        this._njsPendingFinal = null;
        this._njsWantRead = false;
        const id = this._handle;
        this._handle = null;
        if (id !== null) {
            try {
                native._destroy(id);
            } catch (_) {
                // The handle is already gone; nothing remains to close.
            }
        }
        callback(error);
    }

    _njsClearTimeout() {
        if (this._njsTimeout !== null) {
            clearTimeout(this._njsTimeout);
            this._njsTimeout = null;
        }
    }

    _njsArmTimeout() {
        this._njsClearTimeout();
        if (!(this.timeout > 0) || this._njsIsDestroyed() || this.readyState !== "open") {
            return;
        }
        this._njsTimeout = setTimeout(() => {
            this._njsTimeout = null;
            if (this._njsIsDestroyed()) return;
            this.emit("timeout");
        }, this.timeout);
    }

    _njsTouch() {
        if (this.timeout > 0) this._njsArmTimeout();
    }

    _njsApplyConnectedOptions() {
        if (!this._njsUnix) {
            if (this._njsNoDelay !== null) this.setNoDelay(this._njsNoDelay);
            if (this._njsKeepAlive !== null) {
                this.setKeepAlive(this._njsKeepAlive.enable, this._njsKeepAlive.delay);
            }
        }
        this._njsArmTimeout();
    }

    setTimeout(msecs, callback) {
        const value = Number(msecs);
        if (!Number.isFinite(value) || value < 0) {
            throw invalidArgument(
                "The argument 'msecs' must be a non-negative number",
                "ERR_OUT_OF_RANGE"
            );
        }
        this.timeout = value;
        if (typeof callback === "function") this.once("timeout", callback);
        this._njsArmTimeout();
        return this;
    }

    setKeepAlive(enable, initialDelay) {
        const delay = initialDelay === undefined ? 0 : Number(initialDelay);
        if (!Number.isFinite(delay) || delay < 0) {
            throw invalidArgument(
                "The argument 'initialDelay' must be a non-negative number",
                "ERR_OUT_OF_RANGE"
            );
        }
        this._njsKeepAlive = { enable: Boolean(enable), delay: delay };
        if (this._handle !== null && !this._njsUnix) {
            native._setKeepAlive(this._handle, Boolean(enable), delay);
        }
        return this;
    }

    setNoDelay(noDelay) {
        if (this._handle !== null && !this._njsUnix) {
            try {
                native._setNoDelay(this._handle, noDelay === undefined ? true : Boolean(noDelay));
            } catch (_) {
                // A socket that just closed cannot change TCP options.
            }
        }
        return this;
    }

    ref() {
        this._njsRefed = true;
        if (this._handle !== null) native._setRef(this._handle, true);
        return this;
    }

    unref() {
        this._njsRefed = false;
        if (this._handle !== null) native._setRef(this._handle, false);
        return this;
    }

    hasRef() {
        if (this._handle !== null) return native._hasRef(this._handle);
        return this._njsRefed;
    }

    address() {
        if (this._njsUnix) return {};
        if (this.localAddress === undefined) return null;
        return {
            address: this.localAddress,
            family: this.localFamily,
            port: this.localPort,
        };
    }
}

class Server extends EventEmitter {
    constructor(options, connectionListener) {
        super();
        if (typeof options === "function") {
            connectionListener = options;
            options = {};
        }
        options = options && typeof options === "object" ? options : {};
        this.allowHalfOpen = Boolean(options.allowHalfOpen);
        this._handle = null;
        this._address = null;
        this.listening = false;
        this._binding = false;
        this._closing = false;
        this._closeEmitted = false;
        this._closeCallbacks = [];
        this._connections = new Set();
        this._acceptLoop = null;
        this._njsRefed = true;
        if (typeof connectionListener === "function") {
            this.on("connection", connectionListener);
        }
    }

    listen() {
        const parsed = normalizeListenArgs(arguments);
        const options = parsed.options;
        if (this.listening || this._binding) {
            const error = new Error("Listen method has been called more than once without closing");
            error.code = "ERR_SERVER_ALREADY_LISTEN";
            throw error;
        }
        if (this._closing) {
            const error = new Error("Server is closing");
            error.code = "ERR_SERVER_NOT_RUNNING";
            throw error;
        }

        if (parsed.callback) this.once("listening", parsed.callback);
        const id = native._createServer();
        this._handle = id;
        this._binding = true;
        this._closeEmitted = false;
        this._closeCallbacks.length = 0;

        const bound = (info) => {
            this._binding = false;
            if (this._handle !== id) {
                if (parsed.callback) this.removeListener("listening", parsed.callback);
                try {
                    native._closeServer(id);
                } catch (_) {
                    // Already closed while binding.
                }
                if (this._closing) this._finishClose();
                return;
            }
            this._address =
                typeof info === "string"
                    ? info
                    : {
                          address: info.address,
                          family: info.family,
                          port: info.port,
                      };
            this.listening = true;
            this.emit("listening");

            this._acceptLoop = this._runAcceptLoop();
        };
        const bindFailed = (error) => {
            if (parsed.callback) this.removeListener("listening", parsed.callback);
            const stale = this._handle !== id;
            this._binding = false;
            if (!stale) {
                this._handle = null;
                this.listening = false;
                this._address = null;
            }
            if (this._closing) {
                this._finishClose();
                return;
            }
            if (stale) return;
            this.emit("error", error);
        };
        if (options.path !== undefined) {
            nativeCall(
                native._bindPath,
                [
                    id,
                    options.path,
                    options.backlog || 0,
                    clusterIO.listen?.(this, options.path, -1, options) ?? 0,
                ],
                bound,
                bindFailed
            );
        } else {
            nativeCall(
                native._bind,
                [
                    id,
                    options.host,
                    options.port,
                    options.backlog,
                    clusterIO.listen?.(this, options.host, options.port, options) ?? 0,
                    Boolean(options.ipv6Only),
                    Boolean(options.reusePort),
                ],
                bound,
                bindFailed
            );
        }
        if (!this._njsRefed) native._setRef(id, false);
        return this;
    }

    async _runAcceptLoop() {
        while (this.listening) {
            const id = this._handle;
            if (id === null) break;
            let info;
            try {
                info = await nativePromise(native._accept, [id]);
            } catch (error) {
                if (!this.listening) break;
                this.listening = false;
                this._address = null;
                this.emit("error", error);
                break;
            }
            if (!this.listening) {
                try {
                    native._destroy(info.id);
                } catch (_) {
                    // Server closed between accept and dispatch.
                }
                break;
            }
            const dispatch = clusterIO.dispatch.get(this);
            if (dispatch) {
                await dispatch(info.id);
                continue;
            }
            const socket = new Socket({
                handle: info.id,
                allowHalfOpen: this.allowHalfOpen,
                unix: info.remoteAddress === undefined,
                remoteAddress: info.remoteAddress,
                remoteFamily: info.remoteFamily,
                remotePort: info.remotePort,
                localAddress: info.localAddress,
                localFamily: info.localFamily,
                localPort: info.localPort,
            });
            socket.server = this;
            this._connections.add(socket);
            socket.once("close", () => {
                this._connections.delete(socket);
                this._maybeFinishClose();
            });
            this.emit("connection", socket);
            socket.read(0);
        }
        this._maybeFinishClose();
    }

    close(callback) {
        if (!this.listening && !this._binding) {
            if (this._closing) {
                if (typeof callback === "function") this._closeCallbacks.push(callback);
                return this;
            }
            const error = new Error("Server is not running");
            error.code = "ERR_SERVER_NOT_RUNNING";
            if (typeof callback === "function") {
                queueMicrotask(() => callback(error));
            }
            return this;
        }
        if (typeof callback === "function") this._closeCallbacks.push(callback);
        if (this._closing) return this;

        this._closing = true;
        this.listening = false;
        this._address = null;
        const id = this._handle;
        this._handle = null;
        if (id !== null) {
            try {
                native._closeServer(id);
            } catch (_) {
                // The listener is already gone.
            }
        }
        if (!this._binding && this._acceptLoop === null) {
            queueMicrotask(() => this._maybeFinishClose());
        }
        return this;
    }

    _maybeFinishClose() {
        if (!this._closing) return;
        if (this._connections.size > 0) return;
        this._finishClose();
    }

    _finishClose() {
        if (this._closeEmitted) return;
        if (this._connections.size > 0) return;
        this._closeEmitted = true;
        this._closing = false;
        this.listening = false;
        this._address = null;
        this.emit("close");
        const callbacks = this._closeCallbacks.splice(0);
        for (const callback of callbacks) callback.call(this);
    }

    address() {
        if (this._address === null) return null;
        if (typeof this._address === "string") return this._address;
        return {
            address: this._address.address,
            family: this._address.family,
            port: this._address.port,
        };
    }

    ref() {
        this._njsRefed = true;
        if (this._handle !== null) native._setRef(this._handle, true);
        return this;
    }

    unref() {
        this._njsRefed = false;
        if (this._handle !== null) native._setRef(this._handle, false);
        return this;
    }

    hasRef() {
        if (this._handle !== null) return native._hasRef(this._handle);
        return this._njsRefed;
    }
}

function connect() {
    const socket = new Socket();
    socket.connect.apply(socket, arguments);
    return socket;
}

function createServer(options, connectionListener) {
    return new Server(options, connectionListener);
}

function isIP(value) {
    if (typeof value !== "string") return 0;
    return native._isIP(value);
}

function isIPv4(value) {
    return isIP(value) === 4;
}

function isIPv6(value) {
    return isIP(value) === 6;
}

// ---------------------------------------------------------------------------
// BlockList / SocketAddress (Node 24 surface)
// ---------------------------------------------------------------------------

function parseIPv4(value) {
    if (typeof value !== "string") return null;
    const parts = value.split(".");
    if (parts.length !== 4) return null;
    let number = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const byte = Number(part);
        if (byte > 255) return null;
        number = number * 256 + byte;
    }
    return number >>> 0;
}

function parseIPv6(value) {
    if (typeof value !== "string") return null;
    let text = value;
    if (text.indexOf("%") !== -1) text = text.slice(0, text.indexOf("%"));
    if (text.indexOf(".") !== -1) {
        const lastColon = text.lastIndexOf(":");
        const ipv4 = parseIPv4(text.slice(lastColon + 1));
        if (ipv4 === null) return null;
        text =
            text.slice(0, lastColon + 1) +
            ((ipv4 >>> 16) & 0xffff).toString(16) +
            ":" +
            (ipv4 & 0xffff).toString(16);
    }
    const halves = text.split("::");
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    let groups;
    if (halves.length === 2) {
        const fill = 8 - head.length - tail.length;
        if (fill < 0) return null;
        groups = head.concat(new Array(fill).fill("0"), tail);
    } else {
        groups = head;
    }
    if (groups.length !== 8) return null;
    let big = 0n;
    for (const group of groups) {
        if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
        big = (big << 16n) | BigInt(parseInt(group, 16));
    }
    return big;
}

function normalizeBlockType(type) {
    if (type === undefined || type === null || type === "ipv4") return 4;
    if (type === "ipv6") return 6;
    throw invalidArgument("The argument 'type' must be 'ipv4' or 'ipv6'", "ERR_INVALID_ARG_VALUE");
}

class BlockList {
    constructor(rule) {
        this._rules = [];
        if (rule !== undefined) this.addAddress(rule);
    }

    _add(start, end, family, label) {
        this._rules.push({ family, start, end, label });
        return this;
    }

    addAddress(address, type) {
        const family = normalizeBlockType(type);
        if (family === 4) {
            const value = parseIPv4(address);
            if (value === null) {
                throw invalidArgument("Invalid IPv4 address: " + address, "ERR_INVALID_ARG_VALUE");
            }
            return this._add(BigInt(value), BigInt(value), 4, "Address: IPv4 " + address);
        }
        const value = parseIPv6(address);
        if (value === null) {
            throw invalidArgument("Invalid IPv6 address: " + address, "ERR_INVALID_ARG_VALUE");
        }
        return this._add(value, value, 6, "Address: IPv6 " + address);
    }

    addAddresses(addresses, type) {
        for (const address of addresses) this.addAddress(address, type);
        return this;
    }

    addRange(start, end, type) {
        const family = normalizeBlockType(type);
        const label = "Range: IPv" + family + " " + start + "-" + (end === undefined ? start : end);
        if (family === 4) {
            const from = parseIPv4(start);
            const to = end === undefined ? from : parseIPv4(end);
            if (from === null || to === null || from > to) {
                throw invalidArgument("Invalid IPv4 range", "ERR_INVALID_ARG_VALUE");
            }
            return this._add(BigInt(from), BigInt(to), 4, label);
        }
        const from = parseIPv6(start);
        const to = end === undefined ? from : parseIPv6(end);
        if (from === null || to === null || from > to) {
            throw invalidArgument("Invalid IPv6 range", "ERR_INVALID_ARG_VALUE");
        }
        return this._add(from, to, 6, label);
    }

    addSubnet(net, prefix, type) {
        const family = normalizeBlockType(type);
        const bits = family === 4 ? 32 : 128;
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) {
            throw invalidArgument(
                "The argument 'prefix' must be an integer between 0 and " + bits,
                "ERR_OUT_OF_RANGE"
            );
        }
        return this.addCIDR(net + "/" + prefix, type);
    }

    addCIDR(cidr, type) {
        const text = String(cidr);
        const slash = text.lastIndexOf("/");
        if (slash === -1) {
            throw invalidArgument("Invalid CIDR: " + text, "ERR_INVALID_ARG_VALUE");
        }
        const address = text.slice(0, slash);
        const prefix = Number(text.slice(slash + 1));
        const family = normalizeBlockType(type || (address.includes(":") ? "ipv6" : "ipv4"));
        const bits = family === 4 ? 32 : 128;
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) {
            throw invalidArgument("Invalid CIDR prefix: " + text, "ERR_INVALID_ARG_VALUE");
        }
        if (family === 4) {
            const base = parseIPv4(address);
            if (base === null) {
                throw invalidArgument("Invalid IPv4 address: " + address, "ERR_INVALID_ARG_VALUE");
            }
            const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
            const start = (base & mask) >>> 0;
            const end = (start | (~mask >>> 0)) >>> 0;
            return this._add(
                BigInt(start),
                BigInt(end),
                4,
                "Subnet: IPv4 " + address + "/" + prefix
            );
        }
        const base = parseIPv6(address);
        if (base === null) {
            throw invalidArgument("Invalid IPv6 address: " + address, "ERR_INVALID_ARG_VALUE");
        }
        const hostBits = BigInt(bits - prefix);
        const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << hostBits;
        const start = base & mask;
        const end = start | ((1n << hostBits) - 1n);
        return this._add(start, end, 6, "Subnet: IPv6 " + address + "/" + prefix);
    }

    addCIDRs(cidrs, type) {
        for (const cidr of cidrs) this.addCIDR(cidr, type);
        return this;
    }

    _remove(predicate) {
        this._rules = this._rules.filter((rule) => !predicate(rule));
        return this;
    }

    removeAddress(address, type) {
        const family = normalizeBlockType(type);
        const value = family === 4 ? parseIPv4(address) : parseIPv6(address);
        if (value === null) return this;
        const target = BigInt(value);
        return this._remove(
            (rule) => rule.family === family && rule.start === target && rule.end === target
        );
    }

    removeRange(start, end, type) {
        const family = normalizeBlockType(type);
        const from = family === 4 ? parseIPv4(start) : parseIPv6(start);
        const to = end === undefined ? from : family === 4 ? parseIPv4(end) : parseIPv6(end);
        if (from === null || to === null) return this;
        return this._remove(
            (rule) =>
                rule.family === family && rule.start === BigInt(from) && rule.end === BigInt(to)
        );
    }

    removeSubnet(net, prefix, type) {
        return this.removeCIDR(net + "/" + prefix, type);
    }

    removeCIDR(cidr, type) {
        const text = String(cidr);
        const slash = text.lastIndexOf("/");
        if (slash === -1) return this;
        const address = text.slice(0, slash);
        const prefix = Number(text.slice(slash + 1));
        const family = normalizeBlockType(type || (address.includes(":") ? "ipv6" : "ipv4"));
        const bits = family === 4 ? 32 : 128;
        let start;
        let end;
        if (family === 4) {
            const base = parseIPv4(address);
            if (base === null) return this;
            const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
            start = BigInt((base & mask) >>> 0);
            end = BigInt(((base & mask) | (~mask >>> 0)) >>> 0);
        } else {
            const base = parseIPv6(address);
            if (base === null) return this;
            const hostBits = BigInt(bits - prefix);
            const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << hostBits;
            start = base & mask;
            end = start | ((1n << hostBits) - 1n);
        }
        return this._remove(
            (rule) => rule.family === family && rule.start === start && rule.end === end
        );
    }

    check(address, type) {
        const family = normalizeBlockType(type);
        const value = family === 4 ? parseIPv4(address) : parseIPv6(address);
        if (value === null) return false;
        const target = BigInt(value);
        return this._rules.some(
            (rule) => family === rule.family && target >= rule.start && target <= rule.end
        );
    }

    clear() {
        this._rules = [];
        return this;
    }

    toJSON() {
        return this._rules.map((rule) => rule.label);
    }

    fromJSON(value) {
        if (!Array.isArray(value)) return this;
        for (const entry of value) {
            const label = String(entry);
            const address = /^Address: (IPv4|IPv6) (.+)$/.exec(label);
            if (address) {
                this.addAddress(address[2], address[1] === "IPv6" ? "ipv6" : "ipv4");
                continue;
            }
            const range = /^Range: (IPv4|IPv6) (.+)-(.+)$/.exec(label);
            if (range) {
                this.addRange(range[2], range[3], range[1] === "IPv6" ? "ipv6" : "ipv4");
                continue;
            }
            const subnet = /^Subnet: (IPv4|IPv6) (.+)\/(\d+)$/.exec(label);
            if (subnet) {
                this.addSubnet(
                    subnet[2],
                    Number(subnet[3]),
                    subnet[1] === "IPv6" ? "ipv6" : "ipv4"
                );
            }
        }
        return this;
    }

    get rules() {
        return this.toJSON();
    }

    get size() {
        return this._rules.length;
    }
}

class SocketAddress {
    constructor(options) {
        options = options && typeof options === "object" ? options : {};
        this.address = options.address === undefined ? "0.0.0.0" : String(options.address);
        this.port = options.port === undefined ? 0 : normalizePort(options.port, "options.port");
        this.family =
            options.family === undefined
                ? this.address.includes(":")
                    ? "ipv6"
                    : "ipv4"
                : String(options.family);
        this.flowlabel = options.flowlabel === undefined ? 0 : Number(options.flowlabel);
    }

    toJSON() {
        return {
            address: this.address,
            port: this.port,
            family: this.family,
            flowlabel: this.flowlabel,
        };
    }
}

class BoundSocket extends Socket {}

let defaultAutoSelectFamily = true;
let defaultAutoSelectFamilyAttemptTimeout = 250;

function getDefaultAutoSelectFamily() {
    return defaultAutoSelectFamily;
}

function setDefaultAutoSelectFamily(value) {
    defaultAutoSelectFamily = Boolean(value);
}

function getDefaultAutoSelectFamilyAttemptTimeout() {
    return defaultAutoSelectFamilyAttemptTimeout;
}

function setDefaultAutoSelectFamilyAttemptTimeout(value) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1) {
        throw invalidArgument(
            "The argument 'value' must be a positive integer",
            "ERR_OUT_OF_RANGE"
        );
    }
    defaultAutoSelectFamilyAttemptTimeout = number;
}

const kNnormalizedArgs = Symbol("normalizedArgs");

function normalizeArgs(args) {
    const parsed = normalizeConnectArgs(args);
    const result = [parsed.options, parsed.callback];
    result[kNnormalizedArgs] = true;
    return result;
}

function createServerHandle(address, port, addressType, fd, flags) {
    void address;
    void port;
    void addressType;
    void fd;
    void flags;
    return native._createServer();
}

// ---------------------------------------------------------------------------
// Socket prototype compatibility members
// ---------------------------------------------------------------------------

Socket.prototype._bytesDispatched = 0;
Object.defineProperty(Socket.prototype, "_connecting", {
    configurable: true,
    enumerable: true,
    get() {
        return this.connecting === true;
    },
    set(value) {
        this.connecting = Boolean(value);
    },
});
Socket.prototype.readyState = "closed";
Object.defineProperty(Socket.prototype, "bufferSize", {
    configurable: true,
    enumerable: true,
    get() {
        return this.writableLength || 0;
    },
});
Socket.prototype.bytesRead = 0;
Socket.prototype.bytesWritten = 0;
Socket.prototype._handle = null;
Socket.prototype.localAddress = undefined;
Socket.prototype.localFamily = undefined;
Socket.prototype.localPort = undefined;
Socket.prototype.remoteAddress = undefined;
Socket.prototype.remoteFamily = undefined;
Socket.prototype.remotePort = undefined;
Object.defineProperty(Socket.prototype, "pending", {
    configurable: true,
    enumerable: true,
    get() {
        return (
            this._njsPendingWrite !== null ||
            this._njsPendingFinal !== null ||
            this._njsReadPending === true
        );
    },
});
Socket.prototype._unrefTimer = function _unrefTimer() {
    if (this._njsTimeout && typeof this._njsTimeout.unref === "function") {
        this._njsTimeout.unref();
    }
};
Socket.prototype._onTimeout = function _onTimeout() {
    this.emit("timeout");
};
Socket.prototype._reset = function _reset() {
    const error = new Error("Read ECONNRESET");
    error.code = "ECONNRESET";
    this.destroy(error);
    return this;
};
Socket.prototype.resetAndDestroy = function resetAndDestroy() {
    return this._reset();
};
Socket.prototype.destroySoon = function destroySoon() {
    if (this.writableFinished) {
        this.destroy();
    } else {
        this.once("finish", () => this.destroy());
        this.end();
    }
    return this;
};
Socket.prototype._getpeername = function _getpeername() {
    if (this.remoteAddress === undefined) return undefined;
    return {
        address: this.remoteAddress,
        family: this.remoteFamily,
        port: this.remotePort,
    };
};
Socket.prototype._getsockname = function _getsockname() {
    if (this.localAddress === undefined) return undefined;
    return {
        address: this.localAddress,
        family: this.localFamily,
        port: this.localPort,
    };
};
Socket.prototype._writeGeneric = function _writeGeneric(chunk, encoding, callback) {
    return this._njsWrite(chunk, encoding, callback);
};
Socket.prototype._writev = function _writev(chunks, callback) {
    for (const entry of chunks) {
        this.write(entry.chunk, entry.encoding);
    }
    callback();
};
Socket.prototype.setTypeOfService = function setTypeOfService(value) {
    this._njsTos = Number(value) & 0xff;
    return this;
};
Socket.prototype.getTypeOfService = function getTypeOfService() {
    return this._njsTos === undefined ? 0 : this._njsTos;
};
Socket.prototype.pause = function pause() {
    return Duplex.prototype.pause.call(this);
};
Socket.prototype.resume = function resume() {
    return Duplex.prototype.resume.call(this);
};
Socket.prototype.read = function read(size) {
    return Duplex.prototype.read.call(this, size);
};
Socket.prototype.end = function end(...args) {
    return Duplex.prototype.end.apply(this, args);
};

// ---------------------------------------------------------------------------
// Server prototype compatibility members
// ---------------------------------------------------------------------------

Server.prototype.listening = false;
Server.prototype._listen2 = function _listen2(options, callback) {
    return this.listen(options, callback);
};
Server.prototype._emitCloseIfDrained = function _emitCloseIfDrained() {
    if (this._connections.size === 0) this._finishClose();
};
Server.prototype._setupWorker = function _setupWorker() {
    return this;
};
Server.prototype.getConnections = function getConnections(callback) {
    if (typeof callback !== "function") {
        throw invalidArgument(
            'The "callback" argument must be of type function',
            "ERR_INVALID_ARG_TYPE"
        );
    }
    queueMicrotask(() => callback(null, this._connections.size));
};

const publicSocket = callableConstructor(Socket);
const net = {
    Socket: publicSocket,
    Server: callableConstructor(Server),
    Stream: publicSocket,
    BlockList: BlockList,
    SocketAddress: SocketAddress,
    BoundSocket: BoundSocket,
    _TransferredBoundSocket: class _TransferredBoundSocket extends BoundSocket {},
    _createServerHandle: createServerHandle,
    _normalizeArgs: normalizeArgs,
    createServer: createServer,
    createConnection: connect,
    connect,
    isIP: isIP,
    isIPv4: isIPv4,
    isIPv6: isIPv6,
    getDefaultAutoSelectFamily: getDefaultAutoSelectFamily,
    setDefaultAutoSelectFamily: setDefaultAutoSelectFamily,
    getDefaultAutoSelectFamilyAttemptTimeout: getDefaultAutoSelectFamilyAttemptTimeout,
    setDefaultAutoSelectFamilyAttemptTimeout: setDefaultAutoSelectFamilyAttemptTimeout,
};

export default net;
