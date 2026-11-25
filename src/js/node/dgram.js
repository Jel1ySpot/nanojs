(function registerDgram() {
"use strict";

// Loaded after node:events and the Buffer compatibility layer. The native
// async-io bridge owns the UDP socket; this file owns Node's argument
// normalization, implicit bind, EventEmitter surface, and the receive loop.
const eventsModule = globalThis.__njs_get_builtin("node:events");
const njs = globalThis.njs;
if (!njs || !njs.dgram) {
    throw new Error("nanojs:node:dgram requires the async-io native bridge");
}
const native = njs.dgram;
const EventEmitter = typeof eventsModule === "function"
    ? eventsModule
    : eventsModule.EventEmitter;
const BufferCtor = globalThis.Buffer;
const utilModule = globalThis.__njs_get_builtin("node:util");
const deprecate = utilModule && typeof utilModule.deprecate === "function"
    ? utilModule.deprecate
    : function deprecateFallback(fn) {
        return fn;
    };

if (typeof EventEmitter !== "function") {
    throw new Error("nanojs:node:dgram requires node:events.EventEmitter");
}
if (typeof BufferCtor !== "function") {
    throw new Error("nanojs:node:dgram requires the node:buffer Buffer");
}

const RECV_BUFFER_SIZE = 64 * 1024;
const VALID_TYPES = new Set(["udp4", "udp6"]);
const netModule = globalThis.__njs_get_builtin("node:net");
const isIP = netModule && typeof netModule.isIP === "function"
    ? netModule.isIP
    : function isIPFallback(value) {
        if (typeof value !== "string") return 0;
        return /^[0-9.]+$/.test(value) || value.includes(":") ? 1 : 0;
    };

function dgramError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function nodeError(info) {
    if (info instanceof Error) return info;
    const message = info && typeof info.message === "string" && info.message
        ? info.message
        : "socket operation failed";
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
        fn.apply(native, args.concat([onResolve, function (info) {
            onReject(nodeError(info));
        }]));
    } catch (error) {
        onReject(error);
    }
}

function nativePromise(fn, args) {
    return new Promise(function (resolve, reject) {
        nativeCall(fn, args, resolve, reject);
    });
}

function syncNative(fn, args) {
    const result = fn.apply(native, args);
    if (result && typeof result === "object" && result.ok === false) {
        throw nodeError(result);
    }
    return result && typeof result === "object" ? result.value : undefined;
}

function notRunning() {
    return dgramError("ERR_SOCKET_DGRAM_NOT_RUNNING", "Not running");
}

function notConnected() {
    return dgramError("ERR_SOCKET_DGRAM_NOT_CONNECTED", "Not connected");
}

function alreadyConnected() {
    return dgramError("ERR_SOCKET_DGRAM_IS_CONNECTED", "Already connected");
}

function badType() {
    const error = new TypeError(
        "Bad socket type specified. Valid types are: udp4, udp6",
    );
    error.code = "ERR_SOCKET_BAD_TYPE";
    return error;
}

function badPort(value, allowZero) {
    const lower = allowZero ? ">= 0" : "> 0";
    const error = new RangeError(
        "Port should be " + lower + " and < 65536. Received type number (" + value + ").",
    );
    error.code = "ERR_SOCKET_BAD_PORT";
    return error;
}

function badBufferSize() {
    return dgramError("ERR_SOCKET_BAD_BUFFER_SIZE", "Buffer size must be a positive integer");
}

function invalidArgType(name, expected, actual) {
    const actualType = actual === null ? "null" : typeof actual;
    let received = actualType;
    if (actualType === "string") {
        received += " ('" + String(actual) + "')";
    } else if (actualType === "number" || actualType === "boolean" || actualType === "bigint") {
        received += " (" + String(actual) + ")";
    }
    const error = new TypeError(
        "The \"" + name + "\" argument must be of type " + expected + ". Received " + received,
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    return error;
}

function invalidArgValue(name, value, reason) {
    const error = new TypeError(
        "The property '" + name + "' " + reason + ". Received '" + String(value) + "'",
    );
    error.code = "ERR_INVALID_ARG_VALUE";
    return error;
}

function alreadyBound() {
    return dgramError("ERR_SOCKET_ALREADY_BOUND", "Socket is already bound");
}

function healthCheck(socket) {
    if (socket.__handleId === null || socket._closed) throw notRunning();
}

function stopReceiving(socket) {
    if (!socket._receiving) return;
    socket._receiving = false;
    if (socket.__handleId !== null) {
        try {
            native._recvStop(socket.__handleId);
        } catch (_) {
            // The native receive task already settled.
        }
    }
}

// Source-specific membership lazily binds an unbound socket in libuv, but the
// JS bind state remains unbound. Adopt the kernel-selected address so
// address() and later sends observe the same socket.
function adoptLazyLocalAddress(socket, value) {
    if (socket._bound) return;
    if (!value || typeof value !== "object" || typeof value.address !== "string") return;
    socket._bound = true;
    socket._address = {
        address: value.address,
        family: value.family,
        port: value.port,
    };
}

function unsupported(message, code) {
    return dgramError(code || "ERR_NANOJS_UNSUPPORTED", message);
}

function normalizeType(value) {
    if (value === undefined || value === null) return "udp4";
    if (typeof value !== "string" || !VALID_TYPES.has(value)) throw badType();
    return value;
}

function normalizeBindPort(value) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw badPort(value, true);
    }
    return port;
}

