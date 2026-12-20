import { kScheme, kConnecting, kConnected } from "./symbols.js";
import { socketError } from "./helpers.js";
import { ClientHttp2Session, ServerHttp2Session } from "./session.js";
import { getBuiltin } from "../../registry.js";
import { getPackedSettings } from "../http2_settings.js";
import { codedError } from "../errors.js";
import { validateNumber, validateInteger, validateObject } from "../validators.js";
import native from "njs:native/http2";
import urlClasses from "../../url.js";
const URLClass = urlClasses.URL;
const nextTick = process.nextTick;

const bound = new WeakSet();
function sessionSocket(session, socket) {
    function owner(key) {
        if (key === "destroy") return session;
        if (!session.socket || session._ending)
            throw codedError(
                "ERR_HTTP2_SOCKET_UNBOUND",
                "The socket has been disconnected from the Http2Session"
            );
        if (
            [
                "end",
                "pause",
                "read",
                "resume",
                "write",
                "setEncoding",
                "setKeepAlive",
                "setNoDelay",
            ].includes(key)
        )
            throw socketError();
        return ["setTimeout", "ref", "unref"].includes(key) ? session : socket;
    }
    return new Proxy(socket, {
        getPrototypeOf() {
            return Object.getPrototypeOf(owner("prototype"));
        },
        get(target, key) {
            const source = owner(key);
            const value = source[key];
            return typeof value === "function" && key !== "constructor"
                ? value.bind(source)
                : value;
        },
        set(target, key, value) {
            owner(key)[key] = value;
            return true;
        },
    });
}
function attach(session, socket, options) {
    bound.add(socket);
    session._transport = socket;
    session._socket = sessionSocket(session, socket);
    session._maxOrigins = options.maxOriginSetSize ?? 128;
    session._maxSettings = options.maxOutstandingSettings ?? 10;
    session._maxInvalid = options.maxSessionInvalidFrames ?? 1000;
    session._budget = (options.maxSessionMemory ?? 10) * 1e6;
    session._strictSingle = options.strictSingleValueFields !== false;
    session._maxPings = options.maxOutstandingPings ?? 10;
    session._remoteCustom = options.remoteCustomSettings;
    session[kConnecting] = !!(socket.connecting || socket.secureConnecting);
    session[kConnected] = !session[kConnecting];
    session[kScheme] = socket.encrypted ? "https" : "http";
    if (socket.encrypted) session._origins = new Set(["https://" + session.authority]);
    session.settings(options.settings ?? {});
    socket.setNoDelay?.();
    const onError = (err) => session._transportError(err);
    const onEnd = () => {
        if (!session.destroyed) {
            if (session._ending) {
                session.destroy();
                return;
            }
            session._peerEnded = true;
            session._schedule();
        }
    };
    const onData = (chunk) => {
        if (!socket._handle && !session.connecting) session._exchange(chunk);
        else nextTick(() => session._exchange(chunk));
    };
    const onDrain = () => {
        session._blocked = false;
        session._schedule();
    };
    const ready = () => {
        if (session.destroyed) return;
        session[kConnecting] = false;
        session[kConnected] = true;
        session.emit("connect", session, socket);
        session._schedule();
    };
    const connected = socket.encrypted ? "secureConnect" : "connect";
    socket.on("error", onError);
    socket.once("close", () => {
        // Users may keep a closed transport alive after the session ends.
        socket.off("error", onError);
        socket.off("end", onEnd);
        socket.off("data", onData);
        socket.off("drain", onDrain);
        socket.off(connected, ready);
        session._finalizeClose();
    });
    socket.once("end", onEnd);
    socket.on("data", onData);
    socket.on("drain", onDrain);
    if (session.connecting) socket.once(connected, ready);
    else nextTick(ready);
    return session;
}
function headerLimits(options) {
    const pairs = options?.maxHeaderListPairs ?? 256;
    const send = options?.maxSendHeaderBlockLength ?? 65536;
    validateInteger(pairs, "options.maxHeaderListPairs", 0, 0xffffffff);
    validateInteger(send, "options.maxSendHeaderBlockLength", 0, 0xffffffff);
    return [Math.min(pairs, 256), Math.min(send, 65536)];
}
function validateOptions(options) {
    validateObject(options, "options");
    if (options.settings !== undefined) validateObject(options.settings, "options.settings");
    getPackedSettings(options.settings);
    headerLimits(options);
    if (options.maxOriginSetSize !== undefined)
        validateNumber(options.maxOriginSetSize, "options.maxOriginSetSize", 0);
    if (options.maxSessionMemory !== undefined)
        validateNumber(options.maxSessionMemory, "options.maxSessionMemory", 1);
    for (const name of [
        "maxSessionInvalidFrames",
        "maxSessionRejectedStreams",
        "maxSettings",
        "maxReservedRemoteStreams",
        "maxOutstandingPings",
        "maxOutstandingSettings",
    ])
        if (options[name] !== undefined)
            validateInteger(options[name], "options." + name, 0, 0xffffffff);
}
function createHandle(socket, client, options) {
    if (bound.has(socket))
        throw codedError(
            "ERR_HTTP2_SOCKET_BOUND",
            "The socket is already bound to an Http2Session"
        );
    return native._create(
        client,
        options.strictFieldWhitespaceValidation !== false,
        ...headerLimits(options),
        options.maxSettings ?? 32,
        options.maxReservedRemoteStreams ?? 200,
        options.paddingStrategy ?? 0
    );
}
function serverSession(socket, options, server) {
    const session = new ServerHttp2Session(createHandle(socket, false, options), server);
    attach(session, socket, options);
    if (options.origins) session.origin(...options.origins);
    return session;
}
function performServerHandshake(socket, options = {}) {
    validateOptions(options);
    return serverSession(socket, options);
}
function connect(authority, options = {}, listener) {
    if (typeof options === "function") {
        listener = options;
        options = {};
    }
    validateOptions(options);
    const target = typeof authority === "string" ? new URLClass(authority) : authority;
    const protocol = target.protocol || options.protocol || "https:";
    if (protocol !== "http:" && protocol !== "https:")
        throw codedError(
            "ERR_HTTP2_UNSUPPORTED_PROTOCOL",
            'protocol "' + protocol + '" is unsupported.'
        );
    const secure = protocol === "https:";
    const host = options.host ?? target.hostname ?? "localhost";
    const port = options.port ?? (target.port || (secure ? "443" : "80"));
    const config = { ...options, host: host.replace(/^\[|\]$/g, ""), port };
    if (secure) config.ALPNProtocols = ["h2"];
    const socket = options.createConnection
        ? options.createConnection(target, options)
        : getBuiltin(secure ? "node:tls" : "node:net").connect(config);
    const session = new ClientHttp2Session(createHandle(socket, true, options), host + ":" + port);
    if (listener) session.once("connect", listener);
    return attach(session, socket, options);
}
const connectPromise = function (authority, options) {
    return new Promise((resolve, reject) => {
        const session = connect(authority, options, () => {
            session.off("error", reject);
            resolve(session);
        });
        session.once("error", reject);
    });
};
Object.defineProperty(connectPromise, "name", { value: "connect", configurable: true });
connect[Symbol.for("nodejs.util.promisify.custom")] = connectPromise;
export { validateOptions, serverSession, connect, performServerHandshake };
