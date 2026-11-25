(function bootstrapBlob() {
"use strict";

// Blob is implemented once and shared by node:buffer and the WinterTC global.
// It stores an immutable copy of its bytes; every accessor returns a fresh
// view so callers cannot mutate the blob. File is a Blob subclass exported by
// node:buffer. Blob object URLs are backed by a process-local registry.

const codec = globalThis.__njs_codec;
if (!codec) {
    throw new Error("nanojs:Blob requires the codec bootstrap");
}

function attachToBufferModule() {
    if (typeof globalThis.__njs_get_builtin !== "function") return;
    try {
        const buffer = globalThis.__njs_get_builtin("node:buffer");
        if (buffer && typeof buffer === "object") buffer.Blob = Blob;
    } catch (_) {
        // A winter-tc-only build has no node:buffer registry.
    }
}

const existing = globalThis.__njs_blob_class;
if (existing) {
    attachToBufferModule();
    return;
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
        throw blobError(
            "Value of \"this\" must be of type Blob",
            "ERR_INVALID_THIS",
            TypeError,
        );
    }
}

function copyView(view) {
    const copy = new Uint8Array(view.byteLength);
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return copy;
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
    if (typeof part === "string") return codec.encodeString(part, "utf8");
    if (part instanceof ArrayBuffer) return new Uint8Array(part.slice(0));
    if (typeof SharedArrayBuffer === "function" && part instanceof SharedArrayBuffer) {
        const copy = new Uint8Array(part.byteLength);
        copy.set(new Uint8Array(part));
        return copy;
    }
    if (ArrayBuffer.isView(part)) return copyView(part);
    throw blobError(
        "The \"sources\" argument must be an instance of ArrayBuffer or ArrayBufferView",
        "ERR_INVALID_ARG_TYPE",
    );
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

function concatParts(parts) {
    let size = 0;
    const chunks = [];
    for (const part of parts) {
        const bytes = bytesFromPart(part);
        chunks.push(new Uint8Array(bytes));
        size += bytes.length;
    }
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
    }
    return output;
}

function relativeIndex(value, size) {
    let index = Number(value);
    if (Number.isNaN(index)) index = 0;
    index = Math.trunc(index);
    if (index < 0) index = Math.max(size + index, 0);
    else index = Math.min(index, size);
    return index;
}

function webStreams() {
    const streams = globalThis.__njs_web_streams;
    if (streams) return streams;
    if (typeof globalThis.__njs_get_builtin === "function") {
        try {
            return globalThis.__njs_get_builtin("node:stream/web");
        } catch (_) {
            // Fall through to the explicit failure below.
        }
    }
    throw blobError(
        "Blob streams require the Web Streams bootstrap",
        "ERR_NANOJS_UNAVAILABLE",
        Error,
    );
}

class Blob {
    constructor(sources, options) {
        if (!(this instanceof Blob)) {
            throw blobError(
                "Class constructor Blob cannot be invoked without 'new'",
                "ERR_CONSTRUCT_CALL_REQUIRED",
            );
        }
        const parts = sourcesFrom(sources);
        this._bytes = concatParts(parts);
        this._type = normalizeType(options === undefined || options === null
            ? undefined
            : options.type);
    }

    get size() {
        assertBlob(this);
        return this._bytes.length;
    }

    get type() {
        assertBlob(this);
        return this._type;
    }

    slice(start, end, contentType) {
        assertBlob(this);
        const size = this._bytes.length;
        const first = relativeIndex(start === undefined ? 0 : start, size);
        const last = end === undefined ? size : relativeIndex(end, size);
        const bytes = last > first ? this._bytes.slice(first, last) : new Uint8Array(0);
        return new Blob([bytes], { type: contentType === undefined ? "" : contentType });
    }

    arrayBuffer() {
        assertBlob(this);
        return Promise.resolve(this._bytes.slice().buffer);
    }

    bytes() {
        assertBlob(this);
        return Promise.resolve(this._bytes.slice());
    }

    text() {
        assertBlob(this);
        return Promise.resolve(codec.decodeBytes(this._bytes, "utf8"));
    }

    stream() {
        assertBlob(this);
        const ReadableStreamCtor = webStreams().ReadableStream;
        const bytes = this._bytes.slice();
        return new ReadableStreamCtor({
            start(controller) {
                controller.enqueue(bytes);
                controller.close();
            },
        });
    }

    textStream() {
        assertBlob(this);
        const ReadableStreamCtor = webStreams().ReadableStream;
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
    constructor(fileBits, fileName, options = undefined) {
        if (arguments.length < 2) {
            throw blobError(
                "The \"fileBits\" and \"fileName\" arguments must be specified",
                "ERR_MISSING_ARGS",
            );
        }
        const settings = options === undefined || options === null ? {} : options;
        super(fileBits, settings);
        this._name = String(fileName);
        this._lastModified = settings.lastModified === undefined
            ? Date.now()
            : Number(settings.lastModified);
    }

    get name() {
        return this._name;
    }

    get lastModified() {
        return this._lastModified;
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
globalThis.__njs_file_class = File;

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
    return "00000000-0000-4000-8000-" +
        String(objectURLCounter).padStart(12, "0");
}

function createObjectURL(blob) {
    if (!(blob instanceof Blob)) {
        throw blobError(
            "The \"obj\" argument must be an instance of Blob. Received " +
                (blob === undefined
                    ? "undefined"
                    : blob === null
                        ? "null"
                        : "an instance of " +
                            (blob.constructor && blob.constructor.name
                                ? blob.constructor.name
                                : "Object")),
            "ERR_INVALID_ARG_TYPE",
        );
    }
    const id = "blob:nodedata:" + objectURLID();
    objectURLs.set(id, blob);
    return id;
}

function revokeObjectURL(id) {
    if (arguments.length === 0) {
        throw blobError(
            "The \"url\" argument must be specified",
            "ERR_MISSING_ARGS",
        );
    }
    objectURLs.delete(String(id));
}

function resolveObjectURL(id) {
    if (typeof id !== "string") return undefined;
    return objectURLs.get(id);
}

const urlClasses = globalThis.__njs_url;
if (urlClasses && typeof urlClasses.URL === "function") {
    const URLClass = urlClasses.URL;
    if (typeof URLClass.createObjectURL !== "function") {
        Object.defineProperty(URLClass, "createObjectURL", {
            value: createObjectURL,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    if (typeof URLClass.revokeObjectURL !== "function") {
        Object.defineProperty(URLClass, "revokeObjectURL", {
            value: revokeObjectURL,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
}

globalThis.__njs_blob_class = Blob;
attachToBufferModule();
if (typeof globalThis.__njs_get_builtin === "function") {
    try {
        const buffer = globalThis.__njs_get_builtin("node:buffer");
        if (buffer && typeof buffer === "object") {
            buffer.File = File;
            buffer.resolveObjectURL = resolveObjectURL;
        }
    } catch (_) {
        // A winter-tc-only build has no node:buffer registry.
    }
}

const exposeGlobal = globalThis.__njs_expose_web_globals === true ||
    (globalThis.__njs_expose_web_globals === undefined &&
        typeof globalThis.__njs_register_builtin !== "function");
if (exposeGlobal) {
    Object.defineProperty(globalThis, "Blob", {
        value: Blob,
        writable: true,
        configurable: true,
    });
    Object.defineProperty(globalThis, "File", {
        value: File,
        writable: true,
        configurable: true,
    });
}
})();