function normalizeSendPort(value) {
    const port = Number(value);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw badPort(value, false);
    }
    return port;
}

function normalizeBufferSize(value, optionName) {
    if (value === undefined || value === null) return 0;
    const size = Number(value);
    if (!Number.isInteger(size) || size <= 0 || size > 0x7fffffff) {
        const error = badBufferSize();
        error.message = "The option '" + optionName + "' must be a positive integer";
        throw error;
    }
    return size;
}

function wildcardAddress(type) {
    return type === "udp6" ? "::" : "0.0.0.0";
}

function loopbackAddress(type) {
    return type === "udp6" ? "::1" : "127.0.0.1";
}

function toBuffer(message) {
    if (typeof message === "string") return BufferCtor.from(message, "utf8");
    if (message instanceof BufferCtor) return message;
    if (BufferCtor.isBuffer && BufferCtor.isBuffer(message)) return message;
    if (message instanceof ArrayBuffer) return BufferCtor.from(message);
    if (ArrayBuffer.isView(message)) {
        return BufferCtor.from(message.buffer, message.byteOffset, message.byteLength);
    }
    throw new TypeError(
        "The \"msg\" argument must be a string, Buffer, TypedArray, DataView, or ArrayBuffer",
    );
}

function slicePayload(payload, offset, length) {
    const size = payload.length;
    const start = offset === undefined ? 0 : offset;
    const count = length === undefined ? size - start : length;
    if (!Number.isInteger(start) || start < 0 || start > size) {
        throw dgramError("ERR_BUFFER_OUT_OF_BOUNDS", "\"offset\" is outside of buffer bounds");
    }
    if (!Number.isInteger(count) || count < 0 || start + count > size) {
        throw dgramError("ERR_BUFFER_OUT_OF_BOUNDS", "\"length\" is outside of buffer bounds");
    }
    return payload.subarray(start, start + count);
}

function parseBindArgs(args) {
    const values = Array.prototype.slice.call(args);
    let callback;
    if (values.length > 0 && typeof values[values.length - 1] === "function") {
        callback = values.pop();
    }
    let port;
    let address;
    if (values.length > 0 && values[0] !== null && typeof values[0] === "object") {
        const options = values[0];
        if (options.fd !== undefined) {
            throw unsupported(
                "Binding a dgram socket to an existing file descriptor is not implemented",
            );
        }
        port = options.port;
        address = options.address;
    } else {
        if (values.length > 0) port = values[0];
        if (values.length > 1) address = values[1];
    }
    if (port === undefined || port === null) port = 0;
    return { port: port, address: address, callback: callback };
}

function parseConnectArgs(type, args) {
    const values = Array.prototype.slice.call(args);
    let callback;
    if (values.length > 1 && typeof values[values.length - 1] === "function") {
        callback = values.pop();
    }
    let port;
    let address;
    if (values.length === 0) {
        throw badPort(undefined, false);
    }
    if (values[0] !== null && typeof values[0] === "object") {
        port = values[0].port;
        address = values[0].address;
    } else {
        port = values[0];
        if (values.length > 1) address = values[1];
    }
    if (port === undefined) throw badPort(undefined, false);
    if (address === undefined || address === null || address === "") {
        address = loopbackAddress(type);
    }
    return {
        port: normalizeSendPort(port),
        address: String(address),
        callback: callback,
    };
}

