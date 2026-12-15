import codec from "./codec.js";
import urlClasses from "./url.js";
import webPlatform from "./web_platform.js";
const nativeProcess = globalThis.njs && globalThis.njs.process;
if (typeof __njs_timer_start !== "function" || typeof codec !== "object") {
    throw new Error("nanojs:winter-tc bootstrap requires async-io");
}

function writeStdout(text) {
    if (nativeProcess && nativeProcess.stdout) nativeProcess.stdout.write(text);
    else __njs_stdout_write(text);
}

function writeStderr(text) {
    if (nativeProcess && nativeProcess.stderr) nativeProcess.stderr.write(text);
    else __njs_stderr_write(text);
}

function deferMicrotask(callback) {
    __njs_defer(callback);
}

// ---------------------------------------------------------------------------
// console
// ---------------------------------------------------------------------------

function inspect(value, depth, seen) {
    depth = depth || 0;
    seen = seen || new Set();
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const type = typeof value;
    if (type === "string") return depth === 0 ? value : JSON.stringify(value);
    if (type === "number" || type === "boolean" || type === "bigint") return String(value);
    if (type === "symbol") return value.toString();
    if (type === "function") return "[Function: " + (value.name || "anonymous") + "]";
    if (value instanceof Error) {
        return value.stack || value.name + ": " + value.message;
    }
    if (seen.has(value)) return "[Circular]";
    if (depth > 4) return Array.isArray(value) ? "[Array]" : "[Object]";
    seen.add(value);
    try {
        if (ArrayBuffer.isView(value)) {
            const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
            return (
                value.constructor.name +
                "(" +
                bytes.length +
                ") [ " +
                Array.from(bytes.slice(0, 64)).join(", ") +
                (bytes.length > 64 ? ", ..." : "") +
                " ]"
            );
        }
        if (value instanceof ArrayBuffer) {
            return "ArrayBuffer(" + value.byteLength + ")";
        }
        if (Array.isArray(value)) {
            return "[ " + value.map((item) => inspect(item, depth + 1, seen)).join(", ") + " ]";
        }
        if (value instanceof Map) {
            const entries = [];
            for (const [key, item] of value) {
                entries.push(
                    inspect(key, depth + 1, seen) + " => " + inspect(item, depth + 1, seen)
                );
            }
            return "Map(" + value.size + ") { " + entries.join(", ") + " }";
        }
        if (value instanceof Set) {
            return (
                "Set(" +
                value.size +
                ") { " +
                Array.from(value, (item) => inspect(item, depth + 1, seen)).join(", ") +
                " }"
            );
        }
        const keys = Object.keys(value);
        const rendered = keys.map((key) => key + ": " + inspect(value[key], depth + 1, seen));
        return "{ " + rendered.join(", ") + " }";
    } finally {
        seen.delete(value);
    }
}

function writeLine(writer, args) {
    writer(
        args.map((value) => (typeof value === "string" ? value : inspect(value, 0))).join(" ") +
            "\n"
    );
}

const consoleObject = {};
for (const name of ["log", "info", "debug"]) {
    consoleObject[name] = (...args) => writeLine(writeStdout, args);
}
for (const name of ["error", "warn"]) {
    consoleObject[name] = (...args) => writeLine(writeStderr, args);
}
consoleObject.dir = (value) => writeLine(writeStdout, [inspect(value, 0)]);
consoleObject.assert = (condition, ...args) => {
    if (!condition) writeLine(writeStderr, ["Assertion failed:", ...args]);
};
const timers = new Map();
consoleObject.time = (label = "default") => {
    timers.set(String(label), __njs_perf_now());
};
consoleObject.timeEnd = (label = "default") => {
    const key = String(label);
    if (!timers.has(key)) return;
    const elapsed = __njs_perf_now() - timers.get(key);
    timers.delete(key);
    writeLine(writeStdout, [key + ": " + elapsed.toFixed(3) + "ms"]);
};
consoleObject.timeLog = (label = "default", ...args) => {
    const key = String(label);
    if (!timers.has(key)) return;
    writeLine(writeStdout, [
        key + ": " + (__njs_perf_now() - timers.get(key)).toFixed(3) + "ms",
        ...args,
    ]);
};
globalThis.console = consoleObject;

// ---------------------------------------------------------------------------
// performance and microtasks
// ---------------------------------------------------------------------------

