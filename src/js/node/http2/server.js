import { kStreams, kSessions } from "./symbols.js";
import { Http2ServerRequest, Http2ServerResponse } from "./compat.js";
import { validateOptions, serverSession } from "./connection.js";
import { getBuiltin } from "../../registry.js";
import { getPackedSettings } from "../http2_settings.js";
import { accept } from "../http/server.js";
import { validateFunction } from "../validators.js";
import EventEmitter from "../events.js";

const kOptions = Symbol("options");
function http2Server(secure) {
    const Base = getBuiltin(secure ? "node:https" : "node:http").Server;
    return class extends Base {
        constructor(options = {}, listener) {
            if (!secure && typeof options === "function") {
                listener = options;
                options = {};
            }
            validateOptions(options);
            const setup = {
                ...(options.allowHTTP1 ? options.http1Options : null),
                ...options,
                allowHalfOpen: options.allowHalfOpen ?? true,
            };
            if (secure && !options.ALPNCallback)
                setup.ALPNProtocols = options.allowHTTP1 ? ["h2", "http/1.1"] : ["h2"];
            super(setup);
            const event = secure ? "secureConnection" : "connection";
            this.removeListener(event, accept);
            this._secure = secure;
            this[kOptions] = { ...options };
            this[kSessions] = new Set();
            this._Request = options.Http2ServerRequest ?? Http2ServerRequest;
            this._Response = options.Http2ServerResponse ?? Http2ServerResponse;
            this.on(event, (socket) => {
                if (secure && socket.alpnProtocol !== "h2") {
                    if (options.allowHTTP1) return accept.call(this, socket);
                    if (!this.emit("unknownProtocol", socket)) {
                        const timer = setTimeout(
                            () => socket.destroy(),
                            options.unknownProtocolTimeout ?? 10000
                        ).unref();
                        socket.once("close", () => clearTimeout(timer));
                        socket.end(
                            "HTTP/1.0 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nMissing ALPN Protocol, expected `h2` to be available.\n"
                        );
                    }
                    return;
                }
                const session = serverSession(socket, this[kOptions], this);
                this[kSessions].add(session);
                session.once("close", () => this[kSessions].delete(session));
                session.on("error", (error) => this.emit("sessionError", error, session));
                if (this.timeout)
                    session.setTimeout(this.timeout, () => {
                        if (
                            !this.emit("timeout", session) &&
                            session.listenerCount("timeout") === 0
                        )
                            session.destroy();
                    });
                this.emit("session", session);
            });
            if (listener) this.on("request", listener);
        }
        [EventEmitter.captureRejectionSymbol](error, event, stream, ...args) {
            if (event === "stream") {
                if (stream.headersSent) stream.destroy(error);
                else stream.respond({ ":status": 500 }, { endStream: true });
            } else super[EventEmitter.captureRejectionSymbol](error, event, stream, ...args);
        }
        setTimeout(value, callback) {
            if (callback !== undefined) validateFunction(callback, "callback");
            return super.setTimeout(value, callback);
        }
        updateSettings(settings) {
            getPackedSettings(settings);
            this[kOptions].settings = { ...this[kOptions].settings, ...settings };
        }
        closeIdleConnections() {
            super.closeIdleConnections();
            for (const raw of this._connections) {
                const tls = raw._tlsOwner;
                if (!tls?.destroyed) continue;
                // A destroyed TLS socket can only be flushing close_notify.
                raw._serverClose();
            }
            for (const session of this[kSessions]) {
                session._closeWhenIdle = true;
                if (!session[kStreams].size) session.close();
            }
        }
        closeAllConnections() {
            super.closeAllConnections();
            for (const session of this[kSessions]) session.destroy();
        }
    };
}
class Http2Server extends http2Server(false) {}
class Http2SecureServer extends http2Server(true) {}
function createServer(options, listener) {
    return new Http2Server(options, listener);
}
function createSecureServer(options, listener) {
    return new Http2SecureServer(options, listener);
}

export { Http2Server, Http2SecureServer, createServer, createSecureServer };
