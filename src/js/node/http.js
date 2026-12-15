import { callableConstructor, listenPort } from "./compat_helpers.js";
import { Buffer } from "../node.js";
import { Readable } from "./stream.js";
import EventEmitter from "./events.js";
import { getBuiltin } from "../registry.js";

// node:http is only mounted when both the `node` and `async-io` features are
// enabled; the native object exposes HTTP/1.1 framing driven by async-io.
const njs = globalThis.njs;
if (!njs || !njs.http) {
    throw new Error("nanojs:http requires the node and async-io features");
}
const native = njs.http;
let agentId = 0;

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

    function codedError(code, message, Base) {
        const error = new (Base || Error)(message);
        error.code = code;
        return error;
    }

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

    function rejectUnsupportedFraming(name) {
        if (String(name).toLowerCase() === "transfer-encoding") {
            throw codedError(
                "ERR_NOT_SUPPORTED",
                "nanojs buffers HTTP bodies and does not support Transfer-Encoding"
            );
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
            rejectUnsupportedFraming(name);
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
                value: Array.isArray(value) ? value.map(String) : String(value),
            });
            return this;
        },
        appendHeader(name, value) {
            rejectUnsupportedFraming(name);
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
            const encoded = values.map(String);
            if (!existing) {
                this._headers.set(lower, { name: name, value: encoded });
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
            this._headers.delete(String(name).toLowerCase());
            return this;
        },
    };

    function headerPairs(headers) {
        const pairs = [];
        for (const entry of headers.values()) {
            if (Array.isArray(entry.value)) {
                for (const value of entry.value) pairs.push([entry.name, value]);
            } else {
                pairs.push([entry.name, entry.value]);
            }
        }
        return pairs;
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

    function normalizeIncomingHeaders(pairs) {
        const headers = Object.create(null);
        const rawHeaders = [];
        for (const pair of pairs) {
            const name = String(pair[0]);
            const value = String(pair[1]);
            rawHeaders.push(name, value);
            const lower = name.toLowerCase();
            if (lower === "set-cookie") {
                if (headers[lower] === undefined) headers[lower] = [value];
                else headers[lower].push(value);
            } else if (headers[lower] === undefined) {
                headers[lower] = value;
            } else {
                headers[lower] += ", " + value;
            }
        }
        // Collect on a null prototype so header names cannot shadow inherited keys.
        return { headers: Object.setPrototypeOf(headers, Object.prototype), rawHeaders };
    }

    class IncomingMessage extends Readable {
        constructor(info) {
            super({ read() {} });
            this.statusCode = info.statusCode === undefined ? null : info.statusCode;
            this.statusMessage = info.statusMessage === undefined ? null : info.statusMessage;
            this.httpVersion = info.httpVersion || "1.1";
            this.httpVersionMajor = 1;
            this.httpVersionMinor = 1;
            this.method = info.method === undefined ? null : info.method;
            this.url = info.url === undefined ? null : info.url;
            const normalized = normalizeIncomingHeaders(info.headers || []);
            this.headers = normalized.headers;
            this.rawHeaders = normalized.rawHeaders;
            this.trailers = Object.create(null);
            this.rawTrailers = [];
            this.complete = true;
            this.aborted = false;
            this.reusedSocket = info.reusedSocket === true;
            this.socket = info.socket || null;
            this.connection = this.socket;
            this._signal = info.signal === undefined ? null : info.signal;
            const body = info.body ? Buffer.from(info.body) : Buffer.alloc(0);
            if (body.length > 0) this.push(body);
            this.push(null);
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

        _destroy(error, callback) {
            if (typeof callback === "function") callback(error);
        }

        _addHeaderLine(field, value, dest) {
            const name = String(field);
            const text = String(value);
            const lower = name.toLowerCase();
            if (lower === "set-cookie") {
                if (dest[lower] === undefined) dest[lower] = [text];
                else dest[lower].push(text);
            } else if (dest[lower] === undefined) {
                dest[lower] = text;
            } else {
                dest[lower] += ", " + text;
            }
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
                const result = Object.create(null);
                for (const name of Object.keys(this._headers || {})) {
                    const value = this._headers[name];
                    result[name] = Array.isArray(value) ? value.slice() : [value];
                }
                return result;
            },
            set(value) {
                this._headers = value || Object.create(null);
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
                const result = Object.create(null);
                for (const name of Object.keys(this._trailers || {})) {
                    const value = this._trailers[name];
                    result[name] = Array.isArray(value) ? value.slice() : [value];
                }
                return result;
            },
            set(value) {
                this._trailers = value || Object.create(null);
            },
        },
        signal: {
            configurable: true,
            enumerable: false,
            get() {
                return this._signal || undefined;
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
        return new net.Socket(options);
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
            this._active = new Map();
            this._queues = new Map();
        }

        _key(target) {
            return this.getName(target);
        }

        _acquire(key, callback) {
            const active = this._active.get(key) || 0;
            if (active < this.maxSockets) {
                this._active.set(key, active + 1);
                callback(null);
                return;
            }
            let queue = this._queues.get(key);
            if (!queue) {
                queue = [];
                this._queues.set(key, queue);
            }
            queue.push(callback);
        }

        _release(key) {
            const active = (this._active.get(key) || 1) - 1;
            if (active > 0) this._active.set(key, active);
            else this._active.delete(key);
            const queue = this._queues.get(key);
            if (!queue || queue.length === 0) return;
            const callback = queue.shift();
            if (queue.length === 0) this._queues.delete(key);
            queueMicrotask(() => this._acquire(key, callback));
        }

        getName(options) {
            options = options && typeof options === "object" ? options : {};
            const hostname = options.hostname || options.host || "localhost";
            const port =
                options.port === undefined || options.port === null
                    ? this.defaultPort
                    : Number(options.port);
            let name =
                (options.protocol || this.protocol) +
                "//" +
                formatHost(String(hostname)) +
                ":" +
                String(port);
            if (options.localAddress) name += ":" + options.localAddress;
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
            const requests = this.requests[name];
            if (requests && requests.length > 0) {
                const next = requests.shift();
                if (!requests.length) delete this.requests[name];
                if (next) this.addRequest(next, options);
            }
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
            this.requests = Object.create(null);
            this.totalSocketCount = 0;
        }
    };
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

    class ClientRequest extends EventEmitter {
        constructor(target, options) {
            super();
            this.method = target.method;
            this.path = target.path;
            this.host = target.hostname;
            this.protocol = protocolName;
            this.reusedSocket = false;
            this.headersSent = false;
            this.aborted = false;
            this.finished = false;
            this._target = target;
            this._url =
                protocolName + "//" + formatHost(target.hostname) + ":" + target.port + target.path;
            this._headers = new Map();
            this._chunks = [];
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
            this._agentId = this._agent === null ? 0 : this._agent._id;
            this._keepAlive = this._agent === null ? false : Boolean(this._agent.keepAlive);
            this._agentKey = this._agent === null ? null : this._agent._key(target);
            this._slotHeld = false;
            this._tls = normalizeClientTls(
                options,
                this._agent === null ? null : this._agent.options
            );

            const headers = options.headers;
            if (Array.isArray(headers)) {
                for (const pair of headers) this.appendHeader(pair[0], pair[1]);
            } else if (headers && typeof headers === "object") {
                for (const name of Object.keys(headers)) {
                    this.setHeader(name, headers[name]);
                }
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
            this._chunks.push(buffer);
            this._hasBody = true;
            if (typeof callback === "function") queueMicrotask(callback);
            return true;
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
            this.finished = true;
            if (this._destroyed || this.aborted) {
                if (typeof callback === "function") queueMicrotask(callback);
                return this;
            }
            this._send(callback);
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
            if (this._sent && !this._completed && !this._closed) this._armTimeout();
            return this;
        }

        abort() {
            if (this._closed || this._completed || this.aborted) return this;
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
            if (this._closed) return this;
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
            this._clearTimer();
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

        _armTimeout() {
            this._clearTimer();
            if (this._timeoutMs === null || this._timeoutMs <= 0 || this._completed) return;
            this._timeoutTimer = setTimeout(() => {
                this._timeoutTimer = null;
                if (this._completed || this._closed) return;
                this.emit("timeout");
            }, this._timeoutMs);
        }

        _clearTimer() {
            if (this._timeoutTimer !== null) {
                clearTimeout(this._timeoutTimer);
                this._timeoutTimer = null;
            }
        }

        _cleanup() {
            this._clearTimer();
            if (this._signal !== null && this._signalListener !== null) {
                this._signal.removeEventListener("abort", this._signalListener);
                this._signalListener = null;
            }
        }

        _emitFinish() {
            if (this._finishEmitted || this._destroyed || this._closed) return;
            this._finishEmitted = true;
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
            this._closed = true;
            this._cleanup();
            this.emit("close");
        }

        _collectHeaders() {
            if (!this.hasHeader("host")) {
                const host =
                    this._target.port === defaultPort
                        ? formatHost(this._target.hostname)
                        : formatHost(this._target.hostname) + ":" + this._target.port;
                this.setHeader("Host", host);
            }
            if (!this.hasHeader("connection")) {
                this.setHeader("Connection", this._keepAlive ? "keep-alive" : "close");
            }
            if (
                this._hasBody &&
                !this.hasHeader("content-length") &&
                !this.hasHeader("transfer-encoding")
            ) {
                const length = this._chunks.reduce((sum, item) => sum + item.length, 0);
                this.setHeader("Content-Length", String(length));
            }
            return headerPairs(this._headers);
        }

        _releaseSlot() {
            if (!this._slotHeld) return;
            this._slotHeld = false;
            this._agent._release(this._agentKey);
        }

        _send(callback) {
            const headers = this._collectHeaders();
            const body = Buffer.concat(this._chunks);
            this.headersSent = true;
            this._sent = true;

            const start = () => {
                if (this._destroyed || this.aborted || this._closed) {
                    this._releaseSlot();
                    return;
                }
                let id;
                try {
                    id = sendRequest(
                        this.method,
                        this._url,
                        headers,
                        body,
                        this._tls,
                        this._agentId,
                        this._keepAlive,
                        (response) => {
                            this._nativeId = 0;
                            this._releaseSlot();
                            if (this._closed) return;
                            this._completed = true;
                            this.reusedSocket = response.reusedSocket === true;
                            this._cleanup();
                            if (this._destroyed || this.aborted) {
                                if (this._destroyError !== null) {
                                    this._emitError(this._destroyError);
                                }
                                this._emitClose();
                                return;
                            }
                            const incoming = new IncomingMessage(response);
                            if (response.upgrade) {
                                let socket;
                                try {
                                    socket = createUpgradeSocket(response);
                                } catch (error) {
                                    this._emitError(error);
                                    this._emitClose();
                                    return;
                                }
                                if (this.listenerCount("upgrade") > 0) {
                                    this.emit(
                                        "upgrade",
                                        incoming,
                                        socket,
                                        Buffer.from(response.head || [])
                                    );
                                } else {
                                    socket.destroy();
                                }
                                queueMicrotask(() => this._emitClose());
                                return;
                            }
                            this.emit("response", incoming);
                            queueMicrotask(() => this._emitClose());
                        },
                        (error) => {
                            this._nativeId = 0;
                            this._releaseSlot();
                            if (this._closed) return;
                            this._completed = true;
                            this._cleanup();
                            this._emitError(
                                this._destroyError !== null ? this._destroyError : error
                            );
                            this._emitClose();
                        }
                    );
                } catch (error) {
                    this._releaseSlot();
                    this.headersSent = true;
                    this._completed = true;
                    queueMicrotask(() => {
                        this._emitError(error);
                        this._emitClose();
                    });
                    if (typeof callback === "function") queueMicrotask(callback);
                    return;
                }
                this._nativeId = id;
                this._armTimeout();
                if (typeof callback === "function") queueMicrotask(callback);
            };

            if (this._agent === null) {
                start();
                return;
            }
            this._slotHeld = true;
            this._agent._acquire(this._agentKey, (error) => {
                if (error) {
                    this._slotHeld = false;
                    this._completed = true;
                    this._cleanup();
                    queueMicrotask(() => {
                        this._emitError(error);
                        this._emitClose();
                    });
                    if (typeof callback === "function") queueMicrotask(callback);
                    return;
                }
                start();
            });
        }
    }

    Object.assign(ClientRequest.prototype, outgoingHeaders);
    Object.defineProperty(ClientRequest.prototype, "path", {
        configurable: true,
        enumerable: true,
        get() {
            return this._path;
        },
        set(value) {
            this._path = value;
        },
    });

    class ServerResponse extends EventEmitter {
        constructor(req) {
            super();
            this.statusCode = 200;
            this.statusMessage = "OK";
            this.headersSent = false;
            this.writableEnded = false;
            this.finished = false;
            this._statusMessageExplicit = false;
            this.req = req;
            this._requestId = 0;
            this._header = null;
            this.sendDate = true;
            this._headers = new Map();
            this._chunks = [];
            this._writeCallbacks = [];
            this._ended = false;
            this._closed = false;
            this._destroying = false;
        }

        get writable() {
            return !this.writableEnded && !this._destroying && !this._closed;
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
            if (headers !== undefined && headers !== null) {
                const list = Array.isArray(headers) ? headers : Object.entries(headers);
                for (const pair of list) {
                    validateHeaderName(String(pair[0]));
                    validateHeaderValue(String(pair[0]), pair[1]);
                }
            }
            if (!this._informationalHeaders) this._informationalHeaders = [];
            this._informationalHeaders.push({ status, headers });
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
                this.statusMessage = STATUS_CODES[code] || "Unknown";
                this._statusMessageExplicit = false;
            }
            if (headers) {
                if (Array.isArray(headers)) {
                    for (const pair of headers) this.appendHeader(pair[0], pair[1]);
                } else {
                    for (const name of Object.keys(headers)) {
                        this.setHeader(name, headers[name]);
                    }
                }
            }
            if (!this._requestId) {
                if (INVALID_HEADER_CHARS.test(this.statusMessage)) {
                    throw codedError("ERR_INVALID_CHAR", "Invalid character in statusMessage");
                }
                const lines = ["HTTP/1.1 " + code + " " + this.statusMessage];
                for (const [name, value] of headerPairs(this._headers))
                    lines.push(name + ": " + value);
                if (this.sendDate && !this.hasHeader("date"))
                    lines.push("Date: " + new Date().toUTCString());
                if (!this.hasHeader("connection")) lines.push("Connection: keep-alive");
                this._hasBody =
                    this.req?.method !== "HEAD" && code >= 200 && code !== 204 && code !== 304;
                this.chunkedEncoding = this._hasBody && !this.hasHeader("content-length");
                if (this.chunkedEncoding) lines.push("Transfer-Encoding: chunked");
                this._header = lines.join("\r\n") + "\r\n\r\n";
            }
            this.headersSent = true;
            return this;
        }

        _writeToSocket(body) {
            if (!this.socket) {
                this._pendingResponse = body;
                return;
            }
            this._pendingResponse = null;
            const parts = [Buffer.from(this._header, "latin1")];
            if (this._hasBody) {
                if (this.chunkedEncoding) {
                    if (body.length)
                        parts.push(
                            Buffer.from(body.length.toString(16) + "\r\n"),
                            body,
                            Buffer.from("\r\n")
                        );
                    parts.push(Buffer.from("0\r\n\r\n"));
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
            if (!this._requestId && !this.headersSent) this._implicitHeader();
            this._chunks.push(buffer);
            if (typeof callback === "function") {
                this._writeCallbacks.push(callback);
            }
            return true;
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
            if (!this._requestId && !this._header) this.writeHead(code);
            this._ended = true;
            this.writableEnded = true;
            this.finished = true;
            this.headersSent = true;
            if (typeof callback === "function") {
                this._writeCallbacks.push(callback);
            }

            const message = this._statusMessageExplicit
                ? this.statusMessage
                : STATUS_CODES[this.statusCode] || "Unknown";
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
                scheduled = native.serverRespond(
                    requestId,
                    this.statusCode,
                    message,
                    headerPairs(this._headers),
                    body,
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
                // The response is already owned by the native encoder; the
                // fully buffered write cannot be cancelled from JS.
                return this;
            }
            this._destroying = true;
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
            this.emit("close");
        }

        _flushWriteCallbacks(error) {
            const callbacks = this._writeCallbacks.splice(0);
            for (const callback of callbacks) {
                queueMicrotask(() => callback(error));
            }
        }
    }

    Object.assign(ServerResponse.prototype, outgoingHeaders);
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
            this.timeout = 0;
            // Milliseconds allowed for a connection to deliver a complete
            // request; 0 disables the timer. Sampled when an accept wait begins,
            // so a change applies to the next wait (before listen() or after the
            // current connection is handled).
            this.requestTimeout = 30000;
            if (typeof requestListener === "function") {
                this.on("request", requestListener);
            }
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
            port = listenPort(port);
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
                    (address) => {
                        if (this._closed) {
                            this._finishClose();
                            return;
                        }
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
            const { Socket } = getBuiltin("node:net");
            const socket = new Socket();
            socket._njsAttachAddresses(info);
            if (this._tls) socket.encrypted = true;
            const request = new IncomingMessage(info);
            request.socket = socket;
            const response = new ServerResponse(request);
            response._requestId = info.id;
            response.assignSocket(socket);
            this.emit("request", request, response);
        }

        _dispatchUpgrade(info) {
            const request = new IncomingMessage(info);
            let socket;
            try {
                socket = createUpgradeSocket(info);
                request.socket = socket;
            } catch (error) {
                this.emit("clientError", normalizeError(error), null);
                return;
            }
            if (this.listenerCount("upgrade") > 0) {
                this._connections.add(socket);
                socket.once("close", () => this._connections.delete(socket));
                this.emit("upgrade", request, socket, Buffer.from(info.head || []));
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
            // nanojs binds servers to 127.0.0.1 by default, so the options-only
            // client form uses the same loopback default.
            hostname = "127.0.0.1";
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
        if (!path.startsWith("/")) {
            throw codedError("ERR_INVALID_URL", 'Request path must start with "/"');
        }

        const method = String(options.method || "GET").toUpperCase();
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
        const normalized = normalizeRequestArgs(url, options, callback);
        const req = new ClientRequest(normalized.target, normalized.options);
        if (typeof normalized.callback === "function") {
            req.once("response", normalized.callback);
        }
        return req;
    }

    function get(url, options, callback) {
        const req = request(url, options, callback);
        req.end();
        return req;
    }

    function createServer(options, requestListener) {
        return new Server(options, requestListener);
    }

    class OutgoingMessage extends EventEmitter {
        constructor() {
            super();
            this.headersSent = false;
            this.writableEnded = false;
            this.finished = false;
            this._headers = new Map();
            this._chunks = [];
            this._timeoutMs = null;
            this._timeoutTimer = null;
        }

        write(chunk, encoding, callback) {
            if (typeof encoding === "function") {
                callback = encoding;
                encoding = undefined;
            }
            if (this.writableEnded) {
                throw codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
            }
            this._chunks.push(toBuffer(chunk, encoding));
            if (typeof callback === "function") queueMicrotask(callback);
            return true;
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
                this.writableEnded = true;
                this.finished = true;
                queueMicrotask(() => {
                    this.emit("finish");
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

        addTrailers() {}

        _finish() {
            if (!this.writableEnded) this.end();
        }
    }
    Object.assign(OutgoingMessage.prototype, outgoingHeaders);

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
        globalThis.__njs_http_max_idle_parsers = number;
    }

    function setGlobalProxyFromEnv() {
        const env = globalThis.process && globalThis.process.env ? globalThis.process.env : {};
        globalThis.__njs_http_proxy = {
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
    clientRequest(method, url, headers, body, tls, agentId, keepAlive, resolve, reject) {
        return native.clientRequest(
            method,
            url,
            headers,
            body,
            agentId,
            keepAlive,
            resolve,
            reject
        );
    },
    serverListen(id, port, host, tls, resolve, reject) {
        return native.serverListen(id, port, host, resolve, reject);
    },
});

export default httpModule;