function parseSendArgs(args) {
    const values = Array.prototype.slice.call(args, 1);
    let callback;
    if (values.length > 0 && typeof values[values.length - 1] === "function") {
        callback = values.pop();
    }
    let offset;
    let length;
    let port;
    let address;

    if (values.length > 0 && typeof values[0] === "number") {
        if (values.length > 1 && typeof values[1] === "number") {
            offset = values.shift();
            length = values.shift();
            if (values.length > 0 && typeof values[0] === "number") {
                port = values.shift();
            }
            if (values.length > 0 && typeof values[0] === "string") {
                address = values.shift();
            }
        } else {
            port = values.shift();
            if (values.length > 0 && typeof values[0] === "string") {
                address = values.shift();
            }
        }
    } else if (values.length > 0 && typeof values[0] === "string") {
        address = values.shift();
    }

    return {
        offset: offset,
        length: length,
        port: port,
        address: address,
        callback: callback,
    };
}

class Socket extends EventEmitter {
    constructor(options, callback) {
        super();
        if (typeof options === "string") {
            options = { type: options };
        } else if (options === undefined || options === null) {
            throw badType();
        } else if (typeof options !== "object") {
            throw badType();
        }

        const type = normalizeType(options.type);
        if (options.lookup !== undefined) {
            throw unsupported(
                    "The dgram 'lookup' option is not implemented; nanojs uses the system resolver",
                    "ERR_NANOJS_UNSUPPORTED",
            );
        }
        if (options.signal !== undefined) {
            throw unsupported(
                    "The dgram 'signal' option is not implemented",
                    "ERR_NANOJS_UNSUPPORTED",
            );
        }
        if (options.receiveBlockList !== undefined || options.sendBlockList !== undefined) {
            throw unsupported(
                    "The dgram 'receiveBlockList' and 'sendBlockList' options are not implemented",
                    "ERR_NANOJS_UNSUPPORTED",
            );
        }
        if (callback !== undefined && typeof callback !== "function") {
            throw new TypeError("The 'callback' argument must be a function");
        }

        const recvBufferSize = normalizeBufferSize(options.recvBufferSize, "recvBufferSize");
        const sendBufferSize = normalizeBufferSize(options.sendBufferSize, "sendBufferSize");
        const handle = native._create(
            type,
            Boolean(options.reuseAddr),
            Boolean(options.ipv6Only),
            recvBufferSize,
            sendBufferSize,
        );

        this.type = type;
        this.__handleId = handle;
        this.__handleView = new UdpHandle(handle, type);
        this._bound = false;
        this._binding = false;
        this.__bindState = 0;
        this._bindPromise = null;
        this._closed = false;
        this._connected = false;
        this._connecting = false;
        this._receiving = false;
        this._refed = true;
        this._address = null;
        this._remote = null;
        this._closeEmitted = false;
        this.__reuseAddr = options.reuseAddr;

        if (typeof callback === "function") this.on("message", callback);
    }

    _defaultAddress() {
        return loopbackAddress(this.type);
    }

    _wildcardAddress() {
        return wildcardAddress(this.type);
    }

    _ensureBound() {
        if (this._bound) return Promise.resolve();
        if (this._closed) return Promise.reject(notRunning());
        if (this._bindPromise !== null) return this._bindPromise;
        return internalBindInternal.call(this, internalWildcardAddress.call(this), 0, undefined, false);
    }

    _bindInternal(address, port, callback, emitError) {
        const id = this.__handleId;
        if (id === null || this._closed) {
            return Promise.reject(notRunning());
        }
        this._binding = true;
        this.__bindState = 1;
        let settle;
        const promise = new Promise(function (resolve, reject) {
            settle = { resolve: resolve, reject: reject };
        });
        this._bindPromise = promise;
        // A failed bind is delivered through the stored promise to send/connect
        // waiters or to the explicit 'error' event; keep an attached rejection
        // handler so an explicit bind() never creates an unhandled rejection.
        promise.catch(function () {});

        const done = (info) => {
            if (this.__handleId !== id) {
                this._binding = false;
                this._bindPromise = null;
                settle.reject(notRunning());
                return;
            }
            this._binding = false;
            this._bindPromise = null;
            if (this._closed) {
                settle.reject(notRunning());
                return;
            }
            this._bound = true;
            this.__bindState = 2;
            this._address = {
                address: info.address,
                family: info.family,
                port: info.port,
            };
            this.emit("listening");
            if (typeof callback === "function") callback();
            internalStartReceiving.call(this);
            settle.resolve();
        };
        const failed = (error) => {
            const stale = this.__handleId !== id;
            this._binding = false;
            this._bindPromise = null;
            if (this._closed || stale) {
                settle.reject(notRunning());
                return;
            }
            this.__bindState = 0;
            if (emitError) this.emit("error", error);
            settle.reject(error);
        };

        try {
            nativeCall(native._bind, [id, address, port], done, failed);
        } catch (error) {
            failed(error);
        }
        return promise;
    }

