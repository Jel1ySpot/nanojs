import { outOfRange, codedError, invalidArgType } from "../errors.js";
import { validateBoolean, validateInteger, validateNumber, validateObject } from "../validators.js";
import { constants } from "./constants.js";
import { bufferModule } from "../buffer.js";
export function number(value, name, min, max, fallback) {
    if ((value === undefined || Number.isNaN(value)) && fallback !== undefined) return fallback;
    validateNumber(value, name);
    if (!Number.isFinite(value)) throw outOfRange(name, "a finite number", value);
    if (value < min || value > max)
        throw outOfRange(name, ">= " + min + (max === Infinity ? "" : " and <= " + max), value);
    return value;
}
function dictionary(value) {
    if (value === undefined) return;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw invalidArgType(
        "options.dictionary",
        ["Buffer", "TypedArray", "DataView", "ArrayBuffer"],
        value
    );
}
function parameters(params, brotli, decompress) {
    if (params === undefined) return [];
    validateObject(params, "options.params", { allowArray: true });
    const seen = new Set(),
        pairs = [];
    const max = brotli ? (decompress ? 1 : 8) : decompress ? 100 : 402;
    for (const key of Object.keys(params)) {
        const id = Number(key);
        if (!Number.isInteger(id) || id < 0 || id > max || seen.has(id))
            throw codedError(
                brotli ? "ERR_BROTLI_INVALID_PARAM" : "ERR_ZSTD_INVALID_PARAM",
                key + " is not a valid " + (brotli ? "Brotli" : "zstd") + " parameter",
                RangeError
            );
        seen.add(id);
        const value = params[key];
        if (typeof value !== "boolean") validateNumber(value, "options.params[" + key + "]");
        pairs.push(id, value | 0);
    }
    return pairs;
}
export function resolveOptions(codec, operation, options, kMaxLength = bufferModule.kMaxLength) {
    const opts = options ?? {};
    const brotli = codec === "brotli",
        zstd = codec === "zstd",
        flate = !brotli && !zstd,
        decompress = operation === "decompress";
    if (opts.rejectGarbageAfterEnd !== undefined)
        validateBoolean(opts.rejectGarbageAfterEnd, "options.rejectGarbageAfterEnd");
    const maxOutput = number(
        opts.maxOutputLength,
        "options.maxOutputLength",
        1,
        kMaxLength,
        Math.min(kMaxLength, decompress ? 256 * 1024 * 1024 : 1024 * 1024 * 1024)
    );
    const chunkSize = number(
        opts.chunkSize,
        "options.chunkSize",
        64,
        Infinity,
        constants.Z_DEFAULT_CHUNK
    );
    const maxFlush = flate ? 5 : brotli ? 3 : 2;
    const flush = number(opts.flush, "options.flush", 0, maxFlush, 0);
    const finishFlush = number(opts.finishFlush, "options.finishFlush", 0, maxFlush, flate ? 4 : 2);
    const params = flate ? [] : parameters(opts.params, brotli, decompress);
    let level = -1,
        lgwin = 0,
        windowBits = 15,
        memLevel = 8,
        strategy = 0,
        pledgedSrcSize = -1;
    if (flate) {
        if (!(decompress && codec !== "raw" && opts.windowBits === 0))
            windowBits = number(
                opts.windowBits,
                "options.windowBits",
                codec === "gzip" && !decompress ? 9 : 8,
                15,
                15
            );
        level = number(opts.level, "options.level", -1, 9, -1);
        memLevel = number(opts.memLevel, "options.memLevel", 1, 9, 8);
        strategy = number(opts.strategy, "options.strategy", 0, 4, 0);
    } else if (brotli && !decompress) {
        level = Math.max(0, Math.min(11, opts.params?.[1] ?? opts.level ?? 11));
        lgwin = Math.min(24, Math.max(10, opts.params?.[2] ?? 22));
    } else if (zstd) {
        level = Number(opts.level ?? constants.ZSTD_CLEVEL_DEFAULT) | 0;
        if (opts.pledgedSrcSize !== undefined) {
            validateInteger(opts.pledgedSrcSize, "options.pledgedSrcSize", 0);
            pledgedSrcSize = opts.pledgedSrcSize;
        }
        if (opts.windowBits !== undefined) {
            validateInteger(opts.windowBits, "options.windowBits");
            params.unshift(
                decompress ? constants.ZSTD_d_windowLogMax : constants.ZSTD_c_windowLog,
                opts.windowBits
            );
        }
    }
    return {
        level,
        lgwin,
        windowBits,
        memLevel,
        strategy,
        chunkSize: Math.min(Math.trunc(chunkSize), 16777216),
        maxOutput,
        params,
        pledgedSrcSize,
        flush,
        finishFlush,
        maxFlush,
        dictionary: dictionary(opts.dictionary),
        rejectGarbageAfterEnd: opts.rejectGarbageAfterEnd ?? false,
    };
}
