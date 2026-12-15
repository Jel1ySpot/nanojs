import { clusterIO } from "./ipc.js";
import native from "njs:native/http2";
import { getBuiltin } from "../registry.js";
import { getDefaultSettings, getPackedSettings, getUnpackedSettings } from "./http2_settings.js";
import {
    codedError,
    validateFunction,
    validateInteger,
    validateString,
    invalidArgType,
    invalidArgValue,
} from "./errors.js";
import { Buffer as BufferCtor } from "./buffer.js";
import { Readable, Duplex } from "./stream.js";
import EventEmitter from "./events.js";
import urlClasses from "../url.js";

// Real HTTP/2 (h2c prior knowledge) through libnghttp2. The native object
// owns sessions and sockets; this file owns the Node-facing EventEmitter,
// Duplex, header, and option surface.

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
            addHeader(pairs, name, String(item));
        }
        return;
    }
    if (value === null) return;
    validateHeaderValue(name, value);
    const text = String(value);
    // Node encodes field values as one byte per character. Discard fields
    // whose low bytes would introduce forbidden line breaks or NUL.
    for (let i = 0; i < text.length; i++) {
        const byte = text.charCodeAt(i) & 255;
        if (byte === 0 || byte === 10 || byte === 13) return;
    }
    pairs.push([name, text]);
}

// Pseudo-headers must precede regular headers. Known pseudo fields keep the
// order nghttp2 expects; unknown pseudo fields are still emitted first.
function buildHeaderPairs(headers, pseudoOrder) {
    const pairs = [];
    const used = new Set();
    for (const name of Object.keys(headers).filter((name) => pseudoOrder.includes(name))) {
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
        addHeader(pairs, name.toLowerCase(), headers[name]);
    }
    return pairs;
}

