import { Server as NetServer } from "../net/server.js";
import { clusterIO } from "../ipc.js";
import EventEmitter from "../events.js";
import { callableConstructor } from "../compat_helpers.js";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { Buffer } from "../buffer.js";
import { TLSSocket } from "./socket.js";
import { getContext, SecureContext, alpn } from "./context.js";
import { getBuiltin } from "../../registry.js";
class Server extends NetServer {
    constructor(options = {}, listener) {
        if (typeof options === "function") {
            listener = options;
            options = {};
        }
        options ??= {};
        super(options);
        this._contexts = [];
        this._handshakes = new Set();
        this.requestCert = options.requestCert === true;
        this.rejectUnauthorized = options.rejectUnauthorized !== false;
        alpn(options);
        this._tlsOptions = options;
        this.setSecureContext(options);
        clusterIO.settings.set(this, {
            get: () => this.getTicketKeys().toString("base64"),
            set: (value) => this.setTicketKeys(Buffer.from(value, "base64")),
        });
        this.on("connection", this._acceptTLS);
        if (listener) this.on("secureConnection", listener);
    }
    [EventEmitter.captureRejectionSymbol](error, event, socket) {
        if (event === "secureConnection") socket.destroy(error);
        else super[EventEmitter.captureRejectionSymbol](error, event, socket);
    }
    setSecureContext(options = {}) {
        const context = getContext({
            ...options,
            honorCipherOrder: options.honorCipherOrder ?? true,
        });
        this._sharedCreds = context;
        this.setTicketKeys(options.ticketKeys ?? getBuiltin("crypto").randomBytes(48));
    }
    addContext(name, options) {
        if (!name) throw codedError("ERR_TLS_REQUIRED_SERVER_NAME", "Must give a servername");
        const context = options instanceof SecureContext ? options : getContext(options);
        this._contexts.unshift([String(name).toLowerCase(), context]);
    }
    _selectContext(name) {
        if (!name) return;
        name = name.toLowerCase();
        for (const [host, context] of this._contexts) {
            if (
                host === name ||
                (host.startsWith("*.") &&
                    name.includes(".") &&
                    host.slice(1) === name.slice(name.indexOf(".")))
            )
                return context;
        }
    }
    _acceptTLS(raw) {
        const socket = new TLSSocket(raw, {
            ...this._tlsOptions,
            server: this,
            isServer: true,
            secureContext: this._sharedCreds,
            requestCert: this.requestCert,
            rejectUnauthorized: this.rejectUnauthorized,
        });
        this._handshakes.add(socket);
        const timeout = this._tlsOptions.handshakeTimeout ?? 120000;
        const timer =
            timeout > 0
                ? setTimeout(
                      () =>
                          socket.destroy(
                              codedError("ERR_TLS_HANDSHAKE_TIMEOUT", "TLS handshake timeout")
                          ),
                      timeout
                  ).unref()
                : null;
        const done = () => {
            if (timer) clearTimeout(timer);
            this._handshakes.delete(socket);
        };
        const onError = (error) => {
            done();
            this.emit("tlsClientError", error, socket);
        };
        socket.once("error", onError);
        socket.once("close", done);
        if (this.listenerCount("keylog"))
            socket.on("keylog", (line) => this.emit("keylog", line, socket));
        socket.once("secure", () => {
            done();
            socket.removeListener("error", onError);
            if (this.pauseOnConnect) socket.pause();
            this.emit("secureConnection", socket);
        });
        raw.resume();
    }
    close(callback) {
        if (typeof callback === "function")
            for (const socket of this._handshakes) if (!socket._parent.bytesRead) socket.destroy();
        return super.close(callback);
    }
    getTicketKeys() {
        return Buffer.from(this._ticketKeys);
    }
    setTicketKeys(value) {
        if (!ArrayBuffer.isView(value))
            throw invalidArgType("buf", ["Buffer", "TypedArray", "DataView"], value);
        if (value.byteLength !== 48)
            throw invalidArgValue("buf", value, "Session ticket keys must be a 48-byte buffer");
        this._ticketKeys = Buffer.from(
            new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        );
        this._sharedCreds.context.handle.tickets(this._ticketKeys);
    }
}
export function createServer(options, listener) {
    return new Server(options, listener);
}
const PublicServer = callableConstructor(Server);
export { PublicServer as Server };
