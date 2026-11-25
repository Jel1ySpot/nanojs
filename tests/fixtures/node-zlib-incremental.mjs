// Incremental node:zlib coverage. The workhorse assertions use only public
// Node zlib/stream APIs so this file also runs under Node 24 as an oracle.
// nanojs-specific unsupported-option checks are gated on process.versions.
import zlib, {
    constants,
    createBrotliCompress,
    createBrotliDecompress,
    createDeflate,
    createDeflateRaw,
    createGunzip,
    createGzip,
    createInflate,
    createInflateRaw,
    createUnzip,
    createZstdCompress,
    createZstdDecompress,
    deflateSync,
    gunzipSync,
    gzipSync,
    inflateSync,
} from "node:zlib";
import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

const isNanojs = Boolean(process.versions && process.versions.nanojs);

function fail(message) {
    throw new Error("node:zlib-incremental: " + message);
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
    const left = Buffer.from(actual);
    const right = Buffer.from(expected);
    if (!left.equals(right)) {
        fail(message + ": expected " + right.length + " bytes, got " + left.length);
    }
}

function flushStream(stream, kind) {
    return new Promise((resolve, reject) => {
        stream.flush(kind, (error) => (error ? reject(error) : resolve()));
    });
}

function collect(stream) {
    const chunks = [];
    return new Promise((resolve, reject) => {
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => resolve(Buffer.concat(chunks)));
        stream.on("error", reject);
        stream.resume();
    });
}

function waitForError(stream) {
    return new Promise((resolve) => {
        stream.once("error", resolve);
    });
}

function assertThrows(fn, code, label) {
    try {
        fn();
    } catch (error) {
        assertEqual(error.code, code, label + " error code");
        return error;
    }
    fail(label + " did not throw");
}

// ---------------------------------------------------------------------------
// Incremental output before end
// ---------------------------------------------------------------------------

const payload = Buffer.alloc(384 * 1024);
for (let index = 0; index < payload.length; index += 1) {
    payload[index] = (index * 31 + (index >> 8)) & 0xff;
}

async function compressionEmitsBeforeEnd() {
    const stream = createGzip({ chunkSize: 4096, level: 6 });
    const chunks = [];
    let sawData = false;
    stream.on("data", (chunk) => {
        chunks.push(Buffer.from(chunk));
        sawData = true;
    });
    const ended = new Promise((resolve, reject) => {
        stream.on("end", resolve);
        stream.on("error", reject);
    });
    stream.write(payload.subarray(0, 256 * 1024));
    await flushStream(stream, constants.Z_SYNC_FLUSH);
    assert(sawData, "gzip emitted compressed data before end");
    assert(chunks.length > 0, "gzip flush produced at least one chunk");
    assert(chunks.every((chunk) => chunk.length <= 4096 + 64), "gzip chunks stay bounded");
    stream.end(payload.subarray(256 * 1024));
    await ended;
    assertBytes(gunzipSync(Buffer.concat(chunks)), payload, "gzip stream roundtrip");
}

async function decompressionEmitsBeforeEnd() {
    const compressed = gzipSync(payload, { level: 6 });
    const stream = createGunzip({ chunkSize: 4096 });
    const chunks = [];
    let bytesBeforeEnd = 0;
    stream.on("data", (chunk) => {
        chunks.push(Buffer.from(chunk));
        bytesBeforeEnd += chunk.length;
    });
    const ended = new Promise((resolve, reject) => {
        stream.on("end", resolve);
        stream.on("error", reject);
    });
    stream.write(compressed.subarray(0, Math.floor(compressed.length / 2)));
    await flushStream(stream, constants.Z_SYNC_FLUSH);
    assert(bytesBeforeEnd > 0, "gunzip produced data before end");
    stream.end(compressed.subarray(Math.floor(compressed.length / 2)));
    await ended;
    assertBytes(Buffer.concat(chunks), payload, "gunzip stream roundtrip");
}

// ---------------------------------------------------------------------------
// flush() removes a partial deflate/gzip/brotli boundary and output continues
// ---------------------------------------------------------------------------

async function flushContinuation() {
    const compressor = createGzip();
    const chunks = [];
    compressor.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    const ended = new Promise((resolve, reject) => {
        compressor.on("end", resolve);
        compressor.on("error", reject);
    });
    compressor.write(Buffer.from("hello "));
    await flushStream(compressor, constants.Z_SYNC_FLUSH);
    const first = Buffer.concat(chunks);
    assert(first.length > 0, "flush emitted gzip bytes");
    assert(first.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])), "flush gzip header");
    compressor.write(Buffer.from("world"));
    compressor.end();
    await ended;
    assertEqual(gunzipSync(Buffer.concat(chunks)).toString(), "hello world", "flush continuation");
}

