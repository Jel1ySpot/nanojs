import { subscribed } from "../diagnostics.js";
import native from "njs:native/net";
import { networkTransfers } from "../../clone_state.js";
import { BoundSocket, consume } from "./bound.js";
import { Buffer as BufferCtor } from "../buffer.js";
import { Duplex } from "../stream/index.js";
import { abortError, codedError, invalidArgType, invalidArgValue } from "../errors.js";
import {
    validateAbortSignal,
    validateFunction,
    validateInt32,
    validateNumber,
} from "../validators.js";
import { SocketHandle, invalidArgument, nativeCall } from "./operations.js";
import { normalizeConnectArgs, connectTCP } from "./address.js";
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

export class Socket extends Duplex {
    constructor(options) {
        if (typeof options === "number") options = { fd: options };
        options ??= {};
        if (options.fd !== undefined) validateInt32(options.fd, "fd", 0);
        for (const name of ["objectMode", "readableObjectMode", "writableObjectMode"])
            if (options[name])
                throw invalidArgValue("options." + name, options[name], "is not supported");
        validateAbortSignal(options.signal, "options.signal");
        let self = null;
        super({
            allowHalfOpen: Boolean(options.allowHalfOpen),
            highWaterMark: options.highWaterMark,
            readableHighWaterMark: options.readableHighWaterMark,
            writableHighWaterMark: options.writableHighWaterMark,
            readable: options.readable,
            writable: options.writable,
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
        this._handle =
            typeof options.handle === "number"
                ? new SocketHandle(options.handle, options)
                : (options.handle ?? null);
        this._onread = options.onread;
        networkTransfers.set(this, {
            kind: "socket",
            handle: () =>
                !this._njsUnix &&
                !this.encrypted &&
                !this.connecting &&
                !this.destroyed &&
                !this._njsReadPending &&
                !this.bytesRead &&
                !this.bytesWritten &&
                !this._boundClient
                    ? this._handle?.id
                    : undefined,
            detach: () => {
                this._handle = null;
                this.destroy();
            },
        });
        this.on("end", () => {
            this.readyState = this.writable ? "writeOnly" : "closed";
            if (!this.allowHalfOpen) this._endedByPeer = true;
        });
        if (options.signal) {
            const { signal } = options;
            const abort = () => this.destroy(abortError(signal.reason));
            if (signal.aborted) process.nextTick(abort);
            else {
                signal.addEventListener("abort", abort, { once: true });
                this.once("close", () => signal.removeEventListener("abort", abort));
            }
        }
        this._njsDestroyed = false;
        this._njsEOF = false;
        this._njsReadPending = false;
        this._njsWantRead = false;
        this._njsPendingWrite = null;
        this._njsPendingFinal = null;
        this.connecting = false;
        this.readyState = "open";
        this.bytesRead = 0;
        this._bytesDispatched = 0;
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

        if ((options.fd === 1 || options.fd === 2) && options.readable === false) {
            this._stdio = options.fd === 1 ? process.stdout : process.stderr;
            this.readyState = "open";
        } else if (options.fd !== undefined) {
            this._handle = new SocketHandle(native._openPipe(options.fd));
            this._njsUnix = true;
            this.readyState = "open";
            this.read(0);
        } else if (options.handle instanceof BoundSocket) {
            const bound = options.handle;
            const addr = bound.address();
            this._njsUnix = bound.isPipe;
            this._handle = new SocketHandle(native._createSocket());
            this._boundClient = true;
            native._adoptClient(this._handle.id, consume(bound));
            if (typeof addr === "string") this.localAddress = addr;
            else {
                this.localAddress = addr.address;
                this.localPort = addr.port;
                this.localFamily = addr.family;
            }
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
        const parsed = normalizeConnectArgs(Array.isArray(arguments[0]) ? arguments[0] : arguments);
        const options = parsed.options;
        if (this._boundClient) {
            if ("localAddress" in options || "localPort" in options)
                throw invalidArgValue("options", options, "cannot override a bound socket");
            options.autoSelectFamily = false;
        }
        if ((this._handle !== null && !this._boundClient) || this.connecting) {
            const error = new Error("Socket is already connected");
            error.code = "ERR_SOCKET_IS_CONNECTED";
            throw error;
        }
        if (this._njsIsDestroyed()) {
            this._undestroy();
            this._njsDestroyed = false;
            this._resetting = false;
            this._njsEOF = false;
            this._endedByPeer = false;
            this._njsReadPending = false;
            this._njsUnix = false;
            this._hadError = false;
            this.remoteAddress =
                this.remotePort =
                this.remoteFamily =
                this.localAddress =
                this.localPort =
                this.localFamily =
                    undefined;
            this.bytesRead = 0;
            this._bytesDispatched = 0;
            this._readableState.reading = false;
        }
        this.autoSelectFamilyAttemptedAddresses = undefined;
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
        if (options.ref !== undefined) this._njsRefed = Boolean(options.ref);

        const id = this._boundClient ? this._handle : new SocketHandle(native._createSocket());
        this._boundClient = false;
        this._handle = id;
        this.connecting = true;
        subscribed("net.client.socket")?.publish({ socket: this._tlsOwner ?? this });
        this.readyState = "opening";

        const connected = (info) => {
            if (this._njsIsDestroyed() || this._handle !== id) return;
            this.connecting = false;
            this.readyState = "open";
            id.info = info;
            this._njsAttachAddresses(info);
            this._njsApplyConnectedOptions();
            this._njsFlushConnected();
            this.emit("connect");
            this.emit("ready");
            if (this.isPaused() || this._njsIsDestroyed() || id.closed) return;
            // Observe EOF even when callers only listen for close. read(0)
            // primes the readable side without consuming application bytes.
            this.read(0);
        };
        const failed = (error) => {
            if (this._njsIsDestroyed() || this._handle !== id) return;
            this.connecting = false;
            this.readyState = "closed";
            this.destroy(error);
        };
        if (options.path !== undefined) {
            this._njsUnix = true;
            nativeCall(native._connectPath, [id.id, options.path], connected, failed);
        } else {
            connectTCP(this, id, options).then(connected, failed);
        }
        if (!this._njsRefed) native._setRef(id.id, false);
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
        if (id.closed) return;
        const onread = this._onread;
        const view = typeof onread?.buffer === "function" ? onread.buffer() : onread?.buffer;
        const limit = view?.byteLength ?? (size > 0 ? Math.min(size, 65536) : 65536);
        this._njsReadPending = true;

        nativeCall(
            native._read,
            [id.id, limit],
            (result) => {
                this._njsReadPending = false;
                if (this._njsIsDestroyed() || this._handle !== id) return;
                this._njsTouch();
                if (this._httpIdle) {
                    this.destroy();
                    return;
                }
                if (result.eof) {
                    this._njsEOF = true;
                    this.push(null);
                    if (!this.readableLength) this.read(0);
                    return;
                }
                const data = BufferCtor.from(result.data);
                this.bytesRead += data.length;
                if (view) {
                    view.set(data);
                    if (onread.callback.call(this, data.length, view) === false) this.pause();
                    if (!this.isPaused()) this._njsRead(size);
                } else this.push(data);
            },
            (error) => {
                this._njsReadPending = false;
                if (this._njsIsDestroyed() || this._handle !== id) return;
                this.destroy(error);
            }
        );
    }

    _njsWrite(chunk, encoding, callback) {
        if (this._stdio) {
            this._bytesDispatched += chunk.byteLength;
            this._stdio._write(chunk, encoding, callback);
            return;
        }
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
            const error = new Error("Socket is closed");
            error.code = "ERR_SOCKET_CLOSED";
            callback(error);
            return;
        }

        const id = this._handle;
        if (id.closed) {
            const code = process.platform === "win32" ? "EPIPE" : "EBADF";
            callback(Object.assign(new Error("write " + code), { code, syscall: "write" }));
            return;
        }
        nativeCall(
            native._write,
            [id.id, data, !this._tlsOwner],
            () => {
                if (this._njsIsDestroyed()) {
                    callback();
                    return;
                }
                this._njsTouch();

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
            if (!this._handle.closed) native._shutdown(this._handle.id);
        }
        callback();
    }

    _njsFlushConnected() {
        if (this._njsPendingWrite !== null) {
            const pending = this._njsPendingWrite;
            this._njsPendingWrite = null;
            // Writable already returned from the original _write. A ready
            // send here must not invoke its callback inside connection setup.
            let submitting = true;
            this._njsWrite(pending.data, "buffer", (error) => {
                if (submitting) process.nextTick(pending.callback, error);
                else pending.callback(error);
            });
            submitting = false;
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
        this._hadError ||= !!error;
        this._boundClient = false;
        this.connecting = false;
        const write = this._njsPendingWrite;
        this._njsPendingWrite = null;
        const final = this._njsPendingFinal;
        this._njsPendingFinal = null;
        this._njsWantRead = false;
        const id = this._handle;
        this._handle = null;
        if (write || final) {
            const failure =
                error ??
                codedError(
                    "ERR_SOCKET_CLOSED_BEFORE_CONNECTION",
                    "Socket closed before the connection was established"
                );
            write?.callback(failure);
            final?.(failure);
        }
        if (!id) return callback(error);
        const finish = () => callback(error);
        if (this._resetting && !id.closed) {
            native._reset(id.id);
            native._queueClose(finish);
        } else id.close(finish);
    }

    _njsClearTimeout() {
        if (this._njsTimeout !== null) {
            clearTimeout(this._njsTimeout);
            this._njsTimeout = null;
        }
    }

    _njsArmTimeout() {
        this._njsClearTimeout();
        if (!(this.timeout > 0) || this._njsIsDestroyed()) {
            return;
        }
        this._njsTimeout = setTimeout(() => {
            this._njsTimeout = null;
            if (this._njsIsDestroyed()) return;
            this._onTimeout();
        }, this.timeout).unref();
    }

    _njsTouch() {
        if (this.timeout > 0) this._njsArmTimeout();
    }

    _njsApplyConnectedOptions() {
        if (!this._njsUnix) {
            if (this._njsNoDelay) {
                this._njsNoDelay = false;
                this.setNoDelay(true);
            }
            const keep = this._njsKeepAlive;
            if (keep?.enable) {
                this._njsKeepAlive = null;
                this.setKeepAlive(
                    true,
                    keep.delay,
                    keep.interval === undefined ? undefined : keep.interval * 1000,
                    keep.count
                );
            }
            if (this._njsTos !== undefined) this.setTypeOfService(this._njsTos);
        }
        this._njsArmTimeout();
    }

    setTimeout(msecs, callback) {
        validateNumber(msecs, "msecs", 0, Number.MAX_VALUE);
        if (callback !== undefined) {
            validateFunction(callback, "callback");
            if (msecs === 0) this.removeListener("timeout", callback);
            else this.once("timeout", callback);
        }
        this.timeout = msecs;
        this._njsArmTimeout();
        return this;
    }

    setKeepAlive(enable = false, initialDelay = 0, interval, count) {
        if (enable && typeof enable === "object")
            ({ enable = false, initialDelay = 0, interval, count } = enable);
        enable = Boolean(enable);
        const delay = Math.max(0, Math.trunc(initialDelay / 1000));
        if (interval !== undefined) interval = Math.max(1, Math.trunc(interval / 1000));
        const previous = this._njsKeepAlive;
        if (
            previous?.enable === enable &&
            Math.trunc(previous.delay / 1000) === delay &&
            previous.interval === interval &&
            previous.count === count
        )
            return this;
        this._njsKeepAlive = { enable, delay: delay * 1000, interval, count };
        if (!this.connecting && !this._njsUnix)
            this._handle?.setKeepAlive?.(enable, delay, interval, count);
        return this;
    }
    setNoDelay(value = true) {
        const enable = Boolean(value);
        if (Boolean(this._njsNoDelay) === enable) return this;
        this._njsNoDelay = enable;
        if (!this.connecting && !this._njsUnix) this._handle?.setNoDelay?.(enable);
        return this;
    }
    setEncoding(encoding) {
        if (this.parser)
            throw codedError(
                "ERR_HTTP_SOCKET_ENCODING",
                "Changing the socket encoding is not allowed per RFC7230 Section 3."
            );
        return super.setEncoding(encoding);
    }
    emit(type, ...args) {
        if (type === "error") this._hadError = true;
        if (type === "close" && !args.length) return super.emit(type, !!this._hadError);
        return super.emit(type, ...args);
    }
    write(chunk, encoding, callback) {
        if (this._endedByPeer && this.writableEnded) {
            const error = Object.assign(
                new Error("This socket has been ended by the other party"),
                { code: "EPIPE" }
            );
            if (typeof encoding === "function") callback = encoding;
            if (callback) process.nextTick(callback, error);
            this.destroy(error);
            return false;
        }
        return super.write(chunk, encoding, callback);
    }
    ref() {
        this._njsRefed = true;
        if (this._handle !== null) native._setRef(this._handle.id, true);
        return this;
    }

    unref() {
        this._njsRefed = false;
        if (this._handle !== null) native._setRef(this._handle.id, false);
        return this;
    }

    hasRef() {
        if (this._handle !== null) return native._hasRef(this._handle.id);
        return this._njsRefed;
    }

    address() {
        if (this._njsUnix) return {};
        if (this.localAddress === undefined) return {};
        return {
            address: this.localAddress,
            family: this.localFamily,
            port: this.localPort,
        };
    }
}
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
Object.defineProperty(Socket.prototype, "bytesWritten", {
    configurable: true,
    enumerable: true,
    get() {
        return this._writableState ? this._bytesDispatched + this.writableLength : undefined;
    },
});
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
        return !this._handle || this.connecting;
    },
});
Socket.prototype._unrefTimer = function _unrefTimer() {
    if (this._njsTimeout && typeof this._njsTimeout.unref === "function") {
        this._njsTimeout.unref();
    }
};
Socket.prototype._onTimeout = function _onTimeout() {
    const queued = this._handle?.writeQueueSize ?? 0;
    if (
        this.writableLength &&
        (this._timeoutWriteMark !== this._bytesDispatched || this._timeoutQueueSize !== queued)
    ) {
        this._timeoutWriteMark = this._bytesDispatched;
        this._timeoutQueueSize = queued;
        this._njsTouch();
        return;
    }
    this.emit("timeout");
};
Socket.prototype._reset = function _reset() {
    if (this.destroyed) return this;
    if (!this._handle) return this.destroy(codedError("ERR_SOCKET_CLOSED", "Socket is closed"));
    if (this._njsUnix)
        throw codedError("ERR_INVALID_HANDLE_TYPE", "This handle type cannot be sent", TypeError);
    if (this.connecting) {
        this.once("connect", () => this._reset());
        return this;
    }
    this._resetting = true;
    this.destroy();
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
    const data = BufferCtor.concat(chunks.map(({ chunk, encoding }) => toBuffer(chunk, encoding)));
    this._njsWrite(data, "buffer", callback);
};
Socket.prototype.setTypeOfService = function setTypeOfService(value) {
    if (!Number.isInteger(value)) throw invalidArgType("tos", "number", value);
    validateInt32(value, "tos", 0, 255);
    this._njsTos = value;
    if (this._handle && !this.connecting) native._typeOfService(this._handle.id, value);
    return this;
};
Socket.prototype.getTypeOfService = function getTypeOfService() {
    return this._handle && !this.connecting
        ? native._typeOfService(this._handle.id, undefined)
        : (this._njsTos ?? 0);
};
Socket.prototype.pause = function pause() {
    return Duplex.prototype.pause.call(this);
};
Socket.prototype.resume = function resume() {
    const paused = this.isPaused();
    const result = Duplex.prototype.resume.call(this);
    if (paused && this._onread && !this.connecting) this._njsRead(this.readableHighWaterMark);
    return result;
};
Socket.prototype.read = function read(size) {
    return Duplex.prototype.read.call(this, size);
};
Socket.prototype.end = function end(...args) {
    if (this.readyState === "open" || this.readyState === "writeOnly")
        this.readyState = this.readableEnded ? "closed" : "readOnly";
    return Duplex.prototype.end.apply(this, args);
};