const timeOrigin = __njs_perf_time_origin();
globalThis.performance = Object.freeze({
    timeOrigin,
    now() {
        return __njs_perf_now();
    },
});

globalThis.queueMicrotask = function queueMicrotask(callback) {
    if (typeof callback !== "function") {
        throw new TypeError("queueMicrotask expects a function");
    }
    deferMicrotask(callback);
};

// ---------------------------------------------------------------------------
// timers
// ---------------------------------------------------------------------------

function timerDelay(value) {
    let delay = Number(value);
    if (!Number.isFinite(delay) || delay < 0) delay = 0;
    if (delay > 2147483647) delay = 2147483647;
    return delay;
}

globalThis.setTimeout = function setTimeout(callback, delay = 0, ...args) {
    if (typeof callback !== "function") {
        throw new TypeError("setTimeout expects a function");
    }
    return __njs_timer_start(0, timerDelay(delay), () => callback(...args));
};

globalThis.setInterval = function setInterval(callback, delay = 0, ...args) {
    if (typeof callback !== "function") {
        throw new TypeError("setInterval expects a function");
    }
    return __njs_timer_start(1, timerDelay(delay), () => callback(...args));
};

globalThis.clearTimeout = function clearTimeout(handle) {
    if (handle === undefined || handle === null) return;
    __njs_timer_clear(Number(handle));
};

globalThis.clearInterval = function clearInterval(handle) {
    if (handle === undefined || handle === null) return;
    __njs_timer_clear(Number(handle));
};

const { TextDecoder, AbortSignal } = webPlatform;
Object.assign(globalThis, webPlatform);
globalThis.atob = codec.atob;
globalThis.btoa = codec.btoa;

// ---------------------------------------------------------------------------
// URL / URLSearchParams
// ---------------------------------------------------------------------------

// The classes live in nanojs:url so WinterTC and node:url expose the same
// objects. node-only builds never call this bootstrap and therefore get no
// Web globals.
if (!urlClasses) {
    throw new Error("nanojs:winter-tc bootstrap requires nanojs:url");
}
globalThis.URL = urlClasses.URL;
globalThis.URLSearchParams = urlClasses.URLSearchParams;

// ---------------------------------------------------------------------------
// Headers / Request / Response / fetch
// ---------------------------------------------------------------------------

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function normalizeHeaderName(name) {
    name = String(name);
    if (!HEADER_NAME.test(name)) throw new TypeError("Invalid header name: " + name);
    return name.toLowerCase();
}

function normalizeHeaderValue(value, name = "header") {
    value = String(value).replace(/^[\t ]+|[\t ]+$/g, "");
    if (/[\r\n\0]/.test(value)) {
        throw new TypeError("Invalid value for header '" + name + "': " + JSON.stringify(value));
    }
    return value;
}

class Headers {
    constructor(init) {
        this._map = new Map();
        if (init === undefined || init === null) return;
        if (init instanceof Headers) {
            init.forEach((value, name) => this.append(name, value));
            return;
        }
        if (Array.isArray(init)) {
            for (const pair of init) {
                if (!pair || pair.length !== 2)
                    throw new TypeError("Headers expects name/value pairs");
                this.append(pair[0], pair[1]);
            }
            return;
        }
        if (typeof init === "object") {
            for (const name of Object.keys(init)) this.append(name, init[name]);
            return;
        }
        throw new TypeError("Unsupported Headers initializer");
    }

    append(name, value) {
        const key = normalizeHeaderName(name);
        const entry = this._map.get(key) || { name: key, values: [] };
        entry.values.push(normalizeHeaderValue(value, key));
        this._map.set(key, entry);
    }

    delete(name) {
        this._map.delete(normalizeHeaderName(name));
    }

    get(name) {
        const entry = this._map.get(normalizeHeaderName(name));
        return entry ? entry.values.join(", ") : null;
    }

    getSetCookie() {
        const entry = this._map.get("set-cookie");
        return entry ? entry.values.slice() : [];
    }

    has(name) {
        return this._map.has(normalizeHeaderName(name));
    }

    set(name, value) {
        const key = normalizeHeaderName(name);
        this._map.set(key, { name: key, values: [normalizeHeaderValue(value, key)] });
    }

    forEach(callback, thisArg) {
        if (typeof callback !== "function") throw new TypeError("callback must be a function");
        for (const [name, value] of this.entries()) {
            callback.call(thisArg, value, name, this);
        }
    }

