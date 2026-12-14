import { DEFAULT_CIPHER_LIST } from "./cipher_list.js";
import { getBuiltin } from "../registry.js";
import {
    getCACertificates,
    setDefaultCACertificates,
    checkServerIdentity,
    convertALPNProtocols,
} from "./tls_helpers.js";
import netModule from "./net.js";
import { Buffer as BufferCtor } from "../node.js";

const njs = globalThis.njs;
if (!njs || !njs.tls) {
    throw new Error("nanojs:node:tls requires the async-io native TLS bridge");
}

const native = njs.tls;
const NetSocket = netModule.Socket;
const NetServer = netModule.Server;

const DEFAULT_MIN_VERSION = "TLSv1.2";
const DEFAULT_MAX_VERSION = "TLSv1.3";
const DEFAULT_HANDSHAKE_TIMEOUT = 120000;

function nodeError(info) {
    if (info instanceof Error) return info;
    const message =
        info && typeof info.message === "string" && info.message
            ? info.message
            : "TLS operation failed";
    const error = new Error(message);
    if (info && typeof info === "object") {
        if (typeof info.code === "string") error.code = info.code;
        if (info.errno !== undefined) error.errno = info.errno;
        if (typeof info.syscall === "string") error.syscall = info.syscall;
        if (info.address !== undefined) error.address = info.address;
        if (info.port !== undefined) error.port = info.port;
    }
    return error;
}

function nativeCall(fn, args, onResolve, onReject) {
    try {
        fn.apply(
            native,
            args.concat([
                onResolve,
                function (info) {
                    onReject(nodeError(info));
                },
            ])
        );
    } catch (error) {
        onReject(error);
    }
}

function nativePromise(fn, args) {
    return new Promise(function (resolve, reject) {
        nativeCall(fn, args, resolve, reject);
    });
}

function invalidArgument(message, code) {
    const error = new TypeError(message);
    error.code = code || "ERR_INVALID_ARG_VALUE";
    return error;
}

function unsupported(message) {
    const error = new Error(message);
    error.code = "ERR_NANOJS_UNSUPPORTED";
    return error;
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function rejectOptions(options, names, where) {
    for (const name of names) {
        if (hasOwn(options, name) && options[name] !== undefined && options[name] !== null) {
            throw unsupported(
                "nanojs:node:tls does not implement the '" + name + "' option for " + where
            );
        }
    }
}

function normalizePem(value, name) {
    if (typeof value === "string") return value;
    if (value instanceof Uint8Array) return BufferCtor.from(value).toString("utf8");
    if (Array.isArray(value)) {
        return value
            .map(function (item) {
                return normalizePem(item, name);
            })
            .join("\n");
    }
    throw invalidArgument(
        "The option '" + name + "' must be a PEM string, Buffer, or array of those",
        "ERR_INVALID_ARG_TYPE"
    );
}

function normalizePort(value, name) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        const error = new RangeError("The argument '" + name + "' must be >= 0 and <= 65535");
        error.code = "ERR_SOCKET_BAD_PORT";
        throw error;
    }
    return port;
}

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

function normalizeFamily(value) {
    if (value === undefined || value === null || value === 0 || value === "0") return 0;
    const family = Number(value);
    if (family !== 4 && family !== 6) {
        throw invalidArgument("The option 'family' must be 0, 4, or 6", "ERR_INVALID_ARG_VALUE");
    }
    return family;
}

function normalizeVersion(value, fallback, name) {
    if (value === undefined || value === null) return fallback;
    if (value === "TLSv1.2" || value === "TLSv1.3") return value;
    throw unsupported(
        "nanojs:node:tls supports only TLSv1.2 and TLSv1.3 for '" +
            name +
            "'; received " +
            String(value)
    );
}

