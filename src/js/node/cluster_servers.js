import dgram from "njs:native/dgram";
import native from "njs:native/cluster";
import net from "njs:native/net";
import { getBuiltin } from "../registry.js";
import { path } from "../core.js";
import EventEmitter from "./events.js";
import { clusterIO, sendControl } from "./ipc.js";

// One primary listener per endpoint. For port zero, the ordinal distinguishes
// multiple independent ephemeral listeners created in the same worker.
export function primaryServers(roundRobin) {
    const groups = new Map();
    // A Windows pipe instance belongs to its worker's completion port.
    // Serialize initial creation. Only join a name after a live worker has
    // acknowledged its exclusive bind, never an unrelated process's pipe.
    const pipes = new Map();
    function grant(pipe) {
        const active = Array.from(pipe.values()).some((entry) => entry.listening);
        for (const [worker, entry] of pipe) {
            if (entry.listening) continue;
            if (!entry.sent) {
                entry.sent = true;
                sendControl(worker.process, { act: "bound", request: entry.request, join: active });
            }
            if (!active) break;
        }
    }
    function listening(worker, request) {
        for (const pipe of pipes.values()) {
            const entry = pipe.get(worker);
            if (entry && entry.request === request) {
                entry.listening = true;
                grant(pipe);
                return;
            }
        }
    }

    function acknowledge(worker, { request, accepted }) {
        for (const group of groups.values()) {
            if (group.pending?.worker === worker && group.pending.request === request) {
                group.pending.resolve(accepted);
                group.pending = undefined;
                return;
            }
        }
    }

    function remove(worker, request) {
        for (const [key, pipe] of pipes) {
            if (request !== undefined && pipe.get(worker)?.request !== request) continue;
            if (!pipe.delete(worker)) continue;
            if (!pipe.size) pipes.delete(key);
            else grant(pipe);
        }
        for (const [key, group] of groups) {
            if (request !== undefined && group.members.get(worker) !== request) continue;
            if (group.pending?.worker === worker) {
                group.pending.resolve(false);
                group.pending = undefined;
            }
            if (group.members.delete(worker) && !group.members.size) {
                groups.delete(key);
                group.close(group.id);
            }
        }
    }

    // Keep the primary's copy until a worker accepts the connection. A worker
    // at maxConnections can decline without shutting down the shared socket.
    async function distribute(group, id) {
        try {
            for (const [worker, request] of Array.from(group.members)) {
                if (group.members.get(worker) !== request) continue;
                group.members.delete(worker);
                group.members.set(worker, request);
                const accepted = await new Promise((resolve) => {
                    group.pending = { worker, request, resolve };
                    const sent = sendControl(
                        worker.process,
                        { act: "connection", request },
                        (error) => {
                            if (!error) return;
                            remove(worker, request);
                            if (!peerClosed(error)) worker.emit("error", error);
                        },
                        { id, kind: "stream" }
                    );
                    if (!sent) remove(worker, request);
                });
                if (accepted) return;
            }
        } finally {
            net._releaseSocket(id);
        }
    }

    function peerClosed(error) {
        return ["EPIPE", "ECONNRESET", "ENOTCONN", "ERR_IPC_CHANNEL_CLOSED"].includes(error.code);
    }

    async function listen(
        worker,
        { request, host, port, fd, index, backlog, udp, ipv6Only, settings }
    ) {
        if (udp && process.platform === "win32")
            throw Object.assign(new Error("Windows cluster cannot share UDP sockets"), {
                code: "ENOTSUP",
                syscall: "bind",
            });
        if (port === -1 && process.platform === "win32") {
            const key = host.toLowerCase();
            let pipe = pipes.get(key);
            if (roundRobin || pipe?.has(worker)) {
                sendControl(worker.process, {
                    act: "bound",
                    request,
                    code: roundRobin ? "ENOTSUP" : "EADDRINUSE",
                });
                return;
            }
            if (!pipe) pipes.set(key, (pipe = new Map()));
            pipe.set(worker, { request, sent: false, listening: false });
            grant(pipe);
            return;
        }
        const key = JSON.stringify([host, port, fd, index, udp?.[0]]);
        if (port === -1 && !host.startsWith("\0")) {
            const relative = path.relative(process.cwd(), host);
            if (relative.length < host.length) host = relative;
        }
        let group = groups.get(key);
        if (group?.members.has(worker)) {
            sendControl(worker.process, { act: "bound", request, code: "EADDRINUSE" });
            return;
        }
        if (!group) {
            group = { members: new Map(), settings };
            if (udp) {
                group.id = dgram._create(...udp);
                group.close = dgram._close;
                group.binding = dgram._bind(group.id, host, port, 0);
            } else if (roundRobin || fd !== undefined) {
                const server = getBuiltin("net").createServer();
                clusterIO.dispatch.set(server, (id) => distribute(group, id));
                group.close = () => server.close();
                group.binding = new Promise((resolve, reject) => {
                    server.once("error", reject);
                    server.listen(
                        fd !== undefined
                            ? { fd, backlog }
                            : port === -1
                              ? { path: host, backlog }
                              : { host, port, backlog, ipv6Only },
                        () => {
                            server.removeListener("error", reject);
                            resolve(server.address());
                        }
                    );
                });
            } else {
                group.id = net._createServer();
                group.close = net._closeServer;
                group.binding =
                    port === -1
                        ? net._bindPath(group.id, host, backlog, 0)
                        : net._bind(group.id, host, port, backlog, 0, ipv6Only, false);
            }
            groups.set(key, group);
        }
        group.members.set(worker, request);
        let info;
        try {
            info = await group.binding;
        } catch (error) {
            if (group.members.get(worker) === request) {
                remove(worker, request);
                sendControl(worker.process, {
                    act: "bound",
                    request,
                    errno: error.errno,
                    code: error.code,
                });
            }
            return;
        }
        if (group.members.get(worker) !== request) return;
        sendControl(
            worker.process,
            {
                act: "bound",
                request,
                settings: settings && group.settings,
                ...(typeof info === "string" ? {} : info),
            },
            (error) => {
                if (!error) return;
                remove(worker, request);
                if (!peerClosed(error)) worker.emit("error", error);
            },
            udp
                ? { id: group.id, kind: "udp" }
                : roundRobin || fd !== undefined
                  ? undefined
                  : { id: group.id, kind: "listener" }
        );
    }
    return { listen, remove, acknowledge, listening };
}

