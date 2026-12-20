import { validateString } from "../validators.js";
import { codedError } from "../errors.js";
import { validateHeaderName, validateOutgoingValue } from "./headers.js";
export function entries(headers) {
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

export function applyHeaders(message, headers) {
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

export const outgoingHeaders = {
    setHeader(name, value) {
        if (this.headersSent || this._header) {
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
            for (const item of value) validateOutgoingValue(name, item, this._relaxedHeaders);
        } else {
            validateOutgoingValue(name, value, this._relaxedHeaders);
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
            throw codedError("ERR_HTTP_HEADERS_SENT", "Cannot append headers after they are sent");
        validateHeaderName(name);
        const values = Array.isArray(value) ? value : [value];
        if (values.length === 0) {
            throw codedError(
                "ERR_INVALID_ARG_VALUE",
                "Header value array must not be empty",
                TypeError
            );
        }
        for (const item of values) validateOutgoingValue(name, item, this._relaxedHeaders);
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
        validateString(name, "name");
        const entry = this._headers.get(String(name).toLowerCase());
        if (!entry) return undefined;
        return entry.value;
    },
    getHeaders() {
        const result = Object.create(null);
        for (const [lower, entry] of this._headers) {
            result[lower] = entry.value;
        }
        return result;
    },
    getRawHeaderNames() {
        return this.getHeaderNames().map((key) => this._headers.get(key).name);
    },
    setHeaders(headers) {
        if (this.headersSent)
            throw codedError("ERR_HTTP_HEADERS_SENT", "Cannot set headers after they are sent");
        if (typeof headers?.entries !== "function" || typeof headers?.get !== "function")
            throw codedError("ERR_INVALID_ARG_TYPE", "headers must be a Headers or Map", TypeError);
        const cookies = [];
        for (const [name, value] of headers.entries()) {
            if (String(name).toLowerCase() === "set-cookie") cookies.push(...[value].flat());
            else this.setHeader(name, value);
        }
        if (cookies.length) this.setHeader("Set-Cookie", cookies);
        return this;
    },
    getHeaderNames() {
        return Object.keys(Object.fromEntries(this._headers));
    },
    hasHeader(name) {
        validateString(name, "name");
        return this._headers.has(String(name).toLowerCase());
    },
    removeHeader(name) {
        validateString(name, "name");
        if (this.headersSent) {
            throw codedError(
                "ERR_HTTP_HEADERS_SENT",
                "Cannot remove headers after they are sent to the client"
            );
        }
        const key = String(name).toLowerCase();
        if (key === "content-length") this._removedContLen = true;
        if (key === "transfer-encoding") this._removedTransfer = true;
        if (key === "date") this.sendDate = false;
        if (key === "connection") this._removedConnection = true;
        this._headers.delete(key);
        return this;
    },
};

export function headerText(name, value, relaxed) {
    const text = value === undefined ? undefined : String(value);
    validateOutgoingValue(name, text, relaxed);
    return text;
}

export function headerPairs(headers, unique, relaxed) {
    const pairs = [];
    for (const { name, value } of headers.values()) {
        const values = (Array.isArray(value) ? value : [value]).map((item) =>
            headerText(name, item, relaxed)
        );
        const key = name.toLowerCase();
        if ((key === "cookie" && !headers.get(key).separate) || unique?.has(key))
            pairs.push([name, values.join("; ")]);
        else for (const item of values) pairs.push([name, String(item)]);
    }
    return pairs;
}

export function uniqueHeaders(names) {
    return Array.isArray(names) ? new Set(names.map((name) => name.toLowerCase())) : null;
}
