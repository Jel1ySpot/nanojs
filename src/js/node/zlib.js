import { Buffer as BufferClass } from "../node.js";
import { Transform } from "./stream.js";
import codec from "../codec.js";

const njs = globalThis.njs;
if (!njs || !njs.zlib) {
    throw new Error("nanojs:node:zlib requires the native zlib bridge");
}
if (!codec || typeof BufferClass !== "function") {
    throw new Error("nanojs:node:zlib requires the node bootstrap");
}

const native = njs.zlib;
const defer =
    njs.process && typeof njs.process.nextTick === "function"
        ? njs.process.nextTick
        : function deferMicrotask(callback) {
              queueMicrotask(callback);
          };

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function describe(value) {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const type = typeof value;
    if (type === "number" || type === "boolean" || type === "bigint") {
        return "type " + type + " (" + String(value) + ")";
    }
    if (type === "string") return "type string ('" + value + "')";
    if (type === "function") return "function " + (value.name || "<anonymous>");
    const constructor = value.constructor;
    const name = constructor && constructor.name ? constructor.name : "Object";
    return "an instance of " + name;
}

function codeError(Constructor, code, message) {
    const error = new Constructor(message);
    if (code) error.code = code;
    return error;
}

function invalidArgType(name, expected, actual) {
    return codeError(
        TypeError,
        "ERR_INVALID_ARG_TYPE",
        'The "' + name + '" argument must be ' + expected + ". Received " + describe(actual)
    );
}

function outOfRange(name, range, value) {
    return codeError(
        RangeError,
        "ERR_OUT_OF_RANGE",
        'The value of "' +
            name +
            '" is out of range. It must be ' +
            range +
            ". Received " +
            String(value)
    );
}

function invalidValue(name, value, reason) {
    return codeError(
        TypeError,
        "ERR_INVALID_ARG_VALUE",
        "The argument '" +
            name +
            "' is invalid. Received " +
            describe(value) +
            (reason ? " (" + reason + ")" : "")
    );
}

