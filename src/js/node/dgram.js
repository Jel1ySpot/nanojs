import { subscribed } from "./diagnostics.js";
import { getBuiltin } from "../registry.js";
import runtime from "njs:native/runtime";
import {
    validateAbortSignal,
    validateFunction,
    validateNumber,
    validatePort,
    validateString,
    validateUint32,
} from "./validators.js";
import { clusterIO } from "./ipc.js";
import { callableConstructor } from "./compat_helpers.js";
import { codedError as dgramError, invalidArgType } from "./errors.js";
import native from "njs:native/dgram";
import util from "./util.js";
import netModule from "./net/index.js";
import { socketOperations } from "./net/operations.js";
import EventEmitter from "./events.js";
import { Buffer as BufferCtor } from "./buffer.js";

// Loaded after node:events and the Buffer compatibility layer. The native
// async-io bridge owns the UDP socket; this file owns Node's argument
// normalization, implicit bind, EventEmitter surface, and the receive loop.

const deprecate = util.deprecate;

if (typeof EventEmitter !== "function") {
    throw new Error("nanojs:node:dgram requires node:events.EventEmitter");
}
if (typeof BufferCtor !== "function") {
    throw new Error("nanojs:node:dgram requires the node:buffer Buffer");
}

const RECV_BUFFER_SIZE = 64 * 1024;
const VALID_TYPES = new Set(["udp4", "udp6"]);

const { isIP } = netModule;
const { nodeError, nativeCall, nativePromise } = socketOperations();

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
    const error = new TypeError("Bad socket type specified. Valid types are: udp4, udp6");
    error.code = "ERR_SOCKET_BAD_TYPE";
    return error;
}

function socketError(syscall, code, errno) {
    return Object.assign(new Error(syscall + " " + code), { syscall, code, errno });
}
function lookup(socket, host) {
    const family = socket.type === "udp4" ? 4 : 6;
    if (!socket._lookup && isIP(host) === family) return Promise.resolve(host);
    const resolve = socket._lookup ?? getBuiltin("node:dns").lookup;
    return new Promise((accept, reject) =>
        resolve(host, family, (err, ip) => (err ? reject(err) : accept(ip)))
    );
}
function checkDestination(socket, address) {
    if (socket._sendBlockList?.check(address, socket.type === "udp4" ? "ipv4" : "ipv6"))
        throw dgramError("ERR_IP_BLOCKED", "IP(" + address + ") is blocked by net.BlockList");
}
function badBufferSize() {
    return dgramError("ERR_SOCKET_BAD_BUFFER_SIZE", "Buffer size must be a positive integer");
}

