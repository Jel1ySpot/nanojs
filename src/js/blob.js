import codec from "./codec.js";
import webStreams from "./web_streams.js";
// Blob is implemented once and shared by node:buffer and the WinterTC global.
// It stores an immutable copy of its bytes; every accessor returns a fresh
// view so callers cannot mutate the blob. File is a Blob subclass exported by
// node:buffer. Blob object URLs are backed by a process-local registry.

if (!codec) {
    throw new Error("nanojs:Blob requires the codec bootstrap");
}

function blobError(message, code, Type) {
    const Constructor = Type || TypeError;
    const error = new Constructor(message);
    if (code) error.code = code;
    return error;
}

function invalidSequence() {
    return blobError("Value cannot be converted to sequence.", "ERR_INVALID_ARG_TYPE");
}

function assertBlob(value) {
    if (!(value instanceof Blob)) {
        throw blobError('Value of "this" must be of type Blob', "ERR_INVALID_THIS", TypeError);
    }
}

function normalizeType(value) {
    if (value === undefined) return "";
    const text = String(value);
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code < 0x20 || code > 0x7e) return "";
    }
    return text.toLowerCase();
}

function bytesFromPart(part) {
    if (part instanceof Blob) return part._bytes;
    if (
        part instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer === "function" && part instanceof SharedArrayBuffer)
    )
        return new Uint8Array(part.slice(0));
    if (ArrayBuffer.isView(part))
        return new Uint8Array(part.buffer, part.byteOffset, part.byteLength).slice();
    return codec.encodeString(`${part}`, "utf8");
}

function sourcesFrom(value) {
    if (value === undefined) return [];
    if (Array.isArray(value)) return value;
    if (
        value instanceof Blob ||
        value instanceof ArrayBuffer ||
        ArrayBuffer.isView(value) ||
        (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer)
    ) {
        return [value];
    }
    if (value !== null && typeof value === "object") {
        const iterator = value[Symbol.iterator];
        if (typeof iterator === "function") return Array.from(value);
    }
    throw invalidSequence();
}

const backing = new WeakMap();
export function fileBlob(size, type, read) {
    const blob = new Blob([], { type });
    backing.set(blob, { size, parts: [{ offset: 0, size, read }] });
    return blob;
}
export function isFileBlob(value) {
    return backing.has(value);
}
function readRange(state, start, length) {
    const output = new Uint8Array(length);
    let offset = 0;
    for (const part of state.parts) {
        if (start >= part.size && part.size) {
            start -= part.size;
            continue;
        }
        const count = Math.min(length - offset, part.size - start);
        if (count < 0) continue;
        if (part.read) output.set(part.read(part.offset + start, count), offset);
        else
            output.set(
                part.bytes.subarray(part.offset + start, part.offset + start + count),
                offset
            );
        offset += count;
        start = 0;
        if (offset === length) break;
    }
    return output;
}
function initParts(blob, sources) {
    let size = 0,
        files = false;
    const parts = [];
    for (const source of sources) {
        const state = backing.get(source);
        if (state) {
            files = true;
            size += state.size;
            for (const part of state.parts) parts.push(part);
        } else {
            const bytes = bytesFromPart(source);
            size += bytes.length;
            parts.push({ bytes, size: bytes.length, offset: 0 });
        }
    }
    if (files) backing.set(blob, { size, parts });
    else blob._data = readRange({ parts }, 0, size);
}

function relativeIndex(value, size) {
    let index = Number(value);
    if (Number.isNaN(index)) index = 0;
    index = Math.trunc(index);
    if (index < 0) index = Math.max(size + index, 0);
    else index = Math.min(index, size);
    return index;
}

class Blob {
    constructor(sources, options) {
        if (!(this instanceof Blob)) {
            throw blobError(
                "Class constructor Blob cannot be invoked without 'new'",
                "ERR_CONSTRUCT_CALL_REQUIRED"
            );
        }
        const parts = sourcesFrom(sources);
        initParts(this, parts);
        this._type = normalizeType(
            options === undefined || options === null ? undefined : options.type
        );
    }

    get _bytes() {
        const state = backing.get(this);
        return state ? readRange(state, 0, state.size) : this._data;
    }
    get size() {
        assertBlob(this);
        return backing.get(this)?.size ?? this._data.length;
    }

    get type() {
        assertBlob(this);
        return this._type;
    }

