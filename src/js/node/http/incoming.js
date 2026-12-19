import { Buffer } from "../buffer.js";
import { Readable } from "../stream/index.js";
import webPlatform from "../../web_platform.js";
import { validateClientTimeout } from "./options.js";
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

export function normalizeIncomingHeaders(pairs, join) {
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
    for (let i = 0; i < raw.length; i += 2) (result[raw[i].toLowerCase()] ??= []).push(raw[i + 1]);
    return result;
}

export class IncomingMessage extends Readable {
    constructor(socket) {
        super({ highWaterMark: socket?.readableHighWaterMark });
        this.client = this.socket = socket;
        this.headers = {};
        this.rawHeaders = [];
        this.trailers = {};
        this.rawTrailers = [];
        this.complete = false;
        this.aborted = false;
        this._consuming = false;
        this._dumped = false;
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
        this.client = this.socket;
        this.complete = false;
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

    _read() {
        this._consuming = true;
        this.socket?.parser?.resume();
    }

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
        if (!this.complete) {
            if (this.req) this.req._cancelBody();
            else this.socket?.destroy(error);
        }
        if (typeof callback === "function") {
            if (error || this.aborted)
                process.nextTick(() =>
                    callback(
                        this.listenerCount("error") || (this.req && error?.code !== "ECONNRESET")
                            ? error
                            : undefined
                    )
                );
            else callback();
        }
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
        this.removeAllListeners("data");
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

export function readStart(socket) {
    if (socket?.readable && !socket._paused) socket.resume();
}

export function readStop(socket) {
    socket?.pause();
}