function headersFromPairs(pairs) {
    const headers = Object.create(null);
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
        else headers[name] = String(headers[name]) + (name === "cookie" ? "; " : ", ") + value;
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

function resetTimeout(target) {
    if (target._timer) clearTimeout(target._timer);
    target._timer = null;
    if (target.timeout && !target.destroyed && !target.closed) {
        target._timer = setTimeout(() => {
            target._timer = null;
            target.emit("timeout");
        }, target.timeout);
        target._timer.unref?.();
    }
}

function setIdleTimeout(target, msecs, callback) {
    validateInteger(msecs, "msecs", 0);
    if (callback !== undefined) {
        validateFunction(callback, "callback");
        if (msecs) target.once("timeout", callback);
        else target.off("timeout", callback);
    }
    target.timeout = msecs;
    resetTimeout(target);
    return target;
}

function headersSentError() {
    return codedError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
}

function statusCode(value) {
    const code = Number(value);
    if (!Number.isInteger(code) || code < 100 || code > 599)
        throw codedError("ERR_HTTP2_STATUS_INVALID", "Invalid status code: " + value, RangeError);
    if (code < 200)
        throw codedError(
            "ERR_HTTP2_INFO_STATUS_NOT_ALLOWED",
            "Informational status codes cannot be used",
            RangeError
        );
    return code;
}

function regularName(name) {
    validateString(name, "name");
    const key = name.trim().toLowerCase();
    if (key.startsWith(":"))
        throw codedError(
            "ERR_HTTP2_PSEUDOHEADER_NOT_ALLOWED",
            "Cannot set HTTP/2 pseudo-headers",
            TypeError
        );
    validateHeaderName(key);
    return key;
}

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
        this.sentHeaders = undefined;
        this.endAfterHeaders = false;
        this._waitForTrailers = false;
        this._trailersReady = false;
    }

    get state() {
        return native._state(this.session[kId], this.id);
    }
    get bufferSize() {
        return this.writableLength + (this.state.bufferSize || 0);
    }
    get headRequest() {
        return this[kRequestMethod] === "HEAD";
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
            resetTimeout(this);
            resetTimeout(this.session);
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
            if (this._headerOnly) {
                callback();
                return;
            }
            if (this._waitForTrailers) {
                callback();
                nextTick(() => {
                    if (this.destroyed || this[kProtocolClosed]) return;
                    this._trailersReady = true;
                    if (!this.emit("wantTrailers")) this.sendTrailers({});
                });
                return;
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
        if (this._timer) clearTimeout(this._timer);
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

    sendTrailers(headers) {
        if (this.sentTrailers)
            throw codedError("ERR_HTTP2_TRAILERS_ALREADY_SENT", "Trailers have already been sent");
        if (!this._trailersReady)
            throw codedError("ERR_HTTP2_TRAILERS_NOT_READY", "Trailers are not ready");
        for (const name of Object.keys(headers)) regularName(name);
        native._trailers(this.session[kId], this.id, buildHeaderPairs(headers, []));
        this.sentTrailers = { ...headers };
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

    setTimeout(msecs, callback) {
        return setIdleTimeout(this, msecs, callback);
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

    get pushAllowed() {
        return (
            !this.destroyed &&
            !this.closed &&
            !this[kProtocolClosed] &&
            this.id % 2 === 1 &&
            this.session.remoteSettings.enablePush
        );
    }

    pushStream(headers, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = {};
        }
        validateFunction(callback, "callback");
        if (this.destroyed || this[kProtocolClosed])
            throw codedError("ERR_HTTP2_INVALID_STREAM", "The stream is closed");
        if (!this.pushAllowed)
            throw codedError("ERR_HTTP2_PUSH_DISABLED", "HTTP/2 client has disabled push streams");
        const input = { ...headers };
        input[":method"] ??= "GET";
        input[":path"] ??= "/";
        input[":scheme"] ??= this.headers[":scheme"];
        input[":authority"] ??= this.headers[":authority"] ?? this.headers.host;
        const pairs = buildHeaderPairs(input, [":method", ":path", ":scheme", ":authority"]);
        const id = native._push(this.session[kId], this.id, pairs);
        const stream = new ServerHttp2Stream(this.session, id);
        stream[kRequestMethod] = input[":method"];
        stream.headers = input;
        stream.endAfterHeaders = true;
        this.session[kStreams].set(id, stream);
        this.session._endStream(stream);
        nextTick(() => callback(null, stream, input, 0));
    }

    respondWithFile(path, headers = {}, options = {}) {
        this._sendFile(path, null, headers, options);
    }

    respondWithFD(fd, headers = {}, options = {}) {
        const number = typeof fd === "object" ? fd?.fd : fd;
        validateInteger(number, "fd", 0);
        this._sendFile(null, number, headers, options);
    }

    _sendFile(path, fd, headers, options) {
        if (this.headersSent) throw headersSentError();
        const status = Number(headers[":status"]);
        if (status === 204 || status === 205 || status === 304)
            throw codedError(
                "ERR_HTTP2_PAYLOAD_FORBIDDEN",
                "Responses with " + status + " status must not have a payload"
            );
        if (this.destroyed) throw codedError("ERR_HTTP2_INVALID_STREAM", "The stream is closed");
        const fs = getBuiltin("node:fs");
        const offset = options.offset ?? 0;
        const length = options.length ?? -1;
        validateInteger(offset, "offset", 0);
        validateInteger(length, "length", -1);
        if (options.onError !== undefined) validateFunction(options.onError, "onError");
        if (options.statCheck !== undefined) validateFunction(options.statCheck, "statCheck");
        const send = async () => {
            const file = fd === null ? await fs.promises.open(path, "r") : null;
            try {
                const descriptor = file?.fd ?? fd;
                const stat = await new Promise((resolve, reject) =>
                    fs.fstat(descriptor, (err, stats) => (err ? reject(err) : resolve(stats)))
                );
                if (this.destroyed || this[kResetSent]) return;
                if (stat.isDirectory())
                    throw codedError("ERR_HTTP2_SEND_FILE", "Directories cannot be sent");
                if (!stat.isFile())
                    throw codedError(
                        "ERR_HTTP2_SEND_FILE_NOSEEK",
                        "Only regular files support ranged reads"
                    );
                const out = { ...headers };
                const range = { offset, length };
                if (options.statCheck?.(stat, out, range) === false || this.headersSent) return;
                let position = range.offset;
                let remaining = Math.max(0, stat.size - position);
                if (range.length >= 0) remaining = Math.min(remaining, range.length);
                if (file) out["content-length"] ??= remaining;
                this.respond(out, options);
                while (remaining && !this[kSuppressBody] && !this.destroyed && !this[kResetSent]) {
                    const buffer = BufferCtor.alloc(Math.min(remaining, 65536));
                    const count = await new Promise((resolve, reject) =>
                        fs.read(descriptor, buffer, 0, buffer.length, position, (err, n) =>
                            err ? reject(err) : resolve(n)
                        )
                    );
                    if (!count) break;
                    if (this.destroyed || this[kResetSent]) return;
                    await new Promise((resolve, reject) =>
                        this.write(buffer.subarray(0, count), (err) =>
                            err ? reject(err) : resolve()
                        )
                    );
                    position += count;
                    remaining -= count;
                }
                if (!this.destroyed && !this[kResetSent]) this.end();
            } finally {
                if (file) await file.close();
            }
        };
        send().catch((error) => {
            if (options.onError && !this.headersSent) options.onError(error);
            else this.destroy(error);
        });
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
        this._waitForTrailers = !!opts.waitForTrailers;
        const merged = Object.assign({}, this[kAdditionalHeaders], headers || {});
        if (merged[HTTP2_HEADER_STATUS] === undefined) {
            merged[HTTP2_HEADER_STATUS] = opts.statusCode === undefined ? 200 : opts.statusCode;
        }
        merged[HTTP2_HEADER_STATUS] = statusCode(merged[HTTP2_HEADER_STATUS]);
        if (opts.sendDate !== false && merged.date === undefined)
            merged.date = new Date().toUTCString();
        const pairs = buildHeaderPairs(merged, [HTTP2_HEADER_STATUS]);
        const noBody = [204, 205, 304].includes(merged[":status"]);
        this._headerOnly = noBody || (!!opts.endStream && !this._waitForTrailers);
        if (!native._respond(this.session[kId], this.id, pairs, this._headerOnly)) {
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
        if ((opts.endStream || noBody) && !this.writableEnded) this.end();
        return this;
    }

    additionalHeaders(headers) {
        if (this[kHeadersSent]) {
            throw codedError(
                "ERR_HTTP2_HEADERS_SENT",
                "Additional headers must be queued before respond()"
            );
        }
        if (headers?.[HTTP2_HEADER_STATUS] === undefined) {
            Object.assign(this[kAdditionalHeaders], headers);
            return this;
        }
        const status = Number(headers[HTTP2_HEADER_STATUS]);
        if (!Number.isInteger(status) || status < 100 || status > 199 || status === 101)
            throw codedError(
                "ERR_HTTP2_INVALID_INFO_STATUS",
                "Invalid informational status code: " + status,
                RangeError
            );
        native._additionalHeaders(
            this.session[kId],
            this.id,
            buildHeaderPairs(headers, [HTTP2_HEADER_STATUS])
        );
        (this.sentInfoHeaders ??= []).push({ ...headers });
        return this;
    }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

const streamProperties = new Set([
    "destroyed",
    "readable",
    "writable",
    "on",
    "once",
    "emit",
    "end",
    "destroy",
]);
function compatibilitySocket(stream) {
    if (!stream._compatSocket) {
        const targetFor = (key) =>
            streamProperties.has(key)
                ? stream
                : key === "setTimeout"
                  ? stream.session
                  : stream.session.socket;
        stream._compatSocket = new Proxy(stream.session.socket, {
            get(target, key) {
                if (["read", "write", "pause", "resume"].includes(key))
                    throw codedError(
                        "ERR_HTTP2_NO_SOCKET_MANIPULATION",
                        "HTTP/2 sockets should not be directly manipulated (e.g. read and written)"
                    );
                const owner = targetFor(key);
                const value = owner[key];
                return typeof value === "function" ? value.bind(owner) : value;
            },
            set(target, key, value) {
                targetFor(key)[key] = value;
                return true;
            },
        });
    }
    return stream._compatSocket;
}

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
        this._method = this.headers[HTTP2_HEADER_METHOD];
        this.url = this.headers[HTTP2_HEADER_PATH];
        this.authority = this.headers[HTTP2_HEADER_AUTHORITY] ?? this.headers.host;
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
        stream.on("timeout", () => this.emit("timeout"));
        stream.on("trailers", (trailers, flags, raw) => {
            this.rawTrailers = raw;
            this.trailers = trailers || Object.create(null);
        });
        stream.on("aborted", () => {
            this.aborted = true;
            this.emit("aborted");
        });
        stream.on("error", (error) => {
            this.destroy(error);
        });
        stream.on("close", () => {
            this.complete = true;
            if (!this.readableEnded) this.push(null);
        });
    }

    get method() {
        return this._method;
    }
    set method(value) {
        validateString(value, "method");
        if (!value.trim()) throw invalidArgValue("method", value);
        this._method = value;
    }

    _read() {
        if (this.stream && typeof this.stream.resume === "function") {
            this.stream.resume();
        }
    }

    get socket() {
        return compatibilitySocket(this.stream);
    }

    get connection() {
        return this.socket;
    }

    setTimeout(msecs, callback) {
        this.stream.setTimeout(msecs);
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

        this.sendDate = true;

        this.writableEnded = false;
        this.finished = false;
        this._closed = false;
        stream.on("timeout", () => this.emit("timeout"));
        stream.on("drain", () => this.emit("drain"));
        stream.once("close", () => {
            this._closed = true;
            this.emit("close");
        });
        stream.once("finish", () => {
            this._finished = true;
            this.emit("finish");
        });
    }

    get headersSent() {
        return this.stream.headersSent;
    }
    get _header() {
        return this.headersSent;
    }
    get statusCode() {
        return this._statusCode;
    }
    set statusCode(value) {
        this._statusCode = statusCode(value);
    }
    get statusMessage() {
        return "";
    }
    set statusMessage(value) {
        /* HTTP/2 has no reason phrase. */
    }

    get socket() {
        return this._finished ? undefined : compatibilitySocket(this.stream);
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
        return this.stream.writableFinished;
    }

    get writableLength() {
        return this.stream ? this.stream.writableLength : 0;
    }

    get writableNeedDrain() {
        return this.stream ? this.stream.writableNeedDrain : false;
    }

    setHeader(name, value) {
        if (this.headersSent) throw headersSentError();
        const key = regularName(name);
        for (const item of Array.isArray(value) ? value : [value]) {
            if (item == null)
                throw codedError(
                    "ERR_HTTP2_INVALID_HEADER_VALUE",
                    'Invalid value "' + item + '" for header "' + key + '"',
                    TypeError
                );
            validateHeaderValue(key, item);
        }
        this._headers[key] = value;
        return this;
    }

    appendHeader(name, value) {
        if (this.headersSent) throw headersSentError();
        const existing = this.getHeader(name);
        return this.setHeader(name, existing === undefined ? value : [].concat(existing, value));
    }

    getHeader(name) {
        return this._headers[regularName(name)];
    }

    getHeaders() {
        return Object.assign(Object.create(null), this._headers);
    }

    getHeaderNames() {
        return Object.keys(this._headers);
    }

    hasHeader(name) {
        return Object.hasOwn(this._headers, regularName(name));
    }

    removeHeader(name) {
        if (this.headersSent) throw headersSentError();
        const key = regularName(name);
        if (key === "date") this.sendDate = false;
        delete this._headers[key];
        return this;
    }

    setTrailer(name, value) {
        this._trailers[regularName(name)] = value;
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
        if (this._closed || this.stream.destroyed || this.finished) return this;
        if (this.headersSent) throw headersSentError();
        this.statusCode = statusCode;
        if (Array.isArray(headers)) {
            const list = Array.isArray(headers[0]) ? headers.flat() : headers;
            if (list.length % 2) throw invalidArgValue("headers", headers);
            const seen = new Set();
            for (let i = 0; i < list.length; i += 2) {
                const key = regularName(list[i]);
                if (seen.has(key)) this.appendHeader(key, list[i + 1]);
                else this.setHeader(key, list[i + 1]);
                seen.add(key);
            }
        } else if (headers)
            for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
        this._sendHeaders();
        return this;
    }

    _sendHeaders() {
        if (this.headersSent || this._closed) return;
        this.stream.respond(
            { ...this._headers, ":status": this.statusCode },
            { sendDate: this.sendDate, waitForTrailers: true }
        );
        this.stream.once("wantTrailers", () => this.stream.sendTrailers(this._trailers));
    }

    flushHeaders() {
        this._sendHeaders();
    }

    write(chunk, encoding, callback) {
        if (typeof encoding === "function") {
            callback = encoding;
            encoding = undefined;
        }
        if (this.stream.destroyed || this.stream[kResetSent] || this.finished) {
            const error = this.finished
                ? codedError("ERR_STREAM_WRITE_AFTER_END", "write after end")
                : codedError("ERR_HTTP2_INVALID_STREAM", "The stream is closed");
            if (callback) nextTick(() => callback(error));
            else nextTick(() => this.emit("error", error));
            return false;
        }
        this._sendHeaders();
        if (this.stream[kSuppressBody]) {
            if (callback) nextTick(callback);
            return true;
        }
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
        this.stream.end(this.stream[kSuppressBody] ? undefined : chunk, encoding, callback);
        return this;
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
        this.stream.setTimeout(msecs);
        if (typeof callback === "function") this.once("timeout", callback);
        return this;
    }

    createPushResponse(headers, callback) {
        validateFunction(callback, "callback");
        if (this._closed || this.stream.destroyed) {
            nextTick(() =>
                callback(codedError("ERR_HTTP2_INVALID_STREAM", "The stream is closed"))
            );
            return;
        }
        this.stream.pushStream(headers, (error, stream) =>
            callback(error, error ? undefined : new Http2ServerResponse(stream))
        );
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
        this.stream.additionalHeaders({ ...headers, ":status": status });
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
        this.remoteSettings = getDefaultSettings();
        this.localSettings = getDefaultSettings();
        this._settingsQueue = [];
        this._pings = [];
        this._maxPings = 10;
        this.goawayCode = 0;
        this.goawayLastStreamID = 0;
    }

    get state() {
        return native._state(this[kId], 0);
    }
    get pendingSettingsAck() {
        return this._settingsQueue.length > 0;
    }
    get encrypted() {
        return this[kScheme] === "https";
    }
    get alpnProtocol() {
        return this.encrypted ? "h2" : "h2c";
    }
    get originSet() {
        return this.encrypted ? [this[kScheme] + "://" + this.authority] : undefined;
    }

    setLocalWindowSize(size) {
        validateInteger(size, "windowSize", 0, 0x7fffffff);
        native._setLocalWindowSize(this[kId], size);
    }

    setNextStreamID(id) {
        validateInteger(id, "id", 1, 0x7fffffff);
        native._setNextStreamID(this[kId], id);
    }

    settings(settings, callback) {
        if (this.destroyed)
            throw codedError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
        if (callback !== undefined) validateFunction(callback, "callback");
        const data = getPackedSettings(settings);
        native._settings(this[kId], data);
        const values = getUnpackedSettings(data);
        if (values.customSettings)
            this.localSettings.customSettings = {
                ...this.localSettings.customSettings,
                ...values.customSettings,
            };
        this._settingsQueue.push({ values, callback, start: Date.now() });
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
        if (!this._socket) {
            const socket = new (getBuiltin("node:net").Socket)();
            socket._njsAttachAddresses(this);
            socket.encrypted = this.encrypted;
            socket.alpnProtocol = this.alpnProtocol;
            socket.readyState = "open";
            socket.on("close", () => this.destroy());
            socket.setTimeout = (...args) => this.setTimeout(...args);
            this._socket = socket;
        }
        return this._socket;
    }

    _open(hostname, port, tls) {
        this[kConnecting] = true;
        this._pump();
        const connection = native._connect(
            this[kId],
            hostname,
            port,
            Boolean(tls),
            tls && tls.servername,
            tls && tls.ca
        );
        if (!connection) {
            this._finalizeClose();
            return;
        }
        connection.then(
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
                    const driver = native._startSession(this[kId]);
                    if (!driver) {
                        this._finalizeClose();
                        return;
                    }
                    driver.catch((error) => this._fail(error));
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
            const driver = native._startSession(this[kId]);
            if (!driver) {
                this._finalizeClose();
                return;
            }
            driver.catch((error) => this._fail(error));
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
                events = await native._readEvents(this[kId]);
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
                // Readable.push schedules delivery on nextTick. Let DATA reach
                // the reader before dispatching subsequent trailers or resets.
                if (event.type === "data") await new Promise((resolve) => nextTick(resolve));
            }
            if (this[kDisposed] || this[kClosed]) break;
        }
        this[kPumping] = false;
    }

    _dispatch(event) {
        if (!event || typeof event.type !== "string") return;
        resetTimeout(this);
        const active = this[kStreams].get(event.streamId);
        if (active) resetTimeout(active);
        switch (event.type) {
            case "frameError":
                (active ?? this).emit("frameError", event.frameType, event.code, event.streamId);
                break;
            case "ready":
                if (active) {
                    active.pending = false;
                    active.emit("ready");
                }
                break;
            case "altsvc":
                this.emit("altsvc", event.alt, event.origin, event.streamId);
                break;
            case "settings": {
                const item = event.ack ? this._settingsQueue.shift() : null;
                const key = event.ack ? "localSettings" : "remoteSettings";
                const values = item?.values ?? getUnpackedSettings(event.data);
                if (values.customSettings) {
                    const custom = { ...this[key].customSettings };
                    for (const [id, value] of Object.entries(values.customSettings)) {
                        if (event.ack || this._remoteCustom?.includes(Number(id)))
                            custom[id] = value;
                    }
                    if (Object.keys(custom).length) values.customSettings = custom;
                    else delete values.customSettings;
                }
                this[key] = Object.assign(Object.create(null), this[key], values);
                item?.callback?.(null, this[key], Date.now() - item.start);
                this.emit(key, this[key]);
                break;
            }
            case "ping": {
                const data = BufferCtor.from(event.data);
                if (!event.ack) this.emit("ping", data);
                else {
                    const index = this._pings.findIndex((item) => item.data.equals(data));
                    if (index !== -1) {
                        const [item] = this._pings.splice(index, 1);
                        item.callback(null, Date.now() - item.start, data);
                    }
                }
                break;
            }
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
                    stream.emit("aborted");
                    const error = codedError(
                        "ERR_HTTP2_STREAM_ERROR",
                        "Stream closed with error code NGHTTP2_" + errorName(event.errorCode)
                    );
                    error.errno = event.errorCode;
                    // A DATA chunk from this batch may still be queued behind
                    // the job queue. Destroy after those jobs run so data is
                    // observed before the stream error and close.
                    nextTick(() => {
                        if (!stream.destroyed)
                            stream.destroy(
                                event.errorCode === constants.NGHTTP2_CANCEL ? undefined : error
                            );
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
                this.goawayCode = event.errorCode;
                this.goawayLastStreamID = event.lastStreamId;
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
        if (event.push && this[kClient]) {
            stream = new ClientHttp2Stream(this, event.streamId);
            stream._headerOnly = true;
            stream._pushed = true;
            stream.end();
            this[kStreams].set(event.streamId, stream);
            this.emit("stream", stream, headers, event.flags, rawHeaders);
            return;
        }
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
            stream.endAfterHeaders = event.endStream;
            this.emit("stream", stream, headers, event.flags, rawHeaders);
        } else if (!stream) return;
        else if (stream[kHeadersSeen]) {
            stream.emit("trailers", headers, event.flags, rawHeaders);
        } else if (headers[":status"] < 200) {
            if (headers[":status"] === 100) stream.emit("continue");
            stream.emit("headers", headers, event.flags, rawHeaders);
        } else {
            stream[kHeadersSeen] = true;
            stream.endAfterHeaders = event.endStream;
            stream.headers = headers;
            stream.rawHeaders = rawHeaders;
            stream[kResponseHeaders] = headers;
            stream.emit(stream._pushed ? "push" : "response", headers, event.flags, rawHeaders);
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
        if (this._timer) clearTimeout(this._timer);
        this._socket?.destroy();
        for (const item of this._pings.splice(0))
            nextTick(() =>
                item.callback(codedError("ERR_HTTP2_PING_CANCEL", "HTTP2 ping cancelled"))
            );
        for (const item of this._settingsQueue.splice(0))
            if (item.callback)
                nextTick(() =>
                    item.callback(
                        codedError("ERR_HTTP2_SETTINGS_CANCEL", "HTTP2 settings cancelled")
                    )
                );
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
        if (input[HTTP2_HEADER_AUTHORITY] === undefined && input.host === undefined)
            input[HTTP2_HEADER_AUTHORITY] = this[kAuthority];
        if (input[HTTP2_HEADER_SCHEME] === undefined) input[HTTP2_HEADER_SCHEME] = this[kScheme];
        if (input[HTTP2_HEADER_PATH] === undefined) input[HTTP2_HEADER_PATH] = "/";
        const pairs = buildHeaderPairs(input, [
            HTTP2_HEADER_METHOD,
            HTTP2_HEADER_PATH,
            HTTP2_HEADER_SCHEME,
            HTTP2_HEADER_AUTHORITY,
        ]);
        const end = opts.endStream ?? ["GET", "HEAD", "DELETE"].includes(input[":method"]);
        const id = native._request(this[kId], pairs, !!end && !opts.waitForTrailers);
        const stream = new ClientHttp2Stream(this, id);
        this[kStreams].set(id, stream);
        stream.sentHeaders = input;
        stream[kRequestMethod] = input[":method"];
        stream[kHeadersSent] = true;
        stream._waitForTrailers = !!opts.waitForTrailers;
        stream._headerOnly = !!end && !opts.waitForTrailers;
        stream.pending = this.connecting;
        if (end) stream.end();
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

    ping(payload, callback) {
        if (typeof payload === "function") {
            callback = payload;
            payload = undefined;
        }
        if (payload !== undefined && !ArrayBuffer.isView(payload))
            throw invalidArgType(
                "payload",
                "an instance of Buffer, TypedArray, or DataView",
                payload
            );
        if (payload !== undefined && payload.byteLength !== 8)
            throw codedError(
                "ERR_HTTP2_PING_LENGTH",
                "HTTP2 ping payload must be 8 bytes",
                RangeError
            );
        validateFunction(callback, "callback");
        if (this.destroyed || this._pings.length >= this._maxPings) {
            nextTick(() => callback(codedError("ERR_HTTP2_PING_CANCEL", "HTTP2 ping cancelled")));
            return false;
        }
        const data =
            payload === undefined
                ? BufferCtor.alloc(8)
                : BufferCtor.from(new Uint8Array(payload.buffer, payload.byteOffset, 8));
        if (payload === undefined) data.writeDoubleBE(Date.now());
        native._ping(this[kId], data);
        this._pings.push({ data, callback, start: Date.now() });
        return true;
    }

    ref() {
        native._setRef(this[kId], false, true);
        return this;
    }
    unref() {
        native._setRef(this[kId], false, false);
        return this;
    }

    setTimeout(msecs, callback) {
        return setIdleTimeout(this, msecs, callback);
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
    altsvc(alt, originOrStream) {
        validateString(alt, "alt");
        if (/[^\t\x20-\x7e\x80-\xff]/.test(alt))
            throw codedError("ERR_INVALID_CHAR", "Invalid character in alt", TypeError);
        let id = 0,
            origin = "";
        if (typeof originOrStream === "number") {
            if (
                !Number.isInteger(originOrStream) ||
                originOrStream <= 0 ||
                originOrStream > 0xffffffff
            )
                throw codedError(
                    "ERR_OUT_OF_RANGE",
                    'The value of "originOrStream" is out of range. It must be > 0 && < 4294967296. Received ' +
                        originOrStream,
                    RangeError
                );
            id = originOrStream;
            if (!this[kStreams].has(id)) return;
        } else {
            if (typeof originOrStream === "string") origin = new URLClass(originOrStream).origin;
            else if (typeof originOrStream?.origin === "string") origin = originOrStream.origin;
            else
                throw invalidArgType(
                    "originOrStream",
                    "a URL, string or stream ID",
                    originOrStream
                );
            if (!origin || origin === "null")
                throw codedError(
                    "ERR_HTTP2_ALTSVC_INVALID_ORIGIN",
                    "HTTP/2 ALTSVC frames require a valid origin",
                    TypeError
                );
        }
        if (BufferCtor.byteLength(origin) + BufferCtor.byteLength(alt) > 16382)
            throw codedError(
                "ERR_HTTP2_ALTSVC_LENGTH",
                "HTTP/2 ALTSVC frames are limited to 16382 bytes",
                TypeError
            );
        native._altsvc(this[kId], id, origin, alt);
    }

    constructor(id, server) {
        super(id, false);
        this.server = server;
        this[kAuthority] =
            server && typeof server.address === "function" && server.address()
                ? String(server.address().address) + ":" + String(server.address().port)
                : "";
        this.authority = this[kAuthority];
        this[kConnected] = true;
        this[kScheme] = server instanceof Http2SecureServer ? "https" : "http";
        this.on("stream", (stream, headers, flags, raw) => {
            if (!server) return;
            server.emit("stream", stream, headers, flags, raw);
            if (
                !server.listenerCount("request") &&
                !server.listenerCount("checkContinue") &&
                !server.listenerCount("checkExpectation")
            )
                return;
            const req = new server._Request(stream, headers);
            const res = new server._Response(stream);
            res.req = req;
            if (headers.expect === "100-continue") {
                if (server.emit("checkContinue", req, res)) return;
                res.writeContinue();
            } else if (headers.expect) {
                if (!server.emit("checkExpectation", req, res)) res.writeHead(417).end();
                return;
            }
            server.emit("request", req, res);
        });
    }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function headerLimits(options) {
    const pairs = options?.maxHeaderListPairs ?? 256;
    const send = options?.maxSendHeaderBlockLength ?? 65536;
    validateInteger(pairs, "options.maxHeaderListPairs", 0, 0xffffffff);
    validateInteger(send, "options.maxSendHeaderBlockLength", 0, 0xffffffff);
    return [Math.min(pairs, 256), Math.min(send, 65536)];
}

class Http2Server extends EventEmitter {
    constructor(options, listener, secureTls) {
        super();
        if (typeof options === "function") {
            listener = options;
            options = {};
        }
        this.timeout = 0;
        this._Request = options?.Http2ServerRequest ?? Http2ServerRequest;
        this._Response = options?.Http2ServerResponse ?? Http2ServerResponse;
        this._limits = headerLimits(options);
        this._strictWhitespace = options?.strictFieldWhitespaceValidation !== false;
        this._remoteCustom = options?.remoteCustomSettings;
        this._maxPings = options?.maxOutstandingPings ?? 10;
        this.updateSettings(options?.settings ?? {});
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
        native
            ._listen(
                this[kId],
                Number(listenPort) || 0,
                String(listenHost),
                clusterIO.listen?.(this, String(listenHost), Number(listenPort) || 0, port) ?? 0
            )
            .then(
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
                connection = await native._accept(
                    this[kId],
                    this._strictWhitespace,
                    ...this._limits
                );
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
            session._remoteCustom = this._remoteCustom;
            session._maxPings = this._maxPings;
            session.settings(this._settings);
            if (this.timeout)
                session.setTimeout(this.timeout, () => {
                    if (!this.emit("timeout", session)) session.destroy();
                });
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

    updateSettings(settings) {
        getPackedSettings(settings);
        this._settings = { ...this._settings, ...settings };
    }

    getConnections(callback) {
        validateFunction(callback, "callback");
        nextTick(() => callback(null, this[kSessions].size));
    }
    setTimeout(msecs, callback) {
        validateInteger(msecs, "msecs", 0);
        if (callback !== undefined) this.on("timeout", callback);
        this.timeout = msecs;
        return this;
    }
    [Symbol.asyncDispose]() {
        return new Promise((resolve) => this.close(resolve));
    }
    ref() {
        native._setRef(this[kId], true, true);
        return this;
    }
    unref() {
        native._setRef(this[kId], true, false);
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
    const settings = optionsArgument?.settings ?? {};
    getPackedSettings(settings);
    const session = new ClientHttp2Session(
        native._createClient(
            optionsArgument?.strictFieldWhitespaceValidation !== false,
            ...headerLimits(optionsArgument)
        ),
        parsed.authority
    );
    session._remoteCustom = optionsArgument?.remoteCustomSettings;
    session._maxPings = optionsArgument?.maxOutstandingPings ?? 10;
    session.settings(settings);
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