async function brotliFlushContinuation() {    const compressor = createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
    const chunks = [];
    compressor.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    const ended = new Promise((resolve, reject) => {
        compressor.on("end", resolve);
        compressor.on("error", reject);
    });
    compressor.write(Buffer.from("alpha "));
    await flushStream(compressor, constants.Z_SYNC_FLUSH);
    assert(Buffer.concat(chunks).length > 0, "brotli flush emitted bytes");
    if (isNanojs) {
        // Node's Brotli binding rejects input after a BROTLI_OPERATION_FLUSH,
        // so continuation is a nanojs extension over the public API.
        compressor.write(Buffer.from("beta"));
        compressor.end();
        await ended;
        assertEqual(
            zlib.brotliDecompressSync(Buffer.concat(chunks)).toString(),
            "alpha beta",
            "brotli flush continuation",
        );
    } else {
        compressor.end();
        await ended;
        assertEqual(
            zlib.brotliDecompressSync(Buffer.concat(chunks)).toString(),
            "alpha ",
            "brotli flush output",
        );
    }
}

async function zstdFlushContinuation() {
    const compressor = createZstdCompress({ level: 5 });
    const chunks = [];
    compressor.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    const ended = new Promise((resolve, reject) => {
        compressor.on("end", resolve);
        compressor.on("error", reject);
    });
    compressor.write(Buffer.from("alpha "));
    await flushStream(compressor, constants.ZSTD_e_flush);
    assert(Buffer.concat(chunks).length > 0, "zstd flush emitted bytes");
    compressor.write(Buffer.from("beta"));
    compressor.end();
    await ended;
    assertEqual(
        zlib.zstdDecompressSync(Buffer.concat(chunks)).toString(),
        "alpha beta",
        "zstd flush continuation",
    );
}

async function concatenatedGzipMembers() {
    const first = gzipSync(Buffer.from("one"));
    const second = gzipSync(Buffer.from("two"));
    const stream = createGunzip();
    const decoded = collect(stream);
    stream.write(first);
    stream.write(second);
    stream.end();
    assertEqual((await decoded).toString(), "onetwo", "concatenated gzip members");
}

async function bytesWrittenCoverage() {
    const compressor = createGzip();
    const encoded = collect(compressor);
    compressor.end(payload.subarray(0, 4096));
    const output = await encoded;
    assert(output.length > 0, "bytesWritten fixture produced output");
    assertEqual(compressor.bytesWritten, 4096, "bytesWritten tracks engine input bytes");
}

// ---------------------------------------------------------------------------
// Raw streams and auto-detection with data split across writes
// ---------------------------------------------------------------------------

async function splitStreamRoundtrips() {
    const cases = [
        [createDeflate(), createInflate()],
        [createDeflateRaw(), createInflateRaw()],
        [createGzip(), createGunzip()],
        [createBrotliCompress(), createBrotliDecompress()],
        [createZstdCompress(), createZstdDecompress()],
    ];
    for (const [compressor, decompressor] of cases) {
        const encoded = collect(compressor);
        const decoded = collect(decompressor);
        compressor.pipe(decompressor);
        compressor.write(payload.subarray(0, 7));
        compressor.write(payload.subarray(7, 70000));
        compressor.end(payload.subarray(70000));
        const output = await encoded;
        const roundtrip = await decoded;
        assert(output.length > 0, "split stream produced output");
        assertBytes(roundtrip, payload, "split stream roundtrip");
    }

    for (const encoded of [gzipSync(payload.subarray(0, 4096)), deflateSync(payload.subarray(0, 4096))]) {
        const unzipper = createUnzip();
        const decoded = collect(unzipper);
        for (let offset = 0; offset < encoded.length; offset += 3) {
            unzipper.write(encoded.subarray(offset, Math.min(offset + 3, encoded.length)));
        }
        unzipper.end();
        const output = await decoded;
        assertBytes(output, payload.subarray(0, 4096), "createUnzip byte-split roundtrip");
    }
}

// ---------------------------------------------------------------------------
// Errors and limits
// ---------------------------------------------------------------------------

async function streamErrors() {
    const bad = createGunzip();
    const badError = waitForError(bad);
    bad.end(Buffer.from("not-gzip"));
    const invalid = await badError;
    assertEqual(invalid.code, "Z_DATA_ERROR", "invalid gzip header error");

    const truncated = createGunzip();
    const truncatedError = waitForError(truncated);
    truncated.end(Buffer.from("1f8b08000000000000", "hex"));
    const incomplete = await truncatedError;
    assertEqual(incomplete.code, "Z_BUF_ERROR", "truncated gzip error");

    if (isNanojs) {
        // Node 24's stream binding does not surface the one-shot
        // maxOutputLength check for this small compressed input.
        const limited = createInflate({ maxOutputLength: 32 });
        const limitedError = waitForError(limited);
        limited.end(deflateSync(payload.subarray(0, 4096)));
        const overflow = await limitedError;
        assert(overflow instanceof RangeError || overflow.code === "ERR_BUFFER_TOO_LARGE",
            "stream maxOutputLength reports an overflow");
        assertEqual(overflow.code, "ERR_BUFFER_TOO_LARGE", "stream maxOutputLength code");
    }
}

