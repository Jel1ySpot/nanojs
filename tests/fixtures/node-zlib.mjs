// node:zlib fixture. Runs with nanojs and, as a comparison oracle, with Node's
// native implementation. Node-produced compressed bytes below are checked
// together with roundtrips, so one fixture covers both directions.
import zlib, {
    constants,
    codes,
    crc32,
    BrotliCompress,
    BrotliDecompress,
    Deflate,
    DeflateRaw,
    Gunzip,
    Gzip,
    Inflate,
    InflateRaw,
    Unzip,
    ZstdCompress,
    ZstdDecompress,
    deflateSync,
    deflateRawSync,
    gzipSync,
    inflateSync,
    inflateRawSync,
    gunzipSync,
    unzipSync,
    deflate,
    deflateRaw,
    gzip,
    inflate,
    inflateRaw,
    gunzip,
    unzip,
    brotliCompressSync,
    brotliDecompressSync,
    brotliCompress,
    brotliDecompress,
    zstdCompressSync,
    zstdDecompressSync,
    zstdCompress,
    zstdDecompress,
    createDeflate,
    createDeflateRaw,
    createGzip,
    createInflate,
    createInflateRaw,
    createGunzip,
    createUnzip,
    createBrotliCompress,
    createBrotliDecompress,
    createZstdCompress,
    createZstdDecompress,
} from "node:zlib";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createRequire } from "node:module";

function fail(message) {
    throw new Error("node:zlib: " + message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + String(expected) + ", got " + String(actual));
    }
}

function assertBytes(actual, expected, message) {
    assert(Buffer.isBuffer(actual), message + ": expected a Buffer");
    assertEqual(actual.toString("hex"), expected.toString("hex"), message);
}

function assertThrows(fn, ErrorType, code, messagePart, label) {
    let caught = null;
    try {
        fn();
    } catch (error) {
        caught = error;
    }
    if (caught === null) fail(label + ": expected an exception");
    if (ErrorType && !(caught instanceof ErrorType)) {
        fail(label + ": expected " + ErrorType.name + ", got " + String(caught));
    }
    if (code !== null && code !== undefined && caught.code !== code) {
        fail(label + ": expected code " + code + ", got " + String(caught.code));
    }
    if (messagePart && String(caught.message).indexOf(messagePart) === -1) {
        fail(label + ": expected message containing '" + messagePart + "', got '" + caught.message + "'");
    }
    return caught;
}

function callAsync(fn, ...args) {
    return new Promise((resolve, reject) => {
        fn(...args, (error, value) => {
            if (error) reject(error);
            else resolve(value);
        });
    });
}

function rejectAsync(promise, ErrorType, code, label) {
    return promise.then(
        (value) => fail(label + ": expected a rejection, got " + String(value)),
        (error) => {
            if (ErrorType && !(error instanceof ErrorType)) {
                fail(label + ": expected " + ErrorType.name + ", got " + String(error));
            }
            if (code && error.code !== code) {
                fail(label + ": expected code " + code + ", got " + String(error.code));
            }
            return error;
        },
    );
}

const text = Buffer.from("hello world");

// Node-produced streams for "hello world".
const gzipHex = "1f8b0800000000000003cb48cdc9c95728cf2fca49010085114a0d0b000000";
const deflateHex = "789ccb48cdc9c95728cf2fca4901001a0b045d";
const rawHex = "cb48cdc9c95728cf2fca490100";
const brotliHex = "0b058068656c6c6f20776f726c6403";
const zstdHex = "28b52ffd200b59000068656c6c6f20776f726c64";

assertEqual(gunzipSync(Buffer.from(gzipHex, "hex")).toString(), text.toString(), "gunzip Node vector");
assertEqual(inflateSync(Buffer.from(deflateHex, "hex")).toString(), text.toString(), "inflate Node vector");
assertEqual(inflateRawSync(Buffer.from(rawHex, "hex")).toString(), text.toString(), "inflateRaw Node vector");
assertEqual(
    brotliDecompressSync(Buffer.from(brotliHex, "hex")).toString(),
    text.toString(),
    "brotliDecompress Node vector",
);
assertEqual(
    zstdDecompressSync(Buffer.from(zstdHex, "hex")).toString(),
    text.toString(),
    "zstdDecompress Node vector",
);
assertEqual(unzipSync(Buffer.from(gzipHex, "hex")).toString(), text.toString(), "unzip gzip vector");
assertEqual(unzipSync(Buffer.from(deflateHex, "hex")).toString(), text.toString(), "unzip deflate vector");