// Node surfaces maxOutputLength as a RangeError even though zlib reports the
// condition with an error code.
function normalizeError(error) {
    if (error && error.code === "ERR_BUFFER_TOO_LARGE" && !(error instanceof RangeError)) {
        const converted = new RangeError(error.message);
        converted.code = error.code;
        return converted;
    }
    return error;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const constants = {
    Z_NO_FLUSH: 0,
    Z_PARTIAL_FLUSH: 1,
    Z_SYNC_FLUSH: 2,
    Z_FULL_FLUSH: 3,
    Z_FINISH: 4,
    Z_BLOCK: 5,
    Z_OK: 0,
    Z_STREAM_END: 1,
    Z_NEED_DICT: 2,
    Z_ERRNO: -1,
    Z_STREAM_ERROR: -2,
    Z_DATA_ERROR: -3,
    Z_MEM_ERROR: -4,
    Z_BUF_ERROR: -5,
    Z_VERSION_ERROR: -6,
    Z_NO_COMPRESSION: 0,
    Z_BEST_SPEED: 1,
    Z_BEST_COMPRESSION: 9,
    Z_DEFAULT_COMPRESSION: -1,
    Z_FILTERED: 1,
    Z_HUFFMAN_ONLY: 2,
    Z_RLE: 3,
    Z_FIXED: 4,
    Z_DEFAULT_STRATEGY: 0,
    ZLIB_VERNUM: 4896,
    DEFLATE: 1,
    INFLATE: 2,
    GZIP: 3,
    GUNZIP: 4,
    DEFLATERAW: 5,
    INFLATERAW: 6,
    UNZIP: 7,
    BROTLI_DECODE: 8,
    BROTLI_ENCODE: 9,
    ZSTD_DECOMPRESS: 11,
    ZSTD_COMPRESS: 10,
    Z_MIN_WINDOWBITS: 8,
    Z_MAX_WINDOWBITS: 15,
    Z_DEFAULT_WINDOWBITS: 15,
    Z_MIN_CHUNK: 64,
    Z_MAX_CHUNK: Infinity,
    Z_DEFAULT_CHUNK: 16384,
    Z_MIN_MEMLEVEL: 1,
    Z_MAX_MEMLEVEL: 9,
    Z_DEFAULT_MEMLEVEL: 8,
    Z_MIN_LEVEL: -1,
    Z_MAX_LEVEL: 9,
    Z_DEFAULT_LEVEL: -1,
    BROTLI_OPERATION_PROCESS: 0,
    BROTLI_OPERATION_FLUSH: 1,
    BROTLI_OPERATION_FINISH: 2,
    BROTLI_OPERATION_EMIT_METADATA: 3,
    BROTLI_PARAM_MODE: 0,
    BROTLI_MODE_GENERIC: 0,
    BROTLI_MODE_TEXT: 1,
    BROTLI_MODE_FONT: 2,
    BROTLI_DEFAULT_MODE: 0,
    BROTLI_PARAM_QUALITY: 1,
    BROTLI_MIN_QUALITY: 0,
    BROTLI_MAX_QUALITY: 11,
    BROTLI_DEFAULT_QUALITY: 11,
    BROTLI_PARAM_LGWIN: 2,
    BROTLI_MIN_WINDOW_BITS: 10,
    BROTLI_MAX_WINDOW_BITS: 24,
    BROTLI_LARGE_MAX_WINDOW_BITS: 30,
    BROTLI_DEFAULT_WINDOW: 22,
    BROTLI_PARAM_LGBLOCK: 3,
    BROTLI_MIN_INPUT_BLOCK_BITS: 16,
    BROTLI_MAX_INPUT_BLOCK_BITS: 24,
    BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4,
    BROTLI_PARAM_SIZE_HINT: 5,
    BROTLI_PARAM_LARGE_WINDOW: 6,
    BROTLI_PARAM_NPOSTFIX: 7,
    BROTLI_PARAM_NDIRECT: 8,
    BROTLI_DECODER_RESULT_ERROR: 0,
    BROTLI_DECODER_RESULT_SUCCESS: 1,
    BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT: 2,
    BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT: 3,
    BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0,
    BROTLI_DECODER_PARAM_LARGE_WINDOW: 1,
    BROTLI_DECODER_NO_ERROR: 0,
    BROTLI_DECODER_SUCCESS: 1,
    BROTLI_DECODER_NEEDS_MORE_INPUT: 2,
    BROTLI_DECODER_NEEDS_MORE_OUTPUT: 3,
    BROTLI_DECODER_ERROR_FORMAT_EXUBERANT_NIBBLE: -1,
    BROTLI_DECODER_ERROR_FORMAT_RESERVED: -2,
    BROTLI_DECODER_ERROR_FORMAT_EXUBERANT_META_NIBBLE: -3,
    BROTLI_DECODER_ERROR_FORMAT_SIMPLE_HUFFMAN_ALPHABET: -4,
    BROTLI_DECODER_ERROR_FORMAT_SIMPLE_HUFFMAN_SAME: -5,
    BROTLI_DECODER_ERROR_FORMAT_CL_SPACE: -6,
    BROTLI_DECODER_ERROR_FORMAT_HUFFMAN_SPACE: -7,
    BROTLI_DECODER_ERROR_FORMAT_CONTEXT_MAP_REPEAT: -8,
    BROTLI_DECODER_ERROR_FORMAT_BLOCK_LENGTH_1: -9,
    BROTLI_DECODER_ERROR_FORMAT_BLOCK_LENGTH_2: -10,
    BROTLI_DECODER_ERROR_FORMAT_TRANSFORM: -11,
    BROTLI_DECODER_ERROR_FORMAT_DICTIONARY: -12,
    BROTLI_DECODER_ERROR_FORMAT_WINDOW_BITS: -13,
    BROTLI_DECODER_ERROR_FORMAT_PADDING_1: -14,
    BROTLI_DECODER_ERROR_FORMAT_PADDING_2: -15,
    BROTLI_DECODER_ERROR_FORMAT_DISTANCE: -16,
    BROTLI_DECODER_ERROR_FORMAT_BLOCK_SWITCH: -17,
    BROTLI_DECODER_ERROR_DICTIONARY_NOT_SET: -19,
    BROTLI_DECODER_ERROR_INVALID_ARGUMENTS: -20,
    BROTLI_DECODER_ERROR_ALLOC_CONTEXT_MODES: -21,
    BROTLI_DECODER_ERROR_ALLOC_TREE_GROUPS: -22,
    BROTLI_DECODER_ERROR_ALLOC_CONTEXT_MAP: -25,
    BROTLI_DECODER_ERROR_ALLOC_RING_BUFFER_1: -26,
    BROTLI_DECODER_ERROR_ALLOC_RING_BUFFER_2: -27,
    BROTLI_DECODER_ERROR_ALLOC_BLOCK_TYPE_TREES: -30,
    BROTLI_DECODER_ERROR_UNREACHABLE: -31,
    ZSTD_e_continue: 0,
    ZSTD_e_flush: 1,
    ZSTD_e_end: 2,
    ZSTD_fast: 1,
    ZSTD_dfast: 2,
    ZSTD_greedy: 3,
    ZSTD_lazy: 4,
    ZSTD_lazy2: 5,
    ZSTD_btlazy2: 6,
    ZSTD_btopt: 7,
    ZSTD_btultra: 8,
    ZSTD_btultra2: 9,
    ZSTD_c_compressionLevel: 100,
    ZSTD_c_windowLog: 101,
    ZSTD_c_hashLog: 102,
    ZSTD_c_chainLog: 103,
    ZSTD_c_searchLog: 104,
    ZSTD_c_minMatch: 105,
    ZSTD_c_targetLength: 106,
    ZSTD_c_strategy: 107,
    ZSTD_c_enableLongDistanceMatching: 160,
    ZSTD_c_ldmHashLog: 161,
    ZSTD_c_ldmMinMatch: 162,
    ZSTD_c_ldmBucketSizeLog: 163,
    ZSTD_c_ldmHashRateLog: 164,
    ZSTD_c_contentSizeFlag: 200,
    ZSTD_c_checksumFlag: 201,
    ZSTD_c_dictIDFlag: 202,
    ZSTD_c_nbWorkers: 400,
    ZSTD_c_jobSize: 401,
    ZSTD_c_overlapLog: 402,
    ZSTD_d_windowLogMax: 100,
    ZSTD_CLEVEL_DEFAULT: 3,
    ZSTD_error_no_error: 0,
    ZSTD_error_GENERIC: 1,
    ZSTD_error_prefix_unknown: 10,
    ZSTD_error_version_unsupported: 12,
    ZSTD_error_frameParameter_unsupported: 14,
    ZSTD_error_frameParameter_windowTooLarge: 16,
    ZSTD_error_corruption_detected: 20,
    ZSTD_error_checksum_wrong: 22,
    ZSTD_error_literals_headerWrong: 24,
    ZSTD_error_dictionary_corrupted: 30,
    ZSTD_error_dictionary_wrong: 32,
    ZSTD_error_dictionaryCreation_failed: 34,
    ZSTD_error_parameter_unsupported: 40,
    ZSTD_error_parameter_combination_unsupported: 41,
    ZSTD_error_parameter_outOfBound: 42,
    ZSTD_error_tableLog_tooLarge: 44,
    ZSTD_error_maxSymbolValue_tooLarge: 46,
    ZSTD_error_maxSymbolValue_tooSmall: 48,
    ZSTD_error_stabilityCondition_notRespected: 50,
    ZSTD_error_stage_wrong: 60,
    ZSTD_error_init_missing: 62,
    ZSTD_error_memory_allocation: 64,
    ZSTD_error_workSpace_tooSmall: 66,
    ZSTD_error_dstSize_tooSmall: 70,
    ZSTD_error_srcSize_wrong: 72,
    ZSTD_error_dstBuffer_null: 74,
    ZSTD_error_noForwardProgress_destFull: 80,
    ZSTD_error_noForwardProgress_inputEmpty: 82,
};

const codes = {
    0: "Z_OK",
    1: "Z_STREAM_END",
    2: "Z_NEED_DICT",
    Z_OK: 0,
    Z_STREAM_END: 1,
    Z_NEED_DICT: 2,
    Z_ERRNO: -1,
    Z_STREAM_ERROR: -2,
    Z_DATA_ERROR: -3,
    Z_MEM_ERROR: -4,
    Z_BUF_ERROR: -5,
    Z_VERSION_ERROR: -6,
    "-1": "Z_ERRNO",
    "-2": "Z_STREAM_ERROR",
    "-3": "Z_DATA_ERROR",
    "-4": "Z_MEM_ERROR",
    "-5": "Z_BUF_ERROR",
    "-6": "Z_VERSION_ERROR",
};

// ---------------------------------------------------------------------------
// Option and input normalization
// ---------------------------------------------------------------------------

function checkOptions(options) {
    if (options === undefined || options === null) return {};
    if (typeof options !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    return options;
}

function optionLevel(options, brotli) {
    const maximum = brotli ? 11 : 9;
    let level = options.level;
    if (brotli && (level === undefined || level === null)) {
        const params = options.params;
        if (params && typeof params === "object") {
            level = params[constants.BROTLI_PARAM_QUALITY];
        }
    }
    if (level === undefined || level === null) return -1;
    if (typeof level !== "number" || !Number.isInteger(level)) {
        throw outOfRange("options.level", ">= -1 && <= " + maximum, level);
    }
    if (level < -1 || level > maximum) {
        throw outOfRange("options.level", ">= -1 && <= " + maximum, level);
    }
    return level;
}

function optionLgwin(options) {
    const params = options.params;
    if (!params || typeof params !== "object") return 0;
    const lgwin = params[constants.BROTLI_PARAM_LGWIN];
    if (lgwin === undefined || lgwin === null) return 0;
    if (typeof lgwin !== "number" || !Number.isInteger(lgwin) || lgwin < 10 || lgwin > 24) {
        throw outOfRange("options.params[BROTLI_PARAM_LGWIN]", ">= 10 && <= 24", lgwin);
    }
    return lgwin;
}

function optionMaxOutput(options) {
    const limit = options.maxOutputLength;
    if (limit === undefined || limit === null) return -1;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
        throw outOfRange("options.maxOutputLength", ">= 0", limit);
    }
    return limit;
}

function optionChunkSize(options) {
    const size = options.chunkSize;
    if (size === undefined || size === null) return constants.Z_DEFAULT_CHUNK;
    if (typeof size !== "number" || !Number.isInteger(size)) {
        throw outOfRange("options.chunkSize", "an integer", size);
    }
    if (size < constants.Z_MIN_CHUNK) {
        throw outOfRange("options.chunkSize", ">= " + constants.Z_MIN_CHUNK, size);
    }
    // The native output buffer is allocated per engine step. A 16 MiB cap is
    // large enough for Node-typical settings while keeping malformed input
    // from reserving unbounded memory in one chunk.
    if (size > 16 * 1024 * 1024) {
        throw outOfRange("options.chunkSize", "<= 16777216", size);
    }
    return size;
}

function optionFlushFlag(options, name, fallback) {
    const value = options[name];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw outOfRange("options." + name, "an integer", value);
    }
    if (value < constants.Z_NO_FLUSH || value > constants.Z_FULL_FLUSH) {
        throw invalidValue(
            "options." + name,
            value,
            "only Z_NO_FLUSH, Z_PARTIAL_FLUSH, Z_SYNC_FLUSH and Z_FULL_FLUSH are implemented"
        );
    }
    return value;
}

