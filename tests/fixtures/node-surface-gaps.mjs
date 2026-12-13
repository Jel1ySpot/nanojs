// Presence and basic-shape checks for the Node compatibility surface that is
// observable through own properties and named exports.
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";

function check(value, message) {
    if (!value) throw new Error("node-surface-gaps: " + message);
}

function ownNames(value) {
    return Object.getOwnPropertyNames(value);
}

function expectOwn(value, names, label) {
    const available = ownNames(value);
    for (const name of names) {
        check(available.includes(name), label + " missing " + name);
    }
}

const dnsConstants = {
    ADDRCONFIG: 32,
    ADDRGETNETWORKPARAMS: "EADDRGETNETWORKPARAMS",
    ALL: 16,
    BADFAMILY: "EBADFAMILY",
    BADFLAGS: "EBADFLAGS",
    BADHINTS: "EBADHINTS",
    BADNAME: "EBADNAME",
    BADQUERY: "EBADQUERY",
    BADRESP: "EBADRESP",
    BADSTR: "EBADSTR",
    CANCELLED: "ECANCELLED",
    CONNREFUSED: "ECONNREFUSED",
    DESTRUCTION: "EDESTRUCTION",
    EOF: "EOF",
    FILE: "EFILE",
    FORMERR: "EFORMERR",
    LOADIPHLPAPI: "ELOADIPHLPAPI",
    NODATA: "ENODATA",
    NOMEM: "ENOMEM",
    NONAME: "ENONAME",
    NOTFOUND: "ENOTFOUND",
    NOTIMP: "ENOTIMP",
    NOTINITIALIZED: "ENOTINITIALIZED",
    REFUSED: "EREFUSED",
    SERVFAIL: "ESERVFAIL",
    TIMEOUT: "ETIMEOUT",
    V4MAPPED: 8,
};
for (const name of Object.keys(dnsConstants)) {
    check(dns[name] === dnsConstants[name], "dns." + name);
}
for (const name of Object.keys(dnsConstants)) {
    if (name === "ADDRCONFIG" || name === "ALL" || name === "V4MAPPED") continue;
    check(dnsPromises[name] === dnsConstants[name], "dns/promises." + name);
}
for (const name of ["resolveAny", "resolveNaptr", "resolveTlsa"]) {
    check(typeof dns[name] === "function", "dns." + name);
    check(typeof dnsPromises[name] === "function", "dns/promises." + name);
    check(typeof dns.Resolver.prototype[name] === "function", "Resolver." + name);
    check(typeof dnsPromises.Resolver.prototype[name] === "function", "promises Resolver." + name);
}
check(typeof dnsPromises.lookupService === "function", "dns/promises.lookupService");

check(http.Agent.defaultMaxSockets === Infinity, "Agent.defaultMaxSockets");
expectOwn(http.Agent.prototype, [
    "createConnection", "getName", "addRequest", "createSocket",
    "removeSocket", "keepSocketAlive", "reuseSocket",
], "http.Agent.prototype");
expectOwn(http.ClientRequest.prototype, [
    "path", "_finish", "_implicitHeader", "onSocket", "_deferToConnect",
    "clearTimeout", "setNoDelay", "setSocketKeepAlive",
], "http.ClientRequest.prototype");
expectOwn(http.IncomingMessage.prototype, [
    "connection", "headers", "headersDistinct", "trailers",
    "trailersDistinct", "signal", "setTimeout", "_read", "_destroy",
    "_addHeaderLines", "_addHeaderLine", "_addHeaderLineDistinct",
    "_dumpAndCloseReadable", "_dump",
], "http.IncomingMessage.prototype");
expectOwn(http.Server.prototype, [
    "closeAllConnections", "closeIdleConnections", "setTimeout",
], "http.Server.prototype");
expectOwn(http.ServerResponse.prototype, [
    "_finish", "statusCode", "statusMessage", "assignSocket", "detachSocket",
    "writeInformation", "writeContinue", "writeProcessing", "writeEarlyHints",
    "_implicitHeader", "writeHeader",
], "http.ServerResponse.prototype");
expectOwn(http.globalAgent, [
    "_events", "_eventsCount", "agentKeepAliveTimeoutBuffer", "defaultPort",
    "freeSockets", "keepAliveMsecs", "maxFreeSockets", "maxTotalSockets",
    "protocol", "requests", "scheduling", "sockets", "totalSocketCount",
], "http.globalAgent");
for (const name of [
    "CloseEvent", "MessageEvent", "OutgoingMessage", "WebSocket",
    "_connectionListener", "maxHeaderSize", "setGlobalProxyFromEnv",
    "setMaxIdleHTTPParsers",
]) {
    check(http[name] !== undefined, "http." + name);
}