// Binary roundtrips, including a non-zero view offset.
const binary = Buffer.alloc(1024);
for (let index = 0; index < binary.length; index += 1) binary[index] = (index * 37) & 0xff;
const padded = Buffer.concat([Buffer.from([1, 2, 3]), binary, Buffer.from([4, 5])]);
const view = padded.subarray(3, 3 + binary.length);

assertBytes(gunzipSync(gzipSync(view)), binary, "gzip roundtrip with offset view");
assertBytes(inflateSync(deflateSync(view)), binary, "deflate roundtrip with offset view");
assertBytes(inflateRawSync(deflateRawSync(view)), binary, "deflateRaw roundtrip with offset view");
assertBytes(brotliDecompressSync(brotliCompressSync(view)), binary, "brotli roundtrip with offset view");
assertBytes(zstdDecompressSync(zstdCompressSync(view)), binary, "zstd roundtrip with offset view");
assertBytes(gunzipSync(gzipSync(Buffer.alloc(0))), Buffer.alloc(0), "empty gzip roundtrip");

// Levels are honored and remain mutually decodable.
const repetitive = Buffer.from("nanojs-zlib-".repeat(512));
const stored = gzipSync(repetitive, { level: 0 });
const dense = gzipSync(repetitive, { level: 9 });
assert(dense.length < stored.length, "level 9 must compress better than level 0");
assertBytes(gunzipSync(stored), repetitive, "level 0 roundtrip");
assertBytes(gunzipSync(dense), repetitive, "level 9 roundtrip");

const zstdStored = zstdCompressSync(repetitive, { level: 1 });
const zstdDense = zstdCompressSync(repetitive, { level: 19 });
assert(zstdStored.length > 0 && zstdDense.length > 0, "zstd levels produced output");
assertBytes(zstdDecompressSync(zstdStored), repetitive, "zstd level 1 roundtrip");
assertBytes(zstdDecompressSync(zstdDense), repetitive, "zstd level 19 roundtrip");

// Zstd parameters, content size, and error reporting.
const checksummed = zstdCompressSync(text, {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
});
assertEqual(zstdDecompressSync(checksummed).toString(), text.toString(), "zstd checksum roundtrip");
assertThrows(
    () => zstdCompressSync(text, { pledgedSrcSize: text.length + 1 }),
    Error,
    "ZSTD_error_srcSize_wrong",
    "Src size is incorrect",
    "zstd pledged size mismatch",
);
const zstdCorrupt = assertThrows(
    () => zstdDecompressSync(Buffer.from("deadbeef", "hex")),
    Error,
    "ZSTD_error_prefix_unknown",
    "Unknown frame descriptor",
    "zstd corrupt frame",
);
assertEqual(zstdCorrupt.errno, constants.ZSTD_error_prefix_unknown, "zstd errors set errno");
assertThrows(
    () => zstdDecompressSync(zstdCompressSync(text), { maxOutputLength: 5 }),
    RangeError,
    "ERR_BUFFER_TOO_LARGE",
    "Cannot create a Buffer larger than 5 bytes",
    "zstd maxOutputLength",
);

// String input is UTF-8 by default.
assertEqual(gunzipSync(gzipSync("héllo")).toString(), "héllo", "string input roundtrip");

// Corrupt and truncated streams.
const corrupt = assertThrows(
    () => inflateSync(Buffer.from("deadbeef", "hex")),
    Error,
    "Z_DATA_ERROR",
    null,
    "corrupt deflate",
);
assertEqual(corrupt.errno, -3, "corrupt deflate errno");
const truncated = assertThrows(
    () => gunzipSync(Buffer.from("1f8b08000000000000", "hex")),
    Error,
    "Z_BUF_ERROR",
    null,
    "truncated gzip",
);
assertEqual(truncated.errno, -5, "truncated gzip errno");
assertThrows(
    () => brotliDecompressSync(Buffer.from("zzz")),
    Error,
    "ERR__ERROR_FORMAT_RESERVED",
    null,
    "corrupt brotli",
);