    slice(start, end, contentType) {
        assertBlob(this);
        const size = this.size;
        const first = relativeIndex(start === undefined ? 0 : start, size);
        const last = end === undefined ? size : relativeIndex(end, size);
        const state = backing.get(this);
        if (state) {
            const slice = new Blob([], { type: contentType });
            const parts = [];
            let pos = 0;
            for (const part of state.parts) {
                const from = Math.max(0, first - pos),
                    to = Math.min(part.size, last - pos);
                if (to > from || (!part.size && part.read && pos >= first && pos <= last))
                    parts.push({ ...part, offset: part.offset + from, size: to - from });
                pos += part.size;
            }
            backing.set(slice, { parts, size: Math.max(last - first, 0) });
            return slice;
        }
        const bytes = last > first ? this._data.subarray(first, last) : new Uint8Array(0);
        return new Blob([bytes], { type: contentType === undefined ? "" : contentType });
    }

    async arrayBuffer() {
        assertBlob(this);
        return (backing.has(this) ? this._bytes : this._data.slice()).buffer;
    }

    async bytes() {
        assertBlob(this);
        return backing.has(this) ? this._bytes : this._data.slice();
    }

    async text() {
        assertBlob(this);
        return codec.decodeBytes(this._bytes, "utf8");
    }

    stream() {
        assertBlob(this);
        const ReadableStreamCtor = webStreams.ReadableStream;
        const state = backing.get(this);
        if (state) {
            let pos = 0;
            return new ReadableStreamCtor(
                {
                    pull(controller) {
                        const bytes = readRange(state, pos, Math.min(65536, state.size - pos));
                        pos += bytes.length;
                        if (bytes.length) controller.enqueue(bytes);
                        if (pos === state.size) controller.close();
                    },
                },
                { highWaterMark: 0 }
            );
        }
        const bytes = this._data.slice();
        return new ReadableStreamCtor({
            start(controller) {
                controller.enqueue(bytes);
                controller.close();
            },
        });
    }

    textStream() {
        assertBlob(this);
        const ReadableStreamCtor = webStreams.ReadableStream;
        const text = codec.decodeBytes(this._bytes, "utf8");
        return new ReadableStreamCtor({
            start(controller) {
                controller.enqueue(text);
                controller.close();
            },
        });
    }
}

Object.defineProperties(Blob.prototype, {
    size: { enumerable: true, configurable: true },
    type: { enumerable: true, configurable: true },
});
Object.defineProperty(Blob.prototype, Symbol.toStringTag, {
    value: "Blob",
    configurable: true,
});

class File extends Blob {
    #name;
    #lastModified;
    constructor(fileBits, fileName, options = undefined) {
        if (arguments.length < 2) {
            throw blobError(
                'The "fileBits" and "fileName" arguments must be specified',
                "ERR_MISSING_ARGS"
            );
        }
        const settings = options === undefined || options === null ? {} : options;
        super(fileBits, settings);
        this.#name = `${fileName}`.toWellFormed();
        const modified = settings.lastModified;
        this.#lastModified = modified === undefined ? Date.now() : +modified || 0;
    }
    get name() {
        return this.#name;
    }
    get lastModified() {
        return this.#lastModified;
    }
    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        return (
            "File " +
            inspect(
                {
                    size: this.size,
                    type: this.type,
                    name: this.name,
                    lastModified: this.lastModified,
                },
                options
            )
        );
    }
}

Object.defineProperties(File.prototype, {
    name: { enumerable: true, configurable: true },
    lastModified: { enumerable: true, configurable: true },
});
Object.defineProperty(File.prototype, Symbol.toStringTag, {
    value: "File",
    configurable: true,
});

// FormData (nanojs:web-form-data) and other Web globals share this class.

const objectURLs = new Map();
let objectURLCounter = 0;

function objectURLID() {
    const crypto = globalThis.crypto;
    if (crypto && typeof crypto.randomUUID === "function") {
        try {
            return crypto.randomUUID();
        } catch (_) {
            // Fall through to the counter-based identifier.
        }
    }
    objectURLCounter += 1;
    return "00000000-0000-4000-8000-" + String(objectURLCounter).padStart(12, "0");
}

function createObjectURL(blob) {
    if (!(blob instanceof Blob)) {
        throw blobError(
            'The "obj" argument must be an instance of Blob. Received ' +
                (blob === undefined
                    ? "undefined"
                    : blob === null
                      ? "null"
                      : "an instance of " +
                        (blob.constructor && blob.constructor.name
                            ? blob.constructor.name
                            : "Object")),
            "ERR_INVALID_ARG_TYPE"
        );
    }
    const id = "blob:nodedata:" + objectURLID();
    objectURLs.set(id, blob);
    return id;
}

function revokeObjectURL(id) {
    if (arguments.length === 0) {
        throw blobError('The "url" argument must be specified', "ERR_MISSING_ARGS");
    }
    objectURLs.delete(String(id));
}

function resolveObjectURL(id) {
    if (typeof id !== "string") return undefined;
    return objectURLs.get(id);
}

export { Blob, File, createObjectURL, revokeObjectURL, resolveObjectURL };