export function workerServers(worker, cluster) {
    const servers = new Map();
    const pending = new Map();
    const endpoints = new Map();
    const pipeCallbacks = new Map();
    let nextRequest = 1;

    clusterIO.listen = (server, host, port, options, udp) => {
        if (options?.exclusive || options?.reusePort || !process.connected) return 0;
        let request;
        cluster._getServer(server, { ...options, address: host, port, udp }, (error, id) => {
            if (error) {
                if (!server._closed)
                    throw Object.assign(new Error("bind failed"), { errno: error });
                return;
            }
            request = id;
        });
        return request;
    };
    cluster._getServer = (server, options, callback) =>
        callback(null, register(server, options.address, options.port, options, options.udp));
    if (process.platform === "win32")
        clusterIO.pipe = (server, host, options, callback) => {
            if (options.exclusive || !process.connected) return 0;
            const request = register(server, host, -1, options);
            pipeCallbacks.set(request, callback);
            return request;
        };
    function register(server, host, port, options, udp) {
        if (!native?.deliver)
            throw Object.assign(
                new Error("Cluster handle sharing is unavailable on this platform"),
                { code: "ENOTSUP" }
            );
        const request = nextRequest++;
        const key = JSON.stringify([host, port, options?.fd, udp?.[0]]);
        let endpoint = endpoints.get(key);
        if (!endpoint) {
            endpoint = { count: 0, next: 0 };
            endpoints.set(key, endpoint);
        }
        endpoint.count++;
        servers.set(request, server);
        pending.set(request, release);
        function listening() {
            server.removeListener(EventEmitter.errorMonitor, close);
            worker.state = "listening";
            const info = server.address();
            if (info)
                sendControl(process, {
                    act: "listening",
                    request,
                    address: typeof info === "string" ? info : info.address,
                    port: info.port,
                    addressType:
                        typeof info === "string"
                            ? -1
                            : udp
                              ? udp[0]
                              : info.family === "IPv6"
                                ? 6
                                : 4,
                });
        }
        function close() {
            if (!servers.delete(request)) return;
            server.removeListener("listening", listening);
            server.removeListener("close", close);
            server.removeListener(EventEmitter.errorMonitor, close);
            native.close(request);
            if (pipeCallbacks.delete(request)) pending.delete(request);
            if (!pending.has(request)) release();
        }
        function release() {
            if (--endpoint.count === 0) endpoints.delete(key);
            sendControl(process, { act: "close", request });
        }
        server.once("listening", listening);
        server.once("close", close);
        server.once(EventEmitter.errorMonitor, close);
        sendControl(process, {
            act: "listen",
            request,
            settings: clusterIO.settings.get(server)?.get(),
            host: port === -1 && !host.startsWith("\0") ? path.resolve(host) : host,
            fd: options?.fd,
            port,
            index: port === 0 ? endpoint.next++ : 0,
            udp,
            ipv6Only: Boolean(options?.ipv6Only),
            backlog: typeof options?.backlog === "number" ? options.backlog : 0,
        });
        return request;
    }

    return {
        receive(message) {
            if (message.act === "bound") {
                const release = pending.get(message.request);
                pending.delete(message.request);
                const server = servers.get(message.request);
                if (!server) release?.();
                else if (message.settings) clusterIO.settings.get(server)?.set(message.settings);
                const callback = pipeCallbacks.get(message.request);
                pipeCallbacks.delete(message.request);
                if (callback && server) callback(message);
                delete message.settings;
                process.emit("internalMessage", { ...message, cmd: "NODE_CLUSTER" });
            }
            if (message.act === "connection") {
                const server = servers.get(message.request);
                const accepted =
                    !!server &&
                    (server.dropMaxConnection ||
                        !(server._connections?.size >= server.maxConnections));
                sendControl(process, { act: "ack", request: message.request, accepted });
                if (!accepted) return native.decline();
            }
            native.deliver(
                message.request,
                message.address,
                message.port,
                message.errno,
                message.code
            );
        },
        closeAll(done) {
            let remaining = servers.size;
            if (!remaining) return done();
            for (const [request, server] of Array.from(servers)) {
                server.close(() => {
                    if (--remaining === 0) done();
                });
                native.close(request);
            }
        },
    };
}