    *entries() {
        for (const entry of this._map.values()) {
            for (const value of entry.values) {
                yield [entry.name, value];
            }
        }
    }

    *keys() {
        for (const [name] of this.entries()) yield name;
    }

    *values() {
        for (const [, value] of this.entries()) yield value;
    }

    [Symbol.iterator]() {
        return this.entries();
    }
}

// Returns the buffered body bytes plus a Content-Type inferred from the body
// type. FormData encoding happens synchronously because the current fetch
// transport consumes one complete byte buffer.
function bodyToBytes(body) {
    if (body === undefined || body === null) return { bytes: null, contentType: null };
    if (typeof body === "string") {
        return { bytes: codec.encodeString(body, "utf8"), contentType: null };
    }
    if (body instanceof URLSearchParams) {
        return {
            bytes: codec.encodeString(body.toString(), "utf8"),
            contentType: null,
        };
    }
    const FormDataClass = globalThis.FormData;
    if (typeof FormDataClass === "function" && body instanceof FormDataClass) {
        return globalThis.__njs_form_data_encode(body);
    }
    const BlobClass = globalThis.Blob;
    if (typeof BlobClass === "function" && body instanceof BlobClass) {
        return {
            bytes: new Uint8Array(body._bytes),
            contentType: body.type || null,
        };
    }
    const view = codec.asUint8Array(body);
    if (view) return { bytes: new Uint8Array(view), contentType: null };
    throw new TypeError("Unsupported body type");
}

function isReadableStreamBody(value) {
    return Boolean(
        value &&
        typeof value === "object" &&
        typeof value.getReader === "function" &&
        typeof value.tee === "function"
    );
}

function extractBody(body) {
    if (body === undefined || body === null) {
        return { bytes: null, stream: null, contentType: null };
    }
    if (isReadableStreamBody(body)) {
        return { bytes: null, stream: body, contentType: null };
    }
    const extracted = bodyToBytes(body);
    return { bytes: extracted.bytes, stream: null, contentType: extracted.contentType };
}

function findBytes(haystack, needle) {
    if (needle.length === 0) return 0;
    outer: for (let index = 0; index <= haystack.length - needle.length; index += 1) {
        for (let offset = 0; offset < needle.length; offset += 1) {
            if (haystack[index + offset] !== needle[offset]) continue outer;
        }
        return index;
    }
    return -1;
}

function multipartFormData(bytes, boundary) {
    const form = new FormData();
    const FileClass = globalThis.File;
    const marker = codec.encodeString("--" + boundary, "utf8");
    let position = findBytes(bytes, marker);
    if (position < 0) return form;
    while (position >= 0) {
        let cursor = position + marker.length;
        if (bytes[cursor] === 0x2d && bytes[cursor + 1] === 0x2d) break;
        if (bytes[cursor] === 0x0d && bytes[cursor + 1] === 0x0a) cursor += 2;
        const headerEnd = findBytes(bytes.subarray(cursor), codec.encodeString("\r\n\r\n", "utf8"));
        if (headerEnd < 0) break;
        const headerBytes = bytes.subarray(cursor, cursor + headerEnd);
        const contentStart = cursor + headerEnd + 4;
        const next = findBytes(
            bytes.subarray(contentStart),
            codec.encodeString("\r\n--" + boundary, "utf8")
        );
        if (next < 0) break;
        const content = bytes.subarray(contentStart, contentStart + next);
        const headerText = codec.decodeBytes(headerBytes, "utf8");
        let name = null;
        let filename = null;
        let type = "application/octet-stream";
        for (const line of headerText.split("\r\n")) {
            const lower = line.toLowerCase();
            if (lower.startsWith("content-disposition:")) {
                const nameMatch = /(?:^|;)\s*name="([^"]*)"/i.exec(line);
                const fileMatch = /(?:^|;)\s*filename="([^"]*)"/i.exec(line);
                if (nameMatch) name = nameMatch[1];
                if (fileMatch) filename = fileMatch[1];
            } else if (lower.startsWith("content-type:")) {
                type = line.slice(line.indexOf(":") + 1).trim();
            }
        }
        if (name !== null) {
            if (filename !== null && typeof FileClass === "function") {
                form.append(name, new FileClass([content], filename, { type }));
            } else {
                form.append(name, codec.decodeBytes(content, "utf8"));
            }
        }
        position = contentStart + next + 2;
        if (bytes[position] !== 0x2d || bytes[position + 1] !== 0x2d) {
            position = findBytes(bytes.subarray(position), marker);
            if (position >= 0) position += contentStart + next + 2;
        }
    }
    return form;
}

