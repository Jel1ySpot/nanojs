(function bootstrapNodeStreamWeb() {
"use strict";

const { TextEncoder } = globalThis.__njs_web_platform;

// node:stream/web shares the exact classes installed by the Web Streams
// bootstrap. In node-only builds those classes deliberately do not become
// Web globals; this module is the only public surface.

const streams = globalThis.__njs_web_streams;
if (!streams) {
    throw new Error("nanojs:node:stream/web requires the Web Streams bootstrap");
}

const getBuiltin = typeof globalThis.__njs_get_builtin === "function"
    ? globalThis.__njs_get_builtin
    : null;
const codec = globalThis.__njs_codec || null;
const TransformStream = streams.TransformStream;

function unavailable(name, detail) {
    const error = new Error("node:stream/web " + name + " is unavailable: " + detail);
    error.code = "ERR_NANOJS_UNAVAILABLE";
    return error;
}

function encodingName(label) {
    if (label === undefined) label = "utf-8";
    const text = String(label);
    let normalized;
    try {
        normalized = codec ? codec.normalizeEncoding(text) : text.toLowerCase();
    } catch (_) {
        normalized = null;
    }
    switch (normalized) {
        case "utf8":
            return { name: "utf-8", internal: "utf8" };
        case "utf16le":
            return { name: "utf-16le", internal: "utf16le" };
        case "latin1":
            return { name: "windows-1252", internal: "latin1" };
        case "ascii":
            return { name: "windows-1252", internal: "ascii" };
        case "base64":
        case "base64url":
        case "hex":
            return { name: normalized, internal: normalized };
        default:
            throw new RangeError(
                "The encoding label provided ('" + text + "') is invalid.",
            );
    }
}

// ---------------------------------------------------------------------------
// TextEncoderStream / TextDecoderStream
// ---------------------------------------------------------------------------

class TextEncoderStream {
    constructor() {
        if (!TransformStream) throw unavailable("TextEncoderStream", "missing TransformStream");
        this._encoder = new TextEncoder();
        this._pending = "";
        this._transform = new TransformStream({
            transform: (chunk, controller) => this._transformChunk(chunk, controller),
            flush: (controller) => this._flush(controller),
        });
    }

    get encoding() {
        return "utf-8";
    }

    get readable() {
        return this._transform.readable;
    }

    get writable() {
        return this._transform.writable;
    }

    _transformChunk(chunk, controller) {
        let text = this._pending + String(chunk);
        this._pending = "";
        if (text.length > 0) {
            const last = text.charCodeAt(text.length - 1);
            // Hold an unmatched high surrogate until the next chunk arrives.
            if (last >= 0xd800 && last <= 0xdbff) {
                this._pending = text.slice(-1);
                text = text.slice(0, -1);
            }
        }
        if (text.length > 0) controller.enqueue(this._encoder.encode(text));
    }

    _flush(controller) {
        if (this._pending.length > 0) {
            controller.enqueue(this._encoder.encode(this._pending));
            this._pending = "";
        }
    }
}

class TextDecoderStream {
    constructor(encoding = "utf-8", options = {}) {
        if (!TransformStream) throw unavailable("TextDecoderStream", "missing TransformStream");
        const canonical = encodingName(encoding);
        this._encoding = canonical.name;
        this._internalEncoding = canonical.internal;
        this._fatal = Boolean(options && options.fatal);
        this._ignoreBOM = Boolean(options && options.ignoreBOM);
        this._decoder = null;
        this._transform = new TransformStream({
            start: () => this._start(),
            transform: (chunk, controller) => {
                const bytes = chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk;
                const text = this._decoder.write(bytes);
                if (text.length > 0) controller.enqueue(text);
            },
            flush: (controller) => {
                const text = this._decoder.end();
                if (text.length > 0) controller.enqueue(text);
            },
        });
    }

    get encoding() {
        return this._encoding;
    }

    get fatal() {
        return this._fatal;
    }

    get ignoreBOM() {
        return this._ignoreBOM;
    }

    get readable() {
        return this._transform.readable;
    }

    get writable() {
        return this._transform.writable;
    }

    _start() {
        if (this._decoder) return;
        if (!getBuiltin) {
            throw unavailable("TextDecoderStream", "missing node:string_decoder");
        }
        const module = getBuiltin("node:string_decoder");
        if (!module || typeof module.StringDecoder !== "function") {
            throw unavailable("TextDecoderStream", "missing node:string_decoder");
        }
        this._decoder = new module.StringDecoder(this._internalEncoding);
    }
}

// ---------------------------------------------------------------------------
// CompressionStream / DecompressionStream
// ---------------------------------------------------------------------------

const COMPRESSION_FORMATS = ["deflate", "deflate-raw", "gzip", "brotli"];

function createCompressionPair(format, decompress, label) {
    if (typeof format !== "string") {
        throw new TypeError(
            "Failed to construct '" + label + "': The provided value is not of type 'CompressionFormat'",
        );
    }
    if (COMPRESSION_FORMATS.indexOf(format) === -1) {
        throw new TypeError(
            "Failed to construct '" + label + "': Unsupported compression format: '" + format + "'",
        );
    }
    if (!getBuiltin) {
        throw unavailable(label, "missing node:zlib");
    }
    const zlib = getBuiltin("node:zlib");
    const streamModule = getBuiltin("node:stream");
    if (!zlib || !streamModule ||
        typeof streamModule.Readable.toWeb !== "function" ||
        typeof streamModule.Writable.toWeb !== "function") {
        throw unavailable(label, "missing node:zlib or stream bridges");
    }

    let transform;
    if (format === "gzip") {
        transform = decompress ? zlib.createGunzip() : zlib.createGzip();
    } else if (format === "deflate-raw") {
        transform = decompress ? zlib.createInflateRaw() : zlib.createDeflateRaw();
    } else if (format === "brotli") {
        transform = decompress ? zlib.createBrotliDecompress() : zlib.createBrotliCompress();
        if (typeof transform !== "function" && (!transform || typeof transform.write !== "function")) {
            throw unavailable(label, "brotli is not available in this build");
        }
    } else {
        transform = decompress ? zlib.createInflate() : zlib.createDeflate();
    }
    if (!transform || typeof transform.write !== "function") {
        throw unavailable(label, "zlib did not provide the requested transform");
    }
    return {
        readable: streamModule.Readable.toWeb(transform),
        writable: streamModule.Writable.toWeb(transform),
    };
}

function compressionClass(label, decompress) {
    return class {
        constructor(format) {
            const pair = createCompressionPair(format, decompress, label);
            this._readable = pair.readable;
            this._writable = pair.writable;
        }

        get readable() {
            return this._readable;
        }

        get writable() {
            return this._writable;
        }
    };
}

const CompressionStream = compressionClass("CompressionStream", false);
const DecompressionStream = compressionClass("DecompressionStream", true);
Object.defineProperty(CompressionStream, "name", {
    value: "CompressionStream",
    configurable: true,
});
Object.defineProperty(DecompressionStream, "name", {
    value: "DecompressionStream",
    configurable: true,
});
Object.defineProperty(CompressionStream.prototype, Symbol.toStringTag, {
    value: "CompressionStream",
    configurable: true,
});
Object.defineProperty(DecompressionStream.prototype, Symbol.toStringTag, {
    value: "DecompressionStream",
    configurable: true,
});

// ---------------------------------------------------------------------------
// ReadableStreamTee
// ---------------------------------------------------------------------------

function ReadableStreamTee(stream, cloneForBranch2) {
    if (!stream || typeof stream.tee !== "function") {
        const error = new TypeError("The \"stream\" argument must be an instance of ReadableStream");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (cloneForBranch2 !== undefined && typeof cloneForBranch2 !== "boolean") {
        const error = new TypeError("The \"cloneForBranch2\" argument must be of type boolean");
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    // The vendored polyfill's tee() already performs the standard structural
    // clone for byte streams; the explicit flag only matters for the internal
    // Node implementation.
    return stream.tee();
}

const NAMES = [
    "ByteLengthQueuingStrategy",
    "CountQueuingStrategy",
    "ReadableByteStreamController",
    "ReadableStream",
    "ReadableStreamBYOBReader",
    "ReadableStreamBYOBRequest",
    "ReadableStreamDefaultController",
    "ReadableStreamDefaultReader",
    "TransformStream",
    "TransformStreamDefaultController",
    "WritableStream",
    "WritableStreamDefaultController",
    "WritableStreamDefaultWriter",
];

const module = {};
for (const name of NAMES) {
    module[name] = streams[name];
}
module.TextEncoderStream = TextEncoderStream;
module.TextDecoderStream = TextDecoderStream;
module.CompressionStream = CompressionStream;
module.DecompressionStream = DecompressionStream;
module.ReadableStreamTee = ReadableStreamTee;
Object.freeze(module);

if (typeof globalThis.__njs_register_builtin === "function") {
    globalThis.__njs_register_builtin("node:stream/web", module);
}
})();