    _startReceiving() {
        if (this._receiving || this._closed || !this._bound) return;
        this._receiving = true;
        queueMicrotask(() => {
            internalRunReceiveLoop.call(this);
        });
    }

    async _runReceiveLoop() {
        while (!this._closed && this._bound && this._receiving && this.__handleId !== null) {
            const id = this.__handleId;
            let message;
            try {
                message = await nativePromise(native._recv, [id, RECV_BUFFER_SIZE]);
            } catch (error) {
                if (this._closed || this.__handleId !== id || !this._receiving) break;
                if (error && error.code === "ERR_SOCKET_DGRAM_NOT_RUNNING") break;
                this.emit("error", error);
                continue;
            }
            if (this._closed || this.__handleId !== id || !this._receiving) break;
            const data = BufferCtor.from(message.data);
            const rinfo = {
                address: message.address,
                family: message.family,
                port: message.port,
                size: message.size,
            };
            this.emit("message", data, rinfo);
        }
        this._receiving = false;
    }

    bind() {
        const parsed = parseBindArgs(arguments);
        if (this._closed) throw notRunning();
        if (this._bound || this._binding) {
            throw dgramError("ERR_SOCKET_ALREADY_BOUND", "Socket is already bound");
        }
        const port = normalizeBindPort(parsed.port);
        let address = parsed.address;
        if (address === undefined || address === null || address === "") {
            address = internalWildcardAddress.call(this);
        } else {
            address = String(address);
        }
        internalBindInternal.call(this, address, port, parsed.callback, true);
        return this;
    }

    bindSync(options = {}) {
        if (this._closed) throw notRunning();
        if (options === null || typeof options !== "object") {
            throw invalidArgType("options", "object", options);
        }
        if (this._bound || this._binding) throw alreadyBound();

        const port = options.port === undefined || options.port === null
            ? 0
            : normalizeBindPort(options.port);
        let address = options.address;
        if (address === undefined || address === null || address === "") {
            address = internalWildcardAddress.call(this);
        } else {
            if (typeof address !== "string") {
                throw invalidArgType("options.address", "string", address);
            }
            if (!isIP(address)) {
                throw invalidArgValue(
                    "options.address",
                    address,
                    "must be a numeric IP address; bindSync does not perform DNS resolution",
                );
            }
        }

        this._binding = true;
        this.__bindState = 1;
        let info;
        try {
            info = syncNative(native._bindSync, [this.__handleId, address, port]);
        } catch (error) {
            this._binding = false;
            this.__bindState = 0;
            throw error;
        }
        this._binding = false;
        this._bound = true;
        this.__bindState = 2;
        this._address = {
            address: info.address,
            family: info.family,
            port: info.port,
        };
        internalStartReceiving.call(this);
        const self = this;
        process.nextTick(function emitListening() {
            if (!self._closed) self.emit("listening");
        });
        return this.address();
    }

    address() {
        if (this._closed) throw notRunning();
        if (!this._bound || this._address === null) {
            throw dgramError("EBADF", "Bad file descriptor");
        }
        return {
            address: this._address.address,
            family: this._address.family,
            port: this._address.port,
        };
    }

    remoteAddress() {
        if (this._closed) throw notRunning();
        if (!this._connected || this._remote === null) throw notConnected();
        return {
            address: this._remote.address,
            family: this._remote.family,
            port: this._remote.port,
        };
    }

    send() {
        const parsed = parseSendArgs(arguments);
        const message = arguments[0];
        if (this._closed) throw notRunning();

        const payload = toBuffer(message);
        const data = slicePayload(payload, parsed.offset, parsed.length);

        if (parsed.port !== undefined && this._connected) throw alreadyConnected();
        if (parsed.port === undefined && !this._connected) {
            throw badPort(undefined, false);
        }

        let port = null;
        let address = null;
        if (parsed.port !== undefined) {
            port = normalizeSendPort(parsed.port);
            address = parsed.address === undefined || parsed.address === null
                ? internalDefaultAddress.call(this)
                : String(parsed.address);
        }

        const callback = parsed.callback;
        internalSendAsync.call(this, data, address, port).then((count) => {
            if (typeof callback === "function") callback(null, count);
        }, (error) => {
            if (typeof callback === "function") {
                callback(error);
            } else {
                this.emit("error", error);
            }
        });
        return undefined;
    }