function parseFormData(bytes, contentType) {
    const header = String(contentType || "").toLowerCase();
    if (header.startsWith("application/x-www-form-urlencoded")) {
        const form = new FormData();
        const params = new URLSearchParams(new TextDecoder().decode(bytes));
        for (const [name, value] of params) form.append(name, value);
        return form;
    }
    if (header.startsWith("multipart/form-data")) {
        const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
        const boundary = match ? (match[1] || match[2] || "").trim() : "";
        if (boundary) return multipartFormData(bytes, boundary);
    }
    throw new TypeError("Could not parse response body as FormData");
}

function consumeBody(target) {
    if (target.bodyUsed) throw new TypeError(BODY_CONSUMED);
    if (target._stream && target._stream.locked) throw new TypeError(BODY_LOCKED);
    if (target._bytes === null && target._stream === null) return new Uint8Array(0);
    target._used = true;
    if (target._bytes !== null) return target._bytes;
    if (target._stream) return readAllBytes(target._stream);
    return new Uint8Array(0);
}

// ---------------------------------------------------------------------------
// Streaming response bodies
// ---------------------------------------------------------------------------

const BODY_CONSUMED = "Response body has already been consumed";
const BODY_LOCKED = "Response body is locked";

const supportsWeakRef = typeof WeakRef === "function";

const bodyFinalizer =
    typeof FinalizationRegistry === "function"
        ? new FinalizationRegistry((handle) => {
              try {
                  __njs_fetch_cancel(handle);
              } catch (_) {
                  // The context is already gone.
              }
          })
        : null;

function readFetchChunk(handle) {
    return new Promise((resolve, reject) => {
        __njs_fetch_read(handle, resolve, reject);
    }).then((chunk) => {
        if (chunk === null || chunk === undefined) return null;
        return chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    });
}

async function readAllBytes(stream, signal) {
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    // Cancel the outstanding read even if the producer never enqueues data.
    // Do not wait for the producer's cancellation promise to settle.
    const onAbort = () => reader.cancel(signal.reason).catch(() => {});
    try {
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
        }
        for (;;) {
            const result = await reader.read();
            if (signal?.aborted) throw signal.reason;
            if (result.done) break;
            if (!(result.value instanceof Uint8Array)) throw new TypeError("Expected a byte chunk");
            chunks.push(result.value);
            total += result.value.length;
        }
    } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
    }
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

// Wrap a raw body stream so the owning Response tracks disturbance. The
// wrapper only starts reading when a consumer asks for data, which keeps an
// abandoned response from scheduling background reads.
function wrapBody(source) {
    let reader = null;
    let finished = false;
    return new ReadableStream(
        {
            type: "bytes",
            async pull(controller) {
                if (finished) return;
                try {
                    if (!reader) reader = source.getReader();
                    for (;;) {
                        const result = await reader.read();
                        if (finished) return;
                        if (result.done) {
                            finished = true;
                            try {
                                reader.releaseLock();
                            } catch (_) {
                                // Ignore a reader that was already released.
                            }
                            reader = null;
                            controller.close();
                            return;
                        }
                        if (result.value && result.value.byteLength > 0) {
                            controller.enqueue(result.value);
                            return;
                        }
                    }
                } catch (error) {
                    if (finished) return;
                    finished = true;
                    try {
                        if (reader) reader.releaseLock();
                    } catch (_) {
                        // Ignore a reader that was already released.
                    }
                    reader = null;
                    controller.error(error);
                }
            },
            cancel(reason) {
                if (finished) return;
                finished = true;
                try {
                    if (!reader) reader = source.getReader();
                    return reader.cancel(reason).finally(() => {
                        try {
                            if (reader) reader.releaseLock();
                        } catch (_) {
                            // Ignore a reader that was already released.
                        }
                        reader = null;
                    });
                } catch (_) {
                    return undefined;
                }
            },
        },
        { highWaterMark: 0, type: "bytes" }
    );
}

