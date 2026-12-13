import { getBuiltin } from "../registry.js";

import http, { createHttpModule } from "./http.js";

// node:https reuses the node:http implementation through its shared
// factory. Only the protocol defaults, TLS credentials,
// and the native transport entry points differ.
const njs = globalThis.njs;
if (!njs || !njs.http || typeof njs.http.httpsClientRequest !== "function") {
    throw new Error("nanojs:https requires the node and async-io features");
}
const native = njs.http;
const httpsModule = createHttpModule({
    protocol: "https:",
    defaultPort: 443,
    secure: true,
    agentBase: http.Agent,
    clientRequest(method, url, headers, body, tls, agentId, keepAlive, resolve, reject) {
        return native.httpsClientRequest(
            method,
            url,
            headers,
            body,
            tls && tls.servername,
            tls && tls.ca,
            !(tls && tls.rejectUnauthorized === false),
            agentId,
            keepAlive,
            resolve,
            reject
        );
    },
    serverListen(id, port, host, tls, resolve, reject) {
        return native.httpsServerListen(
            id,
            port,
            host,
            tls.cert,
            tls.key,
            resolve,
            reject
        );
    }
});

const httpsAgentPrototype = httpsModule.Agent.prototype;
httpsAgentPrototype._getSession = function _getSession(host) {
    const cache = this._sessionCache;
    if (!cache) return undefined;
    return cache.map.get(host);
};
httpsAgentPrototype._cacheSession = function _cacheSession(host, session) {
    const cache = this._sessionCache;
    if (!cache) return;
    const limit = Number(this.maxCachedSessions) || 0;
    if (limit <= 0) return;
    if (cache.map.has(host)) this._evictSession(host);
    cache.map.set(host, session);
    cache.list.push(host);
    while (cache.list.length > limit) this._evictSession(cache.list[0]);
};
httpsAgentPrototype._evictSession = function _evictSession(host) {
    const cache = this._sessionCache;
    if (!cache) return;
    cache.map.delete(host);
    const index = cache.list.indexOf(host);
    if (index !== -1) cache.list.splice(index, 1);
};
httpsAgentPrototype.createConnection = function createConnection(options, callback) {
    const tls = getBuiltin("node:tls");
    const socket = tls.connect(Object.assign({}, this.options, options));
    if (typeof callback === "function") {
        socket.once("connect", () => callback(null, socket));
        socket.once("error", callback);
    }
    return socket;
};
httpsAgentPrototype.getName = function getName(options) {
    return Object.getPrototypeOf(httpsAgentPrototype).getName.call(this, options);
};
httpsAgentPrototype.keepSocketAlive = function keepSocketAlive(socket) {
    return Object.getPrototypeOf(httpsAgentPrototype).keepSocketAlive.call(this, socket);
};

const httpsGlobalAgent = httpsModule.globalAgent;
httpsGlobalAgent.domain = null;
httpsGlobalAgent.maxCachedSessions = 100;
httpsGlobalAgent._sessionCache = { map: new Map(), list: [] };

export default httpsModule;
