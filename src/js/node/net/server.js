import { subscribed } from "../diagnostics.js";
import native from "njs:native/net";
import { getBuiltin } from "../../registry.js";
import { clusterIO } from "../ipc.js";
import EventEmitter from "../events.js";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { validateAbortSignal, validateFunction, validatePort } from "../validators.js";
import { validateBlockList } from "./address.js";
import {
    SocketHandle,
    nativeCall,
    nativePromise,
    nodeError,
    invalidArgument,
} from "./operations.js";
import { Socket } from "./socket.js";
import { BoundSocket, consume } from "./bound.js";
import { networkTransfers } from "../../clone_state.js";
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

function normalizeListenArgs(args) {
    const first = args[0];
    const callback =
        typeof args[args.length - 1] === "function" ? args[args.length - 1] : undefined;
    let options;
    if (first instanceof BoundSocket)
        return { options: { reservation: first, backlog: 511 }, callback };
    if (typeof first === "function" || first == null) options = { port: 0 };
    else if (typeof first === "object") options = { ...first };
    else if (typeof first === "string" && !(Number(first) >= 0)) options = { path: first };
    else options = { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    if (typeof args[1] === "number") options.backlog = args[1];
    else if (typeof args[2] === "number") options.backlog = args[2];
    options.backlog = normalizeBacklog(options.backlog);
    validateAbortSignal(options.signal, "options.signal");
    if ("port" in options) {
        if (
            options.port != null &&
            typeof options.port !== "number" &&
            typeof options.port !== "string"
        )
            throw invalidArgValue("options", first);
        options.port = validatePort(options.port ?? 0);
        delete options.path;
    } else if ("path" in options) {
        if (typeof options.path !== "string" || !options.path)
            throw invalidArgValue("options", first);
        if (options.path.startsWith("\0") && (options.readableAll || options.writableAll))
            throw invalidArgValue(
                "options",
                first,
                "can not set readableAll or writableAllt to true when path is abstract unix socket"
            );
    } else if (!Number.isInteger(options.fd) || options.fd < 0)
        throw invalidArgValue("options", first, 'must have the property "port" or "path"');
    return { options, callback };
}
export class Server extends EventEmitter {
    constructor(options, connectionListener) {
        super();
        if (typeof options === "function") {
            connectionListener = options;
            options = {};
        }
        if (options != null && typeof options !== "object")
            throw invalidArgType("options", "object", options);
        options ??= {};
        validateBlockList(options.blockList);
        this.allowHalfOpen = !!options.allowHalfOpen;
        this.pauseOnConnect = !!options.pauseOnConnect;
        this.noDelay = !!options.noDelay;
        this.keepAlive = !!options.keepAlive;
        this.keepAliveInitialDelay = Math.max(
            0,
            Math.trunc((options.keepAliveInitialDelay || 0) / 1000)
        );
        this.highWaterMark = options.highWaterMark;
        this.blockList = options.blockList;
        this._handle = null;
        this._address = null;
        this._listening = false;
        this._binding = false;
        this._closing = false;
        this._closeEmitted = false;
        this._closeCallbacks = [];
        this._connections = new Set();
        this._acceptLoop = null;
        this._njsRefed = true;
        networkTransfers.set(this, {
            kind: "server",
            handle: () =>
                this.listening && !this._connections.size && this._address?.family
                    ? this._handle?.id
                    : undefined,
            detach: () => {
                this._handle.cleanup();
                this._handle = null;
                this._address = null;
                this._listening = false;
            },
        });
        if (connectionListener) this.on("connection", connectionListener);
    }
    [EventEmitter.captureRejectionSymbol](error, event, socket) {
        if (event === "connection") socket.destroy(error);
        else this.emit("error", error);
    }
    get listening() {
        return this._listening;
    }
    _setupWorker(socketList) {
        this._workers ??= [];
        this._workers.push(socketList);
        socketList.once("exit", () => {
            const i = this._workers.indexOf(socketList);
            if (i !== -1) this._workers.splice(i, 1);
        });
    }
    _listen2(address, port, addressType, backlog, fd, flags = 0) {
        const options = { backlog, exclusive: true };
        if (fd >= 0) options.fd = fd;
        else if (addressType === -1) options.path = address;
        else Object.assign(options, { host: address, port, ipv6Only: !!(flags & 1) });
        return this.listen(options);
    }
    listen(...args) {
        if (this._binding && clusterIO.listen && this._handle?.request) {
            this._handle.cleanup();
            native._closeServer(this._handle.id);
            this._handle = null;
            this._binding = false;
            this.emit("close");
        }
        if (this._handle)
            throw codedError(
                "ERR_SERVER_ALREADY_LISTEN",
                "Listen method has been called more than once without closing."
            );
        const { options, callback } = normalizeListenArgs(args);
        subscribed("tracing:net.server.listen:asyncStart")?.publish({ server: this, options });
        const { port, path, backlog, signal } = options;
        const id = native._createServer();
        const handle = { id, onconnection: (err, client) => this._accept(err, client) };
        // Winsock handles do not have a POSIX descriptor.
        if (process.platform === "win32") handle.fd = -1;
        handle.close = () => {
            if (this._handle === handle) this.close();
        };
        clusterIO.serverHandles.set(handle, this);
        this._handle = handle;
        this._binding = true;
        this._closing = false;
        this._closeEmitted = false;
        const cleanup = () => {
            if (callback) this.removeListener("listening", callback);
            signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
            if (this._handle === handle) this.close();
        };
        handle.cleanup = cleanup;
        if (callback) this.once("listening", callback);
        if (signal?.aborted) {
            process.nextTick(abort);
            return this;
        }
        signal?.addEventListener("abort", abort, { once: true });
        const failed = (err) => {
            if (this._handle !== handle) return;
            cleanup();
            this._handle = null;
            this._binding = false;
            this._listening = false;
            this._address = null;
            native._closeServer(id);
            subscribed("tracing:net.server.listen:error")?.publish({ server: this, error: err });
            process.nextTick(() => this.emit("error", err));
        };
        const bound = (info) => {
            if (this._handle !== handle) return;
            this._binding = false;
            this._address = info;
            if (typeof info === "object")
                handle.getsockname = (out) => {
                    Object.assign(out, info);
                    return 0;
                };
            this._listening = true;
            this._connectionKey =
                typeof info === "string"
                    ? "-1:" + path + ":-1"
                    : info.family.slice(-1) + ":" + info.address + ":" + (port ?? info.port);
            if (!this._njsRefed) native._setRef(id, false);
            process.nextTick(() => {
                if (this._handle !== handle) return;
                subscribed("tracing:net.server.listen:asyncEnd")?.publish({ server: this });
                this.emit("listening");
                if (this._handle === handle) this._acceptLoop = this._runAcceptLoop(handle);
            });
        };
        const bindLocal = (host, join = false) => {
            if (this._handle !== handle) return;
            const info = native._bindLocal(
                id,
                host,
                port ?? 0,
                path,
                options.fd,
                backlog,
                !!options.ipv6Only,
                !!options.reusePort,
                !!options.readableAll,
                !!options.writableAll,
                join
            );
            if (info.code) failed(nodeError(info));
            else {
                if (typeof info === "object" && info.fd !== undefined) {
                    handle.fd = info.fd;
                    delete info.fd;
                }
                bound(info);
            }
        };
        const bind = (host) => {
            if (this._handle !== handle) return;
            let request;
            try {
                if (path !== undefined && clusterIO.pipe) {
                    request = clusterIO.pipe(this, path, options, ({ join, code }) => {
                        if (code)
                            failed(
                                nodeError({
                                    code,
                                    syscall: "listen",
                                    address: path,
                                    message: "listen " + code + " " + path,
                                })
                            );
                        else bindLocal(host, join);
                    });
                    if (request) handle.request = request;
                    else bindLocal(host);
                    return;
                }
                request =
                    clusterIO.listen?.(
                        this,
                        path ?? host ?? "::",
                        path !== undefined ? -1 : port,
                        options
                    ) ?? 0;
            } catch (error) {
                return failed(error);
            }
            if (this._handle !== handle) return;
            if (request) {
                handle.request = request;
                if (path !== undefined)
                    nativeCall(native._bindPath, [id, path, backlog, request], bound, failed);
                else
                    nativeCall(
                        native._bind,
                        [
                            id,
                            host ?? "::",
                            port ?? 0,
                            backlog,
                            request,
                            !!options.ipv6Only,
                            !!options.reusePort,
                        ],
                        bound,
                        failed
                    );
                return;
            }
            bindLocal(host);
        };
        if (options.reservation) {
            const address = options.reservation.address();
            try {
                native._adoptListener(id, consume(options.reservation), backlog);
                bound(address);
            } catch (error) {
                failed(error);
            }
            return this;
        }
        if (options.host && path === undefined) {
            getBuiltin("dns").lookup(options.host, { all: true }, (err, records) => {
                if (err) return failed(err);
                const record =
                    records.find(
                        ({ address }) =>
                            !/^fe[89ab][0-9a-f]:/i.test(address) || address.includes("%")
                    ) ?? records[0];
                bind(record.address);
            });
        } else bind(undefined);
        return this;
    }
    async _runAcceptLoop(handle) {
        while (this._handle === handle) {
            let info;
            try {
                info = await nativePromise(native._accept, [handle.id]);
            } catch (error) {
                if (this._handle !== handle) break;
                this.emit("error", error);
                break;
            }
            if (this._handle !== handle) {
                native._destroy(info.id);
                break;
            }
            const dispatch = clusterIO.dispatch.get(this);
            if (dispatch) {
                await dispatch(info.id);
                continue;
            }
            handle.onconnection(0, new SocketHandle(info.id, info));
        }
    }
    _accept(error, handle) {
        if (error) {
            this.emit("error", error);
            return;
        }
        const { id, ...info } = handle.info;
        if (this._connections.size >= this.maxConnections) {
            let active = this._connections.size;
            // Local close callbacks run after I/O. Transferred sockets remain active remotely.
            for (const socket of this._connections) {
                if (socket.destroyed && socket._serverClose && --active < this.maxConnections)
                    break;
            }
            if (active >= this.maxConnections) {
                handle.close();
                this.emit("drop", info.remoteAddress ? info : undefined);
                return;
            }
        }
        if (this.blockList && info.remoteAddress !== undefined) {
            const peer = {};
            handle.getpeername(peer);
            if (!peer.address || this.blockList.check(peer.address, peer.family.toLowerCase())) {
                handle.close();
                return;
            }
        }
        const socket = new Socket({
            ...info,
            handle,
            allowHalfOpen: this.allowHalfOpen,
            highWaterMark: this.highWaterMark,
            unix: info.remoteAddress === undefined,
        });
        if (this.noDelay) socket.setNoDelay(true);
        if (this.keepAlive) socket.setKeepAlive(true, this.keepAliveInitialDelay * 1000);
        socket.server = this;
        this._connections.add(socket);
        socket._serverClose = () => {
            this._connections.delete(socket);
            this._emitCloseIfDrained();
        };
        socket.once("close", socket._serverClose);
        if (this.pauseOnConnect) socket.pause();
        subscribed("net.server.socket")?.publish({ socket });
        this.emit("connection", socket);
        if (!socket.isPaused() && !socket.destroyed) socket.read(0);
    }
    close(callback) {
        const handle = this._handle;
        if (typeof callback === "function") {
            if (handle) this.once("close", callback);
            else
                this.once("close", () =>
                    callback.call(
                        this,
                        codedError("ERR_SERVER_NOT_RUNNING", "Server is not running.")
                    )
                );
        }
        if (handle) {
            handle.cleanup();
            native._closeServer(handle.id);
            this._handle = null;
        }
        this._listening = false;
        this._binding = false;
        this._address = null;
        this._closing = true;
        if (handle && !this._acceptLoop) native._queueClose(() => this._emitCloseIfDrained());
        else this._emitCloseIfDrained();
        return this;
    }
    _emitCloseIfDrained() {
        if (this._closing && !this._connections.size) this._finishClose();
    }
    _finishClose() {
        if (!this._closing || this._connections.size) return;
        this._closing = false;
        this._closeEmitted = true;
        const callbacks = this._closeCallbacks.splice(0);
        process.nextTick(() => {
            this.emit("close");
            for (const callback of callbacks) callback.call(this);
        });
    }
    async [Symbol.asyncDispose]() {
        await new Promise((resolve) => this.close(resolve));
    }
    address() {
        if (!this._handle?.getsockname) return this._address;
        const out = {};
        const errno = this._handle.getsockname(out);
        if (errno) {
            const code = getBuiltin("util").getSystemErrorName(errno);
            throw Object.assign(new Error("address " + code), { code, errno, syscall: "address" });
        }
        return out;
    }
    ref() {
        this._njsRefed = true;
        if (this._handle) native._setRef(this._handle.id, true);
        return this;
    }
    unref() {
        this._njsRefed = false;
        if (this._handle) native._setRef(this._handle.id, false);
        return this;
    }
    hasRef() {
        return this._handle ? native._hasRef(this._handle.id) : this._njsRefed;
    }
    getConnections(callback) {
        validateFunction(callback, "callback");
        const workers = this._workers?.filter((worker) => worker.getConnections);
        if (!workers?.length) process.nextTick(callback, null, this._connections.size);
        else {
            let pending = workers.length,
                total = this._connections.size,
                done = false;
            for (const worker of workers)
                worker.getConnections((err, count) => {
                    if (done) return;
                    if (err) {
                        done = true;
                        callback(err);
                        return;
                    }
                    total += count;
                    if (!--pending) callback(null, total);
                });
        }
        return this;
    }
}