// Split a raw body stream without eagerly pulling from it. The standard
// tee() implementation reads one chunk immediately, which would start a
// native read for a response nobody is consuming yet.
function lazyTee(source) {
    const branches = [
        { controller: null, queue: [], waiting: false, cancelled: false, closed: false },
        { controller: null, queue: [], waiting: false, cancelled: false, closed: false },
    ];
    let reader = null;
    let reading = false;
    let sourceDone = false;
    let sourceError = null;
    let sourceCancelled = false;

    function ensureReader() {
        if (!reader) reader = source.getReader();
        return reader;
    }

    function fail(error) {
        sourceError = error;
        for (const branch of branches) {
            branch.queue.length = 0;
            if (branch.cancelled || branch.closed) continue;
            if (branch.waiting) {
                branch.waiting = false;
                branch.closed = true;
                try {
                    branch.controller.error(error);
                } catch (_) {
                    // The branch was already closed.
                }
            } else if (branch.controller) {
                branch.closed = true;
                try {
                    branch.controller.error(error);
                } catch (_) {
                    // The branch was already closed.
                }
            }
            // A branch that has not pulled yet stays open so its first pull
            // observes sourceError instead of hanging.
        }
    }

    function pump() {
        if (reading || sourceDone || sourceError !== null || sourceCancelled) return;
        if (!branches.some((branch) => branch.waiting && !branch.cancelled)) return;
        reading = true;
        let active;
        try {
            active = ensureReader();
        } catch (error) {
            reading = false;
            fail(error);
            return;
        }
        active.read().then(
            (result) => {
                reading = false;
                if (sourceCancelled) return;
                if (result.done) {
                    sourceDone = true;
                    try {
                        active.releaseLock();
                    } catch (_) {
                        // Ignore a reader that was already released.
                    }
                    reader = null;
                    for (const branch of branches) {
                        if (branch.cancelled || branch.closed) continue;
                        if (branch.waiting) {
                            branch.waiting = false;
                            branch.closed = true;
                            try {
                                branch.controller.close();
                            } catch (_) {
                                // The branch was already closed.
                            }
                        }
                    }
                    return;
                }
                const value = result.value;
                for (const branch of branches) {
                    if (branch.cancelled || branch.closed) continue;
                    // Byte streams detach an enqueued ArrayBuffer, so each branch
                    // must receive its own copy of the chunk.
                    const chunk =
                        value && typeof value.slice === "function" ? value.slice() : value;
                    if (branch.waiting) {
                        branch.waiting = false;
                        try {
                            branch.controller.enqueue(chunk);
                        } catch (_) {
                            branch.closed = true;
                        }
                    } else {
                        branch.queue.push(chunk);
                    }
                }
            },
            (error) => {
                reading = false;
                if (!sourceCancelled) fail(error);
            }
        );
    }

    function makeBranch(branch) {
        return new ReadableStream(
            {
                type: "bytes",
                pull(controller) {
                    if (branch.cancelled || branch.closed) return;
                    branch.controller = controller;
                    if (branch.queue.length > 0) {
                        branch.waiting = false;
                        const value = branch.queue.shift();
                        controller.enqueue(value);
                        if (branch.queue.length === 0 && sourceDone) {
                            branch.closed = true;
                            controller.close();
                        }
                        return;
                    }
                    if (sourceError !== null) {
                        branch.closed = true;
                        controller.error(sourceError);
                        return;
                    }
                    if (sourceDone) {
                        branch.closed = true;
                        controller.close();
                        return;
                    }
                    branch.waiting = true;
                    pump();
                },
                cancel(reason) {
                    if (branch.cancelled) return;
                    branch.cancelled = true;
                    branch.waiting = false;
                    branch.queue.length = 0;
                    if (!branches.every((item) => item.cancelled)) return;
                    sourceCancelled = true;
                    try {
                        if (reader) return reader.cancel(reason);
                        return source.cancel(reason);
                    } catch (_) {
                        return undefined;
                    }
                },
            },
            { highWaterMark: 0 }
        );
    }

    return [makeBranch(branches[0]), makeBranch(branches[1])];
}

