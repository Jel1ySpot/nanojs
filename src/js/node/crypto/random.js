import { outOfRange, codedError, invalidArgType } from "../errors.js";
import { validateBoolean, validateNumber, validateInt32, validateObject } from "../validators.js";
import runtime from "njs:native/runtime";
import native from "njs:native/crypto";
import { initResource, deliverResource } from "../async_context.js";
import { bufferView, elementSize } from "../../byte_views.js";
import {
    defer,
    MAX_LENGTH,
    toBuffer,
    validateSize,
    bytesToBigInt,
    bigIntToBytes,
} from "./common.js";
import { toArrayBuffer } from "./kdf.js";

function randomBytes(size, callback) {
    if (callback !== undefined && typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const length = validateSize(size, "size");
    if (callback === undefined) {
        return toBuffer(native.randomBytes(length));
    }
    const frame = initResource("RANDOMBYTESREQUEST", {});
    try {
        const bytes = toBuffer(native.randomBytes(length));
        defer(() => deliverResource(frame, callback, [null, bytes]));
    } catch (error) {
        defer(() => deliverResource(frame, callback, [error]));
    }
    return undefined;
}

function fillRange(buffer, offset, size) {
    const view = bufferView(buffer);
    if (!view)
        throw invalidArgType("buf", ["ArrayBuffer", "Buffer", "TypedArray", "DataView"], buffer);
    const width = elementSize(buffer);
    const limit = view.length / width;
    if (offset === undefined) offset = 0;
    validateNumber(offset, "offset", 0, limit);
    if (size === undefined) size = limit - offset;
    validateNumber(size, "size", 0, MAX_LENGTH / width);
    const start = Math.trunc(offset * width),
        count = Math.trunc(size * width);
    if (start + count > view.length)
        throw outOfRange("size + offset", "<= " + view.length, start + count);
    return new Uint8Array(view.buffer, view.byteOffset + start, count);
}
function randomFillSync(buffer, offset, size) {
    const view = fillRange(buffer, offset, size);
    if (view.length) {
        runtime.traceSyncIo?.();
        native.randomFill(view);
    }
    return buffer;
}

function randomFill(buffer, offset, size, callback) {
    let start = offset;
    let count = size;
    let done = callback;
    if (typeof start === "function") {
        done = start;
        start = undefined;
        count = undefined;
    } else if (typeof count === "function") {
        done = count;
        count = undefined;
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    const view = fillRange(buffer, start, count);
    const frame = initResource("RANDOMBYTESREQUEST", {});
    defer(() => {
        try {
            if (view.length) native.randomFill(view);
        } catch (error) {
            deliverResource(frame, done, [error]);
            return;
        }
        deliverResource(frame, done, [null, buffer]);
    });
    return undefined;
}

function randomUUID(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "of type object", options);
    }
    if (options?.disableEntropyCache !== undefined)
        validateBoolean(options.disableEntropyCache, "options.disableEntropyCache");
    const bytes = native.randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return formatUuid(bytes);
}

function formatUuid(bytes) {
    const HEX = "0123456789abcdef";
    let output = "";
    for (let index = 0; index < 16; index += 1) {
        if (index === 4 || index === 6 || index === 8 || index === 10) output += "-";
        output += HEX[bytes[index] >>> 4] + HEX[bytes[index] & 0x0f];
    }
    return output;
}

