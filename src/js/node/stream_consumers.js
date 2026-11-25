(function bootstrapNodeStreamConsumers() {
"use strict";

// node:stream/consumers over Node Readables, Web ReadableStreams, and async
// iterables. Chunks are accumulated as bytes; strings are UTF-8. Iterators and
// Web readers are always released, including when normalization or JSON parse
// fails.

const codec = globalThis.__njs_codec;
const getBuiltin = typeof globalThis.__njs_get_builtin === "function"
    ? globalThis.__njs_get_builtin
    : null;
if (!codec || !getBuiltin) {
    throw new Error("nanojs:node:stream/consumers requires the node bootstrap");
}

function consumerError(code, message, Type) {
    const Constructor = Type || TypeError;
    const error = new Constructor(message);
    error.code = code;
    return error;
}

function invalidChunk(value) {
    let kind;
    try {
        kind = value === null ? "null" : Array.isArray(value) ? "Array" : typeof value;
    } catch (_) {
        kind = "value";
    }
    return consumerError(
        "ERR_INVALID_ARG_TYPE",
        "The \"input\" argument must be an instance of ArrayBuffer or ArrayBufferView. Received " +
            (kind === "object" || kind === "function" ? "an instance of Object" : kind),
    );
}

function chunkBytes(value, lenient) {
    if (typeof value === "string") return codec.encodeString(value, "utf8");
    if (typeof ArrayBuffer !== "undefined") {
        if (value instanceof ArrayBuffer) return new Uint8Array(value);
        if (ArrayBuffer.isView(value)) {
            return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        }
    }
    if (lenient) return codec.encodeString(String(value), "utf8");
    throw invalidChunk(value);
}

function bufferConstructor() {
    const buffer = getBuiltin("node:buffer");
    if (!buffer || typeof buffer.Buffer !== "function") {
        throw consumerError(
            "ERR_NANOJS_UNAVAILABLE",
            "node:buffer is required by node:stream/consumers",
            Error,
        );
    }
    return buffer.Buffer;
}

async function collect(input, lenient) {
    const chunks = [];
    let total = 0;

    function accept(chunk) {
        const bytes = chunkBytes(chunk, lenient);
        chunks.push(bytes);
        total += bytes.length;
    }

    if (input && typeof input.getReader === "function") {
        const reader = input.getReader();
        try {
            for (;;) {
                const result = await reader.read();
                if (result.done) break;
                accept(result.value);
            }
        } catch (error) {
            try {
                await reader.cancel(error);
            } catch (_) {
                // Cancellation is best-effort; the read failure is the result.
            }
            throw error;
        } finally {
            reader.releaseLock();
        }
        return { chunks, total };
    }

    if (input && typeof input[Symbol.asyncIterator] === "function") {
        const iterator = input[Symbol.asyncIterator]();
        let completed = false;
        try {
            for (;;) {
                const result = await iterator.next();
                if (result.done) {
                    completed = true;
                    break;
                }
                accept(result.value);
            }
        } finally {
            if (!completed && typeof iterator.return === "function") {
                try {
                    await iterator.return();
                } catch (_) {
                    // Cleanup must not mask the original rejection.
                }
            }
        }
        return { chunks, total };
    }

    throw consumerError(
        "ERR_INVALID_ARG_TYPE",
        "The \"stream\" argument must be a Readable stream, a Web ReadableStream, or an async iterable",
    );
}

function combine(collected) {
    const Buffer = bufferConstructor();
    const output = Buffer.allocUnsafe(collected.total);
    let offset = 0;
    for (const chunk of collected.chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
    }
    return output;
}

const consumers = {
    async arrayBuffer(stream) {
        const buffer = combine(await collect(stream, true));
        const exact = new Uint8Array(buffer.byteLength);
        exact.set(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
        return exact.buffer;
    },

    async blob(stream) {
        const buffer = combine(await collect(stream, true));
        const bufferModule = getBuiltin("node:buffer");
        if (!bufferModule || typeof bufferModule.Blob !== "function") {
            throw consumerError(
                "ERR_NANOJS_UNAVAILABLE",
                "node:buffer.Blob is not available",
                Error,
            );
        }
        return new bufferModule.Blob([buffer]);
    },

    async buffer(stream) {
        return combine(await collect(stream, true));
    },

    async bytes(stream) {
        const collected = await collect(stream, true);
        const output = new Uint8Array(collected.total);
        let offset = 0;
        for (const chunk of collected.chunks) {
            output.set(chunk, offset);
            offset += chunk.length;
        }
        return output;
    },

    async json(stream) {
        const buffer = combine(await collect(stream));
        return JSON.parse(codec.decodeBytes(buffer, "utf8"));
    },

    async text(stream) {
        const buffer = combine(await collect(stream));
        return codec.decodeBytes(buffer, "utf8");
    },
};

if (typeof globalThis.__njs_register_builtin === "function") {
    globalThis.__njs_register_builtin("node:stream/consumers", consumers);
}
})();