    sendto(buffer, offset, length, port, address, callback) {
        if (typeof offset !== "number") throw invalidArgType("offset", "number", offset);
        if (typeof length !== "number") throw invalidArgType("length", "number", length);
        if (typeof port !== "number") throw invalidArgType("port", "number", port);
        if (typeof address !== "string") throw invalidArgType("address", "string", address);
        this.send(buffer, offset, length, port, address, callback);
    }

    async _sendAsync(data, address, port) {
        await internalEnsureBound.call(this);
        const id = this.__handleId;
        if (id === null || this._closed) throw notRunning();
        return await nativePromise(native._send, [
            id,
            data,
            address,
            port === null ? 0 : port,
        ]);
    }

    connect() {
        const parsed = parseConnectArgs(this.type, arguments);
        if (this._closed) throw notRunning();
        if (this._connected || this._connecting) throw alreadyConnected();
        this._connecting = true;
        const callback = parsed.callback;
        internalConnectAsync.call(this, parsed.address, parsed.port).then((remote) => {
            this._connecting = false;
            if (this._closed) return;
            this._connected = true;
            this._remote = {
                address: remote.address,
                family: remote.family,
                port: remote.port,
            };
            if (remote.localAddress !== undefined) {
                this._address = {
                    address: remote.localAddress,
                    family: remote.localFamily,
                    port: remote.localPort,
                };
            }
            this.emit("connect");
            if (typeof callback === "function") callback();
        }, (error) => {
            this._connecting = false;
            if (this._closed) return;
            if (typeof callback === "function") {
                callback(error);
            } else {
                this.emit("error", error);
            }
        });
        return undefined;
    }

    connectSync(port, address) {
        if (this._closed) throw notRunning();
        const remotePort = normalizeSendPort(port);
        if (this._connected || this._connecting) throw alreadyConnected();
        let remoteAddress = address;
        if (remoteAddress === undefined || remoteAddress === null || remoteAddress === "") {
            remoteAddress = internalDefaultAddress.call(this);
        } else {
            if (typeof remoteAddress !== "string") {
                throw invalidArgType("address", "string", remoteAddress);
            }
            if (!isIP(remoteAddress)) {
                throw invalidArgValue(
                    "address",
                    remoteAddress,
                    "must be a numeric IP address; connectSync does not perform DNS resolution",
                );
            }
        }

        if (!this._bound && !this._binding) {
            this.bindSync();
        } else if (!this._bound) {
            throw alreadyBound();
        }

        this._connecting = true;
        let remote;
        try {
            remote = syncNative(native._connectSync, [
                this.__handleId,
                remoteAddress,
                remotePort,
            ]);
        } catch (error) {
            this._connecting = false;
            throw error;
        }
        this._connecting = false;
        this._connected = true;
        this._remote = {
            address: remote.address,
            family: remote.family,
            port: remote.port,
        };
        if (remote.localAddress !== undefined) {
            this._address = {
                address: remote.localAddress,
                family: remote.localFamily,
                port: remote.localPort,
            };
        }
        const self = this;
        process.nextTick(function emitConnect() {
            if (!self._closed) self.emit("connect");
        });
        return undefined;
    }

    async _connectAsync(address, port) {
        await internalEnsureBound.call(this);
        const id = this.__handleId;
        if (id === null || this._closed) throw notRunning();
        return await nativePromise(native._connect, [id, address, port]);
    }

    disconnect() {
        if (this._closed) throw notRunning();
        if (!this._connected) throw notConnected();
        if (this.__handleId !== null) syncNative(native._disconnect, [this.__handleId]);
        this._connected = false;
        this._remote = null;
        return undefined;
    }

    close(callback) {
        if (this._closed) throw notRunning();
        if (callback !== undefined && typeof callback !== "function") {
            throw new TypeError("The 'callback' argument must be a function");
        }
        this._closed = true;
        this._bound = false;
        this._receiving = false;
        this._connected = false;
        this._remote = null;
        const id = this.__handleId;
        this.__handleId = null;
        this.__handleView = null;
        if (id !== null) {
            try {
                native._close(id);
            } catch (_) {
                // The native handle is already gone.
            }
        }
        if (typeof callback === "function") this.once("close", callback);
        if (!this._closeEmitted) {
            this._closeEmitted = true;
            queueMicrotask(() => {
                this.emit("close");
            });
        }
        return this;
    }

