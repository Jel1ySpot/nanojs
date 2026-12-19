import nativeTls from "njs:native/tls";
import { getBuiltin } from "../registry.js";

import http, { createHttpModule } from "./http.js";

// node:https reuses the node:http implementation through its shared
// factory. Only the protocol defaults, TLS credentials,
// and the native transport entry points differ.
import { policyKey, verificationKey } from "./http/tls_policy.js";
const httpsModule = createHttpModule({
    protocol: "https:",
    defaultPort: 443,
    secure: true,
    agentBase: http.Agent,
});

const httpsAgentPrototype = httpsModule.Agent.prototype;
httpsAgentPrototype._getSession = function _getSession(host) {
    const cache = this._sessionCache;
    if (!cache) return undefined;
    return cache.map[host];
};
httpsAgentPrototype._cacheSession = function _cacheSession(host, session) {
    const cache = this._sessionCache;
    if (!cache) return;
    const limit = Number(this.maxCachedSessions) || 0;
    if (limit <= 0) return;
    if (Object.hasOwn(cache.map, host)) this._evictSession(host);
    cache.map[host] = session;
    cache.list.push(host);
    while (cache.list.length > limit) this._evictSession(cache.list[0]);
};
httpsAgentPrototype._evictSession = function _evictSession(host) {
    const cache = this._sessionCache;
    if (!cache) return;
    delete cache.map[host];
    const index = cache.list.indexOf(host);
    if (index !== -1) cache.list.splice(index, 1);
};
httpsAgentPrototype.createConnection = function createConnection(...args) {
    const tls = getBuiltin("tls");
    const first = args[0];
    const options = { ...this.options, ...args.find((v) => v && typeof v === "object") };
    if (typeof first === "number") options.port = first;
    if (typeof args[1] === "string") options.host = args[1];
    const key = options._agentKey;
    if (options.path === undefined && options.socketPath) options.path = options.socketPath;
    if (key && options.session === undefined) options.session = this._getSession(key);
    const socket = tls.connect(options);
    const callback = args.at(-1);
    if (typeof callback === "function") socket.once("secureConnect", callback);
    if (key) {
        socket.on("session", (s) => this._cacheSession(key, s));
        socket.once("close", (failed) => {
            if (failed) this._evictSession(key);
        });
    }
    return socket;
};
httpsAgentPrototype.getName = function getName(options = {}) {
    return http.Agent.prototype.getName.call(this, options) + policyKey(options);
};
httpsAgentPrototype._key = function key(options) {
    const generation = options.ca == null ? nativeTls._caGeneration() : 0;
    return (
        this.getName(options) +
        verificationKey(options) +
        (generation ? ":roots:" + generation : "")
    );
};
httpsAgentPrototype.keepSocketAlive = function keepSocketAlive(socket) {
    return Object.getPrototypeOf(httpsAgentPrototype).keepSocketAlive.call(this, socket);
};

export default httpsModule;