function createFetchBody(payload, signal, abortRequest) {
    const handle = payload.bodyHandle;
    const guard = {};
    const state = {
        controller: null,
        finished: false,
        zero() {
            if (this.finished) return;
            this.finished = true;
            if (bodyFinalizer) bodyFinalizer.unregister(guard);
            if (signal) signal.removeEventListener("abort", onAbort);
        },
        abort() {
            if (this.finished) return;
            this.zero();
            try {
                abortRequest();
            } catch (_) {
                // The request may have already completed.
            }
            try {
                this.controller.error(signal ? signal.reason : AbortSignal.abort().reason);
            } catch (_) {
                // The stream may have already been cancelled.
            }
        },
        async pull(value) {
            if (this.finished) return;
            try {
                for (;;) {
                    const chunk = await readFetchChunk(handle);
                    if (this.finished) return;
                    if (chunk === null) {
                        this.zero();
                        value.close();
                        return;
                    }
                    if (chunk.byteLength > 0) {
                        value.enqueue(chunk);
                        return;
                    }
                }
            } catch (error) {
                if (this.finished) return;
                this.zero();
                value.error(signal && signal.aborted ? signal.reason : error);
            }
        },
        cancel() {
            if (this.finished) return;
            this.zero();
            __njs_fetch_cancel(handle);
        },
    };

    // The signal must not keep an abandoned response stream alive: hold the
    // body state weakly and fall back to cancelling the native handle.
    let onAbort;
    if (supportsWeakRef) {
        const weakState = new WeakRef(state);
        onAbort = () => {
            const live = weakState.deref();
            if (live) {
                live.abort();
                return;
            }
            try {
                __njs_fetch_cancel(handle);
            } catch (_) {
                // The context is already gone.
            }
        };
    } else {
        onAbort = () => state.abort();
    }

    const stream = new ReadableStream(
        {
            type: "bytes",
            start(value) {
                state.controller = value;
            },
            pull(value) {
                return state.pull(value);
            },
            cancel() {
                return state.cancel();
            },
        },
        { highWaterMark: 0, type: "bytes" }
    );

    if (bodyFinalizer) bodyFinalizer.register(guard, handle, guard);
    if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
    }
    return stream;
}

class Request {
    constructor(input, init = {}) {
        this._bytes = null;
        this._stream = null;
        this._used = false;
        const original = input instanceof Request ? input : null;
        this.url = original ? original.url : new URL(String(input)).href;
        this.method =
            init.method === undefined
                ? (original?.method ?? "GET")
                : String(init.method).toUpperCase();
        this.headers = new Headers(init.headers === undefined ? original?.headers : init.headers);
        this.signal = init.signal || original?.signal || new AbortSignal();
        this.redirect = init.redirect ?? original?.redirect ?? "follow";
        const inheritBody =
            original &&
            init.body == null &&
            (original._bytes !== null || original._stream !== null);
        let inferredContentType = null;
        if (init.body != null) {
            const extracted = extractBody(init.body);
            this._bytes = extracted.bytes;
            this._stream = extracted.stream;
            inferredContentType = extracted.contentType;
        }
        if (inferredContentType !== null && !this.headers.has("content-type")) {
            this.headers.set("content-type", inferredContentType);
        }
        if (!["follow", "manual", "error"].includes(this.redirect)) {
            throw new TypeError("Invalid redirect mode: " + this.redirect);
        }
        if (!HEADER_NAME.test(this.method)) throw new TypeError("Invalid method: " + this.method);
        if (
            (this.method === "GET" || this.method === "HEAD") &&
            (inheritBody || this._bytes !== null || this._stream !== null)
        ) {
            throw new TypeError("Request with GET/HEAD method cannot have body");
        }
        // Constructing from a Request transfers its body. Only clone() tees it.
        // Validate first so failed construction does not consume the input.
        if (inheritBody) {
            if (original.bodyUsed) throw new TypeError(BODY_CONSUMED);
            if (original.body.locked) throw new TypeError(BODY_LOCKED);
            this._stream = original.body.pipeThrough(new TransformStream());
            original._transferred = true;
        } else if (this._stream?.locked || this._stream?._disturbed) {
            throw new TypeError("Request body is locked or disturbed");
        }
    }

    get body() {
        if (this._bytes === null && this._stream === null) return null;
        if (this._stream) return this._stream;
        const bytes = this._bytes;
        const request = this;
        this._stream = new ReadableStream(
            {
                type: "bytes",
                pull(controller) {
                    if (request._used) {
                        controller.error(new TypeError(BODY_CONSUMED));
                        return;
                    }
                    if (bytes.byteLength) controller.enqueue(bytes);
                    controller.close();
                },
            },
            { highWaterMark: 0 }
        );
        return this._stream;
    }

    get bodyUsed() {
        if (this._used || this._transferred) return true;
        return Boolean(this._stream && this._stream._disturbed);
    }