async function validationErrors() {
    assertThrows(() => createGzip({ chunkSize: 10 }), "ERR_OUT_OF_RANGE", "chunkSize minimum");
    assertThrows(() => createZstdCompress({ flush: 3 }), "ERR_OUT_OF_RANGE", "zstd flush range");
    assertThrows(
        () => createZstdCompress({ params: { 999: 1 } }),
        "ERR_ZSTD_INVALID_PARAM",
        "invalid zstd parameter",
    );
    assertThrows(
        () => createZstdCompress({ params: { [constants.ZSTD_c_strategy]: 99 } }),
        "ERR_ZLIB_INITIALIZATION_FAILED",
        "invalid zstd parameter value",
    );
    if (!isNanojs) return;
    assertThrows(() => createGzip({ flush: constants.Z_BLOCK }), "ERR_INVALID_ARG_VALUE", "unsupported flush");
    assertThrows(() => createGzip({ finishFlush: constants.Z_SYNC_FLUSH }), "ERR_INVALID_ARG_VALUE",
        "unsupported finishFlush");
    assertThrows(() => createDeflate({ windowBits: 14 }), "ERR_INVALID_ARG_VALUE", "windowBits");
    assertThrows(() => createDeflate({ memLevel: 7 }), "ERR_INVALID_ARG_VALUE", "memLevel");
    assertThrows(() => createDeflate({ strategy: constants.Z_FILTERED }), "ERR_INVALID_ARG_VALUE", "strategy");
    assertThrows(() => createDeflate({ dictionary: Buffer.from("x") }), "ERR_INVALID_ARG_VALUE", "dictionary");
    assertThrows(
        () => createBrotliCompress({ params: { [constants.BROTLI_PARAM_MODE]: 1 } }),
        "ERR_BROTLI_INVALID_PARAM",
        "unsupported Brotli parameter",
    );
}

// ---------------------------------------------------------------------------
// crc32 continuation across chunks
// ---------------------------------------------------------------------------

function crc32Coverage() {
    assertEqual(typeof zlib.crc32, "function", "zlib.crc32 exists");
    assertEqual(zlib.crc32("123456789") >>> 0, 0xcbf43926, "crc32 known vector");
    const chained = zlib.crc32("456789", zlib.crc32("123"));
    assertEqual(chained >>> 0, 0xcbf43926, "crc32 continuation over chunks");
    const bytes = Buffer.from([0x00, 0xff, 0x10, 0x20, 0x30]);
    const first = zlib.crc32(bytes.subarray(0, 2));
    assertEqual(
        zlib.crc32(bytes.subarray(2), first) >>> 0,
        zlib.crc32(bytes) >>> 0,
        "crc32 binary continuation",
    );
}

// ---------------------------------------------------------------------------
// Node-produced gzip/deflate consumed incrementally
// ---------------------------------------------------------------------------

async function nodeVectorsThroughStreams() {
    const text = "hello world";
    const gzipHex = "1f8b0800000000000003cb48cdc9c95728cf2fca49010085114a0d0b000000";
    const deflateHex = "789ccb48cdc9c95728cf2fca4901001a0b045d";
    const rawHex = "cb48cdc9c95728cf2fca490100";
    const brotliHex = "0b058068656c6c6f20776f726c6403";
    const zstdHex = "28b52ffd200b59000068656c6c6f20776f726c64";
    for (const [factory, hex] of [
        [createGunzip, gzipHex],
        [createInflate, deflateHex],
        [createInflateRaw, rawHex],
        [createBrotliDecompress, brotliHex],
        [createZstdDecompress, zstdHex],
    ]) {
        const stream = factory();
        const decoded = collect(stream);
        const bytes = Buffer.from(hex, "hex");
        for (let offset = 0; offset < bytes.length; offset += 1) {
            stream.write(bytes.subarray(offset, offset + 1));
        }
        stream.end();
        assertEqual((await decoded).toString(), text, "Node vector through stream");
    }
}

// ---------------------------------------------------------------------------
// pipeline integration
// ---------------------------------------------------------------------------

async function pipelineRoundtrip() {
    const sinkChunks = [];
    const sink = new Writable({
        write(chunk, _encoding, callback) {
            sinkChunks.push(Buffer.from(chunk));
            callback();
        },
    });
    await pipeline(
        Readable.from([payload.subarray(0, 1000), payload.subarray(1000, 90000), payload.subarray(90000)]),
        createGzip(),
        createGunzip(),
        sink,
    );
    assertBytes(Buffer.concat(sinkChunks), payload, "pipeline gzip/gunzip");
}

const require = createRequire(import.meta.url);
assertEqual(require("node:zlib"), zlib, "CJS and ESM zlib identity");
assertEqual(typeof require("node:zlib").crc32, "function", "CJS crc32");

await compressionEmitsBeforeEnd();
await decompressionEmitsBeforeEnd();
await flushContinuation();
await brotliFlushContinuation();
await zstdFlushContinuation();
await concatenatedGzipMembers();
await bytesWrittenCoverage();
await splitStreamRoundtrips();
await streamErrors();
await validationErrors();
crc32Coverage();
await nodeVectorsThroughStreams();
await pipelineRoundtrip();

globalThis.__nanojs_zlib_incremental_done = true;