expectOwn(https.Agent.prototype, [
    "_cacheSession", "_evictSession", "_getSession", "createConnection",
    "getName", "keepSocketAlive",
], "https.Agent.prototype");
expectOwn(https.globalAgent, [
    "_events", "_eventsCount", "_sessionCache", "agentKeepAliveTimeoutBuffer",
    "defaultPort", "domain", "freeSockets", "keepAliveMsecs",
    "maxCachedSessions", "maxFreeSockets", "maxTotalSockets", "protocol",
    "requests", "scheduling", "sockets", "totalSocketCount",
], "https.globalAgent");
expectOwn(https.Server.prototype, [
    "closeAllConnections", "closeIdleConnections", "setTimeout",
], "https.Server.prototype");

for (const name of [
    "Http2ServerRequest", "Http2ServerResponse", "performServerHandshake",
    "sensitiveHeaders",
]) {
    check(http2[name] !== undefined, "http2." + name);
}
check(typeof http2.Http2ServerRequest === "function", "Http2ServerRequest class");
check(typeof http2.Http2ServerResponse === "function", "Http2ServerResponse class");
check(http2.constants.DEFAULT_SETTINGS_ENABLE_PUSH === 1, "DEFAULT_SETTINGS_ENABLE_PUSH");
check(http2.constants.HTTP2_HEADER_ACCEPT === "accept", "HTTP2_HEADER_ACCEPT");
check(http2.constants.HTTP_STATUS_OK === 200, "HTTP_STATUS_OK");
check(http2.constants.NGHTTP2_ERR_DEFERRED === -508, "NGHTTP2_ERR_DEFERRED");
check(http2.constants.STREAM_OPTION_GET_TRAILERS === 2, "STREAM_OPTION_GET_TRAILERS");
check(http2.constants.NGHTTP2_SESSION_CLIENT === 1, "NGHTTP2_SESSION_CLIENT");

for (const name of [
    "BlockList", "BoundSocket", "SocketAddress", "_TransferredBoundSocket",
    "_createServerHandle", "_normalizeArgs", "getDefaultAutoSelectFamily",
    "getDefaultAutoSelectFamilyAttemptTimeout", "setDefaultAutoSelectFamily",
    "setDefaultAutoSelectFamilyAttemptTimeout",
]) {
    check(net[name] !== undefined, "net." + name);
}
expectOwn(net.Server.prototype, [
    "_emitCloseIfDrained", "_listen2", "_setupWorker", "getConnections",
    "listening",
], "net.Server.prototype");
expectOwn(net.Socket.prototype, [
    "_bytesDispatched", "_connecting", "_getpeername", "_getsockname", "_handle",
    "_onTimeout", "_reset", "_unrefTimer", "_writeGeneric", "_writev",
    "bufferSize", "bytesRead", "bytesWritten", "destroySoon", "end",
    "getTypeOfService", "localAddress", "localFamily", "localPort", "pause",
    "pending", "read", "readyState", "remoteAddress", "remoteFamily",
    "remotePort", "resetAndDestroy", "resume", "setTypeOfService",
], "net.Socket.prototype");
expectOwn(net.Stream.prototype, ownNames(net.Socket.prototype), "net.Stream.prototype");

const blockList = new net.BlockList();
blockList.addAddress("10.0.0.1");
blockList.addSubnet("192.168.0.0", 24);
check(blockList.check("10.0.0.1"), "BlockList address");
check(blockList.check("192.168.0.42"), "BlockList subnet");
check(!blockList.check("8.8.8.8"), "BlockList reject");
const address = new net.SocketAddress({ address: "127.0.0.1", port: 8080 });
check(address.port === 8080 && address.family === "ipv4", "SocketAddress");

const message = new http.IncomingMessage({
    headers: [["X-Test", "a"], ["Set-Cookie", "b"], ["Set-Cookie", "c"]],
});
check(message.headers["x-test"] === "a", "IncomingMessage headers");
check(message.headersDistinct["set-cookie"].length === 2, "IncomingMessage headersDistinct");
const response = new http.ServerResponse(0);
check(response.statusCode === 200, "ServerResponse statusCode");
check(typeof response.writeEarlyHints === "function", "ServerResponse writeEarlyHints");

const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
check(agent.getName({ host: "example.com", port: 80 }) === "http://example.com:80", "Agent.getName");

process.stdout.write("node-surface-gaps: ok\n");
