import { HTTP2_HEADER_STATUS, HTTP2_HEADER_SET_COOKIE } from "./constants.js";
import { sensitiveHeaders } from "./symbols.js";
import { codedError, invalidArgValue } from "../errors.js";
import { validateString } from "../validators.js";

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PSEUDO_TOKEN = /^:[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_HEADER_CHARS = /[\r\n\0]/;
function validateHeaderName(name) {
    if (typeof name !== "string" || !(TOKEN.test(name) || PSEUDO_TOKEN.test(name))) {
        throw codedError(
            "ERR_INVALID_HTTP_TOKEN",
            "Header name must be a valid HTTP token [" + JSON.stringify(name) + "]",
            TypeError
        );
    }
}

function validateHeaderValue(name, value) {
    if (value == null) {
        throw codedError(
            "ERR_HTTP2_INVALID_HEADER_VALUE",
            'Invalid value "' + value + '" for header "' + name + '"',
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

const single = new Set([
    "content-type",
    "content-length",
    "user-agent",
    "referer",
    "authorization",
    "proxy-authorization",
    "if-modified-since",
    "if-unmodified-since",
    "from",
    "location",
    "max-forwards",
    "host",
    "age",
    "etag",
    "expires",
    "last-modified",
    "retry-after",
    "server",
]);
const connectionHeaders = new Set([
    "connection",
    "upgrade",
    "keep-alive",
    "transfer-encoding",
    "proxy-connection",
    "http2-settings",
]);
const pseudo = new Set([":method", ":scheme", ":authority", ":path", ":protocol", ":status"]);
const raw = new WeakMap();
function headerMap(headers) {
    const map = Object.create(null);
    if (!Array.isArray(headers)) return Object.assign(map, headers);
    if (headers.length % 2) throw invalidArgValue("headers", headers);
    const entries = [];
    for (let i = 0; i < headers.length; i += 2) {
        const key = headers[i],
            value = headers[i + 1];
        validateString(key, "headers");
        entries.push([key, value]);
        if (Object.hasOwn(map, key)) map[key] = [map[key], value].flat();
        else map[key] = value;
    }
    if (headers[sensitiveHeaders]) map[sensitiveHeaders] = headers[sensitiveHeaders];
    raw.set(map, entries);
    return map;
}
function buildHeaderPairs(headers, pseudoOrder, strict = true) {
    const marked = new Set(headers[sensitiveHeaders]?.map((name) => name.toLowerCase()));
    const seen = new Set(),
        first = [],
        rest = [];
    function add(key, value) {
        if (value === undefined || key === "") return;
        const name = key.toLowerCase();
        if (Array.isArray(value)) {
            for (const item of value) add(key, item);
            return;
        }
        const special = name[0] === ":";
        if (
            special &&
            (!pseudo.has(name) ||
                !pseudoOrder.length ||
                (pseudoOrder[0] === ":status" && name !== ":status"))
        )
            throw codedError(
                "ERR_HTTP2_INVALID_PSEUDOHEADER",
                '"' + key + '" is an invalid pseudoheader or is used incorrectly',
                TypeError
            );
        validateHeaderName(name);
        if (connectionHeaders.has(name) || (name === "te" && value !== "trailers"))
            throw codedError(
                "ERR_HTTP2_INVALID_CONNECTION_HEADERS",
                'HTTP/1 Connection specific headers are forbidden: "' + name + '"',
                TypeError
            );
        if (special || (strict && single.has(name))) {
            if (seen.has(name))
                throw codedError(
                    "ERR_HTTP2_HEADER_SINGLE_VALUE",
                    'Header field "' + name + '" must only have a single value',
                    TypeError
                );
            seen.add(name);
        }
        const text = String(value);
        for (let i = 0; i < text.length; i++) {
            const byte = text.charCodeAt(i) & 255;
            if (byte === 0 || byte === 10 || byte === 13) return;
        }
        (special ? first : rest).push([name, text, marked.has(name)]);
    }
    const entries = raw.get(headers);
    if (entries) {
        const supplied = new Set(entries.map(([key]) => key));
        for (const [key, value] of entries) add(key, value);
        for (const key of Object.keys(headers)) if (!supplied.has(key)) add(key, headers[key]);
    } else for (const name of Object.keys(headers)) add(name, headers[name]);
    return first.concat(rest);
}
function headersFromPairs(pairs) {
    const headers = Object.create(null);
    headers[sensitiveHeaders] = [];
    for (const pair of pairs) {
        if (pair[2]) headers[sensitiveHeaders].push(pair[0]);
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

export {
    validateHeaderName,
    validateHeaderValue,
    headerMap,
    buildHeaderPairs,
    headersFromPairs,
    rawHeadersFromPairs,
    headersSentError,
    statusCode,
    regularName,
};