function optionFinishFlush(options) {
    const value = options.finishFlush;
    if (value === undefined || value === null) return constants.Z_FINISH;
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw outOfRange("options.finishFlush", "an integer", value);
    }
    if (value !== constants.Z_FINISH) {
        throw invalidValue("options.finishFlush", value, "nanojs can only finish with Z_FINISH");
    }
    return value;
}

function validateFlateOptions(options) {
    if (options.params !== undefined && options.params !== null) {
        throw invalidValue(
            "options.params",
            options.params,
            "Brotli params are not valid for zlib codecs"
        );
    }
    if (
        options.windowBits !== undefined &&
        options.windowBits !== null &&
        options.windowBits !== 15
    ) {
        throw invalidValue(
            "options.windowBits",
            options.windowBits,
            "only the default window size 15 is implemented"
        );
    }
    if (options.memLevel !== undefined && options.memLevel !== null && options.memLevel !== 8) {
        throw invalidValue(
            "options.memLevel",
            options.memLevel,
            "only the default memLevel 8 is implemented"
        );
    }
    if (
        options.strategy !== undefined &&
        options.strategy !== null &&
        options.strategy !== constants.Z_DEFAULT_STRATEGY
    ) {
        throw invalidValue(
            "options.strategy",
            options.strategy,
            "only Z_DEFAULT_STRATEGY is implemented"
        );
    }
    if (options.dictionary !== undefined && options.dictionary !== null) {
        throw invalidValue(
            "options.dictionary",
            options.dictionary,
            "compression dictionaries are not implemented"
        );
    }
    if (options.info !== undefined && options.info !== null && options.info !== false) {
        throw invalidValue("options.info", options.info, "engine info objects are not implemented");
    }
}

