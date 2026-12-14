import { Buffer as BufferCtor } from "../node.js";
import { Readable, Duplex } from "./stream.js";
import EventEmitter from "./events.js";
import urlClasses from "../url.js";

// Real HTTP/2 (h2c prior knowledge) through libnghttp2. The native object
// owns sessions and sockets; this file owns the Node-facing EventEmitter,
// Duplex, header, and option surface.
const njs = globalThis.njs;
if (!njs || !njs.http2) {
    throw new Error("nanojs:http2 requires the node and async-io features");
}
const native = njs.http2;

const URLClass = urlClasses.URL;
const nextTick = (function () {
    if (typeof process !== "undefined" && process && typeof process.nextTick === "function") {
        return function schedule(callback, ...args) {
            process.nextTick(callback, ...args);
        };
    }
    return function schedule(callback, ...args) {
        Promise.resolve().then(() => callback(...args));
    };
})();

const kId = Symbol("nanojs.http2.id");
const kClient = Symbol("nanojs.http2.client");
const kScheme = Symbol("nanojs.http2.scheme");
const kAuthority = Symbol("nanojs.http2.authority");
const kStreams = Symbol("nanojs.http2.streams");
const kClosed = Symbol("nanojs.http2.closed");
const kDestroyed = Symbol("nanojs.http2.destroyed");
const kConnecting = Symbol("nanojs.http2.connecting");
const kConnected = Symbol("nanojs.http2.connected");
const kClosing = Symbol("nanojs.http2.closing");
const kDisposed = Symbol("nanojs.http2.disposed");
const kPumping = Symbol("nanojs.http2.pumping");
const kServer = Symbol("nanojs.http2.server");
const kHeadersSeen = Symbol("nanojs.http2.headersSeen");
const kHeadersSent = Symbol("nanojs.http2.headersSent");
const kAdditionalHeaders = Symbol("nanojs.http2.additionalHeaders");
const kEnded = Symbol("nanojs.http2.ended");
const kProtocolClosed = Symbol("nanojs.http2.protocolClosed");
const kResetSent = Symbol("nanojs.http2.resetSent");
const kRequestMethod = Symbol("nanojs.http2.requestMethod");
const kSuppressBody = Symbol("nanojs.http2.suppressBody");
const kResponseHeaders = Symbol("nanojs.http2.responseHeaders");
const kListening = Symbol("nanojs.http2.listening");
const kAddress = Symbol("nanojs.http2.address");
const kSessions = Symbol("nanojs.http2.sessions");
const kAccepting = Symbol("nanojs.http2.accepting");

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PSEUDO_TOKEN = /^:[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_HEADER_CHARS = /[\r\n\0]/;

const HTTP2_HEADER_STATUS = ":status";
const HTTP2_HEADER_METHOD = ":method";
const HTTP2_HEADER_PATH = ":path";
const HTTP2_HEADER_SCHEME = ":scheme";
const HTTP2_HEADER_AUTHORITY = ":authority";
const HTTP2_HEADER_CONTENT_TYPE = "content-type";
const HTTP2_HEADER_CONTENT_LENGTH = "content-length";
const HTTP2_HEADER_CONTENT_ENCODING = "content-encoding";
const HTTP2_HEADER_ACCEPT_ENCODING = "accept-encoding";
const HTTP2_HEADER_USER_AGENT = "user-agent";
const HTTP2_HEADER_CACHE_CONTROL = "cache-control";
const HTTP2_HEADER_ETAG = "etag";
const HTTP2_HEADER_LAST_MODIFIED = "last-modified";
const HTTP2_HEADER_SET_COOKIE = "set-cookie";

const constants = Object.freeze({
    DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0,
    DEFAULT_SETTINGS_ENABLE_PUSH: 1,
    DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096,
    DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535,
    DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 4294967295,
    DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384,
    DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535,
    HTTP2_HEADER_ACCEPT: "accept",
    HTTP2_HEADER_ACCEPT_CHARSET: "accept-charset",
    HTTP2_HEADER_ACCEPT_ENCODING: "accept-encoding",
    HTTP2_HEADER_ACCEPT_LANGUAGE: "accept-language",
    HTTP2_HEADER_ACCEPT_RANGES: "accept-ranges",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_CREDENTIALS: "access-control-allow-credentials",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_HEADERS: "access-control-allow-headers",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_METHODS: "access-control-allow-methods",
    HTTP2_HEADER_ACCESS_CONTROL_ALLOW_ORIGIN: "access-control-allow-origin",
    HTTP2_HEADER_ACCESS_CONTROL_EXPOSE_HEADERS: "access-control-expose-headers",
    HTTP2_HEADER_ACCESS_CONTROL_MAX_AGE: "access-control-max-age",
    HTTP2_HEADER_ACCESS_CONTROL_REQUEST_HEADERS: "access-control-request-headers",
    HTTP2_HEADER_ACCESS_CONTROL_REQUEST_METHOD: "access-control-request-method",
    HTTP2_HEADER_AGE: "age",
    HTTP2_HEADER_ALLOW: "allow",
    HTTP2_HEADER_ALT_SVC: "alt-svc",
    HTTP2_HEADER_AUTHORITY: ":authority",
    HTTP2_HEADER_AUTHORIZATION: "authorization",
    HTTP2_HEADER_CACHE_CONTROL: "cache-control",
    HTTP2_HEADER_CONNECTION: "connection",
    HTTP2_HEADER_CONTENT_DISPOSITION: "content-disposition",
    HTTP2_HEADER_CONTENT_ENCODING: "content-encoding",
    HTTP2_HEADER_CONTENT_LANGUAGE: "content-language",
    HTTP2_HEADER_CONTENT_LENGTH: "content-length",
    HTTP2_HEADER_CONTENT_LOCATION: "content-location",
    HTTP2_HEADER_CONTENT_MD5: "content-md5",
    HTTP2_HEADER_CONTENT_RANGE: "content-range",
    HTTP2_HEADER_CONTENT_SECURITY_POLICY: "content-security-policy",
    HTTP2_HEADER_CONTENT_TYPE: "content-type",
    HTTP2_HEADER_COOKIE: "cookie",
    HTTP2_HEADER_DATE: "date",
    HTTP2_HEADER_DNT: "dnt",
    HTTP2_HEADER_EARLY_DATA: "early-data",
    HTTP2_HEADER_ETAG: "etag",
    HTTP2_HEADER_EXPECT: "expect",
    HTTP2_HEADER_EXPECT_CT: "expect-ct",
    HTTP2_HEADER_EXPIRES: "expires",
    HTTP2_HEADER_FORWARDED: "forwarded",
    HTTP2_HEADER_FROM: "from",
    HTTP2_HEADER_HOST: "host",
    HTTP2_HEADER_HTTP2_SETTINGS: "http2-settings",
    HTTP2_HEADER_IF_MATCH: "if-match",
    HTTP2_HEADER_IF_MODIFIED_SINCE: "if-modified-since",
    HTTP2_HEADER_IF_NONE_MATCH: "if-none-match",
    HTTP2_HEADER_IF_RANGE: "if-range",
    HTTP2_HEADER_IF_UNMODIFIED_SINCE: "if-unmodified-since",
    HTTP2_HEADER_KEEP_ALIVE: "keep-alive",
    HTTP2_HEADER_LAST_MODIFIED: "last-modified",
    HTTP2_HEADER_LINK: "link",
    HTTP2_HEADER_LOCATION: "location",
    HTTP2_HEADER_MAX_FORWARDS: "max-forwards",
    HTTP2_HEADER_METHOD: ":method",
    HTTP2_HEADER_ORIGIN: "origin",
    HTTP2_HEADER_PATH: ":path",
    HTTP2_HEADER_PREFER: "prefer",
    HTTP2_HEADER_PRIORITY: "priority",
    HTTP2_HEADER_PROTOCOL: ":protocol",
    HTTP2_HEADER_PROXY_AUTHENTICATE: "proxy-authenticate",
    HTTP2_HEADER_PROXY_AUTHORIZATION: "proxy-authorization",
    HTTP2_HEADER_PROXY_CONNECTION: "proxy-connection",
    HTTP2_HEADER_PURPOSE: "purpose",
    HTTP2_HEADER_RANGE: "range",
    HTTP2_HEADER_REFERER: "referer",
    HTTP2_HEADER_REFRESH: "refresh",
    HTTP2_HEADER_RETRY_AFTER: "retry-after",
    HTTP2_HEADER_SCHEME: ":scheme",
    HTTP2_HEADER_SERVER: "server",
    HTTP2_HEADER_SET_COOKIE: "set-cookie",
    HTTP2_HEADER_STATUS: ":status",
    HTTP2_HEADER_STRICT_TRANSPORT_SECURITY: "strict-transport-security",
    HTTP2_HEADER_TE: "te",
    HTTP2_HEADER_TIMING_ALLOW_ORIGIN: "timing-allow-origin",
    HTTP2_HEADER_TK: "tk",
    HTTP2_HEADER_TRAILER: "trailer",
    HTTP2_HEADER_TRANSFER_ENCODING: "transfer-encoding",
    HTTP2_HEADER_UPGRADE: "upgrade",
    HTTP2_HEADER_UPGRADE_INSECURE_REQUESTS: "upgrade-insecure-requests",
    HTTP2_HEADER_USER_AGENT: "user-agent",
    HTTP2_HEADER_VARY: "vary",
    HTTP2_HEADER_VIA: "via",
    HTTP2_HEADER_WARNING: "warning",
    HTTP2_HEADER_WWW_AUTHENTICATE: "www-authenticate",
    HTTP2_HEADER_X_CONTENT_TYPE_OPTIONS: "x-content-type-options",
    HTTP2_HEADER_X_FORWARDED_FOR: "x-forwarded-for",
    HTTP2_HEADER_X_FRAME_OPTIONS: "x-frame-options",
    HTTP2_HEADER_X_XSS_PROTECTION: "x-xss-protection",
    HTTP2_METHOD_ACL: "ACL",
    HTTP2_METHOD_BASELINE_CONTROL: "BASELINE-CONTROL",
    HTTP2_METHOD_BIND: "BIND",
    HTTP2_METHOD_CHECKIN: "CHECKIN",
    HTTP2_METHOD_CHECKOUT: "CHECKOUT",
    HTTP2_METHOD_CONNECT: "CONNECT",
    HTTP2_METHOD_COPY: "COPY",
    HTTP2_METHOD_DELETE: "DELETE",
    HTTP2_METHOD_GET: "GET",
    HTTP2_METHOD_HEAD: "HEAD",
    HTTP2_METHOD_LABEL: "LABEL",
    HTTP2_METHOD_LINK: "LINK",
    HTTP2_METHOD_LOCK: "LOCK",
    HTTP2_METHOD_MERGE: "MERGE",
    HTTP2_METHOD_MKACTIVITY: "MKACTIVITY",
    HTTP2_METHOD_MKCALENDAR: "MKCALENDAR",
    HTTP2_METHOD_MKCOL: "MKCOL",
    HTTP2_METHOD_MKREDIRECTREF: "MKREDIRECTREF",
    HTTP2_METHOD_MKWORKSPACE: "MKWORKSPACE",
    HTTP2_METHOD_MOVE: "MOVE",
    HTTP2_METHOD_OPTIONS: "OPTIONS",
    HTTP2_METHOD_ORDERPATCH: "ORDERPATCH",
    HTTP2_METHOD_PATCH: "PATCH",
    HTTP2_METHOD_POST: "POST",
    HTTP2_METHOD_PRI: "PRI",
    HTTP2_METHOD_PROPFIND: "PROPFIND",
    HTTP2_METHOD_PROPPATCH: "PROPPATCH",
    HTTP2_METHOD_PUT: "PUT",
    HTTP2_METHOD_REBIND: "REBIND",
    HTTP2_METHOD_REPORT: "REPORT",
    HTTP2_METHOD_SEARCH: "SEARCH",
    HTTP2_METHOD_TRACE: "TRACE",
    HTTP2_METHOD_UNBIND: "UNBIND",
    HTTP2_METHOD_UNCHECKOUT: "UNCHECKOUT",
    HTTP2_METHOD_UNLINK: "UNLINK",
    HTTP2_METHOD_UNLOCK: "UNLOCK",
    HTTP2_METHOD_UPDATE: "UPDATE",
    HTTP2_METHOD_UPDATEREDIRECTREF: "UPDATEREDIRECTREF",
    HTTP2_METHOD_VERSION_CONTROL: "VERSION-CONTROL",
    HTTP_STATUS_ACCEPTED: 202,
    HTTP_STATUS_ALREADY_REPORTED: 208,
    HTTP_STATUS_BAD_GATEWAY: 502,
    HTTP_STATUS_BAD_REQUEST: 400,
    HTTP_STATUS_BANDWIDTH_LIMIT_EXCEEDED: 509,
    HTTP_STATUS_CONFLICT: 409,
    HTTP_STATUS_CONTINUE: 100,
    HTTP_STATUS_CREATED: 201,
    HTTP_STATUS_EARLY_HINTS: 103,
    HTTP_STATUS_EXPECTATION_FAILED: 417,
    HTTP_STATUS_FAILED_DEPENDENCY: 424,
    HTTP_STATUS_FORBIDDEN: 403,
    HTTP_STATUS_FOUND: 302,
    HTTP_STATUS_GATEWAY_TIMEOUT: 504,
    HTTP_STATUS_GONE: 410,
    HTTP_STATUS_HTTP_VERSION_NOT_SUPPORTED: 505,
    HTTP_STATUS_IM_USED: 226,
    HTTP_STATUS_INSUFFICIENT_STORAGE: 507,
    HTTP_STATUS_INTERNAL_SERVER_ERROR: 500,
    HTTP_STATUS_LENGTH_REQUIRED: 411,
    HTTP_STATUS_LOCKED: 423,
    HTTP_STATUS_LOOP_DETECTED: 508,
    HTTP_STATUS_METHOD_NOT_ALLOWED: 405,
    HTTP_STATUS_MISDIRECTED_REQUEST: 421,
    HTTP_STATUS_MOVED_PERMANENTLY: 301,
    HTTP_STATUS_MULTIPLE_CHOICES: 300,
    HTTP_STATUS_MULTI_STATUS: 207,
    HTTP_STATUS_NETWORK_AUTHENTICATION_REQUIRED: 511,
    HTTP_STATUS_NON_AUTHORITATIVE_INFORMATION: 203,
    HTTP_STATUS_NOT_ACCEPTABLE: 406,
    HTTP_STATUS_NOT_EXTENDED: 510,
    HTTP_STATUS_NOT_FOUND: 404,
    HTTP_STATUS_NOT_IMPLEMENTED: 501,
    HTTP_STATUS_NOT_MODIFIED: 304,
    HTTP_STATUS_NO_CONTENT: 204,
    HTTP_STATUS_OK: 200,
    HTTP_STATUS_PARTIAL_CONTENT: 206,
    HTTP_STATUS_PAYLOAD_TOO_LARGE: 413,
    HTTP_STATUS_PAYMENT_REQUIRED: 402,
    HTTP_STATUS_PERMANENT_REDIRECT: 308,
    HTTP_STATUS_PRECONDITION_FAILED: 412,
    HTTP_STATUS_PRECONDITION_REQUIRED: 428,
    HTTP_STATUS_PROCESSING: 102,
    HTTP_STATUS_PROXY_AUTHENTICATION_REQUIRED: 407,
    HTTP_STATUS_RANGE_NOT_SATISFIABLE: 416,
    HTTP_STATUS_REQUEST_HEADER_FIELDS_TOO_LARGE: 431,
    HTTP_STATUS_REQUEST_TIMEOUT: 408,
    HTTP_STATUS_RESET_CONTENT: 205,
    HTTP_STATUS_SEE_OTHER: 303,
    HTTP_STATUS_SERVICE_UNAVAILABLE: 503,
    HTTP_STATUS_SWITCHING_PROTOCOLS: 101,
    HTTP_STATUS_TEAPOT: 418,
    HTTP_STATUS_TEMPORARY_REDIRECT: 307,
    HTTP_STATUS_TOO_EARLY: 425,
    HTTP_STATUS_TOO_MANY_REQUESTS: 429,
    HTTP_STATUS_UNAUTHORIZED: 401,
    HTTP_STATUS_UNAVAILABLE_FOR_LEGAL_REASONS: 451,
    HTTP_STATUS_UNPROCESSABLE_ENTITY: 422,
    HTTP_STATUS_UNSUPPORTED_MEDIA_TYPE: 415,
    HTTP_STATUS_UPGRADE_REQUIRED: 426,
    HTTP_STATUS_URI_TOO_LONG: 414,
    HTTP_STATUS_USE_PROXY: 305,
    HTTP_STATUS_VARIANT_ALSO_NEGOTIATES: 506,
    MAX_INITIAL_WINDOW_SIZE: 2147483647,
    MAX_MAX_FRAME_SIZE: 16777215,
    MIN_MAX_FRAME_SIZE: 16384,
    NGHTTP2_CANCEL: 8,
    NGHTTP2_COMPRESSION_ERROR: 9,
    NGHTTP2_CONNECT_ERROR: 10,
    NGHTTP2_DEFAULT_WEIGHT: 16,
    NGHTTP2_ENHANCE_YOUR_CALM: 11,
    NGHTTP2_ERR_FRAME_SIZE_ERROR: -522,
    NGHTTP2_FLAG_ACK: 1,
    NGHTTP2_FLAG_END_HEADERS: 4,
    NGHTTP2_FLAG_END_STREAM: 1,
    NGHTTP2_FLAG_NONE: 0,
    NGHTTP2_FLAG_PADDED: 8,
    NGHTTP2_FLAG_PRIORITY: 32,
    NGHTTP2_FLOW_CONTROL_ERROR: 3,
    NGHTTP2_FRAME_SIZE_ERROR: 6,
    NGHTTP2_HTTP_1_1_REQUIRED: 13,
    NGHTTP2_INADEQUATE_SECURITY: 12,
    NGHTTP2_INTERNAL_ERROR: 2,
    NGHTTP2_NO_ERROR: 0,
    NGHTTP2_PROTOCOL_ERROR: 1,
    NGHTTP2_REFUSED_STREAM: 7,
    NGHTTP2_SESSION_CLIENT: 1,
    NGHTTP2_SESSION_SERVER: 0,
    NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 8,
    NGHTTP2_SETTINGS_ENABLE_PUSH: 2,
    NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 1,
    NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 4,
    NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 3,
    NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 5,
    NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 6,
    NGHTTP2_SETTINGS_TIMEOUT: 4,
    NGHTTP2_STREAM_CLOSED: 5,
    NGHTTP2_STREAM_STATE_CLOSED: 7,
    NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL: 5,
    NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE: 6,
    NGHTTP2_STREAM_STATE_IDLE: 1,
    NGHTTP2_STREAM_STATE_OPEN: 2,
    NGHTTP2_STREAM_STATE_RESERVED_LOCAL: 3,
    NGHTTP2_STREAM_STATE_RESERVED_REMOTE: 4,
    PADDING_STRATEGY_ALIGNED: 1,
    PADDING_STRATEGY_CALLBACK: 1,
    PADDING_STRATEGY_MAX: 2,
    PADDING_STRATEGY_NONE: 0,
    NGHTTP2_ERR_DEFERRED: -508,
    NGHTTP2_ERR_INVALID_ARGUMENT: -501,
    NGHTTP2_ERR_NOMEM: -901,
    NGHTTP2_ERR_STREAM_CLOSED: -510,
    NGHTTP2_ERR_STREAM_ID_NOT_AVAILABLE: -509,
    NGHTTP2_HCAT_HEADERS: 3,
    NGHTTP2_HCAT_PUSH_RESPONSE: 2,
    NGHTTP2_HCAT_REQUEST: 0,
    NGHTTP2_HCAT_RESPONSE: 1,
    NGHTTP2_NV_FLAG_NONE: 0,
    NGHTTP2_NV_FLAG_NO_INDEX: 1,
    STREAM_OPTION_EMPTY_PAYLOAD: 1,
    STREAM_OPTION_GET_TRAILERS: 2,
});

const ERROR_NAMES = {
    0: "NO_ERROR",
    1: "PROTOCOL_ERROR",
    2: "INTERNAL_ERROR",
    3: "FLOW_CONTROL_ERROR",
    4: "SETTINGS_TIMEOUT",
    5: "STREAM_CLOSED",
    6: "FRAME_SIZE_ERROR",
    7: "REFUSED_STREAM",
    8: "CANCEL",
    9: "COMPRESSION_ERROR",
    10: "CONNECT_ERROR",
    11: "ENHANCE_YOUR_CALM",
    12: "INADEQUATE_SECURITY",
    13: "HTTP_1_1_REQUIRED",
};

function codedError(code, message, Base) {
    const error = new (Base || Error)(message);
    error.code = code;
    return error;
}

function unsupported(what) {
    return codedError("ERR_NANOJS_UNSUPPORTED", "nanojs node:http2 does not implement " + what);
}

function wrapError(value) {
    if (value instanceof Error) return value;
    const error = new Error(
        value && typeof value.message === "string" ? value.message : String(value)
    );
    if (value && typeof value.code === "string") error.code = value.code;
    if (value && typeof value.errno === "number") error.errno = value.errno;
    return error;
}

function validateHeaderName(name) {
    if (typeof name !== "string" || !(TOKEN.test(name) || PSEUDO_TOKEN.test(name))) {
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
    if (INVALID_HEADER_CHARS.test(String(value))) {
        throw codedError(
            "ERR_INVALID_CHAR",
            'Invalid character in header content ["' + name + '"]',
            TypeError
        );
    }
}

function addHeader(pairs, name, value) {
    if (value === undefined) return;
    validateHeaderName(name);
    if (Array.isArray(value)) {
        for (const item of value) {
            validateHeaderValue(name, item);
            pairs.push([name, String(item)]);
        }
        return;
    }
    if (value === null) return;
    validateHeaderValue(name, value);
    pairs.push([name, String(value)]);
}

// Pseudo-headers must precede regular headers. Known pseudo fields keep the
// order nghttp2 expects; unknown pseudo fields are still emitted first.
function buildHeaderPairs(headers, pseudoOrder) {
    const pairs = [];
    const used = new Set();
    for (const name of pseudoOrder) {
        if (Object.prototype.hasOwnProperty.call(headers, name)) {
            addHeader(pairs, name, headers[name]);
            used.add(name);
        }
    }
    for (const name of Object.keys(headers)) {
        if (used.has(name) || name.charCodeAt(0) !== 58) continue;
        addHeader(pairs, name, headers[name]);
        used.add(name);
    }
    for (const name of Object.keys(headers)) {
        if (used.has(name) || name.charCodeAt(0) === 58) continue;
        addHeader(pairs, name, headers[name]);
    }
    return pairs;
}

function headersFromPairs(pairs) {
    const headers = {};
    for (const pair of pairs) {
        const name = pair[0];
        const value = pair[1];
        if (name === HTTP2_HEADER_STATUS) {
            const status = Number(value);
            headers[name] = Number.isFinite(status) ? status : value;
            continue;
        }
        if (name === HTTP2_HEADER_SET_COOKIE) {
            if (headers[name] === undefined) headers[name] = [];
            headers[name].push(value);
            continue;
        }
        if (headers[name] === undefined) headers[name] = value;
        else headers[name] = String(headers[name]) + ", " + value;
    }
    return headers;
}

function rawHeadersFromPairs(pairs) {
    const raw = [];
    for (const pair of pairs) raw.push(pair[0], pair[1]);
    return raw;
}

function pemText(value, label) {
    if (typeof value === "string") return value;
    if (BufferCtor.isBuffer(value) || value instanceof Uint8Array) {
        return BufferCtor.from(value).toString("utf8");
    }
    throw codedError(
        "ERR_INVALID_ARG_TYPE",
        label + " must be a PEM string, Buffer, or TypedArray",
        TypeError
    );
}

function pemList(value, label) {
    if (Array.isArray(value)) {
        return value.map((item) => pemText(item, label)).join("\n");
    }
    return pemText(value, label);
}

function normalizeCa(value) {
    if (Array.isArray(value)) {
        return value.map((item) => pemText(item, "ca")).join("\n");
    }
    return pemText(value, "ca");
}

// TLS HTTP/2 accepts only the verification-preserving subset. Client
// certificates, insecure verification, and custom secure contexts are
// rejected instead of being silently ignored.
const UNSUPPORTED_CLIENT_TLS_OPTIONS = [
    "key",
    "cert",
    "pfx",
    "passphrase",
    "secureContext",
    "checkServerIdentity",
    "minVersion",
    "maxVersion",
    "ciphers",
    "ecdhCurve",
    "dhparam",
];

function normalizeClientTls(options) {
    const opts = options || {};
    for (const name of UNSUPPORTED_CLIENT_TLS_OPTIONS) {
        if (opts[name] !== undefined) {
            throw unsupported('http2.connect() TLS option "' + name + '"');
        }
    }
    if (opts.rejectUnauthorized === false) {
        throw codedError(
            "ERR_NOT_SUPPORTED",
            "nanojs node:http2 cannot disable certificate verification"
        );
    }
    const tls = { rejectUnauthorized: true };
    if (opts.ca !== undefined && opts.ca !== null) tls.ca = normalizeCa(opts.ca);
    if (opts.servername !== undefined && opts.servername !== null) {
        tls.servername = String(opts.servername);
    }
    return tls;
}

function normalizeServerTls(options) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
        throw codedError(
            "ERR_MISSING_ARGS",
            "http2.createSecureServer requires { key, cert } PEM options",
            TypeError
        );
    }
    if (options.key === undefined || options.cert === undefined) {
        throw codedError(
            "ERR_MISSING_ARGS",
            "http2.createSecureServer requires both key and cert",
            TypeError
        );
    }
    if (options.allowHTTP1 === true) {
        throw unsupported("allowHTTP1 HTTP/1.1 fallback");
    }
    if (options.pfx !== undefined) {
        throw unsupported("PFX server credentials");
    }
    if (options.requestCert === true || options.rejectUnauthorized === false) {
        throw unsupported("HTTP/2 mutual TLS client certificates");
    }
    if (options.passphrase !== undefined) {
        throw unsupported("encrypted private keys (passphrase)");
    }
    return {
        cert: pemList(options.cert, "cert"),
        key: pemList(options.key, "key"),
    };
}