    ref() {
        this._refed = true;
        if (this.__handleId !== null) native._setRef(this.__handleId, true);
        return this;
    }

    unref() {
        this._refed = false;
        if (this.__handleId !== null) native._setRef(this.__handleId, false);
        return this;
    }

    _requireBoundOption(syscall) {
        if (this._closed) throw notRunning();
        if (!this._bound) throw dgramError("EBADF", syscall + " EBADF");
    }

    _healthCheck() {
        healthCheck(this);
    }

    _stopReceiving() {
        stopReceiving(this);
    }

    setBroadcast(flag) {
        internalRequireBoundOption.call(this, "setBroadcast");
        syncNative(native._setBroadcast, [this.__handleId, Boolean(flag)]);
        return undefined;
    }

    setTTL(ttl) {
        internalRequireBoundOption.call(this, "setTTL");
        return syncNative(native._setTTL, [this.__handleId, Number(ttl)]);
    }

    setMulticastTTL(ttl) {
        internalRequireBoundOption.call(this, "setMulticastTTL");
        return syncNative(native._setMulticastTTL, [this.__handleId, Number(ttl)]);
    }

    setMulticastLoopback(flag) {
        internalRequireBoundOption.call(this, "setMulticastLoopback");
        return syncNative(native._setMulticastLoopback, [this.__handleId, Boolean(flag)]);
    }

    addMembership(group, interfaceAddress) {
        internalRequireBoundOption.call(this, "addMembership");
        if (typeof group !== "string") {
            throw dgramError("EINVAL", "addMembership EINVAL");
        }
        syncNative(native._addMembership, [
            this.__handleId,
            group,
            interfaceAddress === undefined || interfaceAddress === null
                ? null
                : String(interfaceAddress),
        ]);
        return undefined;
    }

    dropMembership(group, interfaceAddress) {
        internalRequireBoundOption.call(this, "dropMembership");
        if (typeof group !== "string") {
            throw dgramError("EINVAL", "dropMembership EINVAL");
        }
        syncNative(native._dropMembership, [
            this.__handleId,
            group,
            interfaceAddress === undefined || interfaceAddress === null
                ? null
                : String(interfaceAddress),
        ]);
        return undefined;
    }

    setMulticastInterface(interfaceAddress) {
        healthCheck(this);
        if (typeof interfaceAddress !== "string") {
            throw invalidArgType("interfaceAddress", "string", interfaceAddress);
        }
        internalRequireBoundOption.call(this, "setMulticastInterface");
        syncNative(native._setMulticastInterface, [this.__handleId, interfaceAddress]);
        return undefined;
    }

    addSourceSpecificMembership(sourceAddress, groupAddress, interfaceAddress) {
        healthCheck(this);
        if (typeof sourceAddress !== "string") {
            throw invalidArgType("sourceAddress", "string", sourceAddress);
        }
        if (typeof groupAddress !== "string") {
            throw invalidArgType("groupAddress", "string", groupAddress);
        }
        if (
            interfaceAddress !== undefined && interfaceAddress !== null &&
            typeof interfaceAddress !== "string"
        ) {
            throw invalidArgType("interfaceAddress", "string", interfaceAddress);
        }
        const local = syncNative(native._addSourceSpecificMembership, [
            this.__handleId,
            sourceAddress,
            groupAddress,
            interfaceAddress === undefined || interfaceAddress === null
                ? null
                : interfaceAddress,
        ]);
        adoptLazyLocalAddress(this, local);
        return undefined;
    }

    dropSourceSpecificMembership(sourceAddress, groupAddress, interfaceAddress) {
        healthCheck(this);
        if (typeof sourceAddress !== "string") {
            throw invalidArgType("sourceAddress", "string", sourceAddress);
        }
        if (typeof groupAddress !== "string") {
            throw invalidArgType("groupAddress", "string", groupAddress);
        }
        if (
            interfaceAddress !== undefined && interfaceAddress !== null &&
            typeof interfaceAddress !== "string"
        ) {
            throw invalidArgType("interfaceAddress", "string", interfaceAddress);
        }
        const local = syncNative(native._dropSourceSpecificMembership, [
            this.__handleId,
            sourceAddress,
            groupAddress,
            interfaceAddress === undefined || interfaceAddress === null
                ? null
                : interfaceAddress,
        ]);
        adoptLazyLocalAddress(this, local);
        return undefined;
    }