function normalizeAlpn(value) {
    if (value === undefined || value === null) return [];
    if (typeof value === "string") value = BufferCtor.from(value, "utf8");
    if (value instanceof Uint8Array) {
        const output = [];
        let offset = 0;
        while (offset < value.length) {
            const length = value[offset];
            offset += 1;
            if (length === 0 || offset + length > value.length) {
                throw invalidArgument(
                    "The option 'ALPNProtocols' contains an invalid length-prefixed protocol list",
                    "ERR_INVALID_ARG_VALUE"
                );
            }
            output.push(BufferCtor.from(value.subarray(offset, offset + length)));
            offset += length;
        }
        return output;
    }
    if (Array.isArray(value)) {
        return value.map(function (item) {
            let protocol;
            if (typeof item === "string") protocol = BufferCtor.from(item, "utf8");
            else if (item instanceof Uint8Array) protocol = BufferCtor.from(item);
            else {
                throw invalidArgument(
                    "Each ALPN protocol must be a string or Buffer",
                    "ERR_INVALID_ARG_TYPE"
                );
            }
            if (protocol.length === 0 || protocol.length > 255) {
                throw invalidArgument(
                    "Each ALPN protocol must be 1 to 255 bytes",
                    "ERR_INVALID_ARG_VALUE"
                );
            }
            return protocol;
        });
    }
    throw invalidArgument(
        "The option 'ALPNProtocols' must be an array of strings/Buffers or a length-prefixed Buffer",
        "ERR_INVALID_ARG_TYPE"
    );
}

function normalizeHandshakeTimeout(value) {
    if (value === undefined || value === null) return DEFAULT_HANDSHAKE_TIMEOUT;
    const timeout = Number(value);
    if (!Number.isFinite(timeout) || timeout < 0) {
        throw invalidArgument(
            "The option 'handshakeTimeout' must be a non-negative number",
            "ERR_OUT_OF_RANGE"
        );
    }
    return timeout === 0 ? DEFAULT_HANDSHAKE_TIMEOUT : timeout;
}

function normalizeConnectArgs(args) {
    let options;
    let callback;
    const first = args[0];
    if (first !== null && typeof first === "object") {
        options = {};
        for (const key of Object.keys(first)) options[key] = first[key];
        if (typeof args[1] === "function") callback = args[1];
    } else if (typeof first === "string" && !/^\d+$/.test(first)) {
        throw unsupported("nanojs:node:tls does not support Unix-domain or pipe TLS connections");
    } else {
        let index = 1;
        let host;
        if (typeof args[index] === "string") {
            host = args[index];
            index += 1;
        }
        if (args[index] !== null && typeof args[index] === "object") {
            options = {};
            for (const key of Object.keys(args[index])) options[key] = args[index][key];
            index += 1;
        } else {
            options = {};
        }
        options.port = first;
        if (host !== undefined) options.host = host;
        if (typeof args[index] === "function") callback = args[index];
    }
    if (options.path !== undefined) {
        throw unsupported("nanojs:node:tls does not support Unix-domain or pipe TLS connections");
    }
    if (options.socket !== undefined) {
        throw unsupported(
            "nanojs:node:tls does not support wrapping an existing socket; use tls.connect()"
        );
    }
    if (options.port === undefined) {
        throw invalidArgument("The 'options.port' property is required", "ERR_MISSING_ARGS");
    }
    options.port = normalizePort(options.port, "options.port");
    options.host =
        options.host === undefined || options.host === null || options.host === ""
            ? "localhost"
            : String(options.host);
    options.family = normalizeFamily(options.family);
    return { options: options, callback: callback };
}