function invalidPropertyValue(name, value, reason) {
    const error = new TypeError(
        "The property '" + name + "' " + reason + ". Received '" + String(value) + "'"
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
    if (typeof value !== "string" || !VALID_TYPES.has(value)) throw badType();
    return value;
}

function normalizeSendPort(value) {
    return validatePort(value, "Port", false);
}
function normalizeBufferSize(value, optionName) {
    if (value === undefined) return 0;
    validateUint32(value, "options." + optionName);
    return value;
}
function wildcardAddress(type) {
    return type === "udp6" ? "::" : "0.0.0.0";
}

function loopbackAddress(type) {
    return type === "udp6" ? "::1" : "127.0.0.1";
}

function toBuffer(message) {
    if (typeof message === "string") return BufferCtor.from(message, "utf8");
    if (BufferCtor.isBuffer(message)) return message;
    if (ArrayBuffer.isView(message)) {
        return BufferCtor.from(message.buffer, message.byteOffset, message.byteLength);
    }
    throw invalidArgType("buffer", ["string", "Buffer", "TypedArray", "DataView"], message);
}

function slicePayload(payload, offset, length) {
    const size = payload.length;
    const start = offset === undefined ? 0 : offset;
    const count = length === undefined ? size - start : length;
    if (!Number.isInteger(start) || start < 0 || start > size) {
        throw dgramError(
            "ERR_BUFFER_OUT_OF_BOUNDS",
            '"offset" is outside of buffer bounds',
            RangeError
        );
    }
    if (!Number.isInteger(count) || count < 0 || start + count > size) {
        throw dgramError(
            "ERR_BUFFER_OUT_OF_BOUNDS",
            '"length" is outside of buffer bounds',
            RangeError
        );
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
                "Binding a dgram socket to an existing file descriptor is not implemented"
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
    if (values[0] !== null && typeof values[0] === "object") {
        port = values[0].port;
        address = values[0].address;
    } else {
        port = values[0];
        if (values.length > 1) address = values[1];
    }

    if (address === undefined || address === null || address === "") {
        address = loopbackAddress(type);
    }
    return {
        port: normalizeSendPort(port),
        address: String(address),
        callback: callback,
    };
}

function parseSendArgs(args, connected) {
    let end = args.length;
    const callback = end > 1 && typeof args[end - 1] === "function" ? args[--end] : undefined;
    const sliced = connected ? end >= 3 && typeof args[2] !== "string" : end >= 4;
    const message = args[0];
    let data;
    if (!sliced && Array.isArray(message)) {
        const parts = [];
        for (const item of message) {
            if (typeof item !== "string" && !ArrayBuffer.isView(item))
                throw invalidArgType(
                    "buffer list arguments",
                    ["string", "Buffer", "TypedArray", "DataView"],
                    message
                );
            parts.push(toBuffer(item));
        }
        data = BufferCtor.concat(parts);
    } else data = sliced ? slicePayload(toBuffer(message), args[1], args[2]) : toBuffer(message);
    const index = sliced ? 3 : 1;
    if (connected) {
        if (end > index) throw alreadyConnected();
        return { data, callback, port: 0, address: null };
    }
    const port = normalizeSendPort(args[index]);
    const address = end > index + 1 ? args[index + 1] : undefined;
    if (address != null) validateString(address, "address");
    return { data, callback, port, address };
}
const clusterOptions = new WeakMap();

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
        const { lookup, signal, sendBlockList, receiveBlockList } = options;
        if (lookup !== undefined) validateFunction(lookup, "lookup");
        validateAbortSignal(signal, "options.signal");
        for (const key of ["sendBlockList", "receiveBlockList"])
            if (options[key] !== undefined && !(options[key] instanceof netModule.BlockList))
                throw invalidArgType("options." + key, "net.BlockList", options[key]);
        this._lookup = lookup;
        this._sendBlockList = sendBlockList;
        this._receiveBlockList = receiveBlockList;
        this._queuedBytes = 0;
        this._queuedCount = 0;
        if (callback !== undefined && typeof callback !== "function") {
            throw new TypeError("The 'callback' argument must be a function");
        }

        const recvBufferSize = normalizeBufferSize(options.recvBufferSize, "recvBufferSize");
        const sendBufferSize = normalizeBufferSize(options.sendBufferSize, "sendBufferSize");
        const bindOptions = [
            type,
            Boolean(options.reuseAddr),
            Boolean(options.reusePort),
            Boolean(options.ipv6Only),
            recvBufferSize,
            sendBufferSize,
        ];
        const handle = native._create(...bindOptions);
        if (clusterIO.listen && !options.reusePort) clusterOptions.set(this, bindOptions);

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
        subscribed("udp.socket")?.publish({ socket: this });

        if (typeof callback === "function") this.on("message", callback);
        if (signal) {
            const abort = () => {
                if (!this._closed) this.close();
            };
            if (signal.aborted) process.nextTick(abort);
            else {
                signal.addEventListener("abort", abort, { once: true });
                this.once("close", () => signal.removeEventListener("abort", abort));
            }
        }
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
        return internalBindInternal.call(
            this,
            internalWildcardAddress.call(this),
            0,
            undefined,
            false
        );
    }

    _bindInternal(address, port, callback, emitError, options) {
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
            if (typeof callback === "function") callback.call(this);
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

        lookup(this, address).then((ip) => {
            if (this._closed || id !== this.__handleId) {
                settle.reject(notRunning());
                return;
            }
            const udp = clusterOptions.get(this);
            let request;
            try {
                request = udp && emitError ? clusterIO.listen(this, ip, port, options, udp) : 0;
            } catch (error) {
                return failed(error);
            }
            if (this._closed) {
                settle.reject(notRunning());
                return;
            }
            nativeCall(native._bind, [id, ip, port, request], done, failed);
        }, failed);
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
            if (this._receiveBlockList?.check(message.address, message.family.toLowerCase()))
                continue;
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
        const port = validatePort(parsed.port);
        let address = parsed.address;
        if (address === undefined || address === null || address === "") {
            address = internalWildcardAddress.call(this);
        } else {
            address = String(address);
        }
        internalBindInternal.call(this, address, port, parsed.callback, true, arguments[0]);
        return this;
    }

    bindSync(options = {}) {
        if (this._closed) throw notRunning();
        if (options === null || typeof options !== "object") {
            throw invalidArgType("options", "object", options);
        }
        if (this._bound || this._binding) throw alreadyBound();

        const port =
            options.port === undefined || options.port === null ? 0 : validatePort(options.port);
        let address = options.address;
        if (address === undefined || address === null || address === "") {
            address = internalWildcardAddress.call(this);
        } else {
            if (typeof address !== "string") {
                throw invalidArgType("options.address", "string", address);
            }
            if (!isIP(address)) {
                throw invalidPropertyValue(
                    "options.address",
                    address,
                    "must be a numeric IP address; bindSync does not perform DNS resolution"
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
            throw socketError("getsockname", "EBADF", -9);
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
        const { data, callback, port, address } = parseSendArgs(arguments, this._connected);
        healthCheck(this);
        const target = this._connected ? null : address || internalDefaultAddress.call(this);
        internalSendAsync.call(this, data, target, port).then(
            (count) => {
                if (count !== undefined && callback) process.nextTick(callback, null, count);
            },
            (error) => {
                if (callback) callback(error);
                else this.emit("error", error);
            }
        );
    }

    sendto(buffer, offset, length, port, address, callback) {
        if (typeof offset !== "number") throw invalidArgType("offset", "number", offset);
        if (typeof length !== "number") throw invalidArgType("length", "number", length);
        if (typeof port !== "number") throw invalidArgType("port", "number", port);
        if (typeof address !== "string") throw invalidArgType("address", "string", address);
        this.send(buffer, offset, length, port, address, callback);
    }

    async _sendAsync(data, address, port) {
        if (!this._bound) {
            try {
                await internalEnsureBound.call(this);
            } catch (error) {
                if (this._closed && error.code === "ERR_SOCKET_DGRAM_NOT_RUNNING") return;
                throw error;
            }
        }
        if (this._closed) return;
        if (address !== null) {
            address = await lookup(this, address);
            if (this._closed) return;
            checkDestination(this, address);
        } else checkDestination(this, this._remote.address);
        const id = this.__handleId;
        if (!runtime.udpNoTrySend) {
            const count = syncNative(native._trySend, [id, data, address, port]);
            if (count >= 0) return count;
        }
        const { completion, queued } = native._send(id, data, address, port);
        this._queuedBytes += queued;
        this._queuedCount++;
        try {
            return await completion;
        } catch (info) {
            throw nodeError(info);
        } finally {
            this._queuedBytes -= queued;
            this._queuedCount--;
        }
    }

    connect() {
        const parsed = parseConnectArgs(this.type, arguments);
        if (this._closed) throw notRunning();
        if (this._connected || this._connecting) throw alreadyConnected();
        this._connecting = true;
        const callback = parsed.callback;
        internalConnectAsync.call(this, parsed.address, parsed.port).then(
            (remote) => {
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
                if (typeof callback === "function") callback.call(this);
            },
            (error) => {
                this._connecting = false;
                if (this._closed) return;
                if (typeof callback === "function") {
                    callback(error);
                } else {
                    this.emit("error", error);
                }
            }
        );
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
                throw invalidPropertyValue(
                    "address",
                    remoteAddress,
                    "must be a numeric IP address; connectSync does not perform DNS resolution"
                );
            }
        }

        checkDestination(this, remoteAddress);
        if (!this._bound && !this._binding) {
            this.bindSync();
        } else if (!this._bound) {
            throw alreadyBound();
        }

        this._connecting = true;
        let remote;
        try {
            remote = syncNative(native._connectSync, [this.__handleId, remoteAddress, remotePort]);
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
        address = await lookup(this, address);
        if (this._closed) throw notRunning();
        checkDestination(this, address);
        return nativePromise(native._connect, [id, address, port]);
    }

    disconnect() {
        if (this._closed) throw notRunning();
        if (!this._connected) throw notConnected();
        if (this.__handleId !== null) syncNative(native._disconnect, [this.__handleId]);
        this._connected = false;
        this._remote = null;
        return undefined;
    }

    async [Symbol.asyncDispose]() {
        if (!this._closed) await new Promise((resolve) => this.close(resolve));
    }
    close(callback) {
        healthCheck(this);
        this._closed = true;
        this._bound = false;
        this._receiving = false;
        this._connected = false;
        this._remote = null;
        const id = this.__handleId;
        this.__handleId = null;
        this.__handleView = null;
        if (id !== null) {
            native._close(id);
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
        if (!this._bound) throw socketError(syscall, "EBADF", -9);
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
        validateNumber(ttl, "ttl");
        const value = ttl | 0;
        if (value < 1 || value > 255) throw socketError("setTTL", "EINVAL", -22);
        internalRequireBoundOption.call(this, "setTTL");
        syncNative(native._setTTL, [this.__handleId, value]);
        return ttl;
    }

    setMulticastTTL(ttl) {
        validateNumber(ttl, "ttl");
        const value = ttl | 0;
        if (value < 0 || value > 255) throw socketError("setMulticastTTL", "EINVAL", -22);
        internalRequireBoundOption.call(this, "setMulticastTTL");
        syncNative(native._setMulticastTTL, [this.__handleId, value]);
        return ttl;
    }

    setMulticastLoopback(flag) {
        internalRequireBoundOption.call(this, "setMulticastLoopback");
        syncNative(native._setMulticastLoopback, [this.__handleId, Boolean(flag)]);
        return flag;
    }

    addMembership(group, interfaceAddress) {
        healthCheck(this);
        if (!group)
            throw dgramError(
                "ERR_MISSING_ARGS",
                'The "multicastAddress" argument must be specified',
                TypeError
            );
        if (!isIP(group)) throw socketError("addMembership", "EINVAL", -22);
        if (!this._bound) this.bindSync();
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
        healthCheck(this);
        if (!group)
            throw dgramError(
                "ERR_MISSING_ARGS",
                'The "multicastAddress" argument must be specified',
                TypeError
            );
        if (!isIP(group)) throw socketError("dropMembership", "EINVAL", -22);
        if (!this._bound) this.bindSync();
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
            interfaceAddress !== undefined &&
            interfaceAddress !== null &&
            typeof interfaceAddress !== "string"
        ) {
            throw invalidArgType("interfaceAddress", "string", interfaceAddress);
        }
        const local = syncNative(native._addSourceSpecificMembership, [
            this.__handleId,
            sourceAddress,
            groupAddress,
            interfaceAddress === undefined || interfaceAddress === null ? null : interfaceAddress,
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
            interfaceAddress !== undefined &&
            interfaceAddress !== null &&
            typeof interfaceAddress !== "string"
        ) {
            throw invalidArgType("interfaceAddress", "string", interfaceAddress);
        }
        const local = syncNative(native._dropSourceSpecificMembership, [
            this.__handleId,
            sourceAddress,
            groupAddress,
            interfaceAddress === undefined || interfaceAddress === null ? null : interfaceAddress,
        ]);
        adoptLazyLocalAddress(this, local);
        return undefined;
    }

    getSendQueueSize() {
        if (this.__handleId === null) {
            throw new TypeError("Cannot read properties of null (reading 'getSendQueueSize')");
        }
        return this._queuedBytes;
    }

    getSendQueueCount() {
        if (this.__handleId === null) {
            throw new TypeError("Cannot read properties of null (reading 'getSendQueueCount')");
        }
        return this._queuedCount;
    }

    _requireBufferBound() {
        if (this._closed) throw notRunning();
        if (!this._bound) {
            throw dgramError(
                "ERR_SOCKET_BUFFER_SIZE",
                "Could not get or set buffer size: EBADF (bad file descriptor)"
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
export function receiveDatagram(type, peerId) {
    const socket = new Socket(type);
    socket._address = native._receive(socket.__handleId, peerId);
    socket._bound = true;
    socket.__bindState = 2;
    internalStartReceiving.call(socket);
    return socket;
}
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
        this.__handleView = typeof value === "number" ? new UdpHandle(id, this.type) : value;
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
            "ERR_NANOJS_UNSUPPORTED"
        );
    }

    const handleFlags = Number(flags) || 0;
    const id = native._create(
        addressType,
        Boolean(handleFlags & 4),
        Boolean(handleFlags & 64),
        Boolean(handleFlags & 1),
        0,
        0
    );
    const wantsBind =
        Boolean(port) || (address !== undefined && address !== null && address !== "");
    if (!wantsBind) return new UdpHandle(id, addressType);

    try {
        const bindAddress =
            address === undefined || address === null || address === ""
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
    "DEP0112"
);
Object.defineProperty(deprecatedCreateSocketHandle, "length", {
    value: _createSocketHandle.length,
    configurable: true,
});

function createSocket(options, callback) {
    return new Socket(options, callback);
}

const dgram = {
    _createSocketHandle: deprecatedCreateSocketHandle,
    createSocket: createSocket,
    Socket: callableConstructor(Socket),
};

export default dgram;