function validateBrotliOptions(options) {
    if (options.windowBits !== undefined && options.windowBits !== null) {
        throw invalidValue(
            "options.windowBits",
            options.windowBits,
            "use params[BROTLI_PARAM_LGWIN]"
        );
    }
    if (options.memLevel !== undefined && options.memLevel !== null) {
        throw invalidValue("options.memLevel", options.memLevel, "memLevel is not a Brotli option");
    }
    if (options.strategy !== undefined && options.strategy !== null) {
        throw invalidValue("options.strategy", options.strategy, "strategy is not a Brotli option");
    }
    if (options.dictionary !== undefined && options.dictionary !== null) {
        throw invalidValue(
            "options.dictionary",
            options.dictionary,
            "compression dictionaries are not implemented"
        );
    }
    if (options.info !== undefined && options.info !== null && options.info !== false) {
        throw invalidValue("options.info", options.info, "engine info objects are not implemented");
    }
    const params = options.params;
    if (params === undefined || params === null) return;
    if (typeof params !== "object") {
        throw invalidArgType("options.params", "of type object", params);
    }
    for (const key of Object.keys(params)) {
        const numeric = Number(key);
        if (
            numeric === constants.BROTLI_PARAM_QUALITY ||
            numeric === constants.BROTLI_PARAM_LGWIN
        ) {
            continue;
        }
        throw codeError(
            TypeError,
            "ERR_BROTLI_INVALID_PARAM",
            "Unsupported Brotli parameter: " + key
        );
    }
}

function resolveOptions(codecName, operation, options) {
    if (codecName === "zstd") return resolveZstdOptions(operation, options);
    const opts = checkOptions(options);
    const brotli = codecName === "brotli";
    const level = optionLevel(opts, brotli);
    const lgwin = brotli ? optionLgwin(opts) : 0;
    const maxOutput = optionMaxOutput(opts);
    const chunkSize = optionChunkSize(opts);
    const flush = optionFlushFlag(opts, "flush", constants.Z_NO_FLUSH);
    const finishFlush = optionFinishFlush(opts);
    if (brotli) validateBrotliOptions(opts);
    else validateFlateOptions(opts);
    return {
        opts,
        level,
        lgwin,
        maxOutput,
        chunkSize,
        flush,
        finishFlush,
        params: [],
        pledgedSrcSize: -1,
    };
}

const ZSTD_COMPRESS_PARAMS = new Set([
    100, 101, 102, 103, 104, 105, 106, 107, 160, 161, 162, 163, 164, 200, 201, 202, 400, 401, 402,
]);
const ZSTD_DECOMPRESS_PARAMS = new Set([100]);

function zstdParams(options, decompress) {
    const params = options.params;
    if (params === undefined || params === null) return [];
    if (typeof params !== "object") {
        throw invalidArgType("options.params", "of type object", params);
    }
    const allowed = decompress ? ZSTD_DECOMPRESS_PARAMS : ZSTD_COMPRESS_PARAMS;
    const output = [];
    for (const key of Object.keys(params)) {
        const id = Number(key);
        if (!Number.isInteger(id) || id < 0 || !allowed.has(id)) {
            throw codeError(
                RangeError,
                "ERR_ZSTD_INVALID_PARAM",
                key + " is not a valid zstd parameter"
            );
        }
        const value = params[key];
        if (typeof value !== "number") {
            throw invalidArgType("options.params[" + key + "]", "of type number", value);
        }
        output.push(id, Math.trunc(value));
    }
    return output;
}

function zstdLevel(options) {
    let level = options.level;
    if (level === undefined || level === null) return constants.ZSTD_CLEVEL_DEFAULT;
    if (typeof level !== "number") level = Number(level);
    if (!Number.isFinite(level)) return 0;
    return Math.trunc(level);
}

function zstdPledgedSrcSize(options) {
    const value = options.pledgedSrcSize;
    if (value === undefined || value === null) return -1;
    if (typeof value !== "number") {
        throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", "pledgedSrcSize must be a number");
    }
    if (!Number.isSafeInteger(value)) {
        throw codeError(RangeError, "ERR_OUT_OF_RANGE", "pledgedSrcSize must be a safe integer");
    }
    if (value < 0) {
        throw codeError(RangeError, "ERR_OUT_OF_RANGE", "pledgedSrcSize must be non-negative");
    }
    return value;
}