    clone() {
        if (this.bodyUsed) throw new TypeError(BODY_CONSUMED);
        if (this._stream && this._stream.locked) throw new TypeError(BODY_LOCKED);
        const clone = Object.create(Request.prototype);
        clone.url = this.url;
        clone.method = this.method;
        clone.headers = new Headers(this.headers);
        clone.signal = this.signal;
        clone.redirect = this.redirect;
        clone._used = false;
        clone._bytes = this._bytes === null ? null : new Uint8Array(this._bytes);
        clone._stream = null;
        if (clone._bytes === null && this._stream) {
            const [first, second] = this._stream.tee();
            this._stream = first;
            clone._stream = second;
        }
        return clone;
    }

    async arrayBuffer() {
        return (await consumeBody(this)).slice().buffer;
    }

    async bytes() {
        return new Uint8Array(await consumeBody(this));
    }

    async text() {
        return new TextDecoder("utf-8").decode(await consumeBody(this));
    }

    async json() {
        return JSON.parse(await this.text());
    }

    async blob() {
        const bytes = await consumeBody(this);
        const type = this.headers.get("content-type") || "";
        return new Blob([bytes], { type });
    }

    async formData() {
        return parseFormData(await consumeBody(this), this.headers.get("content-type"));
    }
}

class Response {
    constructor(body = null, init = {}) {
        const extracted = extractBody(body);
        this._bytes = extracted.bytes;
        this._stream = extracted.stream;
        this._source = null;
        this._used = false;
        this.status = init.status === undefined ? 200 : Number(init.status);
        if (!Number.isInteger(this.status) || this.status < 200 || this.status > 599) {
            throw new RangeError("Invalid response status");
        }
        if (
            [204, 205, 304].includes(this.status) &&
            (extracted.bytes !== null || extracted.stream !== null)
        ) {
            throw new TypeError(
                "Response constructor: Invalid response status code " + this.status
            );
        }
        this.statusText = String(init.statusText || "");
        this.headers = new Headers(init.headers);
        if (extracted.contentType !== null && !this.headers.has("content-type")) {
            this.headers.set("content-type", extracted.contentType);
        }
        this.url = "";
        this.redirected = false;
        this.type = "default";
    }

    static __fromFetch(payload, signal, abortRequest) {
        const response = Object.create(Response.prototype);
        response._bytes = null;
        response._stream = null;
        response._used = false;
        response.status = payload.status;
        response.statusText = payload.statusText;
        response.headers = new Headers(payload.headers);
        response.url = payload.url;
        response.redirected = Boolean(payload.redirected);
        response.type = "basic";
        response._source = null;
        if (payload.bodyHandle) {
            response._source = createFetchBody(payload, signal, abortRequest);
            response._stream = wrapBody(response._source);
        }
        return response;
    }

    static json(data, init = {}) {
        const headers = new Headers(init.headers);
        if (!headers.has("content-type")) headers.set("content-type", "application/json");
        return new Response(JSON.stringify(data), { ...init, headers });
    }

    static error() {
        const response = Object.create(Response.prototype);
        response._bytes = null;
        response._stream = null;
        response._source = null;
        response._used = false;
        response.status = 0;
        response.statusText = "";
        response.headers = new Headers();
        response.url = "";
        response.redirected = false;
        response.type = "error";
        return response;
    }

    static redirect(url, status = 302) {
        if (![301, 302, 303, 307, 308].includes(status)) {
            throw new RangeError("Invalid redirect status");
        }
        return new Response(null, {
            status,
            headers: { location: new URL(url).href },
        });
    }

    get ok() {
        return this.status >= 200 && this.status <= 299;
    }

    get body() {
        if (this._bytes === null && this._stream === null) return null;
        if (this._stream) return this._stream;
        const response = this;
        this._stream = new ReadableStream(
            {
                type: "bytes",
                pull(controller) {
                    if (response._used) {
                        controller.error(new TypeError(BODY_CONSUMED));
                        return;
                    }
                    if (response._bytes.byteLength) controller.enqueue(response._bytes);
                    controller.close();
                },
            },
            { highWaterMark: 0 }
        );
        return this._stream;
    }

    get bodyUsed() {
        if (this._used) return true;
        return Boolean(this._stream && this._stream._disturbed);
    }

    _consume() {
        return consumeBody(this);
    }

    async arrayBuffer() {
        return (await this._consume()).slice().buffer;
    }

    async bytes() {
        return new Uint8Array(await this._consume());
    }

    async text() {
        return new TextDecoder("utf-8").decode(await this._consume());
    }

    async json() {
        return JSON.parse(await this.text());
    }