// maxOutputLength is enforced for sync and callback paths.
const compressedBinary = deflateSync(binary);
assertThrows(
    () => inflateSync(compressedBinary, { maxOutputLength: 10 }),
    RangeError,
    "ERR_BUFFER_TOO_LARGE",
    "Cannot create a Buffer larger than 10 bytes",
    "maxOutputLength sync",
);
const limitError = await rejectAsync(
    callAsync(inflate, compressedBinary, { maxOutputLength: 10 }),
    RangeError,
    "ERR_BUFFER_TOO_LARGE",
    "maxOutputLength async",
);
assert(limitError instanceof RangeError, "maxOutputLength async RangeError");

// Callback API is asynchronous and error-first.
let synchronousCallback = true;
const asyncGzip = await new Promise((resolve, reject) => {
    const returned = gzip(binary, (error, value) => {
        if (error) reject(error);
        else if (synchronousCallback) reject(new Error("gzip callback ran synchronously"));
        else resolve(value);
    });
    assertEqual(returned, undefined, "gzip callback return value");
    synchronousCallback = false;
});
assertBytes(gunzipSync(asyncGzip), binary, "async gzip output");

const asyncGunzip = await callAsync(gunzip, asyncGzip);
assertBytes(asyncGunzip, binary, "async gunzip output");
assertBytes(inflateRawSync(await callAsync(deflateRaw, binary)), binary, "async deflateRaw output");
assertBytes(inflateSync(await callAsync(deflate, binary)), binary, "async deflate output");
assertBytes(await callAsync(gunzip, gzipSync(binary)), binary, "async gunzip");
assertBytes(
    await callAsync(brotliDecompress, await callAsync(brotliCompress, binary)),
    binary,
    "async brotli",
);
assertBytes(
    await callAsync(zstdDecompress, await callAsync(zstdCompress, binary)),
    binary,
    "async zstd",
);

await rejectAsync(callAsync(gunzip, Buffer.from("junk")), Error, "Z_DATA_ERROR", "async corrupt gzip");

// Constants and codes.
assertEqual(constants, zlib.constants, "constants identity");
assertEqual(constants.Z_BEST_COMPRESSION, 9, "Z_BEST_COMPRESSION");
assertEqual(constants.Z_DEFAULT_COMPRESSION, -1, "Z_DEFAULT_COMPRESSION");
assertEqual(constants.BROTLI_PARAM_QUALITY, 1, "BROTLI_PARAM_QUALITY");
assertEqual(constants.ZLIB_VERNUM, 4896, "ZLIB_VERNUM");
assertEqual(constants.DEFLATE, 1, "DEFLATE");
assertEqual(constants.BROTLI_DECODE, 8, "BROTLI_DECODE");
assertEqual(constants.ZSTD_CLEVEL_DEFAULT, 3, "ZSTD_CLEVEL_DEFAULT");
assertEqual(constants.ZSTD_c_strategy, 107, "ZSTD_c_strategy");
assertEqual(constants.Z_MAX_CHUNK, Infinity, "Z_MAX_CHUNK");
assertEqual(zlib.ZLIB_VERNUM, constants.ZLIB_VERNUM, "module ZLIB_VERNUM");
assertEqual(zlib.ZSTD_COMPRESS, constants.ZSTD_COMPRESS, "module ZSTD_COMPRESS");
assertEqual(codes.Z_DATA_ERROR, -3, "codes name to number");
assertEqual(codes[-3], "Z_DATA_ERROR", "codes number to name");
assertEqual(zlib.codes, codes, "codes identity");