function zstdFlushOption(options, name, fallback) {
    const value = options[name];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2) {
        throw outOfRange("options." + name, ">= 0 && <= 2", value);
    }
    return value;
}

function resolveZstdOptions(operation, options) {
    const opts = checkOptions(options);
    const decompress = operation === "decompress";
    const level = zstdLevel(opts);
    const maxOutput = optionMaxOutput(opts);
    const chunkSize = optionChunkSize(opts);
    const flush = zstdFlushOption(opts, "flush", constants.ZSTD_e_continue);
    const finishFlush = zstdFlushOption(opts, "finishFlush", constants.ZSTD_e_end);
    const pledgedSrcSize = zstdPledgedSrcSize(opts);
    let params = zstdParams(opts, decompress);
    // `windowBits` is the zlib-compatible spelling of the zstd window log.
    if (opts.windowBits !== undefined && opts.windowBits !== null) {
        if (typeof opts.windowBits !== "number" || !Number.isInteger(opts.windowBits)) {
            throw outOfRange("options.windowBits", "an integer", opts.windowBits);
        }
        const id = decompress ? constants.ZSTD_d_windowLogMax : constants.ZSTD_c_windowLog;
        params = [id, opts.windowBits, ...params];
    }
    return {
        opts,
        level,
        lgwin: 0,
        maxOutput,
        chunkSize,
        flush,
        finishFlush,
        params,
        pledgedSrcSize,
    };
}

function bytesFrom(value, options) {
    if (typeof value === "string") {
        const encoding = options && options.encoding;
        return codec.encodeString(value, encoding === "buffer" ? "utf8" : encoding);
    }
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw invalidArgType(
        "buffer",
        "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
        value
    );
}