    getSendQueueSize() {
        if (this.__handleId === null) {
            throw new TypeError("Cannot read properties of null (reading 'getSendQueueSize')");
        }
        return 0;
    }

    getSendQueueCount() {
        if (this.__handleId === null) {
            throw new TypeError("Cannot read properties of null (reading 'getSendQueueCount')");
        }
        return 0;
    }

    _requireBufferBound() {
        if (this._closed) throw notRunning();
        if (!this._bound) {
            throw dgramError(
                "ERR_SOCKET_BUFFER_SIZE",
                "Could not get or set buffer size: EBADF (bad file descriptor)",
            );
        }
    }

    getRecvBufferSize() {
        internalRequireBufferBound.call(this);
        return syncNative(native._getRecvBufferSize, [this.__handleId]);
    }

    setRecvBufferSize(size) {
        internalRequireBufferBound.call(this);
        if (!Number.isInteger(size) || size <= 0 || size > 0x7fffffff) throw badBufferSize();
        syncNative(native._setRecvBufferSize, [this.__handleId, size]);
        return undefined;
    }

    getSendBufferSize() {
        internalRequireBufferBound.call(this);
        return syncNative(native._getSendBufferSize, [this.__handleId]);
    }

    setSendBufferSize(size) {
        internalRequireBufferBound.call(this);
        if (!Number.isInteger(size) || size <= 0 || size > 0x7fffffff) throw badBufferSize();
        syncNative(native._setSendBufferSize, [this.__handleId, size]);
        return undefined;
    }
}

// Node implements its internal helpers as module functions, so only the
// public and deprecated surface is owned by Socket.prototype. Keep the same
// shape here and call the detached helpers explicitly.
const internalDefaultAddress = Socket.prototype._defaultAddress;
const internalWildcardAddress = Socket.prototype._wildcardAddress;
const internalEnsureBound = Socket.prototype._ensureBound;
const internalBindInternal = Socket.prototype._bindInternal;
const internalStartReceiving = Socket.prototype._startReceiving;
const internalRunReceiveLoop = Socket.prototype._runReceiveLoop;
const internalSendAsync = Socket.prototype._sendAsync;
const internalConnectAsync = Socket.prototype._connectAsync;
const internalRequireBoundOption = Socket.prototype._requireBoundOption;
const internalRequireBufferBound = Socket.prototype._requireBufferBound;
delete Socket.prototype._defaultAddress;
delete Socket.prototype._wildcardAddress;
delete Socket.prototype._ensureBound;
delete Socket.prototype._bindInternal;
delete Socket.prototype._startReceiving;
delete Socket.prototype._runReceiveLoop;
delete Socket.prototype._sendAsync;
delete Socket.prototype._connectAsync;
delete Socket.prototype._requireBoundOption;
delete Socket.prototype._requireBufferBound;

