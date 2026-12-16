import native from "njs:native/zlib";
import { Buffer } from "../buffer.js";
import { codedError, invalidArgType } from "../errors.js";
import { codes } from "../stream/errors.js";
import { resolveOptions } from "../zlib/options.js";
import { TransformStream } from "../../streams/transformstream.js";
const formats = new Map([
    ["deflate", "deflate"],
    ["deflate-raw", "raw"],
    ["gzip", "gzip"],
    ["brotli", "brotli"],
]);
const empty = new Uint8Array();
function inputBytes(chunk) {
    if (chunk === null) throw new codes.ERR_STREAM_NULL_VALUES();
    if (typeof chunk === "string") return Buffer.from(chunk);
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    if (ArrayBuffer.isView(chunk) && chunk.buffer instanceof ArrayBuffer)
        return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    throw invalidArgType("chunk", ["ArrayBuffer", "Buffer", "TypedArray", "DataView"], chunk);
}
function createTransform(label, format, operation) {
    const name = String(format);
    const codec = formats.get(name);
    if (!codec)
        throw codedError(
            "ERR_INVALID_ARG_VALUE",
            "Failed to construct '" +
                label +
                "': 1st argument '" +
                name +
                "' is not a valid enum value of type CompressionFormat.",
            TypeError
        );
    const config = resolveOptions(codec, operation, {});
    const { flush, finishFlush } = config;
    const handle = native.streamCreate(codec, operation, config);
    function process(controller, input) {
        try {
            do {
                const output =
                    input === undefined ? handle.finish(finishFlush) : handle.process(input, flush);
                if (handle.hasTrailingData())
                    throw new TypeError("Trailing data after compressed stream");
                for (const view of output) controller.enqueue(view);
                input = empty;
            } while (handle.hasPendingOutput());
        } catch (error) {
            handle.close();
            if (error instanceof TypeError) throw error;
            throw new TypeError(error.message, { cause: error });
        }
    }
    return new TransformStream(
        {
            transform(chunk, controller) {
                process(controller, inputBytes(chunk));
            },
            flush(controller) {
                try {
                    process(controller);
                } finally {
                    handle.close();
                }
            },
            cancel() {
                handle.close();
            },
        },
        undefined,
        { highWaterMark: 65536, size: (chunk) => chunk.byteLength }
    );
}
function compressionClass(name, operation) {
    const Type = class {
        #pair;
        constructor(format) {
            this.#pair = createTransform(name, format, operation);
        }
        get readable() {
            if (!(#pair in this))
                throw new TypeError(
                    "Cannot read private member #pair from an object whose class did not declare it"
                );
            return this.#pair.readable;
        }
        get writable() {
            if (!(#pair in this))
                throw new TypeError(
                    "Cannot read private member #pair from an object whose class did not declare it"
                );
            return this.#pair.writable;
        }
    };
    Object.defineProperty(Type, "name", { value: name, configurable: true });
    Object.defineProperty(Type.prototype, Symbol.toStringTag, { value: name, configurable: true });
    return Type;
}
export const CompressionStream = compressionClass("CompressionStream", "compress");
export const DecompressionStream = compressionClass("DecompressionStream", "decompress");