function toBuffer(bytes) {
    return BufferClass.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function isGzip(bytes) {
    return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function streamBytes(chunk, encoding) {
    if (typeof chunk === "string") {
        const name = encoding && encoding !== "buffer" ? encoding : "utf8";
        return codec.encodeString(chunk, name);
    }
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    if (ArrayBuffer.isView(chunk)) {
        return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    throw invalidArgType(
        "chunk",
        "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
        chunk
    );
}

// ---------------------------------------------------------------------------
// Synchronous convenience methods
// ---------------------------------------------------------------------------

function runSync(operation, codecName, data, options) {
    const resolved = resolveOptions(codecName, operation, options);
    const bytes = bytesFrom(data, resolved.opts);
    try {
        let result;
        if (operation === "compress") {
            const pledged = resolved.pledgedSrcSize >= 0 ? resolved.pledgedSrcSize : bytes.length;
            result = native.compressSync(
                codecName,
                bytes,
                resolved.level,
                resolved.lgwin,
                resolved.maxOutput,
                resolved.params,
                pledged
            );
        } else {
            result = native.decompressSync(codecName, bytes, resolved.maxOutput, resolved.params);
        }
        return toBuffer(result);
    } catch (error) {
        throw normalizeError(error);
    }
}

function deflateSync(data, options) {
    return runSync("compress", "deflate", data, options);
}

function deflateRawSync(data, options) {
    return runSync("compress", "raw", data, options);
}

function gzipSync(data, options) {
    return runSync("compress", "gzip", data, options);
}

function inflateSync(data, options) {
    return runSync("decompress", "deflate", data, options);
}

function inflateRawSync(data, options) {
    return runSync("decompress", "raw", data, options);
}

function gunzipSync(data, options) {
    return runSync("decompress", "gzip", data, options);
}

function unzipSync(data, options) {
    const resolved = resolveOptions("deflate", "decompress", options);
    const bytes = bytesFrom(data, resolved.opts);
    return runSync("decompress", isGzip(bytes) ? "gzip" : "deflate", bytes, resolved.opts);
}

// ---------------------------------------------------------------------------
// Callback convenience methods
// ---------------------------------------------------------------------------

function runAsync(operation, codecName, data, options, callback) {
    let opts = options;
    let done = callback;
    if (typeof opts === "function") {
        done = opts;
        opts = undefined;
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    const resolved = resolveOptions(codecName, operation, opts);
    const bytes = bytesFrom(data, resolved.opts);

    const finish = (error, result) => {
        if (error) {
            done(normalizeError(error));
        } else {
            done(null, toBuffer(result));
        }
    };

    const asyncName = operation === "compress" ? "compressAsync" : "decompressAsync";
    if (typeof native[asyncName] === "function") {
        try {
            if (operation === "compress") {
                const pledged =
                    resolved.pledgedSrcSize >= 0 ? resolved.pledgedSrcSize : bytes.length;
                native.compressAsync(
                    codecName,
                    bytes,
                    resolved.level,
                    resolved.lgwin,
                    resolved.maxOutput,
                    resolved.params,
                    pledged,
                    (result) => finish(null, result),
                    (error) => finish(error)
                );
            } else {
                native.decompressAsync(
                    codecName,
                    bytes,
                    resolved.maxOutput,
                    resolved.params,
                    (result) => finish(null, result),
                    (error) => finish(error)
                );
            }
        } catch (error) {
            defer(() => finish(error));
        }
        return undefined;
    }

    // node-only builds have no event-loop worker; keep the callback
    // asynchronous by deferring the synchronous primitive.
    defer(() => {
        try {
            let result;
            if (operation === "compress") {
                const pledged =
                    resolved.pledgedSrcSize >= 0 ? resolved.pledgedSrcSize : bytes.length;
                result = native.compressSync(
                    codecName,
                    bytes,
                    resolved.level,
                    resolved.lgwin,
                    resolved.maxOutput,
                    resolved.params,
                    pledged
                );
            } else {
                result = native.decompressSync(
                    codecName,
                    bytes,
                    resolved.maxOutput,
                    resolved.params
                );
            }
            finish(null, result);
        } catch (error) {
            finish(error);
        }
    });
    return undefined;
}

function deflate(data, options, callback) {
    return runAsync("compress", "deflate", data, options, callback);
}

function deflateRaw(data, options, callback) {
    return runAsync("compress", "raw", data, options, callback);
}

function gzip(data, options, callback) {
    return runAsync("compress", "gzip", data, options, callback);
}

function inflate(data, options, callback) {
    return runAsync("decompress", "deflate", data, options, callback);
}

function inflateRaw(data, options, callback) {
    return runAsync("decompress", "raw", data, options, callback);
}

function gunzip(data, options, callback) {
    return runAsync("decompress", "gzip", data, options, callback);
}

function unzip(data, options, callback) {
    let opts = options;
    let done = callback;
    if (typeof opts === "function") {
        done = opts;
        opts = undefined;
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    const resolved = resolveOptions("deflate", "decompress", opts);
    const bytes = bytesFrom(data, resolved.opts);
    const codecName = isGzip(bytes) ? "gzip" : "deflate";
    return runAsync("decompress", codecName, bytes, resolved.opts, done);
}

// ---------------------------------------------------------------------------
// Incremental stream classes
// ---------------------------------------------------------------------------

function makeStreamClass(codecName, operation, className) {
    const auto = codecName === "auto";
    const nativeCodec = auto ? "deflate" : codecName;

    const StreamClass = class extends Transform {
        constructor(options) {
            super({
                highWaterMark: options?.highWaterMark,
                readableHighWaterMark: options?.readableHighWaterMark,
                writableHighWaterMark: options?.writableHighWaterMark,
            });
            const resolved = resolveOptions(nativeCodec, operation, options);
            this._operation = operation;
            this._codec = nativeCodec;
            this._level = resolved.level;
            this._lgwin = resolved.lgwin;
            this._chunkSize = resolved.chunkSize;
            this._maxOutput = resolved.maxOutput;
            this._params = resolved.params;
            this._pledgedSrcSize = resolved.pledgedSrcSize;
            this._transformFlush = resolved.flush;
            this._finishFlush = resolved.finishFlush;
            this._native = auto
                ? null
                : native.streamCreate(
                      nativeCodec,
                      operation,
                      resolved.level,
                      resolved.lgwin,
                      resolved.chunkSize,
                      resolved.maxOutput,
                      resolved.params,
                      resolved.pledgedSrcSize
                  );
            this._autoBuffer = [];
            this._pendingChunks = [];
            this._draining = false;
            this._transformCallback = null;
            this._activeFlush = null;
            this._flushRequest = null;
            this._finishCallback = null;
            this._finalizing = false;
            this._finalDraining = false;
            this._finalPushed = false;
            this._bytesWritten = 0;

            Object.defineProperty(this, "bytesWritten", {
                enumerable: true,
                configurable: true,
                get: () => (this._native ? this._native.bytesWritten() : this._bytesWritten),
            });
        }

        _createNative(selected) {
            this._codec = selected;
            this._bytesWritten = 0;
            this._native = native.streamCreate(
                selected,
                this._operation,
                this._level,
                this._lgwin,
                this._chunkSize,
                this._maxOutput,
                this._params,
                this._pledgedSrcSize
            );
        }

        _enqueue(chunks) {
            for (let index = 0; index < chunks.length; index += 1) {
                this._pendingChunks.push(chunks[index]);
            }
        }

        _failFlush(request, error) {
            if (!request) return;
            defer(() => {
                request.callback(normalizeError(error));
            });
        }

        _drain() {
            if (this._draining || this.destroyed) return;
            this._draining = true;
            try {
                let progressed = true;
                while (progressed && !this.destroyed) {
                    progressed = false;
                    while (this._pendingChunks.length > 0) {
                        const chunk = this._pendingChunks.shift();
                        if (!this.push(chunk)) return;
                        progressed = true;
                    }
                    if (!this.destroyed && this._native?.hasPendingOutput()) {
                        this._enqueue(
                            this._native.process(new Uint8Array(0), this._transformFlush)
                        );
                        progressed = true;
                        continue;
                    }
                    const callback = this._transformCallback;
                    if (callback) {
                        this._transformCallback = null;
                        callback();
                        progressed = true;
                    }
                    if (this._transformCallback !== null) {
                        // The callback synchronously queued another write whose
                        // own _drain was rejected by the reentrancy guard.
                        progressed = true;
                        continue;
                    }
                    const flush = this._activeFlush;
                    if (flush) {
                        this._activeFlush = null;
                        defer(() => {
                            if (this.destroyed) {
                                flush.callback(this._destroyError || new Error("stream destroyed"));
                            } else {
                                flush.callback();
                            }
                        });
                        progressed = true;
                    }
                }
            } finally {
                this._draining = false;
            }
        }

        _drainFinal() {
            if (this._finalDraining || this.destroyed) return;
            this._finalDraining = true;
            try {
                while (this._pendingChunks.length > 0) {
                    const chunk = this._pendingChunks.shift();
                    if (!this.push(chunk)) return;
                }
                if (!this._finalPushed) {
                    this._finalPushed = true;
                    this.push(null);
                }
                const callback = this._finishCallback;
                if (callback) {
                    this._finishCallback = null;
                    callback();
                }
            } finally {
                this._finalDraining = false;
            }
        }

        _read() {
            if (this._finalizing) this._drainFinal();
            else this._drain();
        }

        _transform(chunk, encoding, callback) {
            let bytes;
            try {
                bytes = streamBytes(chunk, encoding);
            } catch (error) {
                callback(error);
                return;
            }

            if (auto && !this._native) {
                this._autoBuffer.push(bytes);
                const combined = BufferClass.concat(this._autoBuffer);
                if (combined.length < 2) {
                    this._autoBuffer = [combined];
                    callback();
                    return;
                }
                this._autoBuffer = [];
                this._createNative(isGzip(combined) ? "gzip" : "deflate");
                bytes = combined;
            }

            if (bytes.length === 0 && this._flushRequest !== null) {
                const request = this._flushRequest;
                this._flushRequest = null;
                this._activeFlush = request;
                this._transformCallback = callback;
                try {
                    this._enqueue(this._native.flush(request.kind));
                    this._bytesWritten = this._native.bytesWritten();
                    this._drain();
                } catch (error) {
                    this._activeFlush = null;
                    this._transformCallback = null;
                    this._failFlush(request, error);
                    callback(normalizeError(error));
                }
                return;
            }

            if (bytes.length === 0) {
                callback();
                return;
            }

            this._transformCallback = callback;
            try {
                this._enqueue(this._native.process(bytes, this._transformFlush));
                this._bytesWritten = this._native.bytesWritten();
                this._drain();
            } catch (error) {
                this._transformCallback = null;
                const flush = this._activeFlush;
                this._activeFlush = null;
                this._failFlush(flush, error);
                callback(normalizeError(error));
            }
        }

        _flush(callback) {
            this._finishCallback = callback;
            this._finalizing = true;
            try {
                if (auto && !this._native) {
                    const combined = BufferClass.concat(this._autoBuffer);
                    this._autoBuffer = [];
                    if (combined.length === 0) {
                        this._finalPushed = true;
                        this.push(null);
                        this._finishCallback = null;
                        callback();
                        return;
                    }
                    this._createNative(isGzip(combined) ? "gzip" : "deflate");
                    this._enqueue(this._native.process(combined, constants.Z_NO_FLUSH));
                }
                this._enqueue(this._native.finish(this._finishFlush));
                this._bytesWritten = this._native.bytesWritten();
            } catch (error) {
                this._finishCallback = null;
                callback(normalizeError(error));
                return;
            }
            this._drainFinal();
        }

        flush(kind, callback) {
            const zstd = this._codec === "zstd";
            const defaultKind = zstd ? constants.ZSTD_e_flush : constants.Z_FULL_FLUSH;
            const maximumKind = zstd ? constants.ZSTD_e_end : constants.Z_FULL_FLUSH;
            if (typeof kind === "function") {
                callback = kind;
                kind = defaultKind;
            } else if (kind === undefined) {
                kind = defaultKind;
            }
            if (typeof callback !== "function") {
                throw invalidArgType("callback", "of type function", callback);
            }
            if (
                typeof kind !== "number" ||
                !Number.isInteger(kind) ||
                kind < constants.Z_NO_FLUSH ||
                kind > maximumKind
            ) {
                throw invalidValue(
                    "kind",
                    kind,
                    "supported flags are " + constants.Z_NO_FLUSH + " through " + maximumKind
                );
            }
            if (this.destroyed) {
                defer(() =>
                    callback(
                        streamModule.destroyedError
                            ? streamModule.destroyedError()
                            : new Error("Cannot call flush after a stream was destroyed")
                    )
                );
                return undefined;
            }
            if (
                this._flushRequest !== null ||
                this._activeFlush !== null ||
                this._finishCallback !== null
            ) {
                defer(() =>
                    callback(
                        codeError(
                            Error,
                            "ERR_STREAM_FLUSH",
                            "A flush is already pending on this stream"
                        )
                    )
                );
                return undefined;
            }
            if (auto && !this._native) {
                // A flush before any input cannot affect an undetected codec.
                defer(callback);
                return undefined;
            }
            this._flushRequest = { kind, callback };
            try {
                this.write(BufferClass.alloc(0));
            } catch (error) {
                this._flushRequest = null;
                defer(() => callback(normalizeError(error)));
            }
            return undefined;
        }

        _destroy(error, callback) {
            const pendingFlush = this._activeFlush || this._flushRequest;
            this._activeFlush = null;
            this._flushRequest = null;
            this._pendingChunks = [];
            this._transformCallback = null;
            this._finishCallback = null;
            if (pendingFlush) this._failFlush(pendingFlush, error || new Error("stream destroyed"));
            if (this._native) {
                this._bytesWritten = this._native.bytesWritten();
                try {
                    this._native.close();
                } catch (_) {
                    // The native engine is already unusable after an error.
                }
                this._native = null;
            }
            callback(error);
        }
    };
    Object.defineProperty(StreamClass, "name", {
        value: className,
        configurable: true,
    });
    return StreamClass;
}

const Deflate = makeStreamClass("deflate", "compress", "Deflate");
const DeflateRaw = makeStreamClass("raw", "compress", "DeflateRaw");
const Gzip = makeStreamClass("gzip", "compress", "Gzip");
const Inflate = makeStreamClass("deflate", "decompress", "Inflate");
const InflateRaw = makeStreamClass("raw", "decompress", "InflateRaw");
const Gunzip = makeStreamClass("gzip", "decompress", "Gunzip");
const Unzip = makeStreamClass("auto", "decompress", "Unzip");
const BrotliCompress = makeStreamClass("brotli", "compress", "BrotliCompress");
const BrotliDecompress = makeStreamClass("brotli", "decompress", "BrotliDecompress");
const ZstdCompress = makeStreamClass("zstd", "compress", "ZstdCompress");
const ZstdDecompress = makeStreamClass("zstd", "decompress", "ZstdDecompress");

function createDeflate(options) {
    return new Deflate(options);
}

function createDeflateRaw(options) {
    return new DeflateRaw(options);
}

function createGzip(options) {
    return new Gzip(options);
}

function createInflate(options) {
    return new Inflate(options);
}

function createInflateRaw(options) {
    return new InflateRaw(options);
}

function createGunzip(options) {
    return new Gunzip(options);
}

function createUnzip(options) {
    return new Unzip(options);
}

// ---------------------------------------------------------------------------
// Zstd convenience methods
// ---------------------------------------------------------------------------

function zstdCompressSync(data, options) {
    return runSync("compress", "zstd", data, options);
}

function zstdDecompressSync(data, options) {
    return runSync("decompress", "zstd", data, options);
}

function zstdCompress(data, options, callback) {
    return runAsync("compress", "zstd", data, options, callback);
}

function zstdDecompress(data, options, callback) {
    return runAsync("decompress", "zstd", data, options, callback);
}

function createZstdCompress(options) {
    return new ZstdCompress(options);
}

function createZstdDecompress(options) {
    return new ZstdDecompress(options);
}

// ---------------------------------------------------------------------------
// CRC-32
// ---------------------------------------------------------------------------

function crc32(data, value) {
    if (value === undefined) value = 0;
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw invalidArgType("value", "an integer", value);
    }
    const bytes = bytesFrom(data, undefined);
    return native.crc32(bytes, value >>> 0);
}

// ---------------------------------------------------------------------------
// Module object
// ---------------------------------------------------------------------------

const zlib = {};

zlib.constants = constants;
zlib.codes = codes;
zlib.deflateSync = deflateSync;
zlib.deflateRawSync = deflateRawSync;
zlib.gzipSync = gzipSync;
zlib.inflateSync = inflateSync;
zlib.inflateRawSync = inflateRawSync;
zlib.gunzipSync = gunzipSync;
zlib.unzipSync = unzipSync;
zlib.deflate = deflate;
zlib.deflateRaw = deflateRaw;
zlib.gzip = gzip;
zlib.inflate = inflate;
zlib.inflateRaw = inflateRaw;
zlib.gunzip = gunzip;
zlib.unzip = unzip;
zlib.createDeflate = createDeflate;
zlib.createDeflateRaw = createDeflateRaw;
zlib.createGzip = createGzip;
zlib.createInflate = createInflate;
zlib.createInflateRaw = createInflateRaw;
zlib.createGunzip = createGunzip;
zlib.createUnzip = createUnzip;
zlib.crc32 = crc32;

zlib.Deflate = Deflate;
zlib.DeflateRaw = DeflateRaw;
zlib.Gzip = Gzip;
zlib.Inflate = Inflate;
zlib.InflateRaw = InflateRaw;
zlib.Gunzip = Gunzip;
zlib.Unzip = Unzip;
zlib.BrotliCompress = BrotliCompress;
zlib.BrotliDecompress = BrotliDecompress;
zlib.ZstdCompress = ZstdCompress;
zlib.ZstdDecompress = ZstdDecompress;

zlib.zstdCompressSync = zstdCompressSync;
zlib.zstdDecompressSync = zstdDecompressSync;
zlib.zstdCompress = zstdCompress;
zlib.zstdDecompress = zstdDecompress;
zlib.createZstdCompress = createZstdCompress;
zlib.createZstdDecompress = createZstdDecompress;

const supported = new Set(native.supportedCodecs());
if (supported.has("brotli")) {
    zlib.brotliCompressSync = function brotliCompressSync(data, options) {
        return runSync("compress", "brotli", data, options);
    };
    zlib.brotliDecompressSync = function brotliDecompressSync(data, options) {
        return runSync("decompress", "brotli", data, options);
    };
    zlib.brotliCompress = function brotliCompress(data, options, callback) {
        return runAsync("compress", "brotli", data, options, callback);
    };
    zlib.brotliDecompress = function brotliDecompress(data, options, callback) {
        return runAsync("decompress", "brotli", data, options, callback);
    };
    zlib.createBrotliCompress = function createBrotliCompress(options) {
        return new BrotliCompress(options);
    };
    zlib.createBrotliDecompress = function createBrotliDecompress(options) {
        return new BrotliDecompress(options);
    };
}

// Node exposes the zlib and zstd constants as own properties of the module as
// well as through `zlib.constants`; Brotli constants stay constants-only.
for (const name of Object.keys(constants)) {
    if (name.startsWith("BROTLI_")) continue;
    if (!(name in zlib)) Object.defineProperty(zlib, name, { value: constants[name] });
}

export default zlib;
