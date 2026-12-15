import { clusterIO } from "./ipc.js";
import native from "njs:native/http";
import { codedError, validateInteger, validateFunction } from "./errors.js";
import { callableConstructor, listenPort } from "./compat_helpers.js";
import { Buffer } from "./buffer.js";
import Stream, { Readable } from "./stream.js";
import webPlatform from "../web_platform.js";
import EventEmitter from "./events.js";
import { getBuiltin } from "../registry.js";

// node:http is only mounted when both the `node` and `async-io` features are
// enabled; the native object exposes HTTP/1.1 framing driven by async-io.
let agentId = 0;
const settings = {};

// node:http and node:https share one implementation. The factory keeps the
// module-local classes and parameter normalization separate while differing
// only in protocol defaults, TLS options, and the native transport entry
// points.
function createHttpModule(config) {
    const protocolName = config.protocol;
    const defaultPort = config.defaultPort;
    const secure = Boolean(config.secure);
    const sendRequest = config.clientRequest;
    const listenServer = config.serverListen;

    const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    const INVALID_HEADER_CHARS = /[^\t\x20-\x7e\x80-\xff]/;

    const STATUS_CODES = {
        100: "Continue",
        101: "Switching Protocols",
        102: "Processing",
        103: "Early Hints",
        200: "OK",
        201: "Created",
        202: "Accepted",
        203: "Non-Authoritative Information",
        204: "No Content",
        205: "Reset Content",
        206: "Partial Content",
        207: "Multi-Status",
        208: "Already Reported",
        226: "IM Used",
        300: "Multiple Choices",
        301: "Moved Permanently",
        302: "Found",
        303: "See Other",
        304: "Not Modified",
        305: "Use Proxy",
        307: "Temporary Redirect",
        308: "Permanent Redirect",
        400: "Bad Request",
        401: "Unauthorized",
        402: "Payment Required",
        403: "Forbidden",
        404: "Not Found",
        405: "Method Not Allowed",
        406: "Not Acceptable",
        407: "Proxy Authentication Required",
        408: "Request Timeout",
        409: "Conflict",
        410: "Gone",
        411: "Length Required",
        412: "Precondition Failed",
        413: "Payload Too Large",
        414: "URI Too Long",
        415: "Unsupported Media Type",
        416: "Range Not Satisfiable",
        417: "Expectation Failed",
        418: "I'm a Teapot",
        421: "Misdirected Request",
        422: "Unprocessable Entity",
        423: "Locked",
        424: "Failed Dependency",
        425: "Too Early",
        426: "Upgrade Required",
        428: "Precondition Required",
        429: "Too Many Requests",
        431: "Request Header Fields Too Large",
        451: "Unavailable For Legal Reasons",
        500: "Internal Server Error",
        501: "Not Implemented",
        502: "Bad Gateway",
        503: "Service Unavailable",
        504: "Gateway Timeout",
        505: "HTTP Version Not Supported",
        506: "Variant Also Negotiates",
        507: "Insufficient Storage",
        508: "Loop Detected",
        509: "Bandwidth Limit Exceeded",
        510: "Not Extended",
        511: "Network Authentication Required",
    };

    const METHODS = [
        "ACL",
        "BIND",
        "CHECKOUT",
        "CONNECT",
        "COPY",
        "DELETE",
        "GET",
        "HEAD",
        "LINK",
        "LOCK",
        "M-SEARCH",
        "MERGE",
        "MKACTIVITY",
        "MKCALENDAR",
        "MKCOL",
        "MOVE",
        "NOTIFY",
        "OPTIONS",
        "PATCH",
        "POST",
        "PROPFIND",
        "PROPPATCH",
        "PURGE",
        "PUT",
        "REPORT",
        "SEARCH",
        "SOURCE",
        "SUBSCRIBE",
        "TRACE",
        "UNBIND",
        "UNLINK",
        "UNLOCK",
        "UNSUBSCRIBE",
    ];

    function validateHeaderName(name) {
        if (typeof name !== "string") {
            throw codedError(
                "ERR_INVALID_HTTP_TOKEN",
                "Header name must be a valid HTTP token",
                TypeError
            );
        }
        if (!TOKEN.test(name)) {
            throw codedError(
                "ERR_INVALID_HTTP_TOKEN",
                "Header name must be a valid HTTP token: " + JSON.stringify(name),
                TypeError
            );
        }
    }

    function validateHeaderValue(name, value) {
        if (value === undefined) {
            throw codedError(
                "ERR_HTTP_INVALID_HEADER_VALUE",
                'Invalid value "undefined" for header "' + name + '"',
                TypeError
            );
        }
        const text = String(value);
        if (INVALID_HEADER_CHARS.test(text)) {
            throw codedError(
                "ERR_INVALID_CHAR",
                'Invalid character in header content ["' + name + '"]',
                TypeError
            );
        }
    }

    function normalizeError(error) {
        if (error instanceof Error) return error;
        const result = new Error(
            error && typeof error.message === "string" ? error.message : String(error)
        );
        if (error && typeof error.code === "string") result.code = error.code;
        return result;
    }

    function hasErrorListener(emitter) {
        return typeof emitter.listenerCount === "function" && emitter.listenerCount("error") > 0;
    }

    function requestAbortError(reason) {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        error.code = "ABORT_ERR";
        if (reason !== undefined) error.cause = reason;
        return error;
    }

    function validateClientTimeout(value) {
        if (typeof value !== "number") {
            throw codedError(
                "ERR_INVALID_ARG_TYPE",
                'The "msecs" argument must be of type number',
                TypeError
            );
        }
        if (!Number.isFinite(value) || value < 0 || value > 2147483647) {
            throw codedError(
                "ERR_OUT_OF_RANGE",
                'The value of "msecs" is out of range. It must be >= 0 && <= 2147483647. Received ' +
                    value,
                RangeError
            );
        }
        return value;
    }

    function decodeUserInfo(value) {
        try {
            return decodeURIComponent(value);
        } catch {
            return value;
        }
    }

    function highWaterMark(options) {
        const value = options?.highWaterMark ?? Stream.getDefaultHighWaterMark(false);
        validateInteger(value, "options.highWaterMark", 0);
        return value;
    }

    function toBuffer(chunk, encoding) {
        if (typeof chunk === "string") {
            return Buffer.from(chunk, encoding || "utf8");
        }
        if (Buffer.isBuffer(chunk)) return chunk;
        if (chunk instanceof Uint8Array) return Buffer.from(chunk);
        if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
        throw codedError(
            "ERR_INVALID_ARG_TYPE",
            "The chunk must be a string, Buffer, TypedArray, or ArrayBuffer",
            TypeError
        );
    }

    function entries(headers) {
        if (!Array.isArray(headers)) return Object.entries(headers);
        if (Array.isArray(headers[0])) return headers;
        if (headers.length % 2)
            throw codedError(
                "ERR_INVALID_ARG_VALUE",
                "Headers must contain name/value pairs",
                TypeError
            );
        const result = [];
        for (let i = 0; i < headers.length; i += 2) result.push([headers[i], headers[i + 1]]);
        return result;
    }

    function applyHeaders(message, headers) {
        const seen = new Set();
        for (const [name, value] of entries(headers)) {
            validateHeaderName(name);
            const key = name.toLowerCase();
            if (seen.has(key)) {
                message.appendHeader(name, value);
                message._headers.get(key).separate = true;
            } else message.setHeader(name, value);
            seen.add(key);
        }
    }

    const outgoingHeaders = {
        setHeader(name, value) {
            if (this.headersSent) {
                throw codedError(
                    "ERR_HTTP_HEADERS_SENT",
                    "Cannot set headers after they are sent to the client"
                );
            }

            validateHeaderName(name);
            if (Array.isArray(value)) {
                if (value.length === 0) {
                    throw codedError(
                        "ERR_INVALID_ARG_VALUE",
                        "Header value array must not be empty",
                        TypeError
                    );
                }
                for (const item of value) validateHeaderValue(name, item);
            } else {
                validateHeaderValue(name, value);
            }
            const lower = name.toLowerCase();
            this._headers.set(lower, {
                name: name,
                value,
            });
            return this;
        },
        appendHeader(name, value) {
            if (this.headersSent)
                throw codedError(
                    "ERR_HTTP_HEADERS_SENT",
                    "Cannot append headers after they are sent"
                );
            validateHeaderName(name);
            const values = Array.isArray(value) ? value : [value];
            if (values.length === 0) {
                throw codedError(
                    "ERR_INVALID_ARG_VALUE",
                    "Header value array must not be empty",
                    TypeError
                );
            }
            for (const item of values) validateHeaderValue(name, item);
            const lower = name.toLowerCase();
            const existing = this._headers.get(lower);
            const encoded = values;
            if (!existing) {
                this.setHeader(name, value);
                return this;
            }
            if (Array.isArray(existing.value)) {
                existing.value.push(...encoded);
            } else {
                existing.value = [existing.value].concat(encoded);
            }
            return this;
        },
        getHeader(name) {
            const entry = this._headers.get(String(name).toLowerCase());
            if (!entry) return undefined;
            return Array.isArray(entry.value) ? entry.value.slice() : entry.value;
        },
        getHeaders() {
            const result = Object.create(null);
            for (const [lower, entry] of this._headers) {
                result[lower] = Array.isArray(entry.value) ? entry.value.slice() : entry.value;
            }
            return result;
        },
        getRawHeaderNames() {
            return Array.from(this._headers.values(), (entry) => entry.name);
        },
        setHeaders(headers) {
            if (this.headersSent)
                throw codedError("ERR_HTTP_HEADERS_SENT", "Cannot set headers after they are sent");
            if (typeof headers?.entries !== "function" || typeof headers?.get !== "function")
                throw codedError(
                    "ERR_INVALID_ARG_TYPE",
                    "headers must be a Headers or Map",
                    TypeError
                );
            const cookies = [];
            for (const [name, value] of headers.entries()) {
                if (String(name).toLowerCase() === "set-cookie") cookies.push(...[value].flat());
                else this.setHeader(name, value);
            }
            if (cookies.length) this.setHeader("Set-Cookie", cookies);
            return this;
        },
        getHeaderNames() {
            return Array.from(this._headers.keys());
        },
        hasHeader(name) {
            return this._headers.has(String(name).toLowerCase());
        },
        removeHeader(name) {
            if (this.headersSent) {
                throw codedError(
                    "ERR_HTTP_HEADERS_SENT",
                    "Cannot remove headers after they are sent to the client"
                );
            }
            const key = String(name).toLowerCase();
            if (key === "date") this.sendDate = false;
            if (key === "connection") this._removedConnection = true;
            this._headers.delete(key);
            return this;
        },
    };

    function headerText(name, value) {
        const text = value === undefined ? undefined : String(value);
        validateHeaderValue(name, text);
        return text;
    }

    function headerPairs(headers, unique) {
        const pairs = [];
        for (const { name, value } of headers.values()) {
            const values = (Array.isArray(value) ? value : [value]).map((item) =>
                headerText(name, item)
            );
            const key = name.toLowerCase();
            if ((key === "cookie" && !headers.get(key).separate) || unique?.has(key))
                pairs.push([name, values.join("; ")]);
            else for (const item of values) pairs.push([name, String(item)]);
        }
        return pairs;
    }

    function uniqueHeaders(names) {
        return Array.isArray(names) ? new Set(names.map((name) => name.toLowerCase())) : null;
    }

    function pemText(value, label) {
        if (typeof value === "string") return value;
        if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
            return Buffer.from(value).toString("utf8");
        }
        throw codedError(
            "ERR_INVALID_ARG_TYPE",
            label + " must be a PEM string, Buffer, or TypedArray",
            TypeError
        );
    }

    function normalizeCa(value) {
        if (Array.isArray(value)) {
            return value.map((item) => pemText(item, "ca")).join("\n");
        }
        return pemText(value, "ca");
    }

    function normalizeClientTls(options, agentOptions) {
        if (!secure) return undefined;
        const source = Object.assign({}, agentOptions || {}, options);
        if (source.key !== undefined || source.cert !== undefined || source.pfx !== undefined) {
            throw codedError(
                "ERR_NOT_SUPPORTED",
                "nanojs node:https does not support client certificates (key/cert/pfx)"
            );
        }
        if (source.rejectUnauthorized === false) {
            throw codedError(
                "ERR_NOT_SUPPORTED",
                "nanojs node:https cannot disable certificate verification"
            );
        }
        const tls = { rejectUnauthorized: source.rejectUnauthorized !== false };
        if (source.ca !== undefined && source.ca !== null) {
            tls.ca = normalizeCa(source.ca);
        }
        if (source.servername !== undefined && source.servername !== null) {
            tls.servername = String(source.servername);
        }
        return tls;
    }

    function normalizeServerTls(options) {
        if (!secure) return null;
        if (!options || typeof options !== "object" || typeof options === "function") {
            throw codedError(
                "ERR_MISSING_ARGS",
                "https.createServer requires { key, cert } PEM options",
                TypeError
            );
        }
        if (options.key === undefined || options.cert === undefined) {
            throw codedError(
                "ERR_MISSING_ARGS",
                "https.createServer requires both key and cert",
                TypeError
            );
        }
        return {
            key: pemText(options.key, "key"),
            cert: pemText(options.cert, "cert"),
        };
    }

    const singleHeaders = new Set([
        "age",
        "authorization",
        "content-length",
        "content-type",
        "etag",
        "expires",
        "from",
        "host",
        "if-modified-since",
        "if-unmodified-since",
        "last-modified",
        "location",
        "max-forwards",
        "proxy-authorization",
        "referer",
        "retry-after",
        "server",
        "user-agent",
    ]);

    function addIncomingHeader(name, value, headers, join) {
        const key = name.toLowerCase();
        if (!Object.hasOwn(headers, key)) {
            Object.defineProperty(headers, key, {
                value: key === "set-cookie" ? [value] : value,
                writable: true,
                enumerable: true,
                configurable: true,
            });
        } else if (key === "set-cookie") headers[key].push(value);
        else if (join || !singleHeaders.has(key))
            headers[key] += (key === "cookie" ? "; " : ", ") + value;
    }

    function normalizeIncomingHeaders(pairs, join) {
        const headers = {};
        const rawHeaders = [];
        for (const [name, value] of pairs) {
            rawHeaders.push(name, value);
            addIncomingHeader(name, value, headers, join);
        }
        return { headers, rawHeaders };
    }

    function distinctHeaders(raw) {
        const result = Object.create(null);
        for (let i = 0; i < raw.length; i += 2)
            (result[raw[i].toLowerCase()] ??= []).push(raw[i + 1]);
        return result;
    }

    class IncomingMessage extends Readable {
        constructor(socket) {
            super({ read() {}, highWaterMark: socket?.readableHighWaterMark });
            this.client = this.socket = socket;
            this.headers = {};
            this.rawHeaders = [];
            this.trailers = {};
            this.rawTrailers = [];
            this.complete = false;
            this.aborted = false;
            this.method = this.url = this.statusCode = this.statusMessage = null;
            this.httpVersion = this.httpVersionMajor = this.httpVersionMinor = null;
            // Also accept nanojs's original decoded-message constructor.
            if (Array.isArray(socket?.headers)) {
                this.socket = socket.socket;
                this._receive(socket);
            }
        }

        _receive(info, join, maxHeadersCount) {
            this.statusCode = info.statusCode ?? null;
            this.statusMessage = info.statusMessage ?? null;
            this.httpVersion = info.httpVersion || "1.1";
            this.httpVersionMajor = 1;
            this.httpVersionMinor = this.httpVersion === "1.0" ? 0 : 1;
            this.method = info.method ?? null;
            this.url = info.url ?? "";
            this.joinDuplicateHeaders = join;
            const pairs = info.headers || [];
            Object.assign(
                this,
                normalizeIncomingHeaders(
                    maxHeadersCount > 0 ? pairs.slice(0, maxHeadersCount) : pairs,
                    join
                )
            );
            const trailers = normalizeIncomingHeaders(info.trailers || [], join);
            this.trailers = trailers.headers;
            this.rawTrailers = trailers.rawHeaders;
            this.complete = true;
            this.reusedSocket = info.reusedSocket === true;
            this.client = this.socket;
            if (info.body?.length) this.push(Buffer.from(info.body));
            this.push(null);
            return this;
        }

        setTimeout(msecs, callback) {
            const value = validateClientTimeout(msecs);
            if (typeof callback === "function") this.once("timeout", callback);
            if (this.socket && typeof this.socket.setTimeout === "function") {
                this.socket.setTimeout(value);
            } else {
                this._timeoutMs = value;
            }
            return this;
        }

        _read() {}

        get signal() {
            if (!this._controller) {
                this._controller = new webPlatform.AbortController();
                if (this.aborted) this._controller.abort();
            }
            return this._controller.signal;
        }

        _abort() {
            if (this.aborted || this.readableEnded) return;
            this.aborted = true;
            this._controller?.abort();
            this.emit("aborted");
        }

        _destroy(error, callback) {
            if (!this.complete || !this.readableEnded) this._abort();
            if (typeof callback === "function") callback(error);
        }

        _addHeaderLine(field, value, dest) {
            addIncomingHeader(String(field), value, dest, this.joinDuplicateHeaders);
        }

        _addHeaderLineDistinct(field, value, dest) {
            const lower = String(field).toLowerCase();
            if (dest[lower] === undefined) dest[lower] = [String(value)];
            else dest[lower].push(String(value));
        }

        _addHeaderLines(headers, count) {
            const list = headers || [];
            const limit = count === undefined ? list.length : count;
            for (let index = 0; index + 1 < limit; index += 2) {
                this._addHeaderLine(list[index], list[index + 1], this.headers);
                this.rawHeaders.push(list[index], list[index + 1]);
                this._headersDistinct = null;
            }
            return this;
        }

        _dump() {
            if (this._dumped) return;
            this._dumped = true;
            this.on("data", () => {});
            this.resume();
        }

        _dumpAndCloseReadable() {
            this._dump();
            if (!this.destroyed) this.destroy();
        }
    }

    Object.defineProperties(IncomingMessage.prototype, {
        connection: {
            configurable: false,
            enumerable: false,
            get() {
                return this.socket;
            },
            set(value) {
                this.socket = value;
            },
        },
        headers: {
            configurable: false,
            enumerable: false,
            get() {
                return this._headers;
            },
            set(value) {
                this._headers = value || Object.create(null);
            },
        },
        headersDistinct: {
            configurable: false,
            enumerable: false,
            get() {
                return (this._headersDistinct ??= distinctHeaders(this.rawHeaders));
            },
            set(value) {
                this._headersDistinct = value;
            },
        },
        trailers: {
            configurable: false,
            enumerable: false,
            get() {
                return this._trailers;
            },
            set(value) {
                this._trailers = value || Object.create(null);
            },
        },
        trailersDistinct: {
            configurable: false,
            enumerable: false,
            get() {
                return (this._trailersDistinct ??= distinctHeaders(this.rawTrailers));
            },
            set(value) {
                this._trailersDistinct = value;
            },
        },
    });

    function createUpgradeSocket(info) {
        const net = getBuiltin("node:net");
        if (!net || typeof net.Socket !== "function") {
            throw new Error("nanojs HTTP upgrades require node:net");
        }
        const options = {
            handle: info.socketId,
            allowHalfOpen: true,
        };
        for (const name of [
            "remoteAddress",
            "remoteFamily",
            "remotePort",
            "localAddress",
            "localFamily",
            "localPort",
        ]) {
            if (info[name] !== undefined) options[name] = info[name];
        }
        const socket = new net.Socket(options);
        socket.parser = null;
        socket._httpMessage = null;
        return socket;
    }

    function normalizeAgentMaxSockets(value) {
        if (value === undefined || value === null) return Infinity;
        const number = Number(value);
        if (Number.isNaN(number) || number < 0) {
            throw codedError(
                "ERR_OUT_OF_RANGE",
                'The value of "options.maxSockets" is out of range. It must be >= 0. Received ' +
                    value,
                RangeError
            );
        }
        return number === 0 ? Infinity : number;
    }

    function nextAgentId() {
        return ++agentId;
    }

    const AgentBase = config.agentBase;
    const BaseAgent = class Agent extends EventEmitter {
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
            this.maxTotalSockets =
                options.maxTotalSockets === undefined
                    ? Infinity
                    : normalizeAgentMaxSockets(options.maxTotalSockets);
            this.scheduling = options.scheduling === "fifo" ? "fifo" : "lifo";
            this.agentKeepAliveTimeoutBuffer =
                options.agentKeepAliveTimeoutBuffer === undefined
                    ? 1000
                    : Number(options.agentKeepAliveTimeoutBuffer);
            this.requests = Object.create(null);
            this.sockets = Object.create(null);
            this.freeSockets = Object.create(null);
            this.totalSocketCount = 0;
            this._id = nextAgentId();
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
                socket = new (getBuiltin("node:net").Socket)();
                // Each public socket owns exactly one native pool slot, including TLS.
                socket._httpPoolId = nextAgentId();
                this.totalSocketCount++;
                socket.on("timeout", () => {
                    if (!socket._httpMessage) socket.destroy();
                });
                socket.once("close", () => {
                    native.agentDestroy(socket._httpPoolId);
                    this.removeSocket(socket, { name: key });
                });
            } else {
                socket.off("error", destroyIdleSocket);
                socket.ref();
                req.reusedSocket = true;
            }
            (this.sockets[key] ??= []).push(socket);
            req._start(socket);
        }

        _dequeue(key) {
            const queue = this.requests[key];
            if (!queue) return;
            const next = queue.shift();
            if (!queue.length) delete this.requests[key];
            this._acquire(next);
        }

        _release(req, reusable) {
            const socket = req.socket;
            const key = req._agentKey;
            const list = this.sockets[key];
            if (!list?.includes(socket)) return;
            if (
                reusable &&
                !socket.destroyed &&
                (this.freeSockets[key]?.length || 0) < this.maxFreeSockets &&
                this.keepSocketAlive(socket)
            ) {
                list.splice(list.indexOf(socket), 1);
                if (!list.length) delete this.sockets[key];
                socket.once("error", destroyIdleSocket);
                (this.freeSockets[key] ??= []).push(socket);
                socket.emit("free");
                this.emit("free", socket, req._target);
                this._dequeue(this.requests[key] ? key : Object.keys(this.requests)[0]);
            } else {
                this.removeSocket(socket, { name: key });
                socket.destroy();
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
            const connectOptions = Object.assign({}, this.options, options);
            let socket;
            if (secure) {
                const tls = getBuiltin("node:tls");
                socket = tls.connect(connectOptions);
            } else {
                const net = getBuiltin("node:net");
                socket = net.createConnection(connectOptions);
            }
            if (typeof callback === "function") {
                socket.once("connect", () => callback(null, socket));
                socket.once("error", callback);
            }
            return socket;
        }

        _track(name, socket) {
            if (!this.sockets[name]) this.sockets[name] = [];
            this.sockets[name].push(socket);
            this.totalSocketCount += 1;
            socket.once("close", () => this.removeSocket(socket, { name }));
            return socket;
        }

        createSocket(options, callback) {
            options = options && typeof options === "object" ? options : {};
            const name = options.name || this.getName(options);
            const socket = this.createConnection(options);
            this._track(name, socket);
            if (typeof callback === "function") {
                socket.once("connect", () => callback(null, socket));
                socket.once("error", callback);
            }
            return socket;
        }

        addRequest(req, options) {
            options = options && typeof options === "object" ? options : {};
            const name = this.getName(options);
            if (!this.requests[name]) this.requests[name] = [];
            this.requests[name].push(req);
            const free = this.freeSockets[name];
            if (free && free.length > 0) {
                const socket = free.shift();
                if (!free.length) delete this.freeSockets[name];
                if (this.reuseSocket(socket, req)) return;
                socket.destroy();
            }
            const socket = this.createConnection(options);
            this._track(name, socket);
            socket.once("error", (error) => req.destroy(error));
            socket.once("connect", () => {
                this.reuseSocket(socket, req);
            });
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
            socket.setKeepAlive(true, this.keepAliveMsecs);
            socket.unref();
            return true;
        }

        reuseSocket(socket, req) {
            if (req && typeof req.onSocket === "function") {
                req.onSocket(socket);
                return true;
            }
            return false;
        }

        destroy() {
            native.agentDestroy(this._id);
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
                  }
              }
            : BaseAgent;

    let globalAgent = new Agent({ keepAlive: true });

    class OutgoingMessage extends EventEmitter {
        constructor() {
            super();
            this._headers = new Map();
            this._chunks = [];
            this._trailers = [];
            this._closed = false;
            this._destroyed = false;
            this._destroyError = null;
            this._corked = 0;
            this._length = 0;
            this._needDrain = false;
            this._finishEmitted = false;
            this.socket = null;
            this.finished = false;
            this.headersSent = false;

            this._timeoutMs = null;
            this._timeoutTimer = null;
        }

        get connection() {
            return this.socket;
        }
        set connection(value) {
            this.socket = value;
        }
        get closed() {
            return this._closed;
        }
        get destroyed() {
            return this._destroyed;
        }
        get errored() {
            return this._destroyError;
        }
        get writable() {
            return !this.destroyed && !this.closed;
        }
        get writableObjectMode() {
            return false;
        }
        get writableEnded() {
            return this.finished;
        }
        get writableFinished() {
            return this.finished && this._finishEmitted;
        }
        get writableHighWaterMark() {
            return (
                this.socket?.writableHighWaterMark ??
                this._highWaterMark ??
                Stream.getDefaultHighWaterMark(false)
            );
        }
        get writableLength() {
            return this._length + (this.socket?.writableLength || 0);
        }
        get writableNeedDrain() {
            return !this.finished && !this.destroyed && this._needDrain;
        }
        get writableCorked() {
            return this._corked;
        }

        cork() {
            this._corked++;
        }
        uncork() {
            if (this._corked > 0 && --this._corked === 0) this._scheduleDrain();
        }

        _scheduleDrain() {
            if (!this._needDrain || this._corked || this._draining) return;
            this._draining = true;
            queueMicrotask(() => {
                this._draining = false;
                if (!this.writableNeedDrain || this._corked) return;
                this._length = 0;
                this._needDrain = false;
                this.emit("drain");
            });
        }

        _buffer(buffer) {
            this._chunks.push(buffer);
            this._length += buffer.length;
            if (buffer.length && this.chunkedEncoding)
                this._length += buffer.length.toString(16).length + 4;
            if (this.writableLength >= this.writableHighWaterMark) {
                this._needDrain = true;
                this._scheduleDrain();
            }
            return !this._needDrain;
        }

        destroy(error) {
            if (this.destroyed) return this;
            this._destroyed = true;
            this._destroyError = error;
            this.socket?.destroy(error);
            queueMicrotask(() => {
                if (!this.closed) {
                    this._closed = true;
                    this.emit("close");
                }
            });
            return this;
        }

        pipe() {
            this.emit("error", codedError("ERR_STREAM_CANNOT_PIPE", "Cannot pipe, not readable"));
        }

        write(chunk, encoding, callback) {
            if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (this.writableEnded) {
                throw codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
            }
            if (this.destroyed) {
                if (typeof callback === "function")
                    queueMicrotask(() =>
                        callback(codedError("ERR_STREAM_DESTROYED", "Cannot write after destroy"))
                    );
                return false;
            }
            if (typeof callback === "function") queueMicrotask(callback);
            return this._buffer(toBuffer(chunk, encoding));
        }

        end(chunk, encoding, callback) {
            if (typeof chunk === "function") {
                callback = chunk;
                chunk = undefined;
                encoding = undefined;
            } else if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
            if (!this.writableEnded) {
                this._corked = 0;
                this.finished = true;
                queueMicrotask(() => {
                    this._length = 0;
                    this._finishEmitted = true;
                    this.emit("finish");
                    this._closed = true;
                    this.emit("close");
                });
            }
            if (typeof callback === "function") queueMicrotask(callback);
            return this;
        }

        setTimeout(msecs, callback) {
            const value = validateClientTimeout(msecs);
            if (this._timeoutTimer !== null) clearTimeout(this._timeoutTimer);
            this._timeoutMs = value;
            if (typeof callback === "function") this.once("timeout", callback);
            if (value > 0) {
                this._timeoutTimer = setTimeout(() => {
                    this._timeoutTimer = null;
                    this.emit("timeout");
                }, value);
                if (this._timeoutTimer && typeof this._timeoutTimer.unref === "function") {
                    this._timeoutTimer.unref();
                }
            }
            return this;
        }

        flushHeaders() {
            this.headersSent = true;
        }

        addTrailers(headers) {
            const trailers = [];
            for (const [name, value] of entries(headers)) {
                validateHeaderName(name);
                const values = (Array.isArray(value) ? value : [value]).map((item) =>
                    headerText(name, item)
                );
                if (this._unique?.has(name.toLowerCase())) trailers.push([name, values.join("; ")]);
                else for (const item of values) trailers.push([name, String(item)]);
            }
            this._trailers = trailers;
        }

        _finish() {
            if (!this.writableEnded) this.end();
        }
    }
    Object.assign(OutgoingMessage.prototype, outgoingHeaders);

    class ClientRequest extends OutgoingMessage {
        constructor(url, input, callback) {
            super();
            const {
                target,
                options,
                callback: listener,
            } = normalizeRequestArgs(url, input, callback);
            if (typeof listener === "function") this.once("response", listener);
            this.joinDuplicateHeaders = options.joinDuplicateHeaders;
            this.maxHeadersCount = null;
            this._unique = uniqueHeaders(options.uniqueHeaders);
            this.method = target.method;
            this.path = target.path;
            this.host = target.hostname;
            this.protocol = protocolName;
            this.reusedSocket = false;
            this.aborted = false;
            this._target = target;
            this._highWaterMark = highWaterMark(options);
            this._origin = protocolName + "//" + formatHost(target.hostname) + ":" + target.port;

            this._hasBody = false;
            this._ended = false;
            this._nativeId = 0;
            this._errorEmitted = false;
            this._finishEmitted = false;
            this._closeEmitted = false;
            this._sent = false;
            this._completed = false;
            this._destroyed = false;
            this._destroyError = null;
            this.timeout = undefined;
            this._timeoutMs = null;
            this._timeoutTimer = null;
            this._signal = null;
            this._signalListener = null;
            const requestedAgent =
                options.agent === undefined || options.agent === null ? globalAgent : options.agent;
            if (requestedAgent === false) {
                this.agent = false;
                this._agent = null;
            } else if (
                requestedAgent &&
                typeof requestedAgent === "object" &&
                typeof requestedAgent._acquire === "function" &&
                typeof requestedAgent._id === "number"
            ) {
                this.agent = requestedAgent;
                this._agent = requestedAgent;
            } else {
                throw codedError(
                    "ERR_INVALID_ARG_TYPE",
                    'The "options.agent" property must be an Agent-like object or false',
                    TypeError
                );
            }

            this._keepAlive = this._agent === null ? false : Boolean(this._agent.keepAlive);
            this._agentKey = this._agent === null ? null : this._agent._key(target);

            this._tls = normalizeClientTls(
                options,
                this._agent === null ? null : this._agent.options
            );

            const headers = options.headers;
            if (headers) applyHeaders(this, headers);
            if (!this.hasHeader("host") && !Array.isArray(headers) && options.setHost !== false) {
                this.setHeader(
                    "Host",
                    formatHost(this.host) + (target.port === defaultPort ? "" : ":" + target.port)
                );
            }
            const auth =
                options.auth !== undefined && options.auth !== null ? options.auth : target.auth;
            if (auth !== undefined && auth !== null && auth !== "") {
                this.setHeader(
                    "Authorization",
                    "Basic " + Buffer.from(String(auth)).toString("base64")
                );
            }
            if (options.timeout !== undefined && options.timeout !== null) {
                this.setTimeout(options.timeout);
                // Node only reflects request options on the public property;
                // setTimeout() leaves it undefined.
                this.timeout = this._timeoutMs;
            }
            const signal = options.signal;
            if (signal !== undefined && signal !== null) {
                if (
                    typeof signal !== "object" ||
                    typeof signal.addEventListener !== "function" ||
                    typeof signal.removeEventListener !== "function" ||
                    typeof signal.aborted !== "boolean"
                ) {
                    throw codedError(
                        "ERR_INVALID_ARG_TYPE",
                        'The "options.signal" property must be an instance of AbortSignal',
                        TypeError
                    );
                }
                this._signal = signal;
                if (signal.aborted) {
                    this._destroyed = true;
                    this._destroyError = requestAbortError(signal.reason);
                    queueMicrotask(() => {
                        if (this._closed) return;
                        this._completed = true;
                        this._cleanup();
                        this._emitError(this._destroyError);
                        this._emitClose();
                    });
                } else {
                    this._signalListener = () => {
                        this.destroy(requestAbortError(signal.reason));
                    };
                    signal.addEventListener("abort", this._signalListener, {
                        once: true,
                    });
                }
            }
        }

        write(chunk, encoding, callback) {
            if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (this._ended) {
                throw codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
            }
            const buffer = toBuffer(chunk, encoding);
            this._implicitHeader();
            this._hasBody = true;
            if (typeof callback === "function") queueMicrotask(callback);
            return this._buffer(buffer);
        }

        end(chunk, encoding, callback) {
            if (typeof chunk === "function") {
                callback = chunk;
                chunk = undefined;
                encoding = undefined;
            } else if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (this._ended) {
                if (typeof callback === "function") queueMicrotask(callback);
                return this;
            }
            if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
            this._ended = true;
            this._corked = 0;
            this.finished = true;
            if (this._destroyed || this.aborted) {
                if (typeof callback === "function") queueMicrotask(callback);
                return this;
            }
            if (!this._sent) this._send(callback);
            else if (typeof callback === "function") queueMicrotask(callback);
            queueMicrotask(() => this._emitFinish());
            return this;
        }

        setTimeout(msecs, callback) {
            if (callback !== undefined && typeof callback !== "function") {
                throw codedError(
                    "ERR_INVALID_ARG_TYPE",
                    'The "callback" argument must be of type function',
                    TypeError
                );
            }
            const value = validateClientTimeout(msecs);
            this._timeoutMs = value;
            if (callback !== undefined) this.once("timeout", callback);
            if (this.socket && !this._completed && !this._closed) {
                this.socket.off("timeout", this.timeoutCb);
                if (value) this.socket.on("timeout", this.timeoutCb);
                if (!this.socket.connecting) this.socket.setTimeout(value);
            }
            return this;
        }

        abort() {
            if (this._closed || this.aborted) return this;
            if (this._completed) {
                this.aborted = true;
                this._destroyed = true;
                this.res?.destroy();
                return this;
            }
            this.aborted = true;
            if (this._sent) {
                this.emit("abort");
                this._destroyed = true;
                if (this._nativeId) {
                    native.clientAbort(this._nativeId);
                    this._nativeId = 0;
                    return this;
                }
                this._completed = true;
                this._cleanup();
                this._destroyError = codedError("ECONNRESET", "socket hang up");
                queueMicrotask(() => {
                    this._emitError(this._destroyError);
                    this._emitClose();
                });
                return this;
            }
            this._destroyed = true;
            this._completed = true;
            this._cleanup();
            queueMicrotask(() => {
                this._emitClose();
                this.emit("abort");
            });
            return this;
        }

        destroy(error) {
            if (this._closed || this._destroyed) return this;
            if (this._completed) {
                this._emitClose();
                return this;
            }
            if (error !== undefined && error !== null) {
                this._destroyError = normalizeError(error);
            } else if (this._destroyError === null) {
                this._destroyError = codedError("ECONNRESET", "socket hang up");
            }
            this._destroyed = true;
            this._cleanup();
            const inFlight = this._nativeId !== 0;
            if (inFlight) {
                native.clientAbort(this._nativeId);
                this._nativeId = 0;
            }
            if (!this._sent || !inFlight) {
                this._completed = true;
                queueMicrotask(() => {
                    if (this._destroyError !== null) {
                        this._emitError(this._destroyError);
                    }
                    this._emitClose();
                });
            }
            return this;
        }

        _finish() {
            this._emitFinish();
        }

        flushHeaders() {
            if (this.headersSent) return;
            this._implicitHeader();
            if (
                ["GET", "HEAD", "OPTIONS", "DELETE", "TRACE", "CONNECT"].includes(this.method) &&
                !this.hasHeader("content-length") &&
                !this.hasHeader("transfer-encoding")
            )
                this._send();
        }

        _implicitHeader() {
            if (!this.headersSent) this.headersSent = true;
        }

        onSocket(socket, error) {
            if (error) {
                this.destroy(error);
                return;
            }
            this.socket = socket;
            this.connection = socket;
            this.emit("socket", socket);
        }

        _deferToConnect(method, ...args) {
            const invoke = () => {
                if (typeof this[method] === "function") this[method](...args);
            };
            if (!this.socket || this.socket.connecting !== true) {
                invoke();
            } else {
                this.socket.once("connect", invoke);
            }
        }

        clearTimeout() {
            if (this.socket?._httpMessage === this) this.socket.setTimeout(0);
            return this;
        }

        setNoDelay(noDelay) {
            if (this.socket && typeof this.socket.setNoDelay === "function") {
                this.socket.setNoDelay(noDelay === undefined ? true : noDelay);
            }
            return this;
        }

        setSocketKeepAlive(enable, initialDelay) {
            if (this.socket && typeof this.socket.setKeepAlive === "function") {
                this.socket.setKeepAlive(Boolean(enable), initialDelay || 0);
            }
            return this;
        }

        _cleanup() {
            if (this.socket?._httpMessage === this) this.socket.setTimeout(0);
            if (this._signal !== null && this._signalListener !== null) {
                this._signal.removeEventListener("abort", this._signalListener);
                this._signalListener = null;
            }
        }

        _emitFinish() {
            if (this._finishEmitted || this._destroyed || this._closed) return;
            this._finishEmitted = true;
            this._length = 0;
            this.emit("finish");
        }

        _emitError(error) {
            if (this._errorEmitted || this._closed) return;
            this._errorEmitted = true;
            this.emit("error", normalizeError(error));
        }

        _emitClose() {
            if (this._closeEmitted) return;
            this._closeEmitted = true;
            this._releaseSlot(false);
            this._destroyed = true;
            this._closed = true;
            this._cleanup();
            this.emit("close");
        }

        get _header() {
            if (!this._wireHeaders) return null;
            const lines = [this.method + " " + this.path + " HTTP/1.1"];
            for (const [name, value] of this._wireHeaders) lines.push(name + ": " + value);
            return lines.join("\r\n") + "\r\n\r\n";
        }

        _collectHeaders() {
            const pairs = headerPairs(this._headers, this._unique);
            if (!this.hasHeader("connection") && !this._removedConnection) {
                pairs.push(["Connection", this._keepAlive ? "keep-alive" : "close"]);
            }
            if (
                this.hasHeader("transfer-encoding") &&
                (this.hasHeader("content-length") ||
                    String(this.getHeader("transfer-encoding")).toLowerCase() !== "chunked")
            )
                throw codedError("ERR_INVALID_ARG_VALUE", "Invalid HTTP request framing");
            if (
                this._trailers.length &&
                !this.hasHeader("transfer-encoding") &&
                !this.hasHeader("content-length")
            )
                pairs.push(["Transfer-Encoding", "chunked"]);
            else if (
                this._length &&
                this.method !== "CONNECT" &&
                !this.hasHeader("transfer-encoding") &&
                !this.hasHeader("content-length")
            )
                pairs.push([
                    "Content-Length",
                    String(this._chunks.reduce((size, chunk) => size + chunk.length, 0)),
                ]);
            return pairs;
        }

        _releaseSlot(reusable) {
            const queue = this._agent?.requests[this._agentKey];
            if (queue?.includes(this)) {
                queue.splice(queue.indexOf(this), 1);
                if (!queue.length) delete this._agent.requests[this._agentKey];
            }
            const socket = this.socket;
            if (!socket || socket._httpMessage !== this) return;
            socket._httpMessage = null;
            socket.parser = null;
            socket.off("timeout", this.timeoutCb);
            socket.off("close", this._onSocketClose);
            socket.setTimeout(0);
            if (this._agent) this._agent._release(this, reusable);
            else socket.destroy();
        }

        _send(callback) {
            this._wireHeaders = this._collectHeaders();
            this.headersSent = true;
            this._sent = true;
            this._sendCallback = callback;
            if (this._agent) this._agent._acquire(this);
            else this._start(new (getBuiltin("node:net").Socket)());
        }

        _start(socket) {
            this.socket = socket;
            socket._httpMessage = this;
            socket._writableState.highWaterMark = socket._readableState.highWaterMark =
                this._highWaterMark;
            socket.connecting = !this.reusedSocket;
            socket.readyState = socket.connecting ? "opening" : "open";
            if (secure) socket.encrypted = true;
            this._onSocketClose = () => {
                if (!this._completed) this.destroy();
            };
            this.timeoutCb = () => this.emit("timeout");
            socket.once("close", this._onSocketClose);
            if (this._timeoutMs) socket.on("timeout", this.timeoutCb);
            socket.setTimeout(this.timeout ?? 0);
            queueMicrotask(() => {
                if (this._destroyed || this._closed) return;
                this.emit("socket", socket);
                if (this._destroyed || socket.destroyed) return;
                let request;
                try {
                    request = sendRequest(
                        this.method,
                        this._origin,
                        this.path,
                        this._wireHeaders,
                        Buffer.concat(this._chunks),
                        this._tls,
                        socket._httpPoolId || 0,
                        this._keepAlive,
                        this._trailers,
                        this._target.socketPath
                    );
                } catch (error) {
                    this._onFailure(error);
                    return;
                }
                this._nativeId = request.id;
                request.connected.then((info) => {
                    if (!info || socket._httpMessage !== this || this.destroyed) return;
                    socket._njsAttachAddresses(info);
                    socket.connecting = false;
                    socket.readyState = "open";
                    this.reusedSocket = info.reused;
                    socket.setTimeout(this._timeoutMs ?? 0);
                    if (!info.reused) {
                        socket.emit("connect");
                        socket.emit("ready");
                    }
                });
                request.then(
                    (response) => this._onResponse(response),
                    (error) => this._onFailure(error)
                );
                if (typeof this._sendCallback === "function") queueMicrotask(this._sendCallback);
            });
        }

        _onFailure(error) {
            this._nativeId = 0;
            if (this.closed) return;
            this._completed = true;
            this._cleanup();
            this._emitError(this._destroyError ?? error);
            this._emitClose();
        }

        _onResponse(response) {
            this._nativeId = 0;
            if (this.closed) return;
            this._completed = true;
            this.reusedSocket = response.reusedSocket === true;
            this._cleanup();
            if (this.destroyed || this.aborted) {
                if (this._destroyError) this._emitError(this._destroyError);
                this._emitClose();
                return;
            }
            for (const info of response.information) {
                if (info.statusCode === 100) this.emit("continue");
                this.emit(
                    "information",
                    Object.assign(
                        info,
                        { httpVersion: "1.1", httpVersionMajor: 1, httpVersionMinor: 1 },
                        normalizeIncomingHeaders(info.headers, this.joinDuplicateHeaders)
                    )
                );
            }
            const incoming = new IncomingMessage(this.socket)._receive(
                response,
                this.joinDuplicateHeaders,
                this.maxHeadersCount
            );
            incoming.req = this;
            this.res = incoming;
            if (response.upgrade) {
                this._releaseSlot(false);
                const socket = createUpgradeSocket(response);
                this.socket = incoming.socket = incoming.client = socket;
                const event = this.method === "CONNECT" ? "connect" : "upgrade";
                if (!this.emit(event, incoming, socket, Buffer.from(response.head || [])))
                    socket.destroy();
                queueMicrotask(() => this._emitClose());
                return;
            }
            const finish = () => {
                if (this._destroyed && this.closed) return;
                this._destroyed = true;
                process.nextTick(() => {
                    this._releaseSlot(response.reusable && !this.aborted);
                    this._emitClose();
                });
            };
            incoming.once("end", finish);
            incoming.once("close", () => {
                if (!incoming.readableEnded) finish();
            });
            if (!this.emit("response", incoming)) incoming.resume();
        }
    }

    Object.defineProperty(ClientRequest.prototype, "path", {
        configurable: true,
        enumerable: true,
        get() {
            return this._path;
        },
        set(value) {
            if (/[^\u0021-\u00ff]/.test(value))
                throw codedError(
                    "ERR_UNESCAPED_CHARACTERS",
                    "Request path contains unescaped characters",
                    TypeError
                );
            this._path = value;
        },
    });

    class ServerResponse extends OutgoingMessage {
        constructor(req) {
            super();
            this.statusCode = 200;
            this.statusMessage = "OK";

            this._statusMessageExplicit = false;
            this.req = req;
            this._requestId = 0;
            this._header = null;
            this.sendDate = true;

            this._writeCallbacks = [];
            this._ended = false;
            this._closed = false;
            this._destroying = false;
        }

        _finish() {
            if (!this.writableEnded) this.end();
        }

        _implicitHeader() {
            if (!this.headersSent) this.writeHead(this.statusCode);
        }

        assignSocket(socket) {
            this.socket = socket;
            this.connection = socket;
            if (this._pendingResponse) this._writeToSocket(this._pendingResponse);
            return true;
        }

        detachSocket(socket) {
            if (this.socket === socket) {
                this.socket = null;
                this.connection = null;
            }
        }

        writeInformation(code, headers) {
            const status = Number(code);
            if (!Number.isInteger(status) || status < 100 || status > 199) {
                throw codedError(
                    "ERR_HTTP_INVALID_STATUS_CODE",
                    "Invalid status code: " + code,
                    RangeError
                );
            }
            const lines = ["HTTP/1.1 " + status + " " + (STATUS_CODES[status] || "unknown")];
            for (const [name, value] of entries(headers || {})) {
                validateHeaderName(name);
                lines.push(name + ": " + headerText(name, value));
            }
            this._writeHeadBytes(lines.join("\r\n") + "\r\n\r\n");
        }

        _writeHeadBytes(head) {
            this._writeBytes(Buffer.from(head, "latin1"));
        }

        _writeBytes(bytes) {
            if (this._requestId) {
                if (!native.serverWrite(this._requestId, bytes))
                    throw codedError("ERR_STREAM_DESTROYED", "Connection closed");
            } else this.socket?.write(bytes);
        }

        flushHeaders() {
            if (this._flushed || this.finished) return;
            this._implicitHeader();
            this._writeHeadBytes(this._header ?? this._serializeHeader());
            this._flushed = true;
        }

        writeContinue() {
            this.writeInformation(100);
        }

        writeProcessing() {
            this.writeInformation(102);
        }

        writeEarlyHints(hints) {
            this.writeInformation(103, hints);
        }

        writeHeader(statusCode, statusMessage, headers) {
            return this.writeHead(statusCode, statusMessage, headers);
        }

        writeHead(statusCode, statusMessage, headers) {
            if (this.headersSent) {
                throw codedError(
                    "ERR_HTTP_HEADERS_SENT",
                    "Cannot write headers after they are sent to the client"
                );
            }
            if (statusMessage && typeof statusMessage === "object") {
                headers = statusMessage;
                statusMessage = undefined;
            }
            const code = Number(statusCode);
            if (!Number.isInteger(code) || code < 100 || code > 999) {
                throw codedError(
                    "ERR_HTTP_INVALID_STATUS_CODE",
                    "Invalid status code: " + statusCode,
                    RangeError
                );
            }
            this.statusCode = code;
            if (statusMessage !== undefined) {
                this.statusMessage = String(statusMessage);
                this._statusMessageExplicit = true;
            } else {
                this.statusMessage = STATUS_CODES[code] || "unknown";
                this._statusMessageExplicit = false;
            }
            if (headers) applyHeaders(this, headers);
            if (
                this.hasHeader("transfer-encoding") &&
                (this.hasHeader("content-length") ||
                    String(this.getHeader("transfer-encoding")).toLowerCase() !== "chunked")
            )
                throw codedError("ERR_INVALID_ARG_VALUE", "Invalid HTTP response framing");
            this._hasBody =
                this.req?.method !== "HEAD" && code >= 200 && code !== 204 && code !== 304;
            this.chunkedEncoding =
                this._hasBody &&
                this.req?.httpVersion !== "1.0" &&
                !this.hasHeader("content-length");
            if (INVALID_HEADER_CHARS.test(this.statusMessage))
                throw codedError("ERR_INVALID_CHAR", "Invalid character in statusMessage");
            // The native encoder generates the final head when it has the body length.
            if (!this._requestId) this._serializeHeader();
            this.headersSent = true;
            return this;
        }

        _serializeHeader() {
            const lines = ["HTTP/1.1 " + this.statusCode + " " + this.statusMessage];
            for (const [name, value] of headerPairs(this._headers, this._unique))
                lines.push(name + ": " + value);
            if (this.sendDate && !this.hasHeader("date"))
                lines.push("Date: " + new Date().toUTCString());
            if (!this.hasHeader("connection") && !this._removedConnection)
                lines.push(
                    "Connection: " + (this.shouldKeepAlive === false ? "close" : "keep-alive")
                );
            if (this.chunkedEncoding && !this.hasHeader("transfer-encoding"))
                lines.push("Transfer-Encoding: chunked");
            this._header = lines.join("\r\n") + "\r\n\r\n";
            return this._header;
        }

        _send(data, encoding, callback) {
            const result = this.write(data, encoding, callback);
            this.flushHeaders();
            if (!this._flushPending) {
                this._flushPending = true;
                process.nextTick(() => {
                    this._flushPending = false;
                    if (this.finished || this.destroyed || !this._hasBody) return;
                    const body = Buffer.concat(this._chunks);
                    this._chunks.length = 0;
                    this._length = 0;
                    if (!body.length) return;
                    const bytes = this.chunkedEncoding
                        ? Buffer.concat([
                              Buffer.from(body.length.toString(16) + "\r\n"),
                              body,
                              Buffer.from("\r\n"),
                          ])
                        : body;
                    this._writeBytes(bytes);
                });
            }
            return result;
        }

        _writeToSocket(body) {
            if (!this.socket) {
                this._pendingResponse = body;
                return;
            }
            this._pendingResponse = null;
            const parts = this._flushed ? [] : [Buffer.from(this._header, "latin1")];
            if (this._hasBody) {
                if (this.chunkedEncoding) {
                    if (body.length)
                        parts.push(
                            Buffer.from(body.length.toString(16) + "\r\n"),
                            body,
                            Buffer.from("\r\n")
                        );
                    parts.push(
                        Buffer.from(
                            "0\r\n" +
                                this._trailers
                                    .map(([name, value]) => name + ": " + value + "\r\n")
                                    .join("") +
                                "\r\n",
                            "latin1"
                        )
                    );
                } else parts.push(body);
            }
            this.socket.write(Buffer.concat(parts), (error) => {
                this._flushWriteCallbacks(error);
                if (error) this.emit("error", error);
                else this.emit("finish");
            });
        }

        write(chunk, encoding, callback) {
            if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (this._ended) {
                throw codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
            }
            const buffer = toBuffer(chunk, encoding);
            if (!this.headersSent) this._implicitHeader();
            if (typeof callback === "function") {
                this._writeCallbacks.push(callback);
            }
            return this._buffer(buffer);
        }

        end(chunk, encoding, callback) {
            if (typeof chunk === "function") {
                callback = chunk;
                chunk = undefined;
                encoding = undefined;
            } else if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (this._ended) {
                if (chunk != null) {
                    const error = codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
                    process.nextTick(() => {
                        if (typeof callback === "function") callback(error);
                        if (!this.destroyed) this.emit("error", error);
                    });
                } else if (typeof callback === "function") {
                    if (this._finishEmitted)
                        process.nextTick(
                            callback,
                            codedError(
                                "ERR_STREAM_ALREADY_FINISHED",
                                "Cannot call end after finish"
                            )
                        );
                    else this._writeCallbacks.push(callback);
                }
                return this;
            }
            const code = Number(this.statusCode);
            if (!Number.isInteger(code) || code < 100 || code > 999) {
                throw codedError(
                    "ERR_HTTP_INVALID_STATUS_CODE",
                    "Invalid status code: " + this.statusCode,
                    RangeError
                );
            }
            this.statusCode = code;
            if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
            if (!this.headersSent) this.writeHead(code);
            this._ended = true;
            this._corked = 0;
            this.finished = true;
            this.headersSent = true;
            if (typeof callback === "function") {
                this._writeCallbacks.push(callback);
            }

            const message = this._statusMessageExplicit
                ? this.statusMessage
                : STATUS_CODES[this.statusCode] || "unknown";
            if (!this._statusMessageExplicit) this.statusMessage = message;
            const body = Buffer.concat(this._chunks);
            if (!this._requestId) {
                this._writeToSocket(body);
                return this;
            }
            const requestId = this._requestId;
            this._requestId = 0;

            let scheduled = false;
            try {
                const pairs = headerPairs(this._headers, this._unique);
                if (this._flushed && this.chunkedEncoding && !this.hasHeader("transfer-encoding"))
                    pairs.push(["Transfer-Encoding", "chunked"]);
                if (this.shouldKeepAlive === false && !this.hasHeader("connection"))
                    pairs.push(["Connection", "close"]);
                if (
                    this.shouldKeepAlive &&
                    !this.hasHeader("keep-alive") &&
                    !this.hasHeader("connection") &&
                    !this._removedConnection &&
                    this._keepAliveTimeout
                )
                    pairs.push([
                        "Keep-Alive",
                        "timeout=" + Math.floor(this._keepAliveTimeout / 1000),
                    ]);
                scheduled = native.serverRespond(
                    requestId,
                    this.statusCode,
                    message,
                    pairs,
                    body,
                    this.req?.httpVersion === "1.0" || this.hasHeader("content-length")
                        ? []
                        : this._trailers,
                    !!this._flushed,
                    this.sendDate,
                    !!this._removedConnection
                );
                scheduled?.then(
                    () => {
                        this._flushWriteCallbacks(null);
                        this.emit("finish");
                        this._emitClose();
                    },
                    (error) => {
                        const normalized = normalizeError(error);
                        this._flushWriteCallbacks(normalized);
                        if (hasErrorListener(this)) this.emit("error", normalized);
                        this._emitClose();
                    }
                );
            } catch (error) {
                const normalized = normalizeError(error);
                queueMicrotask(() => {
                    this._flushWriteCallbacks(normalized);
                    if (hasErrorListener(this)) this.emit("error", normalized);
                    this._emitClose();
                });
                return this;
            }
            if (!scheduled) {
                queueMicrotask(() => {
                    const error = codedError(
                        "ERR_HTTP_REQUEST_ALREADY_FINISHED",
                        "This request has already been completed"
                    );
                    this._flushWriteCallbacks(error);
                    if (hasErrorListener(this)) this.emit("error", error);
                    this._emitClose();
                });
            }
            return this;
        }

        destroy(error) {
            if (this._closed || this._destroying) return this;
            if (this._ended) {
                this._destroyed = true;
                this._destroyError = error;
                // The response is already owned by the native encoder; the
                // fully buffered write cannot be cancelled from JS.
                return this;
            }
            this._destroying = true;
            this.req?._abort?.();
            this._destroyed = true;
            this._destroyError = error;
            this._flushWriteCallbacks(error);
            if (!this._requestId) this.socket?.destroy?.(error);
            this.headersSent = true;
            const requestId = this._requestId;
            this._requestId = 0;
            if (requestId && typeof native.serverAbort === "function") {
                native.serverAbort(requestId);
            }
            const normalized = error !== undefined && error !== null ? normalizeError(error) : null;
            queueMicrotask(() => {
                if (normalized !== null && hasErrorListener(this)) {
                    this.emit("error", normalized);
                }
                this._emitClose();
            });
            return this;
        }

        _emitClose() {
            if (this._closed) return;
            this._closed = true;
            this._destroyed = true;
            if (this._timeoutTimer) clearTimeout(this._timeoutTimer);
            this.emit("close");
        }

        _flushWriteCallbacks(error) {
            this._length = 0;
            this._finishEmitted = !error;
            const callbacks = this._writeCallbacks.splice(0);
            for (const callback of callbacks) {
                queueMicrotask(() => callback(error));
            }
        }
    }

    ServerResponse.prototype.statusCode = 200;
    ServerResponse.prototype.statusMessage = undefined;

    let nextServerId = 1;

    class Server extends EventEmitter {
        constructor(options, requestListener) {
            super();
            if (typeof options === "function") {
                requestListener = options;
            }
            this._id = 0;
            this._address = null;
            this._listening = false;
            this._closed = false;
            this._accepting = false;
            this._closeEmitted = false;
            this._closeCallbacks = [];
            this._tls = normalizeServerTls(options);
            this._connections = new Set();
            this._httpSockets = new Map();
            this.on("connection", (socket) => {
                socket.server = this;
            });
            this.timeout = 0;
            this._refed = true;
            this._IncomingMessage = options?.IncomingMessage ?? IncomingMessage;
            this._ServerResponse = options?.ServerResponse ?? ServerResponse;
            this._unique = uniqueHeaders(options?.uniqueHeaders);
            this.joinDuplicateHeaders = options?.joinDuplicateHeaders;
            this.highWaterMark = highWaterMark(options);
            this.requireHostHeader = options?.requireHostHeader ?? true;
            this.shouldUpgradeCallback =
                options?.shouldUpgradeCallback ?? (() => this.listenerCount("upgrade") > 0);
            validateFunction(this.shouldUpgradeCallback, "options.shouldUpgradeCallback");
            this.noDelay = options?.noDelay ?? true;
            this.maxRequestsPerSocket = 0;
            this.maxHeadersCount = null;
            this.requestTimeout = options?.requestTimeout ?? 300000;
            this.headersTimeout = options?.headersTimeout ?? Math.min(60000, this.requestTimeout);
            this.keepAliveTimeout = options?.keepAliveTimeout ?? 5000;
            this.keepAliveTimeoutBuffer = options?.keepAliveTimeoutBuffer ?? 1000;
            for (const key of [
                "requestTimeout",
                "headersTimeout",
                "keepAliveTimeout",
                "keepAliveTimeoutBuffer",
            ])
                validateInteger(this[key], "options." + key, 0);
            if (this.requestTimeout && this.headersTimeout > this.requestTimeout)
                throw codedError(
                    "ERR_OUT_OF_RANGE",
                    "headersTimeout exceeds requestTimeout",
                    RangeError
                );
            if (typeof requestListener === "function") {
                this.on("request", requestListener);
            }
        }

        getConnections(callback) {
            validateFunction(callback, "callback");
            const count = native.serverConnections(this._id) + this._connections.size;
            queueMicrotask(() => callback(null, count));
        }
        ref() {
            this._refed = true;
            if (this._id) native.serverRef(this._id, true);
            return this;
        }
        unref() {
            this._refed = false;
            if (this._id) native.serverRef(this._id, false);
            return this;
        }
        [Symbol.asyncDispose]() {
            return new Promise((resolve) => this.close(() => resolve()));
        }

        get listening() {
            return this._listening;
        }

        listen(...args) {
            let port;
            let host = "127.0.0.1";
            let callback;

            if (args.length > 0 && args[0] !== null && typeof args[0] === "object") {
                const options = args[0];
                port = options.port;
                host = options.host || host;
                callback = args[1];
            } else {
                port = args[0];
                if (typeof args[1] === "function") {
                    callback = args[1];
                } else {
                    host = args[1] === undefined ? host : args[1];
                    callback = args[2];
                }
            }
            if (typeof port === "function") {
                callback = port;
                port = 0;
            }
            const pipe =
                args[0]?.path ??
                (typeof port === "string" && !/^\d+$/.test(port) ? port : undefined);
            if (pipe !== undefined) {
                if (secure || process.platform === "win32")
                    throw codedError(
                        "ERR_NANOJS_UNSUPPORTED",
                        "HTTP pipes require plain HTTP on Unix"
                    );
                if (typeof pipe !== "string" || !pipe || pipe.includes("\0"))
                    throw codedError("ERR_INVALID_ARG_VALUE", "Invalid socket path");
                port = 0;
                host = pipe;
            } else port = listenPort(port);
            if (this._listening || this._id !== 0) {
                throw codedError(
                    "ERR_SERVER_ALREADY_LISTEN",
                    "Listen method has been called more than once without closing."
                );
            }
            if (typeof callback === "function") this.once("listening", callback);
            this._closed = false;
            this._closeEmitted = false;
            this._id = nextServerId++;

            try {
                listenServer(
                    this._id,
                    port,
                    String(host),
                    this._tls,
                    clusterIO.listen?.(
                        this,
                        String(host),
                        pipe === undefined ? port : -1,
                        args[0]
                    ) ?? 0,
                    pipe,
                    args[0]
                ).then(
                    (address) => {
                        if (this._closed) {
                            this._finishClose();
                            return;
                        }
                        if (!this._refed) native.serverRef(this._id, false);
                        this._address = address;
                        this._listening = true;
                        this.emit("listening");
                        if (this._closed) this._finishClose();
                        else this._acceptNext();
                    },
                    (error) => {
                        this._id = 0;
                        this._listening = false;
                        this._address = null;
                        if (typeof callback === "function")
                            this.removeListener("listening", callback);
                        this.emit("error", normalizeError(error));
                    }
                );
            } catch (error) {
                if (typeof callback === "function") this.removeListener("listening", callback);
                this._id = 0;
                throw error;
            }
            return this;
        }

        address() {
            if (!this._listening || !this._address) return null;
            if (typeof this._address === "string") return this._address;
            return {
                address: this._address.address,
                family: this._address.family,
                port: this._address.port,
            };
        }

        close(callback) {
            if (typeof callback === "function") this._closeCallbacks.push(callback);
            if (this._id === 0 && !this._listening) {
                queueMicrotask(() => {
                    const error = codedError("ERR_SERVER_NOT_RUNNING", "Server is not running.");
                    const callbacks = this._closeCallbacks.splice(0);
                    for (const fn of callbacks) queueMicrotask(() => fn(error));
                });
                return this;
            }
            this._closed = true;
            this._listening = false;
            if (this._id !== 0) {
                native.serverClose(this._id);
                this._id = 0;
            }
            if (!this._accepting) this._finishClose();
            return this;
        }

        closeAllConnections() {
            for (const socket of Array.from(this._connections)) socket.destroy();
            this._connections.clear();
        }

        closeIdleConnections() {
            for (const socket of Array.from(this._connections)) {
                if (socket.connecting !== true && !socket.writableLength) {
                    socket.destroy();
                    this._connections.delete(socket);
                }
            }
        }

        setTimeout(msecs, callback) {
            const value = Number(msecs);
            if (!Number.isFinite(value) || value < 0) {
                throw codedError(
                    "ERR_OUT_OF_RANGE",
                    'The value of "msecs" is out of range',
                    RangeError
                );
            }
            this.timeout = value;
            this.requestTimeout = value;
            if (typeof callback === "function") this.on("timeout", callback);
            return this;
        }

        _acceptNext() {
            if (this._closed || !this._listening || this._accepting) return;
            this._accepting = true;
            const configured = Number(this.requestTimeout);
            const timeout = Number.isFinite(configured) && configured > 0 ? configured : 0;
            let scheduled;
            try {
                scheduled = native.serverAccept(
                    this._id,
                    timeout,
                    Number.isSafeInteger(this.headersTimeout) && this.headersTimeout > 0
                        ? this.headersTimeout
                        : 0,
                    this.keepAliveTimeout > 0
                        ? Math.max(
                              0,
                              Number(this.keepAliveTimeout) + Number(this.keepAliveTimeoutBuffer)
                          ) || 0
                        : 0,
                    Boolean(this.noDelay),
                    Number.isSafeInteger(this.maxHeadersCount) && this.maxHeadersCount > 0
                        ? this.maxHeadersCount
                        : 0
                );
                scheduled?.then(
                    (info) => {
                        this._accepting = false;
                        if (info && info.closed) {
                            this._finishClose();
                            return;
                        }
                        this._dispatch(info);
                        if (this._closed) this._finishClose();
                        else this._acceptNext();
                    },
                    (error) => {
                        this._accepting = false;
                        if (this._closed) {
                            this._finishClose();
                            return;
                        }
                        this.emit("clientError", normalizeError(error), null);
                        this._acceptNext();
                    }
                );
            } catch (error) {
                this._accepting = false;
                if (this._closed) {
                    this._finishClose();
                } else {
                    this.emit("clientError", normalizeError(error), null);
                    queueMicrotask(() => this._acceptNext());
                }
                return;
            }
            if (!scheduled) {
                this._accepting = false;
                if (this._closed) this._finishClose();
            }
        }

        _dispatch(info) {
            if (info && info.kind === "upgrade") {
                this._dispatchUpgrade(info);
                return;
            }
            // The native HTTP loop owns the transport until an upgrade. Expose
            // its addresses without opening a second reader on the connection.
            const id = info.connectionId;
            let socket = this._httpSockets.get(id);
            if (info.kind === "disconnect") {
                this._httpSockets.delete(id);
                socket?.destroy();
                return;
            }
            if (!socket) {
                const { Socket } = getBuiltin("node:net");
                socket = new Socket();
                socket._njsAttachAddresses(info);
                if (this._tls) socket.encrypted = true;
                socket.readyState = "open";
                socket.server = this;
                socket._writableState.highWaterMark = socket._readableState.highWaterMark =
                    this.highWaterMark;
                this._httpSockets.set(id, socket);
                this.emit("connection", socket);
            }
            const request = new this._IncomingMessage(socket);
            request._receive(info, this.joinDuplicateHeaders, this.maxHeadersCount);
            const response = new this._ServerResponse(request);
            response._requestId = info.id;
            response._unique = this._unique;
            response._keepAliveTimeout = this.keepAliveTimeout;
            socket._requestCount = (socket._requestCount ?? 0) + 1;
            response.shouldKeepAlive =
                !(
                    this.maxRequestsPerSocket > 0 &&
                    socket._requestCount >= this.maxRequestsPerSocket
                ) &&
                request.httpVersion === "1.1" &&
                request.headers.connection?.toLowerCase() !== "close";
            response.assignSocket(socket);
            if (
                this.requireHostHeader &&
                request.httpVersion === "1.1" &&
                !info.headers.some(([name, value]) => name.toLowerCase() === "host" && value)
            ) {
                response.writeHead(400, { Connection: "close" }).end();
                return;
            }
            this.emit("request", request, response);
        }

        _dispatchUpgrade(info) {
            const request = new this._IncomingMessage();
            request._receive(info, this.joinDuplicateHeaders, this.maxHeadersCount);
            let socket;
            try {
                socket = createUpgradeSocket(info);
                request.client = request.socket = socket;
            } catch (error) {
                this.emit("clientError", normalizeError(error), null);
                return;
            }
            if (info.overflow) {
                const error = codedError("HPE_HEADER_OVERFLOW", "Parse Error: Header overflow");
                if (!this.emit("clientError", error, socket))
                    socket.end(
                        "HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n"
                    );
                return;
            }
            const event = request.method === "CONNECT" ? "connect" : "upgrade";
            if (event === "upgrade" && !this.shouldUpgradeCallback(request)) {
                const response = new this._ServerResponse(request);
                response.shouldKeepAlive = false;
                response.assignSocket(socket);
                response.once("finish", () => socket.end());
                this.emit("request", request, response);
            } else if (this.listenerCount(event) > 0) {
                if (event === "upgrade") {
                    this._connections.add(socket);
                    socket.once("close", () => this._connections.delete(socket));
                }
                this.emit(event, request, socket, Buffer.from(info.head || []));
            } else {
                socket.destroy();
            }
        }

        _finishClose() {
            if (this._closeEmitted) return;
            this._closeEmitted = true;
            this._listening = false;
            this._accepting = false;
            this._address = null;
            for (const socket of this._httpSockets.values()) socket.destroy();
            this._httpSockets.clear();
            this.emit("close");
            const callbacks = this._closeCallbacks.splice(0);
            for (const fn of callbacks) queueMicrotask(() => fn.call(this));
        }
    }

    function formatHost(hostname) {
        if (hostname.startsWith("[") && hostname.endsWith("]")) return hostname;
        return hostname.includes(":") ? "[" + hostname + "]" : hostname;
    }

    function splitHost(host) {
        if (host.startsWith("[")) {
            const end = host.indexOf("]");
            if (end !== -1) {
                const name = host.slice(1, end);
                const rest = host.slice(end + 1);
                if (rest.startsWith(":") && /^\d+$/.test(rest.slice(1))) {
                    return [name, Number(rest.slice(1))];
                }
                return [name, undefined];
            }
        }
        const index = host.lastIndexOf(":");
        if (index > 0 && /^\d+$/.test(host.slice(index + 1))) {
            return [host.slice(0, index), Number(host.slice(index + 1))];
        }
        return [host, undefined];
    }

    function normalizeRequestArgs(url, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = undefined;
        }
        options = options || {};

        let parsed = null;
        if (typeof url === "string") {
            parsed = native.parseUrl(url);
        } else if (
            url &&
            typeof url === "object" &&
            typeof url.href === "string" &&
            typeof url.protocol === "string"
        ) {
            parsed = native.parseUrl(url.href);
            options = Object.assign({}, url, options);
        } else if (url !== undefined && url !== null) {
            options = url;
        }

        const requestProtocol = options.protocol || (parsed && parsed.protocol) || protocolName;
        if (requestProtocol !== protocolName) {
            throw codedError(
                "ERR_INVALID_PROTOCOL",
                'Protocol "' + requestProtocol + '" not supported. Expected "' + protocolName + '"'
            );
        }

        let hostname = options.hostname;
        let port = options.port;
        if (!hostname && options.host) {
            const split = splitHost(String(options.host));
            hostname = split[0];
            if (port === undefined) port = split[1];
        }
        if (!hostname) hostname = parsed && parsed.hostname;
        if (!hostname) {
            hostname = "localhost";
        }
        if (port === undefined || port === null || port === "") {
            port = parsed && parsed.port ? parsed.port : defaultPort;
        }
        port = Number(port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw codedError(
                "ERR_SOCKET_BAD_PORT",
                "Port should be >= 1 and < 65536. Received " + port,
                RangeError
            );
        }

        let path = options.path || (parsed && parsed.path) || "/";
        path = String(path);
        const method = String(options.method || "GET").toUpperCase();
        if (method !== "CONNECT" && !path.startsWith("/")) {
            throw codedError("ERR_INVALID_URL", 'Request path must start with "/"');
        }

        if (!TOKEN.test(method)) {
            throw codedError(
                "ERR_INVALID_HTTP_TOKEN",
                "Method must be a valid HTTP token: " + method,
                TypeError
            );
        }

        return {
            target: {
                protocol: requestProtocol,
                hostname: String(hostname),
                socketPath: options.socketPath,
                port: port,
                path: path,
                method: method,
                auth: parsed && parsed.auth ? decodeUserInfo(String(parsed.auth)) : undefined,
            },
            options: options,
            callback: callback,
        };
    }

    function request(url, options, callback) {
        return new ClientRequest(url, options, callback);
    }

    function get(url, options, callback) {
        const req = request(url, options, callback);
        req.end();
        return req;
    }

    function createServer(options, requestListener) {
        return new Server(options, requestListener);
    }

    function _connectionListener(socket) {
        if (this && typeof this.emit === "function") this.emit("connection", socket);
    }

    function setMaxIdleHTTPParsers(value) {
        const number = Number(value);
        if (!Number.isInteger(number) || number < 1) {
            throw codedError(
                "ERR_OUT_OF_RANGE",
                'The value of "value" is out of range. It must be >= 1',
                RangeError
            );
        }
        settings.maxIdleParsers = number;
    }

    function setGlobalProxyFromEnv() {
        const env = globalThis.process && globalThis.process.env ? globalThis.process.env : {};
        settings.proxy = {
            http: env.HTTP_PROXY || env.http_proxy || null,
            https: env.HTTPS_PROXY || env.https_proxy || null,
            noProxy: env.NO_PROXY || env.no_proxy || null,
        };
    }

    // The WebSocket export mirrors Node's global WebSocket identity when the
    // runtime provides one. The node-only build has no DOM implementation, so a
    // small EventTarget-compatible base backs the exported classes.
    class WebSocketEventTarget {
        constructor() {
            this._listeners = new Map();
        }
        addEventListener(type, listener, options) {
            if (typeof listener !== "function") return;
            const key = String(type);
            let list = this._listeners.get(key);
            if (!list) {
                list = [];
                this._listeners.set(key, list);
            }
            list.push({ listener, once: Boolean(options && options.once) });
        }
        removeEventListener(type, listener) {
            const list = this._listeners.get(String(type));
            if (!list) return;
            const index = list.findIndex((entry) => entry.listener === listener);
            if (index !== -1) list.splice(index, 1);
        }
        dispatchEvent(event) {
            const list = this._listeners.get(String(event.type));
            if (list) {
                for (const entry of list.slice()) {
                    if (entry.once) this.removeEventListener(event.type, entry.listener);
                    entry.listener.call(this, event);
                }
            }
            const handler = this["on" + event.type];
            if (typeof handler === "function") handler.call(this, event);
            return true;
        }
    }

    class CloseEvent {
        constructor(type, init) {
            init = init || {};
            this.type = String(type || "close");
            this.wasClean = Boolean(init.wasClean);
            this.code = init.code === undefined ? 0 : Number(init.code);
            this.reason = init.reason === undefined ? "" : String(init.reason);
        }
    }

    class MessageEvent {
        constructor(type, init) {
            init = init || {};
            this.type = String(type || "message");
            this.data = init.data;
            this.origin = init.origin === undefined ? "" : String(init.origin);
            this.lastEventId = init.lastEventId === undefined ? "" : String(init.lastEventId);
            this.source = init.source === undefined ? null : init.source;
            this.ports = Array.isArray(init.ports) ? init.ports.slice() : [];
        }
    }

    class WebSocket extends WebSocketEventTarget {
        constructor(url, protocols) {
            super();
            this.url = String(url);
            this.readyState = WebSocket.CONNECTING;
            this.bufferedAmount = 0;
            this.extensions = "";
            this.protocol = "";
            this.binaryType = "blob";
            this.onopen = null;
            this.onerror = null;
            this.onclose = null;
            this.onmessage = null;
            if (protocols !== undefined) {
                const list = Array.isArray(protocols) ? protocols : [protocols];
                this.protocol = list.length > 0 ? String(list[0]) : "";
            }
            throw codedError(
                "ERR_NANOJS_UNSUPPORTED",
                "nanojs node:http WebSocket transport requires a global WebSocket implementation"
            );
        }
    }
    WebSocket.CONNECTING = 0;
    WebSocket.OPEN = 1;
    WebSocket.CLOSING = 2;
    WebSocket.CLOSED = 3;
    WebSocket.prototype.CONNECTING = 0;
    WebSocket.prototype.OPEN = 1;
    WebSocket.prototype.CLOSING = 2;
    WebSocket.prototype.CLOSED = 3;

    const moduleExports = secure
        ? { Agent, Server, createServer, get, request }
        : {
              STATUS_CODES: STATUS_CODES,
              METHODS: METHODS,
              Agent: callableConstructor(Agent),
              ClientRequest: ClientRequest,
              IncomingMessage: IncomingMessage,
              OutgoingMessage: OutgoingMessage,
              ServerResponse: ServerResponse,
              Server: callableConstructor(Server),
              request: request,
              get: get,
              createServer: createServer,
              validateHeaderName: validateHeaderName,
              validateHeaderValue: validateHeaderValue,
              _connectionListener: _connectionListener,
              maxHeaderSize: 16384,
              setGlobalProxyFromEnv: setGlobalProxyFromEnv,
              setMaxIdleHTTPParsers: setMaxIdleHTTPParsers,
              WebSocket:
                  typeof globalThis.WebSocket === "function" ? globalThis.WebSocket : WebSocket,
              CloseEvent:
                  typeof globalThis.CloseEvent === "function" ? globalThis.CloseEvent : CloseEvent,
              MessageEvent:
                  typeof globalThis.MessageEvent === "function"
                      ? globalThis.MessageEvent
                      : MessageEvent,
          };
    Object.defineProperty(moduleExports, "globalAgent", {
        enumerable: true,
        configurable: true,
        get() {
            return globalAgent;
        },
        set(value) {
            globalAgent = value;
        },
    });
    return moduleExports;
}

export { createHttpModule };
const httpModule = createHttpModule({
    protocol: "http:",
    defaultPort: 80,
    secure: false,
    clientRequest(method, url, path, headers, body, tls, agentId, keepAlive, trailers, socketPath) {
        return native.clientRequest(
            method,
            url,
            path,
            headers,
            body,
            agentId,
            keepAlive,
            trailers,
            socketPath
        );
    },
    serverListen(id, port, host, tls, request, pipe, options) {
        return native.serverListen(
            id,
            port,
            host,
            request,
            pipe,
            Number(options?.backlog) || 511,
            Boolean(options?.ipv6Only),
            Boolean(options?.reusePort)
        );
    },
});

export default httpModule;