    async blob() {
        const bytes = await this._consume();
        return new Blob([bytes], { type: this.headers.get("content-type") || "" });
    }

    async formData() {
        return parseFormData(await this._consume(), this.headers.get("content-type"));
    }

    clone() {
        if (this.bodyUsed) throw new TypeError(BODY_CONSUMED);
        if (this._stream && this._stream.locked) throw new TypeError(BODY_LOCKED);
        const clone = Object.create(Response.prototype);
        clone._bytes = this._bytes === null ? null : new Uint8Array(this._bytes);
        clone._used = false;
        clone.status = this.status;
        clone.statusText = this.statusText;
        clone.headers = new Headers(this.headers);
        clone.url = this.url;
        clone.redirected = this.redirected;
        clone.type = this.type;
        clone._stream = null;
        clone._source = null;
        if (clone._bytes === null) {
            if (this._source) {
                if (this._source.locked) throw new TypeError(BODY_LOCKED);
                const [first, second] = lazyTee(this._source);
                this._source = first;
                clone._source = second;
                this._stream = wrapBody(first);
                clone._stream = wrapBody(second);
            } else if (this._stream) {
                const [first, second] = this._stream.tee();
                this._stream = first;
                clone._stream = second;
            }
        }
        return clone;
    }
}

globalThis.Headers = Headers;
globalThis.Request = Request;
globalThis.Response = Response;

function tlsOptionValue(value) {
    if (value === undefined || value === null) return undefined;
    if (Array.isArray(value)) {
        return value.map((item) => tlsOptionValue(item) || "").join("\n");
    }
    if (typeof value === "string") return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return codec.decodeBytes(value, "utf8");
    }
    return String(value);
}

// Node fetch is configured through a Dispatcher. nanojs accepts the common
// TLS fields directly and also probes an Agent-like dispatcher's `options`
// and `connect` objects for the same fields.
function tlsOptions(init) {
    const output = {};
    if (!init || typeof init !== "object") return output;
    const sources = [init];
    const dispatcher = init.dispatcher;
    if (dispatcher && typeof dispatcher === "object") {
        sources.push(dispatcher);
        if (dispatcher.options && typeof dispatcher.options === "object") {
            sources.push(dispatcher.options);
        }
        if (dispatcher.connect && typeof dispatcher.connect === "object") {
            sources.push(dispatcher.connect);
        }
    }
    for (const source of sources) {
        for (const key of ["ca", "cert", "key"]) {
            if (output[key] === undefined && source[key] !== undefined && source[key] !== null) {
                output[key] = tlsOptionValue(source[key]);
            }
        }
    }
    return output;
}

globalThis.fetch = async function fetch(input, init = {}) {
    const request = new Request(input, init);
    const pairs = Array.from(request.headers.entries());
    const signal = request.signal;
    const tls = tlsOptions(init);
    if (signal.aborted) throw signal.reason;
    const body =
        request._stream && request._bytes === null
            ? await readAllBytes(request._stream, signal)
            : (request._bytes ?? undefined);
    if (signal.aborted) throw signal.reason;
    return new Promise((resolve, reject) => {
        let cancel = null;
        let fetchId = 0;
        let cleanup = () => {};
        const onAbort = () => {
            if (cancel) cancel();
        };
        const settleResolve = (payload) => {
            cleanup();
            try {
                if (payload && payload.bodyHandle) {
                    resolve(
                        Response.__fromFetch(payload, signal, () => __njs_abort_fetch(fetchId))
                    );
                } else {
                    resolve(Response.__fromFetch(payload));
                }
            } catch (error) {
                try {
                    __njs_fetch_cancel(fetchId);
                } catch (_) {
                    // The native body may already be gone.
                }
                reject(error);
            }
        };
        const settleReject = (error) => {
            cleanup();
            reject(error);
        };
        fetchId = __njs_fetch(
            request.method,
            request.url,
            { headers: pairs, body, redirect: request.redirect, ...tls },
            settleResolve,
            settleReject
        );
        cancel = () => __njs_abort_fetch(fetchId);
        if (signal) {
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener("abort", onAbort, { once: true });
                cleanup = () => signal.removeEventListener("abort", onAbort);
            }
        }
    }).then(
        (response) => response,
        (error) => {
            if (signal && signal.aborted) throw signal.reason;
            if (error && error.name === "AbortError") throw error;
            throw new TypeError(error && error.message ? error.message : String(error));
        }
    );
};
