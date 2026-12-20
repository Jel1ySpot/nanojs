import { policyKey, verificationKey } from "./tls_policy.js";
import { proxyFor, proxySocket } from "./proxy.js";
import { openSocket } from "./connection.js";
import { getBuiltin } from "../../registry.js";
import { codedError } from "../errors.js";
import { validateNumber } from "../validators.js";
import EventEmitter from "../events.js";
const logged = new WeakSet();
function normalizeAgentMaxSockets(value) {
    if (value === undefined || value === null) return Infinity;
    const number = Number(value);
    if (Number.isNaN(number) || number < 0) {
        throw codedError(
            "ERR_OUT_OF_RANGE",
            'The value of "options.maxSockets" is out of range. It must be >= 0. Received ' + value,
            RangeError
        );
    }
    return number === 0 ? Infinity : number;
}

export function createAgentClass({ agentBase: AgentBase, defaultPort, protocol: protocolName }) {
    const BaseAgent = class Agent extends EventEmitter {
        #connecting = new Set();
        constructor(options) {
            super();
            options = options && typeof options === "object" ? options : {};
            this.options = Object.assign({}, options);
            this.defaultPort =
                options.defaultPort === undefined ? defaultPort : Number(options.defaultPort);
            this.protocol =
                options.protocol === undefined ? protocolName : String(options.protocol);
            this.keepAlive = Boolean(options.keepAlive);
            this.keepAliveMsecs =
                options.keepAliveMsecs === undefined ? 1000 : Number(options.keepAliveMsecs);
            this.maxSockets = normalizeAgentMaxSockets(
                options.maxSockets === undefined ? Agent.defaultMaxSockets : options.maxSockets
            );
            this.maxFreeSockets =
                options.maxFreeSockets === undefined ? 256 : Number(options.maxFreeSockets);
            if (options.maxTotalSockets !== undefined)
                validateNumber(options.maxTotalSockets, "maxTotalSockets", 1);
            this.maxTotalSockets = options.maxTotalSockets ?? Infinity;
            this.scheduling = options.scheduling === "fifo" ? "fifo" : "lifo";
            this.agentKeepAliveTimeoutBuffer =
                !Number.isFinite(options.agentKeepAliveTimeoutBuffer) ||
                options.agentKeepAliveTimeoutBuffer < 0
                    ? 1000
                    : Number(options.agentKeepAliveTimeoutBuffer);
            this.requests = Object.create(null);
            this.sockets = Object.create(null);
            this.freeSockets = Object.create(null);
            this.totalSocketCount = 0;
            this.domain = process.domain ?? null;
            this.on("newListener", (event) => {
                if (event !== "keylog" || this.listenerCount("keylog")) return;
                for (const table of [this.sockets, this.freeSockets])
                    for (const list of Object.values(table))
                        for (const socket of list) this._enableKeylog(socket);
            });
        }

        _enableKeylog(socket) {
            if (!logged.has(socket)) {
                logged.add(socket);
                socket.on("keylog", (line) => this.emit("keylog", line, socket));
            }
        }
        _key(target) {
            return this.getName(target);
        }

        _acquire(req) {
            const key = req._agentKey;
            const free = this.freeSockets[key];
            let socket;
            while (free?.length) {
                const candidate = this.scheduling === "fifo" ? free.shift() : free.pop();
                if (
                    !candidate.destroyed &&
                    (candidate.readableLength || candidate._handle?.hasPendingRead?.())
                )
                    candidate.destroy();
                if (!candidate.destroyed) {
                    socket = candidate;
                    break;
                }
            }
            if (free && !free.length) delete this.freeSockets[key];
            if (!socket && this.totalSocketCount >= this.maxTotalSockets) {
                const idleKey = Object.keys(this.freeSockets)[0];
                this.freeSockets[idleKey]?.[0]?.destroy();
            }
            if (
                !socket &&
                ((this.sockets[key]?.length || 0) >= this.maxSockets ||
                    this.totalSocketCount >= this.maxTotalSockets)
            ) {
                (this.requests[key] ??= []).push(req);
                return;
            }
            if (!socket) {
                this.totalSocketCount++;
                this.#connecting.add(req);
                const options = {
                    ...req._options,
                    _agentKey: req._perRequestCheck ? undefined : key,
                };
                if (this.keepAlive) {
                    options.keepAlive = true;
                    options.keepAliveInitialDelay = this.keepAliveMsecs;
                }
                let settled = false;
                const complete = (err, created) => {
                    if (settled) return;
                    settled = true;
                    if (!this.#connecting.delete(req)) {
                        created?.destroy();
                        return;
                    }
                    if (err) {
                        this.totalSocketCount--;
                        req.onSocket(null, err);
                        this._dequeue(
                            this.requests[key]?.length ? key : Object.keys(this.requests)[0]
                        );
                        return;
                    }
                    const timeout = () => {
                        if (!created._httpMessage) created.destroy();
                    };
                    const free = () => this._release(created, key, options);
                    const remove = () => {
                        created.off("free", free);
                        created.off("timeout", timeout);
                        created.off("close", remove);
                        created.off("agentRemove", remove);
                        this.removeSocket(created, { name: key });
                    };
                    created.on("free", free);
                    created.once("agentRemove", remove);
                    created.once("close", remove);
                    created.on("timeout", timeout);
                    if (this.listenerCount("keylog")) this._enableKeylog(created);
                    (this.sockets[key] ??= []).push(created);
                    if (req._fromQueue) this.emit("free", created, options);
                    req.onSocket(created);
                };
                try {
                    this.createSocket(req, options, complete);
                } catch (error) {
                    if (settled) throw error;
                    complete(error);
                }
                return;
            }
            this.reuseSocket(socket, req);
            (this.sockets[key] ??= []).push(socket);
            req.onSocket(socket);
        }

        _dequeue(key) {
            const queue = this.requests[key];
            if (!queue?.length) return;
            const next = queue.shift();
            if (!queue.length) delete this.requests[key];
            next._fromQueue = true;
            this._acquire(next);
        }

        _release(socket, key, options) {
            const list = this.sockets[key];
            if (!list?.includes(socket) || socket._httpMessage) return;
            const queued = this.requests[key]?.length;
            if (
                !socket.destroyed &&
                (queued ||
                    (this.keepAlive &&
                        (this.freeSockets[key]?.length || 0) < this.maxFreeSockets &&
                        this.keepSocketAlive(socket)))
            ) {
                list.splice(list.indexOf(socket), 1);
                if (!list.length) delete this.sockets[key];
                socket._httpIdle = true;
                socket.once("error", destroyIdleSocket);
                (this.freeSockets[key] ??= []).push(socket);
                this.emit("free", socket, options);
                if (
                    queued &&
                    !this.requests[key]?.length &&
                    this.freeSockets[key]?.includes(socket) &&
                    (!this.keepAlive ||
                        this.freeSockets[key].length > this.maxFreeSockets ||
                        !this.keepSocketAlive(socket))
                )
                    socket.destroy();
                this._dequeue(this.requests[key] ? key : Object.keys(this.requests)[0]);
            } else {
                socket.destroy();
                this.emit("free", socket, options);
            }
        }

        getName(options = {}) {
            let name =
                (options.host || options.hostname || "localhost") +
                ":" +
                (options.port || "") +
                ":" +
                (options.localAddress || "");
            if (options.family === 4 || options.family === 6) name += ":" + options.family;
            if (options.socketPath) name += ":" + options.socketPath;
            return name;
        }

        createConnection(options, callback) {
            return getBuiltin("net").createConnection(options, callback);
        }

        createSocket(req, options, callback) {
            if (options._proxy) return proxySocket(this, req, options, callback);
            openSocket(this.createConnection.bind(this), options, callback);
        }
        addRequest(req, options, port, localAddress) {
            if (typeof options === "string") options = { host: options, port, localAddress };
            if (req.socket) return;
            req._options ??= options ?? {};
            const proxy = proxyFor(this.options.proxyEnv, req, req._options);
            req._options._proxy = proxy;
            req._agentKey = this._key(req._options);
            if (req._target?.tunnel)
                req._agentKey += ":tls" + policyKey(req._options) + verificationKey(req._options);
            if (proxy) req._agentKey += ":proxy:" + proxy.host + ":" + proxy.port + ":" + proxy.tls;
            if (proxy?.authorization)
                req._agentKey +=
                    ":auth:" +
                    getBuiltin("crypto")
                        .createHash("sha256")
                        .update(String(proxy.authorization))
                        .digest("hex");
            this._acquire(req);
        }

        removeSocket(socket, options) {
            options = options && typeof options === "object" ? options : {};
            const name = options.name || this.getName(options);
            const lists = [this.sockets, this.freeSockets];
            let removed = false;
            for (const list of lists) {
                const entries = list[name];
                if (!entries) continue;
                const index = entries.indexOf(socket);
                if (index !== -1) {
                    entries.splice(index, 1);
                    removed = true;
                }
                if (entries.length === 0) delete list[name];
            }
            if (removed && this.totalSocketCount > 0) this.totalSocketCount -= 1;
            if (removed) this._dequeue(this.requests[name] ? name : Object.keys(this.requests)[0]);
        }

        keepSocketAlive(socket) {
            socket.setTimeout?.(this.options.timeout ?? 0);
            socket.setKeepAlive(true, this.keepAliveMsecs);
            socket.unref();
            return true;
        }

        reuseSocket(socket, req) {
            socket.off("error", destroyIdleSocket);
            socket._httpIdle = false;
            socket.ref?.();
            req.reusedSocket = true;
        }
        destroy() {
            const pending = this.requests;
            const connecting = this.#connecting;
            this.#connecting = new Set();
            this.requests = Object.create(null);
            for (const req of connecting) req.destroy(codedError("ECONNRESET", "socket hang up"));
            for (const queue of Object.values(pending))
                for (const req of queue) req.destroy(codedError("ECONNRESET", "socket hang up"));
            for (const list of [this.sockets, this.freeSockets]) {
                for (const name of Object.keys(list)) {
                    for (const socket of list[name]) {
                        if (socket && typeof socket.destroy === "function") socket.destroy();
                    }
                    delete list[name];
                }
            }
            this.totalSocketCount = 0;
        }
    };
    function destroyIdleSocket() {
        this.destroy();
    }
    BaseAgent.defaultMaxSockets = Infinity;

    const Agent =
        typeof AgentBase === "function"
            ? class Agent extends AgentBase {
                  constructor(options) {
                      super(
                          Object.assign(
                              {
                                  defaultPort: 443,
                                  protocol: "https:",
                              },
                              options
                          )
                      );
                      this.maxCachedSessions = options?.maxCachedSessions ?? 100;
                      this._sessionCache = { map: {}, list: [] };
                  }
              }
            : BaseAgent;

    return Agent;
}