// Static stream classes are the same constructors used by create*().
assertEqual(zlib.Deflate, Deflate, "Deflate static class");
assertEqual(zlib.DeflateRaw, DeflateRaw, "DeflateRaw static class");
assertEqual(zlib.Gzip, Gzip, "Gzip static class");
assertEqual(zlib.Inflate, Inflate, "Inflate static class");
assertEqual(zlib.InflateRaw, InflateRaw, "InflateRaw static class");
assertEqual(zlib.Gunzip, Gunzip, "Gunzip static class");
assertEqual(zlib.Unzip, Unzip, "Unzip static class");
assertEqual(zlib.BrotliCompress, BrotliCompress, "BrotliCompress static class");
assertEqual(zlib.BrotliDecompress, BrotliDecompress, "BrotliDecompress static class");
assertEqual(zlib.ZstdCompress, ZstdCompress, "ZstdCompress static class");
assertEqual(zlib.ZstdDecompress, ZstdDecompress, "ZstdDecompress static class");
assert(createGzip() instanceof Gzip, "createGzip returns Gzip");
assert(createUnzip() instanceof Unzip, "createUnzip returns Unzip");
assert(createBrotliCompress() instanceof BrotliCompress, "createBrotliCompress returns BrotliCompress");
assert(createZstdCompress() instanceof ZstdCompress, "createZstdCompress returns ZstdCompress");
assert(createZstdDecompress() instanceof ZstdDecompress, "createZstdDecompress returns ZstdDecompress");

// CRC-32 helper.
assertEqual(crc32("hello"), 907060870, "crc32 hello");
assertEqual(crc32("world", crc32("hello")), 4192936109, "crc32 chained value");

// Stream classes through pipeline() and .pipe().
async function collectThrough(source, ...transforms) {
    const chunks = [];
    const sink = new Writable({
        write(chunk, _encoding, callback) {
            chunks.push(Buffer.from(chunk));
            callback();
        },
    });
    await pipeline(source, ...transforms, sink);
    return Buffer.concat(chunks);
}

const pipelineInput = Buffer.from("alpha-beta-gamma");
assertBytes(
    await collectThrough(Readable.from([pipelineInput.subarray(0, 5), pipelineInput.subarray(5)]),
        createGzip({ level: 6 }), createGunzip()),
    pipelineInput,
    "gzip/gunzip pipeline",
);
assertBytes(
    await collectThrough(Readable.from([pipelineInput]), createDeflate(), createInflate()),
    pipelineInput,
    "deflate/inflate pipeline",
);
assertBytes(
    await collectThrough(Readable.from([pipelineInput]), createDeflateRaw(), createInflateRaw()),
    pipelineInput,
    "deflateRaw/inflateRaw pipeline",
);
assertBytes(
    await collectThrough(Readable.from([pipelineInput]), createBrotliCompress(), createBrotliDecompress()),
    pipelineInput,
    "brotli pipeline",
);
assertBytes(
    await collectThrough(Readable.from([pipelineInput]), createZstdCompress(), createZstdDecompress()),
    pipelineInput,
    "zstd pipeline",
);
assertBytes(
    await collectThrough(Readable.from([gzipSync(pipelineInput)]), createUnzip()),
    pipelineInput,
    "createUnzip gzip auto-detection",
);
assertBytes(
    await collectThrough(Readable.from([deflateSync(pipelineInput)]), createUnzip()),
    pipelineInput,
    "createUnzip deflate auto-detection",
);

const piped = await new Promise((resolve, reject) => {
    const compressor = createGzip();
    const decompressor = createGunzip();
    const chunks = [];
    decompressor.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    decompressor.on("end", () => resolve(Buffer.concat(chunks)));
    decompressor.on("error", reject);
    compressor.on("error", reject);
    compressor.pipe(decompressor);
    compressor.end(Buffer.from("pipe-mode"));
});
assertEqual(piped.toString(), "pipe-mode", "createGzip.pipe(createGunzip)");

// Transform errors are delivered to the callback/pipeline.
await rejectAsync(
    collectThrough(Readable.from([Buffer.from("not-gzip")]), createGunzip()),
    Error,
    "Z_DATA_ERROR",
    "gunzip stream error",
);

const require = createRequire(import.meta.url);
assertEqual(require("node:zlib"), zlib, "commonjs and ESM zlib identity");

globalThis.__nanojs_zlib_done = true;