function toBuffer(chunk, encoding) {
    if (typeof chunk === "string") return BufferCtor.from(chunk, encoding || "utf8");
    if (BufferCtor.isBuffer(chunk)) return chunk;
    if (chunk instanceof Uint8Array) return BufferCtor.from(chunk);
    if (chunk instanceof ArrayBuffer) return BufferCtor.from(chunk);
    if (ArrayBuffer.isView(chunk)) {
        return BufferCtor.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    throw codedError(
        "ERR_INVALID_ARG_TYPE",
        "The chunk must be a string, Buffer, TypedArray, or ArrayBuffer",
        TypeError
    );
}

function errorName(code) {
    return ERROR_NAMES[code] || "UNKNOWN_ERROR_" + code;
}

function hasErrorListener(emitter) {
    return typeof emitter.listenerCount === "function" && emitter.listenerCount("error") > 0;
}

function defaultSettings() {
    return {
        headerTableSize: 4096,
        enablePush: false,
        initialWindowSize: 1024 * 1024,
        maxFrameSize: 16384,
        maxConcurrentStreams: 100,
        maxHeaderListSize: 65535,
        maxHeaderSize: 65535,
        enableConnectProtocol: false,
    };
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

class Http2Stream extends Duplex {
    constructor(session, id, serverInitiated) {
        super({ autoDestroy: false, allowHalfOpen: true });
        this[kServer] = Boolean(serverInitiated);
        this[kHeadersSent] = false;
        this[kHeadersSeen] = false;
        this[kAdditionalHeaders] = {};
        this[kEnded] = false;
        this[kProtocolClosed] = false;
        this[kResetSent] = false;
        this[kRequestMethod] = null;
        this[kSuppressBody] = false;
        this[kResponseHeaders] = null;
        this.session = session;
        this.id = id;
        this.streamId = id;
        this.rstCode = 0;
        this.aborted = false;
        this.pending = false;
        this.headers = {};
        this.sentHeaders = {};
        this.state = {
            localWindowSize: 65535,
            remoteWindowSize: 65535,
            sumDependencyWeight: 0,
            weight: 16,
        };
    }

    get responseHeaders() {
        return this[kResponseHeaders];
    }

    get headersSent() {
        return this[kHeadersSent];
    }

    _read() {
        // Incoming DATA is pushed as it arrives; HTTP/2 flow control is
        // handled by nghttp2, so this readable is always ready.
    }

    _write(chunk, encoding, callback) {
        try {
            if (this[kServer] && !this[kHeadersSent]) {
                this.respond({ [HTTP2_HEADER_STATUS]: 200 });
            }
            if (this[kSuppressBody]) {
                callback();
                return;
            }
            const bytes = encoding === "buffer" ? toBuffer(chunk) : toBuffer(chunk, encoding);
            if (!native._write(this.session[kId], this.id, bytes, false)) {
                throw codedError("ERR_STREAM_DESTROYED", "Cannot write after the stream closed");
            }
            callback();
        } catch (error) {
            callback(error);
        }
    }

    _final(callback) {
        try {
            if (this[kServer] && !this[kHeadersSent]) {
                this.respond({ [HTTP2_HEADER_STATUS]: 200 });
            }
            const accepted = native._write(this.session[kId], this.id, new Uint8Array(0), true);
            if (!accepted && !this[kProtocolClosed]) {
                throw codedError("ERR_STREAM_DESTROYED", "Cannot end a closed HTTP/2 stream");
            }
            callback();
        } catch (error) {
            callback(error);
        }
    }

    _destroy(error, callback) {
        if (!this[kProtocolClosed] && !this[kResetSent]) {
            this[kResetSent] = true;
            try {
                native._closeStream(this.session[kId], this.id, constants.NGHTTP2_CANCEL);
            } catch (_) {
                // The native session may already be gone; close is best effort.
            }
        }
        callback(error);
    }

    respond(headers, options) {
        if (!this[kServer]) {
            throw codedError(
                "ERR_HTTP2_INVALID_SESSION",
                "respond() is only available on server streams"
            );
        }
        if (this[kHeadersSent]) {
            throw codedError("ERR_HTTP2_HEADERS_SENT", "Response headers have already been sent");
        }
        const opts = options || {};
        if (opts.waitForTrailers) {
            throw unsupported("waitForTrailers");
        }
        const merged = Object.assign({}, this[kAdditionalHeaders], headers || {});
        if (merged[HTTP2_HEADER_STATUS] === undefined) {
            merged[HTTP2_HEADER_STATUS] = opts.statusCode === undefined ? 200 : opts.statusCode;
        }
        const pairs = buildHeaderPairs(merged, [HTTP2_HEADER_STATUS]);
        if (!native._respond(this.session[kId], this.id, pairs)) {
            throw codedError("ERR_HTTP2_SESSION_ERROR", "The HTTP/2 stream is already closed");
        }
        this[kHeadersSent] = true;
        this.sentHeaders = merged;
        const status = Number(merged[HTTP2_HEADER_STATUS]);
        this[kSuppressBody] =
            this[kRequestMethod] === "HEAD" ||
            status === 204 ||
            status === 304 ||
            (status >= 100 && status < 200);
        if (opts.endStream) this.end();
        return this;
    }

    additionalHeaders(headers) {
        if (this[kHeadersSent]) {
            throw codedError(
                "ERR_HTTP2_HEADERS_SENT",
                "Additional headers must be queued before respond()"
            );
        }
        Object.assign(this[kAdditionalHeaders], headers || {});
        return this;
    }

    sendTrailers() {
        throw unsupported("Http2Stream.sendTrailers()");
    }

    pushStream() {
        throw unsupported("Http2Stream.pushStream()");
    }

    close(code, callback) {
        if (this[kProtocolClosed] || this[kResetSent]) return this;
        this[kResetSent] = true;
        this.rstCode = typeof code === "number" ? code : constants.NGHTTP2_CANCEL;
        let submitted = false;
        try {
            submitted = native._closeStream(this.session[kId], this.id, this.rstCode);
        } catch (_) {
            submitted = false;
        }
        if (!submitted && !this.destroyed) this.destroy();
        if (typeof callback === "function") nextTick(callback);
        return this;
    }

    abort() {
        return this.close(constants.NGHTTP2_CANCEL);
    }

    setTimeout() {
        return this;
    }

    priority() {
        return undefined;
    }
}

class ClientHttp2Stream extends Http2Stream {
    constructor(session, id) {
        super(session, id, false);
    }
}

class ServerHttp2Stream extends Http2Stream {
    constructor(session, id) {
        super(session, id, true);
    }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

class Http2ServerRequest extends Readable {
    constructor(stream, headers, options) {
        super({ autoDestroy: false, read: () => {} });
        options = options || {};
        this.stream = stream;
        this.headers = headers || stream.headers || {};
        this.rawHeaders = stream.rawHeaders ? stream.rawHeaders.slice() : [];
        this.trailers = Object.create(null);
        this.rawTrailers = [];
        this.httpVersion = "2.0";
        this.httpVersionMajor = 2;
        this.httpVersionMinor = 0;
        this.method = this.headers[HTTP2_HEADER_METHOD];
        this.url = this.headers[HTTP2_HEADER_PATH];
        this.authority = this.headers[HTTP2_HEADER_AUTHORITY];
        this.scheme = this.headers[HTTP2_HEADER_SCHEME];
        this.aborted = false;
        this.complete = false;
        this._timeoutMs = 0;
        stream.on("data", (chunk) => {
            this.push(chunk);
        });
        stream.on("end", () => {
            this.complete = true;
            this.push(null);
        });
        stream.on("trailers", (trailers) => {
            this.trailers = trailers || Object.create(null);
        });
        stream.on("aborted", () => {
            this.aborted = true;
        });
        stream.on("error", (error) => {
            this.destroy(error);
        });
        stream.on("close", () => {
            this.complete = true;
            if (!this.readableEnded) this.push(null);
        });
    }

    _read() {
        if (this.stream && typeof this.stream.resume === "function") {
            this.stream.resume();
        }
    }

    get socket() {
        const session = this.stream && this.stream.session;
        return session ? session.socket : null;
    }

    get connection() {
        return this.socket;
    }

    setTimeout(msecs, callback) {
        const value = Number(msecs);
        if (!Number.isFinite(value) || value < 0) {
            throw codedError(
                "ERR_OUT_OF_RANGE",
                "The value of 'msecs' is out of range",
                RangeError
            );
        }
        this._timeoutMs = value;
        if (typeof callback === "function") this.once("timeout", callback);
        return this;
    }
}

class Http2ServerResponse extends EventEmitter {
    constructor(stream) {
        super();
        this.stream = stream;
        this._headers = Object.create(null);
        this._trailers = Object.create(null);
        this.statusCode = 200;
        this.statusMessage = undefined;
        this.sendDate = true;
        this.headersSent = false;
        this.writableEnded = false;
        this.finished = false;
        this._closed = false;
    }

    get socket() {
        const session = this.stream && this.stream.session;
        return session ? session.socket : null;
    }

    get connection() {
        return this.socket;
    }

    get writableCorked() {
        return this.stream ? this.stream.writableCorked : 0;
    }

    get writableHighWaterMark() {
        return this.stream ? this.stream.writableHighWaterMark : 16384;
    }

    get writableObjectMode() {
        return false;
    }

    get writableFinished() {
        return this.writableEnded;
    }

    get writableLength() {
        return this.stream ? this.stream.writableLength : 0;
    }

    get writableNeedDrain() {
        return this.stream ? this.stream.writableNeedDrain : false;
    }

    setHeader(name, value) {
        if (this.headersSent) {
            throw codedError("ERR_HTTP_HEADERS_SENT", "Cannot set headers after they are sent");
        }
        validateHeaderName(name);
        if (Array.isArray(value)) {
            for (const item of value) validateHeaderValue(name, item);
            this._headers[String(name).toLowerCase()] = value.map(String);
        } else {
            validateHeaderValue(name, value);
            this._headers[String(name).toLowerCase()] = String(value);
        }
        return this;
    }

    appendHeader(name, value) {
        const lower = String(name).toLowerCase();
        const existing = this._headers[lower];
        const values = Array.isArray(value) ? value.map(String) : [String(value)];
        if (existing === undefined) this._headers[lower] = values;
        else if (Array.isArray(existing)) existing.push(...values);
        else this._headers[lower] = [existing].concat(values);
        return this;
    }

    getHeader(name) {
        return this._headers[String(name).toLowerCase()];
    }

    getHeaders() {
        return Object.assign({}, this._headers);
    }

    getHeaderNames() {
        return Object.keys(this._headers);
    }

    hasHeader(name) {
        return Object.prototype.hasOwnProperty.call(this._headers, String(name).toLowerCase());
    }

    removeHeader(name) {
        delete this._headers[String(name).toLowerCase()];
        return this;
    }

    setTrailer(name, value) {
        this._trailers[String(name).toLowerCase()] = String(value);
        return this;
    }

    addTrailers(headers) {
        if (headers && typeof headers === "object") {
            for (const name of Object.keys(headers)) {
                this.setTrailer(name, headers[name]);
            }
        }
        return this;
    }

    writeHead(statusCode, statusMessage, headers) {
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
        if (statusMessage !== undefined) this.statusMessage = String(statusMessage);
        if (headers && typeof headers === "object") {
            for (const name of Object.keys(headers)) this.setHeader(name, headers[name]);
        }
        return this;
    }

    _sendHeaders() {
        if (this.headersSent) return;
        this.headersSent = true;
        const headers = Object.assign({}, this._headers);
        headers[HTTP2_HEADER_STATUS] = this.statusCode;
        if (this.statusMessage !== undefined) headers["status-message"] = this.statusMessage;
        this.stream.respond(headers);
    }

    flushHeaders() {
        this._sendHeaders();
    }

    write(chunk, encoding, callback) {
        if (typeof encoding === "function") {
            callback = encoding;
            encoding = undefined;
        }
        this._sendHeaders();
        return this.stream.write(chunk, encoding, callback);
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
        if (this.writableEnded) {
            if (typeof callback === "function") nextTick(callback);
            return this;
        }
        this._sendHeaders();
        this.writableEnded = true;
        this.finished = true;
        const result = this.stream.end(chunk, encoding, callback);
        this.stream.once("close", () => {
            if (this._closed) return;
            this._closed = true;
            this.emit("finish");
            this.emit("close");
        });
        return result;
    }

    destroy(error) {
        if (this._closed) return this;
        this._closed = true;
        if (this.stream && typeof this.stream.destroy === "function") {
            this.stream.destroy(error);
        }
        return this;
    }

    setTimeout(msecs, callback) {
        const value = Number(msecs);
        if (!Number.isFinite(value) || value < 0) {
            throw codedError(
                "ERR_OUT_OF_RANGE",
                "The value of 'msecs' is out of range",
                RangeError
            );
        }
        if (typeof callback === "function") this.once("timeout", callback);
        return this;
    }

    createPushResponse(headers, callback) {
        const error = unsupported("Http2ServerResponse.createPushResponse()");
        if (typeof callback === "function") nextTick(() => callback(error));
        else throw error;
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
        if (headers && typeof headers === "object") {
            for (const name of Object.keys(headers)) {
                validateHeaderName(name);
                validateHeaderValue(name, headers[name]);
            }
        }
    }

    writeContinue() {
        this.writeInformation(100);
    }

    writeEarlyHints(hints) {
        this.writeInformation(103, hints);
    }

    cork() {
        if (this.stream && typeof this.stream.cork === "function") this.stream.cork();
    }

    uncork() {
        if (this.stream && typeof this.stream.uncork === "function") this.stream.uncork();
    }
}

class Http2Session extends EventEmitter {
    constructor(id, client) {
        super();
        this[kId] = id;
        this[kClient] = Boolean(client);
        this[kStreams] = new Map();
        this[kScheme] = "http";
        this[kAuthority] = "";
        this[kClosed] = false;
        this[kDestroyed] = false;
        this[kConnecting] = false;
        this[kConnected] = false;
        this[kClosing] = false;
        this[kDisposed] = false;
        this[kPumping] = false;
        this.authority = "";
        this.type = this[kClient] ? 1 : 0;
        this.remoteSettings = defaultSettings();
        this.localSettings = defaultSettings();
        this.state = {
            effectiveLocalWindowSize: 65535,
            effectiveRecvDataLength: 0,
            nextStreamID: this[kClient] ? 1 : 2,
            localWindowSize: 65535,
            lastProcStreamID: 0,
            remoteWindowSize: 65535,
            deflateDynamicTableSize: 4096,
            inflateDynamicTableSize: 4096,
        };
    }

    get closed() {
        return this[kClosed];
    }

    get destroyed() {
        return this[kDestroyed];
    }

    get connecting() {
        return this[kConnecting];
    }

    get connected() {
        return this[kConnected];
    }

    get socket() {
        return this.remoteAddress
            ? {
                  remoteAddress: this.remoteAddress,
                  remotePort: this.remotePort,
              }
            : null;
    }

    _open(hostname, port, tls) {
        this[kConnecting] = true;
        this._pump();
        new Promise((resolve, reject) => {
            native._connect(
                this[kId],
                hostname,
                port,
                Boolean(tls),
                tls && tls.servername,
                tls && tls.ca,
                resolve,
                reject
            );
        }).then(
            (info) => {
                if (this[kClosing] || this[kDestroyed] || this[kClosed]) {
                    try {
                        native._destroySession(this[kId]);
                    } catch (_) {
                        // Already finalized.
                    }
                    this._finalizeClose();
                    return;
                }
                if (info) {
                    if (info.remoteAddress !== undefined) this.remoteAddress = info.remoteAddress;
                    if (info.remotePort !== undefined) this.remotePort = info.remotePort;
                    if (info.localAddress !== undefined) this.localAddress = info.localAddress;
                    if (info.localPort !== undefined) this.localPort = info.localPort;
                }
                try {
                    native._startSession(
                        this[kId],
                        () => {},
                        () => {}
                    );
                } catch (error) {
                    this._fail(error);
                    return;
                }
                this[kConnecting] = false;
                this[kConnected] = true;
                this.emit("connect", this, this.socket);
            },
            (error) => {
                if (this[kClosing] || this[kDestroyed]) {
                    this._finalizeClose();
                    return;
                }
                this._fail(error);
            }
        );
    }

    _startDriverAndPump() {
        try {
            native._startSession(
                this[kId],
                () => {},
                () => {}
            );
        } catch (error) {
            this._fail(error);
            return;
        }
        this._pump();
    }

    async _pump() {
        if (this[kPumping] || this[kDisposed]) return;
        this[kPumping] = true;
        while (!this[kClosed] && !this[kDisposed]) {
            let events;
            try {
                events = await new Promise((resolve, reject) => {
                    native._readEvents(this[kId], resolve, reject);
                });
            } catch (error) {
                this[kPumping] = false;
                if (!this[kClosed] && !this[kDestroyed]) this._fail(error);
                else this._finalizeClose();
                return;
            }
            if (!Array.isArray(events)) break;
            for (const event of events) {
                if (this[kDisposed] || this[kClosed]) break;
                this._dispatch(event);
            }
            if (this[kDisposed] || this[kClosed]) break;
        }
        this[kPumping] = false;
    }

    _dispatch(event) {
        if (!event || typeof event.type !== "string") return;
        switch (event.type) {
            case "headers":
                this._onHeaders(event);
                break;
            case "data": {
                const stream = this[kStreams].get(event.streamId);
                if (stream && !stream.destroyed && !stream[kEnded]) {
                    stream.push(BufferCtor.from(event.data));
                }
                break;
            }
            case "end": {
                const stream = this[kStreams].get(event.streamId);
                if (stream) this._endStream(stream);
                break;
            }
            case "streamClose": {
                const stream = this[kStreams].get(event.streamId);
                if (!stream) break;
                this[kStreams].delete(event.streamId);
                stream[kProtocolClosed] = true;
                stream.rstCode = event.errorCode || 0;
                if (event.errorCode) {
                    stream.aborted = true;
                    const error = codedError(
                        "ERR_HTTP2_STREAM_ERROR",
                        "Stream closed with error code NGHTTP2_" + errorName(event.errorCode)
                    );
                    error.errno = event.errorCode;
                    // A DATA chunk from this batch may still be queued behind
                    // the job queue. Destroy after those jobs run so data is
                    // observed before the stream error and close.
                    nextTick(() => {
                        if (!stream.destroyed) stream.destroy(error);
                    });
                } else {
                    const finish = () => {
                        if (!stream.destroyed) stream.destroy();
                    };
                    if (stream[kEnded] && stream.readableFlowing && !stream.readableEnded) {
                        // destroy() drops the readable buffer. Wait until the
                        // buffered DATA has flowed and "end" has been emitted.
                        stream.once("end", finish);
                    } else {
                        nextTick(finish);
                    }
                }
                break;
            }
            case "goaway": {
                const debug = event.debugData ? BufferCtor.from(event.debugData) : undefined;
                this.emit("goaway", event.errorCode, event.lastStreamId, debug);
                break;
            }
            case "error": {
                const error = codedError(
                    event.code || "ERR_HTTP2_SESSION_ERROR",
                    event.message || "HTTP/2 session error"
                );
                if (hasErrorListener(this)) this.emit("error", error);
                else this._lastError = error;
                break;
            }
            case "closed":
                this._finalizeClose();
                break;
            default:
                break;
        }
    }

    _onHeaders(event) {
        const headers = headersFromPairs(event.headers);
        const rawHeaders = rawHeadersFromPairs(event.headers);
        let stream = this[kStreams].get(event.streamId);
        if (!stream && !this[kClient]) {
            stream = new ServerHttp2Stream(this, event.streamId);
            stream.headers = headers;
            stream.rawHeaders = rawHeaders;
            stream[kRequestMethod] = headers[HTTP2_HEADER_METHOD];
            stream[kHeadersSeen] = true;
            this[kStreams].set(event.streamId, stream);
            stream.on("error", (error) => {
                if (this.listenerCount("streamError") > 0) {
                    this.emit("streamError", error, stream);
                }
            });
            this.emit("stream", stream, headers);
            // Compatibility convenience: the same stream is passed to
            // listeners of both events. Node's `request` event normally
            // supplies Http2ServerRequest/Response wrappers instead.
            if (this.listenerCount("request") > 0) {
                this.emit(
                    "request",
                    new Http2ServerRequest(stream, headers),
                    new Http2ServerResponse(stream)
                );
            }
            if (event.endStream) this._endStream(stream);
            return;
        }
        if (!stream) return;
        if (this[kClient]) {
            if (event.category === 3 || stream[kHeadersSeen]) {
                stream.emit(
                    "trailers",
                    headers,
                    event.endStream ? constants.NGHTTP2_FLAG_END_STREAM : 0
                );
            } else {
                stream[kHeadersSeen] = true;
                stream.headers = headers;
                stream.rawHeaders = rawHeaders;
                stream[kResponseHeaders] = headers;
                stream.emit(
                    "response",
                    headers,
                    event.endStream ? constants.NGHTTP2_FLAG_END_STREAM : 0
                );
            }
        } else if (stream[kHeadersSeen]) {
            stream.emit("trailers", headers);
        } else {
            stream[kHeadersSeen] = true;
            stream.headers = headers;
            stream.rawHeaders = rawHeaders;
            this.emit("stream", stream, headers);
            if (this.listenerCount("request") > 0) {
                this.emit(
                    "request",
                    new Http2ServerRequest(stream, headers),
                    new Http2ServerResponse(stream)
                );
            }
        }
        if (event.endStream) this._endStream(stream);
    }

    _endStream(stream) {
        if (stream[kEnded]) return;
        stream[kEnded] = true;
        if (!stream.destroyed) stream.push(null);
    }

    _fail(error) {
        if (this[kClosed] || this[kDestroyed]) return;
        this[kDestroyed] = true;
        this[kClosing] = true;
        try {
            native._destroySession(this[kId]);
        } catch (_) {
            // Session may already be gone.
        }
        const wrapped = wrapError(error);
        this.emit("error", wrapped);
        this._finalizeClose();
    }

    _finalizeClose() {
        if (this[kClosed]) return;
        this[kClosed] = true;
        this[kConnected] = false;
        this[kConnecting] = false;
        this[kDestroyed] = true;
        const streams = Array.from(this[kStreams].values());
        this[kStreams].clear();
        for (const stream of streams) {
            nextTick(() => {
                if (!stream.destroyed) stream.destroy();
            });
        }
        if (!this[kDisposed]) {
            this[kDisposed] = true;
            try {
                native._disposeSession(this[kId]);
            } catch (_) {
                // Already disposed.
            }
        }
        this.emit("close");
    }

    request(headers, options) {
        if (!this[kClient]) {
            throw codedError(
                "ERR_HTTP2_INVALID_SESSION",
                "Client requests cannot be created on a server session"
            );
        }
        if (this[kClosed] || this[kDestroyed]) {
            throw codedError("ERR_HTTP2_SESSION_CLOSED", "The HTTP/2 session is closed");
        }
        const opts = options || {};
        const input = Object.assign({}, headers || {});
        if (input[HTTP2_HEADER_METHOD] === undefined) input[HTTP2_HEADER_METHOD] = "GET";
        if (input[HTTP2_HEADER_PATH] === undefined) input[HTTP2_HEADER_PATH] = "/";
        if (input[HTTP2_HEADER_SCHEME] === undefined) input[HTTP2_HEADER_SCHEME] = this[kScheme];
        if (input[HTTP2_HEADER_AUTHORITY] === undefined)
            input[HTTP2_HEADER_AUTHORITY] = this[kAuthority];
        const pairs = buildHeaderPairs(input, [
            HTTP2_HEADER_METHOD,
            HTTP2_HEADER_PATH,
            HTTP2_HEADER_SCHEME,
            HTTP2_HEADER_AUTHORITY,
        ]);
        const id = native._request(this[kId], pairs);
        const stream = new ClientHttp2Stream(this, id);
        this[kStreams].set(id, stream);
        if (opts.endStream) stream.end();
        return stream;
    }

    close(callback) {
        if (this[kClosed]) {
            if (typeof callback === "function") nextTick(callback);
            return;
        }
        this[kClosing] = true;
        try {
            if (this[kConnecting]) native._destroySession(this[kId]);
            else native._closeSession(this[kId], constants.NGHTTP2_NO_ERROR);
        } catch (_) {
            this._finalizeClose();
        }
        if (typeof callback === "function") this.once("close", callback);
    }

    destroy(error) {
        if (this[kClosed]) return this;
        this[kDestroyed] = true;
        this[kClosing] = true;
        try {
            native._destroySession(this[kId]);
        } catch (_) {
            // Best effort.
        }
        if (error) this.emit("error", wrapError(error));
        this._finalizeClose();
        return this;
    }

    goaway(errorCode) {
        if (this[kClosed]) return;
        this.close();
        if (errorCode !== undefined) {
            // Reserved for parity: the native side always terminates with
            // NGHTTP2_NO_ERROR on close().
        }
    }

    ping(callback, payload) {
        if (typeof callback !== "function") {
            throw codedError("ERR_INVALID_ARG_TYPE", "callback must be a function", TypeError);
        }
        const error = unsupported("Http2Session.ping()");
        nextTick(() => callback(error, 0, payload || BufferCtor.alloc(8)));
        return true;
    }

    ref() {
        return this;
    }

    unref() {
        return this;
    }

    setTimeout() {
        return this;
    }
}

class ClientHttp2Session extends Http2Session {
    constructor(id, authority) {
        super(id, true);
        this[kAuthority] = authority;
        this.authority = authority;
    }
}

class ServerHttp2Session extends Http2Session {
    constructor(id, server) {
        super(id, false);
        this.server = server;
        this[kAuthority] =
            server && typeof server.address === "function" && server.address()
                ? String(server.address().address) + ":" + String(server.address().port)
                : "";
        this.authority = this[kAuthority];
        this[kConnected] = true;
        this.on("stream", (stream, headers) => {
            if (!server) return;
            server.emit("stream", stream, headers);
            server.emit("request", stream, stream);
        });
    }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

class Http2Server extends EventEmitter {
    constructor(options, listener, secureTls) {
        super();
        if (typeof options === "function") {
            listener = options;
            options = {};
        }
        void options;
        this[kId] = secureTls
            ? native._createSecureServer(secureTls.cert, secureTls.key)
            : native._createServer();
        this[kClosed] = false;
        this[kListening] = false;
        this[kAddress] = null;
        this[kSessions] = new Set();
        this[kAccepting] = false;
        this.listening = false;
        if (typeof listener === "function") this.on("request", listener);
    }

    listen(port, host, callback) {
        let listenPort = port;
        let listenHost = host;
        let done = callback;
        if (typeof listenHost === "function") {
            done = listenHost;
            listenHost = undefined;
        }
        if (typeof listenPort === "object" && listenPort !== null) {
            done = typeof listenHost === "function" ? listenHost : done;
            listenHost = listenPort.host;
            listenPort = listenPort.port;
        }
        if (listenHost === undefined) listenHost = "0.0.0.0";
        if (typeof done === "function") this.once("listening", done);
        if (this[kClosed]) {
            const error = codedError("ERR_SERVER_NOT_RUNNING", "The HTTP/2 server is closed");
            nextTick(() => this.emit("error", error));
            return this;
        }
        new Promise((resolve, reject) => {
            native._listen(this[kId], Number(listenPort) || 0, String(listenHost), resolve, reject);
        }).then(
            (info) => {
                if (this[kClosed]) return;
                if (info && info.port !== undefined) {
                    this[kAddress] = {
                        address: info.address,
                        family: info.family,
                        port: info.port,
                    };
                }
                this[kListening] = true;
                this.listening = true;
                this.emit("listening");
                this._acceptLoop();
            },
            (error) => {
                if (this[kClosed]) return;
                this.emit("error", wrapError(error));
            }
        );
        return this;
    }

    address() {
        return this[kAddress] ? Object.assign({}, this[kAddress]) : null;
    }

    async _acceptLoop() {
        if (this[kAccepting] || this[kClosed]) return;
        this[kAccepting] = true;
        while (!this[kClosed]) {
            let connection;
            try {
                connection = await new Promise((resolve, reject) => {
                    native._accept(this[kId], resolve, reject);
                });
            } catch (error) {
                if (!this[kClosed]) this.emit("error", wrapError(error));
                break;
            }
            if (this[kClosed] || !connection) break;
            if (connection.error) {
                const error = codedError(
                    connection.error.code || "ERR_HTTP2_SESSION_ERROR",
                    connection.error.message || "HTTP/2 TLS handshake failed"
                );
                // A single failed handshake must not stop the accept loop.
                if (this.listenerCount("tlsClientError") > 0) {
                    this.emit("tlsClientError", error);
                } else if (this.listenerCount("sessionError") > 0) {
                    this.emit("sessionError", error);
                }
                continue;
            }
            const session = new ServerHttp2Session(connection.id, this);
            if (connection.remoteAddress !== undefined)
                session.remoteAddress = connection.remoteAddress;
            if (connection.remotePort !== undefined) session.remotePort = connection.remotePort;
            this[kSessions].add(session);
            session.on("close", () => this[kSessions].delete(session));
            session.on("error", (error) => this.emit("sessionError", error));
            session._startDriverAndPump();
            this.emit("session", session);
            this.emit("connection", session);
        }
        this[kAccepting] = false;
    }

    close(callback) {
        if (this[kClosed]) {
            if (typeof callback === "function") nextTick(callback);
            return this;
        }
        this[kClosed] = true;
        this[kListening] = false;
        this.listening = false;
        try {
            native._closeServer(this[kId]);
            native._disposeServer(this[kId]);
        } catch (_) {
            // Already closed.
        }
        this.emit("close");
        if (typeof callback === "function") nextTick(callback);
        return this;
    }

    closeAllConnections() {
        for (const session of Array.from(this[kSessions])) session.destroy();
    }

    closeIdleConnections() {
        for (const session of Array.from(this[kSessions])) {
            if (this[kSessions].has(session) && session[kStreams].size === 0) {
                session.close();
            }
        }
    }

    ref() {
        return this;
    }

    unref() {
        return this;
    }
}

class Http2SecureServer extends Http2Server {
    constructor(options, listener) {
        super(options, listener, normalizeServerTls(options));
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function parseAuthority(authority) {
    if (authority === undefined || authority === null) {
        throw codedError("ERR_INVALID_ARG_TYPE", "authority is required", TypeError);
    }
    const url = authority instanceof URLClass ? authority : new URLClass(String(authority));
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw codedError(
            "ERR_INVALID_ARG_VALUE",
            "Unsupported protocol: " + url.protocol,
            TypeError
        );
    }
    const secure = url.protocol === "https:";
    let hostname = url.hostname;
    if (hostname.startsWith("[") && hostname.endsWith("]")) {
        hostname = hostname.slice(1, -1);
    }
    const defaultPort = secure ? 443 : 80;
    const port = url.port ? Number(url.port) : defaultPort;
    const authorityName =
        url.host || (port === defaultPort ? hostname : hostname + ":" + String(port));
    return { hostname, port, authority: authorityName, secure, scheme: secure ? "https" : "http" };
}

function connect(authority, options, listener) {
    let optionsArgument = options;
    let listenerArgument = listener;
    if (typeof optionsArgument === "function") {
        listenerArgument = optionsArgument;
        optionsArgument = {};
    }
    const parsed = parseAuthority(authority);
    const tls = parsed.secure ? normalizeClientTls(optionsArgument) : undefined;
    const session = new ClientHttp2Session(native._createClient(), parsed.authority);
    session[kScheme] = parsed.scheme;
    if (typeof listenerArgument === "function") {
        session.once("connect", listenerArgument);
    }
    session._open(parsed.hostname, parsed.port, tls);
    return session;
}

function createServer(options, listener) {
    return new Http2Server(options, listener);
}

function createSecureServer(options, listener) {
    return new Http2SecureServer(options, listener);
}

function getDefaultSettings() {
    return defaultSettings();
}

function getPackedSettings() {
    throw unsupported("getPackedSettings()");
}

function getUnpackedSettings() {
    throw unsupported("getUnpackedSettings()");
}

const sensitiveHeaders = Symbol("sensitiveHeaders");

function performServerHandshake(socket, options) {
    void socket;
    void options;
    throw unsupported("performServerHandshake() over an existing socket");
}

const http2 = {
    connect,
    createServer,
    createSecureServer,
    getDefaultSettings,
    getPackedSettings,
    getUnpackedSettings,
    performServerHandshake,
    sensitiveHeaders,
    constants,
    Http2Session,
    ClientHttp2Session,
    ServerHttp2Session,
    Http2Stream,
    ClientHttp2Stream,
    ServerHttp2Stream,
    Http2ServerRequest,
    Http2ServerResponse,
    Http2Server,
    Http2SecureServer,
};

export default http2;