function randomUUIDv7(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "of type object", options);
    }
    if (options?.disableEntropyCache !== undefined)
        validateBoolean(options.disableEntropyCache, "options.disableEntropyCache");
    const bytes = native.randomBytes(16);
    let timestamp = Date.now();
    for (let index = 5; index >= 0; index -= 1) {
        bytes[index] = timestamp % 256;
        timestamp = Math.floor(timestamp / 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return formatUuid(bytes);
}

function randomInt(min, max, callback) {
    let low = min;
    let high = max;
    let done = callback;
    if (typeof high === "function") {
        done = high;
        high = undefined;
    }
    const implicitMin = high === undefined;
    if (implicitMin) {
        high = low;
        low = 0;
    }
    if (typeof low !== "number" || !Number.isSafeInteger(low)) {
        throw invalidArgType("min", "a safe integer", low);
    }
    if (typeof high !== "number" || !Number.isSafeInteger(high)) {
        throw invalidArgType("max", "a safe integer", high);
    }
    if (high <= low) {
        throw outOfRange("max", `greater than the value of "min" (${low})`, high);
    }
    if (high - low > 281474976710655) {
        throw outOfRange(implicitMin ? "max" : "max - min", "<= 281474976710655", high - low);
    }
    if (done === undefined || done === null) {
        return native.randomInt(low, high);
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    defer(() => {
        try {
            done(null, native.randomInt(low, high));
        } catch (error) {
            done(error);
        }
    });
    return undefined;
}
function primeChecks(options) {
    const opts = options === undefined ? {} : options;
    validateObject(opts, "options");
    const { checks = 0 } = opts;
    validateInt32(checks, "options.checks", 0);
    return { opts, checks };
}

function candidateBytes(candidate) {
    if (typeof candidate === "bigint") {
        if (candidate < 0n) throw outOfRange("candidate", ">= 0", candidate);
        return bigIntToBytes(candidate);
    }
    const view = bufferView(candidate);
    if (view === null) {
        throw invalidArgType(
            "candidate",
            "of type bigint or an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            candidate
        );
    }
    if (view.length >= 2 ** 26) throw codedError("ERR_OSSL_BN_BIGNUM_TOO_LONG", "bignum too long");
    return view;
}

function checkPrimeSync(candidate, options) {
    const { checks } = primeChecks(options);
    return native.checkPrime(candidateBytes(candidate), checks);
}

function checkPrime(candidate, options, callback) {
    let opts = options;
    let done = callback;
    if (typeof opts === "function") {
        done = opts;
        opts = undefined;
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    const { checks } = primeChecks(opts);
    const bytes = candidateBytes(candidate);
    if (typeof native.checkPrimeAsync === "function") {
        native.checkPrimeAsync(bytes, checks).then(
            (value) => done(null, value),
            (error) => done(error)
        );
        return undefined;
    }
    defer(() => {
        try {
            done(null, native.checkPrime(bytes, checks));
        } catch (error) {
            done(error);
        }
    });
    return undefined;
}

function primeOptionBytes(value, name) {
    if (value === undefined) return;
    if (typeof value === "bigint") {
        if (value < 0n) throw outOfRange(name, ">= 0", value);
        return bigIntToBytes(value);
    }
    const view = bufferView(value);
    if (!view)
        throw invalidArgType(
            name,
            ["bigint", "ArrayBuffer", "Buffer", "TypedArray", "DataView"],
            value
        );
    return view;
}
function generatePrimeOptions(size, options = {}) {
    validateObject(options, "options");
    const { safe = false, bigint = false } = options;
    validateBoolean(safe, "options.safe");
    validateBoolean(bigint, "options.bigint");
    const add = primeOptionBytes(options.add, "options.add");
    const rem = primeOptionBytes(options.rem, "options.rem");
    if (add !== undefined) {
        const n = bytesToBigInt(add);
        if (n === 0n || n.toString(2).length > size)
            throw codedError("ERR_OUT_OF_RANGE", "invalid options.add", RangeError);
        if (rem !== undefined && bytesToBigInt(rem) >= n)
            throw codedError("ERR_OUT_OF_RANGE", "invalid options.rem", RangeError);
    }
    return { safe, bigint, add, rem };
}
function generatePrimeSync(size, options) {
    if (typeof size !== "number" || !Number.isInteger(size)) {
        throw invalidArgType("size", "of type number", size);
    }
    if (size < 1 || size > MAX_LENGTH) {
        throw outOfRange("size", ">= 1 && <= " + MAX_LENGTH, size);
    }
    if (size === 1) {
        throw codedError("ERR_OSSL_BN_BITS_TOO_SMALL", "bits too small");
    }
    const opts = generatePrimeOptions(size, options);
    const bytes = native.generatePrime(size, opts.safe, opts.add, opts.rem);
    return opts.bigint ? bytesToBigInt(bytes) : toArrayBuffer(new Uint8Array(bytes));
}

function generatePrime(size, options, callback) {
    let opts = options;
    let done = callback;
    if (typeof opts === "function") {
        done = opts;
        opts = undefined;
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    if (typeof size !== "number" || !Number.isInteger(size)) {
        throw invalidArgType("size", "of type number", size);
    }
    if (size < 1 || size > MAX_LENGTH) {
        throw outOfRange("size", ">= 1 && <= " + MAX_LENGTH, size);
    }
    if (size === 1) {
        throw codedError("ERR_OSSL_BN_BITS_TOO_SMALL", "bits too small");
    }
    const normalized = generatePrimeOptions(size, opts);
    const finish = (bytes) =>
        done(null, normalized.bigint ? bytesToBigInt(bytes) : toArrayBuffer(new Uint8Array(bytes)));
    if (typeof native.generatePrimeAsync === "function") {
        native
            .generatePrimeAsync(size, normalized.safe, normalized.add, normalized.rem)
            .then(finish, done);
        return undefined;
    }
    defer(() => {
        try {
            finish(native.generatePrime(size, normalized.safe, normalized.add, normalized.rem));
        } catch (error) {
            done(error);
        }
    });
    return undefined;
}

export {
    randomBytes,
    randomFillSync,
    randomFill,
    randomUUID,
    randomUUIDv7,
    randomInt,
    checkPrimeSync,
    checkPrime,
    generatePrimeSync,
    generatePrime,
};