function normalizeListenArgs(args) {
    let options;
    let callback;
    const first = args[0];
    if (first !== null && typeof first === "object") {
        options = {};
        for (const key of Object.keys(first)) options[key] = first[key];
        if (typeof args[1] === "function") callback = args[1];
    } else if (typeof first === "string" && !/^\d+$/.test(first)) {
        throw unsupported("nanojs:node:tls does not support Unix-domain or pipe TLS servers");
    } else {
        options = { port: first };
        let index = 1;
        if (typeof args[index] === "string") {
            options.host = args[index];
            index += 1;
        }
        if (typeof args[index] === "number") {
            options.backlog = args[index];
            index += 1;
        }
        if (typeof args[index] === "function") callback = args[index];
    }
    if (options.path !== undefined) {
        throw unsupported("nanojs:node:tls does not support Unix-domain or pipe TLS servers");
    }
    if (options.port === undefined) {
        throw invalidArgument("The 'options.port' property is required", "ERR_MISSING_ARGS");
    }
    options.port = normalizePort(options.port, "options.port");
    options.host =
        options.host === undefined || options.host === null || options.host === ""
            ? "127.0.0.1"
            : String(options.host);
    options.backlog = normalizeBacklog(options.backlog);
    return { options: options, callback: callback };
}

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

function secureContextId(options) {
    const context = options.secureContext;
    if (context === undefined || context === null) return undefined;
    if (context instanceof SecureContext) return context._njsContextId;
    if (context && typeof context._njsContextId === "number") return context._njsContextId;
    throw invalidArgument(
        "The option 'secureContext' must be a tls.SecureContext",
        "ERR_INVALID_ARG_TYPE"
    );
}

class SecureContext {
    constructor(contextId) {
        Object.defineProperty(this, "_njsContextId", {
            configurable: false,
            enumerable: false,
            writable: false,
            value: contextId,
        });
        Object.defineProperty(this, "context", {
            configurable: false,
            enumerable: false,
            get: function () {
                return contextId;
            },
        });
    }
}

function createSecureContext(options) {
    options = options && typeof options === "object" ? options : {};
    const cert =
        options.cert === undefined || options.cert === null
            ? null
            : normalizePem(options.cert, "cert");
    const key =
        options.key === undefined || options.key === null ? null : normalizePem(options.key, "key");
    const ca =
        options.ca === undefined || options.ca === null ? null : normalizePem(options.ca, "ca");
    return new SecureContext(native._createContext(cert, key, ca));
}

class TLSSocket extends NetSocket {
    constructor(socket, options) {
        let internal = null;
        if (socket && typeof socket === "object" && socket.__njsInternalTls === true) {
            internal = socket;
            options = undefined;
        } else if (socket !== undefined && socket !== null) {
            throw unsupported(
                "nanojs:node:tls does not support wrapping an existing net.Socket with new TLSSocket(socket); use tls.connect() or tls.createServer()"
            );
        }

        const allowHalfOpen = internal
            ? Boolean(internal.allowHalfOpen)
            : Boolean(options && options.allowHalfOpen);
        const baseOptions = {
            allowHalfOpen: allowHalfOpen,
            unix: false,
        };
        if (internal && internal.handle !== undefined && internal.handle !== null) {
            baseOptions.handle = internal.handle;
            baseOptions.remoteAddress = internal.remoteAddress;
            baseOptions.remoteFamily = internal.remoteFamily;
            baseOptions.remotePort = internal.remotePort;
            baseOptions.localAddress = internal.localAddress;
            baseOptions.localFamily = internal.localFamily;
            baseOptions.localPort = internal.localPort;
        }
        super(baseOptions);

        this.encrypted = true;
        this.secureConnecting = false;
        this._njsTlsSecure = false;
        this._njsTlsInfo = null;
        this._njsPeerCertificate = null;
        this.alpnProtocol = false;
        this.authorized = false;
        this.authorizationError = null;

        if (internal && internal.handle !== undefined && internal.handle !== null) {
            this.readyState = "open";
            this._njsTlsSecure = true;
            this._njsAttachTls(internal.tlsInfo);
        }
        this._njsTls = true;
    }