// Rebuild the prototype in Node's property order. Node assigns these methods
// directly, so they are enumerable own properties of Socket.prototype.
const socketMethodNames = [
    "bind",
    "bindSync",
    "connect",
    "connectSync",
    "disconnect",
    "sendto",
    "send",
    "close",
    "address",
    "remoteAddress",
    "setBroadcast",
    "setTTL",
    "setMulticastTTL",
    "setMulticastLoopback",
    "setMulticastInterface",
    "addMembership",
    "dropMembership",
    "addSourceSpecificMembership",
    "dropSourceSpecificMembership",
    "ref",
    "unref",
    "setRecvBufferSize",
    "setSendBufferSize",
    "getRecvBufferSize",
    "getSendBufferSize",
    "getSendQueueSize",
    "getSendQueueCount",
];
const legacyMethodNames = ["_healthCheck", "_stopReceiving"];
const socketMethods = {};
for (const name of socketMethodNames.concat(legacyMethodNames)) {
    socketMethods[name] = Socket.prototype[name];
    delete Socket.prototype[name];
}
for (const name of socketMethodNames) {
    Object.defineProperty(Socket.prototype, name, {
        value: socketMethods[name],
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

// Deprecated private APIs. Node exposes them as non-configurable accessors.
Object.defineProperty(Socket.prototype, "_handle", {
    enumerable: false,
    configurable: false,
    get() {
        return this.__handleView;
    },
    set(value) {
        if (value === null || value === undefined) {
            this.__handleId = null;
            this.__handleView = null;
            return;
        }
        if (value instanceof UdpHandle) {
            this.__handleId = value._id;
            this.__handleView = value;
            return;
        }
        const id = typeof value === "number" ? value : value._id;
        this.__handleId = id;
        this.__handleView = typeof value === "number"
            ? new UdpHandle(id, this.type)
            : value;
    },
});

Object.defineProperty(Socket.prototype, "_receiving", {
    enumerable: false,
    configurable: false,
    get() {
        return this.__receiving;
    },
    set(value) {
        this.__receiving = value;
    },
});

Object.defineProperty(Socket.prototype, "_bindState", {
    enumerable: false,
    configurable: false,
    get() {
        return this.__bindState;
    },
    set(value) {
        const state = Number(value);
        this.__bindState = state;
        this._binding = state === 1;
        this._bound = state === 2;
    },
});

Object.defineProperty(Socket.prototype, "_queue", {
    enumerable: false,
    configurable: false,
    get() {
        return this.__queue;
    },
    set(value) {
        this.__queue = value;
    },
});

Object.defineProperty(Socket.prototype, "_reuseAddr", {
    enumerable: false,
    configurable: false,
    get() {
        return this.__reuseAddr;
    },
    set(value) {
        this.__reuseAddr = value;
    },
});

for (const name of legacyMethodNames) {
    Object.defineProperty(Socket.prototype, name, {
        value: socketMethods[name],
        writable: true,
        enumerable: true,
        configurable: true,
    });
}

// The deprecated `dgram._createSocketHandle()` returns a raw UDP handle in
// Node. nanojs has no transferable libuv handle, so this wrapper owns the
// native socket lifetime and exposes the close/ref surface a caller can use
// without pretending that cross-process handle passing exists.
class UdpHandle {
    constructor(id, type) {
        this._id = id;
        this._type = type;
        this._refed = true;
    }

    close() {
        if (this._id === null) return;
        const id = this._id;
        this._id = null;
        try {
            native._close(id);
        } catch (_) {
            // The native handle already settled or was closed.
        }
    }

    ref() {
        this._refed = true;
        if (this._id !== null) native._setRef(this._id, true);
        return this;
    }

    unref() {
        this._refed = false;
        if (this._id !== null) native._setRef(this._id, false);
        return this;
    }

    getSendQueueSize() {
        return 0;
    }

    getSendQueueCount() {
        return 0;
    }
}

function _createSocketHandle(address, port, addressType, fd, flags) {
    if (addressType !== "udp4" && addressType !== "udp6") throw badType();
    if (fd !== undefined && fd !== null && !(typeof fd === "number" && fd === -1)) {
        throw unsupported(
            "Opening a dgram handle from an existing file descriptor is not implemented",
            "ERR_NANOJS_UNSUPPORTED",
        );
    }

    const handleFlags = Number(flags) || 0;
    const id = native._create(
        addressType,
        Boolean(handleFlags & 4),
        Boolean(handleFlags & 1),
        0,
        0,
    );
    const wantsBind = Boolean(port) || (address !== undefined && address !== null && address !== "");
    if (!wantsBind) return new UdpHandle(id, addressType);

    try {
        const bindAddress = address === undefined || address === null || address === ""
            ? wildcardAddress(addressType)
            : String(address);
        syncNative(native._bindSync, [id, bindAddress, Number(port) || 0]);
        return new UdpHandle(id, addressType);
    } catch (error) {
        native._close(id);
        if (error && typeof error.errno === "number") return -Math.abs(error.errno);
        return -22;
    }
}

const deprecatedCreateSocketHandle = deprecate(
    _createSocketHandle,
    "dgram._createSocketHandle() is deprecated",
    "DEP0112",
);
Object.defineProperty(deprecatedCreateSocketHandle, "length", {
    value: _createSocketHandle.length,
    configurable: true,
});

function createSocket(options, callback) {
    if (options === undefined) options = { type: "udp4" };
    else if (typeof options === "string") options = { type: options };
    else if (options === null || typeof options !== "object") throw badType();
    return new Socket(options, callback);
}

const dgram = {
    _createSocketHandle: deprecatedCreateSocketHandle,
    createSocket: createSocket,
    Socket: Socket,
};

globalThis.__njs_register_builtin("node:dgram", dgram);
})();