    _njsAttachTls(info) {
        if (!info || typeof info !== "object") return;
        this._njsTlsInfo = info;
        this.alpnProtocol = info.alpnProtocol === undefined ? false : info.alpnProtocol;
        this.authorized = Boolean(info.authorized);
        this.authorizationError =
            info.authorizationError === undefined ? null : info.authorizationError;
        if (info.peerCertificate !== undefined && info.peerCertificate !== null) {
            this._njsPeerCertificate = BufferCtor.from(info.peerCertificate);
        }
    }

    connect() {
        const parsed = normalizeConnectArgs(arguments);
        const options = parsed.options;
        if (this._handle !== null || this.connecting) {
            const error = new Error("Socket is already connected");
            error.code = "ERR_SOCKET_IS_CONNECTED";
            throw error;
        }
        if (this._njsIsDestroyed()) {
            const error = new Error("Socket has been destroyed");
            error.code = "ERR_SOCKET_CLOSED";
            throw error;
        }
        if (options.rejectUnauthorized === false) {
            throw unsupported(
                "nanojs:node:tls cannot disable certificate verification (rejectUnauthorized: false is unsupported)"
            );
        }
        const verify = options.checkServerIdentity;
        if (verify !== undefined && typeof verify !== "function") {
            throw invalidArgument("checkServerIdentity must be a function", "ERR_INVALID_ARG_TYPE");
        }
        rejectOptions(
            options,
            [
                "pskCallback",
                "session",
                "key",
                "cert",
                "pfx",
                "passphrase",
                "requestCert",
                "secureOptions",
                "ciphers",
                "sigalgs",
                "clientCertEngine",
                "privateKeyEngine",
                "privateKeyIdentifier",
                "dhparam",
                "ecdhCurve",
                "localAddress",
                "localPort",
            ],
            "tls.connect()"
        );

        const ca =
            options.ca === undefined || options.ca === null ? null : normalizePem(options.ca, "ca");
        const contextId = secureContextId(options);
        const alpn = normalizeAlpn(options.ALPNProtocols);
        const minVersion = normalizeVersion(options.minVersion, DEFAULT_MIN_VERSION, "minVersion");
        const maxVersion = normalizeVersion(options.maxVersion, DEFAULT_MAX_VERSION, "maxVersion");
        const handshakeTimeout = normalizeHandshakeTimeout(options.handshakeTimeout);

        if (parsed.callback) this.once("secureConnect", parsed.callback);
        if (options.allowHalfOpen !== undefined) {
            this.allowHalfOpen = Boolean(options.allowHalfOpen);
            this._allowHalfOpen = this.allowHalfOpen;
        }
        if (options.timeout !== undefined) this.setTimeout(options.timeout);
        if (options.keepAlive !== undefined || options.keepAliveInitialDelay !== undefined) {
            this._njsKeepAlive = {
                enable: options.keepAlive === undefined ? true : Boolean(options.keepAlive),
                delay: Number(options.keepAliveInitialDelay) || 0,
            };
        }
        if (options.noDelay !== undefined) this._njsNoDelay = Boolean(options.noDelay);
        this._njsRefed = options.ref === false ? false : true;

        const id = native._createSocket();
        this._handle = id;
        this.connecting = true;
        this.readyState = "connecting";
        this.secureConnecting = true;

        const connected = (info) => {
            if (this._njsIsDestroyed() || this._handle !== id) return;
            this._njsAttachAddresses(info);
            this._njsAttachTls(info);
            // rustls already verified the chain and host. A user callback
            // may impose further checks before any application data flows.
            if (verify) {
                try {
                    const error = verify(
                        options.servername || options.host,
                        this.getPeerCertificate()
                    );
                    if (error) return failed(error);
                } catch (error) {
                    return failed(error);
                }
                if (this._njsIsDestroyed()) return;
            }
            this.connecting = false;
            this.readyState = "open";
            this.secureConnecting = false;
            this._njsTlsSecure = true;
            this._njsApplyConnectedOptions();
            this._njsFlushConnected();
            this.emit("connect");
            this.emit("secureConnect");
        };
        const failed = (error) => {
            if (this._njsIsDestroyed() || this._handle !== id) return;
            this.connecting = false;
            this.readyState = "closed";
            this.secureConnecting = false;
            this.authorized = false;
            this.authorizationError = error?.code || error?.message;
            try {
                native._destroy(id);
            } catch (_) {
                // A synchronous option error never scheduled native work.
            }
            this._handle = null;
            this._njsPendingWrite = null;
            this._njsPendingFinal = null;
            this._njsWantRead = false;
            this.destroy(error);
        };

        nativeCall(
            native._connect,
            [
                id,
                {
                    host: options.host,
                    port: options.port,
                    servername:
                        options.servername === undefined || options.servername === null
                            ? null
                            : String(options.servername),
                    ca: ca,
                    contextId: contextId === undefined ? null : contextId,
                    alpn: alpn,
                    minVersion: minVersion,
                    maxVersion: maxVersion,
                    rejectUnauthorized: true,
                    family: options.family || 0,
                    handshakeTimeout: handshakeTimeout,
                },
            ],
            connected,
            failed
        );
        if (!this._njsRefed) native._setRef(id, false);
        return this;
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
        const limit = Number.isFinite(size) && size > 0 ? Math.min(Math.trunc(size), 65536) : 65536;
        this._njsReadPending = true;

        nativeCall(
            native._read,
            [id, limit],
            (result) => {
                this._njsReadPending = false;
                if (this._njsIsDestroyed() || this._handle !== id) return;
                this._njsTouch();
                if (result.eof) {
                    this._njsEOF = true;
                    this.push(null);
                    return;
                }
                const data = BufferCtor.from(result.data);
                this.bytesRead += data.length;
                this.push(data);
            },
            (error) => {
                this._njsReadPending = false;
                if (this._njsIsDestroyed() || this._handle !== id) return;
                this.destroy(error);
            }
        );
    }

    _njsWrite(chunk, encoding, callback) {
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
            const error = new Error("Socket has been closed");
            error.code = "ERR_SOCKET_CLOSED";
            callback(error);
            return;
        }

        const id = this._handle;
        nativeCall(
            native._write,
            [id, data],
            () => {
                if (this._njsIsDestroyed()) {
                    callback();
                    return;
                }
                this._njsTouch();
                this.bytesWritten += data.length;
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

    _njsDoFinal(callback) {
        if (this._handle === null) {
            callback();
            return;
        }
        const id = this._handle;
        nativeCall(
            native._shutdown,
            [id],
            () => {
                callback();
            },
            (error) => {
                if (this._njsIsDestroyed()) callback();
                else callback(error);
            }
        );
    }

    _njsDestroy(error, callback) {
        this._njsDestroyed = true;
        this._njsEOF = true;
        this.readyState = "closed";
        this.secureConnecting = false;
        this._njsClearTimeout();
        this.connecting = false;
        this._njsPendingWrite = null;
        this._njsPendingFinal = null;
        this._njsWantRead = false;
        const id = this._handle;
        this._handle = null;
        if (id !== null) {
            try {
                native._destroy(id);
            } catch (_) {
                // The TLS state is already gone.
            }
        }
        callback(error);
    }

    setNoDelay(noDelay) {
        this._njsNoDelay = noDelay === undefined ? true : Boolean(noDelay);
        if (this._handle !== null) {
            try {
                native._setNoDelay(this._handle, this._njsNoDelay);
            } catch (_) {
                // A socket that just closed cannot change TCP options.
            }
        }
        return this;
    }

    setKeepAlive(enable, initialDelay) {
        const delay = initialDelay === undefined ? 0 : Number(initialDelay);
        if (!Number.isFinite(delay) || delay < 0) {
            throw invalidArgument(
                "The argument 'initialDelay' must be a non-negative number",
                "ERR_OUT_OF_RANGE"
            );
        }
        this._njsKeepAlive = { enable: Boolean(enable), delay: delay };
        if (this._handle !== null) {
            try {
                native._setKeepAlive(this._handle, Boolean(enable), delay);
            } catch (_) {
                // A socket that just closed cannot change TCP options.
            }
        }
        return this;
    }

    ref() {
        this._njsRefed = true;
        if (this._handle !== null) native._setRef(this._handle, true);
        return this;
    }

    unref() {
        this._njsRefed = false;
        if (this._handle !== null) native._setRef(this._handle, false);
        return this;
    }

    hasRef() {
        if (this._handle !== null) return native._hasRef(this._handle);
        return this._njsRefed;
    }

    getProtocol() {
        return this._njsTlsInfo && typeof this._njsTlsInfo.protocol === "string"
            ? this._njsTlsInfo.protocol
            : null;
    }

    getCipher() {
        const cipher = this._njsTlsInfo && this._njsTlsInfo.cipher;
        if (!cipher) return null;
        return {
            name: cipher.name,
            standardName: cipher.standardName,
            version: cipher.version,
        };
    }

    getPeerCertificate(_detailed) {
        if (this._njsPeerCertificate === null) return {};
        const raw = this._njsPeerCertificate;
        const { X509Certificate } = getBuiltin("node:crypto");
        const cert = new X509Certificate(raw);
        return {
            raw,
            subject: { CN: cert._subjectValue("CN") },
            subjectaltname: cert.subjectAltName,
            valid_from: cert.validFrom,
            valid_to: cert.validTo,
            serialNumber: cert.serialNumber,
        };
    }

    getALPNProtocol() {
        return this.alpnProtocol === undefined ? false : this.alpnProtocol;
    }

    isSessionReused() {
        return false;
    }
}

function serverContextId(options) {
    if (options.secureContext !== undefined && options.secureContext !== null) {
        return secureContextId(options);
    }
    const cert =
        options.cert === undefined || options.cert === null
            ? null
            : normalizePem(options.cert, "cert");
    const key =
        options.key === undefined || options.key === null ? null : normalizePem(options.key, "key");
    const ca =
        options.ca === undefined || options.ca === null ? null : normalizePem(options.ca, "ca");
    return native._createContext(cert, key, ca);
}

class Server extends NetServer {
    constructor(options, secureConnectionListener) {
        if (typeof options === "function") {
            secureConnectionListener = options;
            options = {};
        }
        options = options && typeof options === "object" ? options : {};
        super({ allowHalfOpen: Boolean(options.allowHalfOpen) }, undefined);
        this._tlsOptions = options;
        this._tlsContextId = null;
        this._njsHandshakes = 0;
        this._njsHandshakeWaiters = [];
        this._runTlsAcceptLoop = this._runTlsAcceptLoop.bind(this);
        if (typeof secureConnectionListener === "function") {
            this.on("secureConnection", secureConnectionListener);
        }
    }

    listen() {
        const parsed = normalizeListenArgs(arguments);
        const options = parsed.options;
        if (this.listening || this._binding) {
            const error = new Error("Listen method has been called more than once without closing");
            error.code = "ERR_SERVER_ALREADY_LISTEN";
            throw error;
        }
        if (this._closing) {
            const error = new Error("Server is closing");
            error.code = "ERR_SERVER_NOT_RUNNING";
            throw error;
        }

        const tlsOptions = this._tlsOptions;
        rejectOptions(
            tlsOptions,
            [
                "requestCert",
                "SNICallback",
                "pskCallback",
                "ALPNCallback",
                "pfx",
                "passphrase",
                "requestOCSP",
                "clientCertEngine",
                "privateKeyEngine",
                "privateKeyIdentifier",
                "dhparam",
                "ciphers",
                "ecdhCurve",
                "secureOptions",
                "sessionIdContext",
                "ticketKeys",
            ],
            "tls.Server"
        );
        const alpn = normalizeAlpn(tlsOptions.ALPNProtocols);
        const minVersion = normalizeVersion(
            tlsOptions.minVersion,
            DEFAULT_MIN_VERSION,
            "minVersion"
        );
        const maxVersion = normalizeVersion(
            tlsOptions.maxVersion,
            DEFAULT_MAX_VERSION,
            "maxVersion"
        );
        const handshakeTimeout = normalizeHandshakeTimeout(tlsOptions.handshakeTimeout);
        this._tlsContextId =
            this._tlsContextId === null ? serverContextId(tlsOptions) : this._tlsContextId;

        const id = native._createServer();
        this._handle = id;
        this._binding = true;
        this._closeEmitted = false;
        this._closeCallbacks.length = 0;

        const bound = (info) => {
            this._binding = false;
            if (this._handle !== id) {
                try {
                    native._closeServer(id);
                } catch (_) {
                    // Already closed while binding.
                }
                if (this._closing) this._finishClose();
                return;
            }
            this._address =
                typeof info === "string"
                    ? info
                    : {
                          address: info.address,
                          family: info.family,
                          port: info.port,
                      };
            this.listening = true;
            this.emit("listening");
            if (typeof parsed.callback === "function") parsed.callback();
            this._runTlsAcceptLoop();
        };
        const bindFailed = (error) => {
            const stale = this._handle !== id;
            this._binding = false;
            if (!stale) {
                try {
                    native._closeServer(id);
                } catch (_) {
                    // A synchronous option error never scheduled native work.
                }
                this._handle = null;
                this.listening = false;
                this._address = null;
            }
            if (this._closing) {
                this._finishClose();
                return;
            }
            if (stale) return;
            this.emit("error", error);
        };
        nativeCall(
            native._bind,
            [
                id,
                {
                    host: options.host,
                    port: options.port,
                    backlog: options.backlog,
                    contextId: this._tlsContextId,
                    alpn: alpn,
                    minVersion: minVersion,
                    maxVersion: maxVersion,
                    handshakeTimeout: handshakeTimeout,
                },
            ],
            bound,
            bindFailed
        );
        if (!this._njsRefed) native._setRef(id, false);
        return this;
    }

    async _runTlsAcceptLoop() {
        while (this.listening) {
            while (this.listening && this._njsHandshakes >= 64) {
                await new Promise((resolve) => this._njsHandshakeWaiters.push(resolve));
            }
            if (!this.listening) break;
            const id = this._handle;
            if (id === null) break;
            let raw;
            try {
                raw = await nativePromise(native._accept, [id]);
            } catch (error) {
                if (!this.listening) break;
                this.listening = false;
                this._address = null;
                this.emit("error", error);
                break;
            }
            if (!this.listening) {
                try {
                    native._dropRaw(id, raw.rawId);
                } catch (_) {
                    // Server closed between accept and dispatch.
                }
                break;
            }
            this._njsHandshakes += 1;
            this._handleTlsHandshake(id, raw)
                .catch((error) => {
                    if (this.listening) {
                        this.emit("tlsClientError", error, this._failedTlsSocket(raw));
                    }
                })
                .finally(() => {
                    this._njsHandshakes -= 1;
                    const waiter = this._njsHandshakeWaiters.shift();
                    if (waiter) waiter();
                });
        }
        this._maybeFinishClose();
    }

    async _handleTlsHandshake(serverId, raw) {
        let info;
        try {
            info = await nativePromise(native._handshake, [serverId, raw.rawId]);
        } catch (error) {
            if (this.listening) {
                this.emit("tlsClientError", error, this._failedTlsSocket(raw));
            }
            return;
        }
        if (!this.listening) {
            if (info && info.id !== undefined) {
                try {
                    native._destroy(info.id);
                } catch (_) {
                    // Server closed after the handshake completed.
                }
            }
            return;
        }
        if (info.handshakeError) {
            const error = nodeError(info.error);
            this.emit("tlsClientError", error, this._failedTlsSocket(info));
            return;
        }
        const socket = new TLSSocket({
            __njsInternalTls: true,
            handle: info.id,
            allowHalfOpen: this.allowHalfOpen,
            tlsInfo: info,
            remoteAddress: info.remoteAddress,
            remoteFamily: info.remoteFamily,
            remotePort: info.remotePort,
            localAddress: info.localAddress,
            localFamily: info.localFamily,
            localPort: info.localPort,
        });
        socket.server = this;
        this._connections.add(socket);
        socket.once("close", () => {
            this._connections.delete(socket);
            this._maybeFinishClose();
        });
        this.emit("secureConnection", socket);
    }

    _njsWakeHandshakeWaiters() {
        const waiters = this._njsHandshakeWaiters.splice(0);
        for (const waiter of waiters) waiter();
    }

    _failedTlsSocket(info) {
        const socket = new TLSSocket({
            __njsInternalTls: true,
            handle: null,
            allowHalfOpen: false,
            remoteAddress: info.remoteAddress,
            remoteFamily: info.remoteFamily,
            remotePort: info.remotePort,
            localAddress: info.localAddress,
            localFamily: info.localFamily,
            localPort: info.localPort,
        });
        socket._njsDestroyed = true;
        socket.readyState = "closed";
        return socket;
    }

    close(callback) {
        if (!this.listening && !this._binding) {
            if (this._closing) {
                if (typeof callback === "function") this._closeCallbacks.push(callback);
                return this;
            }
            const error = new Error("Server is not running");
            error.code = "ERR_SERVER_NOT_RUNNING";
            if (typeof callback === "function") {
                queueMicrotask(() => callback(error));
            }
            return this;
        }
        if (typeof callback === "function") this._closeCallbacks.push(callback);
        if (this._closing) return this;

        this._closing = true;
        this.listening = false;
        this._address = null;
        const id = this._handle;
        this._handle = null;
        if (id !== null) {
            try {
                native._closeServer(id);
            } catch (_) {
                // The listener is already gone.
            }
        }
        this._njsWakeHandshakeWaiters();
        if (!this._binding) {
            queueMicrotask(() => this._maybeFinishClose());
        }
        return this;
    }

    ref() {
        this._njsRefed = true;
        if (this._handle !== null) native._setRef(this._handle, true);
        return this;
    }

    unref() {
        this._njsRefed = false;
        if (this._handle !== null) native._setRef(this._handle, false);
        return this;
    }

    hasRef() {
        if (this._handle !== null) return native._hasRef(this._handle);
        return this._njsRefed;
    }
}

function connect() {
    const socket = new TLSSocket();
    socket.connect.apply(socket, arguments);
    return socket;
}

function createServer(options, secureConnectionListener) {
    return new Server(options, secureConnectionListener);
}

function getCiphers() {
    return native
        ._cipherSuites()
        .map((name) => name.toLowerCase())
        .sort();
}

function getCertificateCompressionAlgorithms() {
    return native._certificateCompression();
}

const tls = {
    CLIENT_RENEG_LIMIT: 3,
    CLIENT_RENEG_WINDOW: 600,
    DEFAULT_CIPHERS: DEFAULT_CIPHER_LIST,
    DEFAULT_ECDH_CURVE: "auto",
    getCiphers,
    getCertificateCompressionAlgorithms,
    get rootCertificates() {
        return getCACertificates("bundled");
    },
    getCACertificates,
    setDefaultCACertificates,
    convertALPNProtocols,
    checkServerIdentity,
    connect: connect,
    createServer: createServer,
    createSecureContext: createSecureContext,
    TLSSocket: TLSSocket,
    Server: Server,
    SecureContext: SecureContext,
    DEFAULT_MIN_VERSION: DEFAULT_MIN_VERSION,
    DEFAULT_MAX_VERSION: DEFAULT_MAX_VERSION,
};

export default tls;
