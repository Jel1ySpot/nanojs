(function bootstrapCrypto() {
"use strict";

const njs = globalThis.njs;
const codec = globalThis.__njs_codec;
const BufferClass = globalThis.Buffer;
if (!njs || !njs.crypto) {
    throw new Error("nanojs:node:crypto requires the native crypto bridge");
}
if (!codec || typeof BufferClass !== "function") {
    throw new Error("nanojs:node:crypto requires the node bootstrap");
}
if (!njs.process || typeof njs.process.nextTick !== "function") {
    throw new Error("nanojs:node:crypto requires process.nextTick");
}

const native = njs.crypto;
const defer = njs.process.nextTick;
const MAX_LENGTH = 2147483647;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function codeError(ErrorType, code, message) {
    const error = new ErrorType(message);
    if (code) error.code = code;
    return error;
}

function describe(value) {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const type = typeof value;
    if (type === "number" || type === "boolean" || type === "bigint") {
        return "type " + type + " (" + String(value) + ")";
    }
    if (type === "string") return "type string ('" + value + "')";
    if (type === "symbol") return "type symbol";
    if (type === "function") return "function " + (value.name || "<anonymous>");
    const constructor = value.constructor;
    const name = constructor && constructor.name ? constructor.name : "Object";
    return "an instance of " + name;
}

function invalidArgType(name, expected, actual) {
    return codeError(
        TypeError,
        "ERR_INVALID_ARG_TYPE",
        'The "' + name + '" argument must be ' + expected + ". Received " + describe(actual),
    );
}

function outOfRange(name, range, value) {
    return codeError(
        RangeError,
        "ERR_OUT_OF_RANGE",
        'The value of "' + name + '" is out of range. It must be ' + range +
            ". Received " + String(value),
    );
}

function finalizedError() {
    return codeError(Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
}

// ---------------------------------------------------------------------------
// Input conversion
// ---------------------------------------------------------------------------

// Returns a byte view over the exact ArrayBuffer range, or null.
function bufferView(value) {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return null;
}

function toBuffer(bytes) {
    // Share the native Uint8Array's backing store instead of copying.
    return BufferClass.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function updateBytes(data, inputEncoding, argumentName) {
    if (typeof data === "string") return codec.encodeString(data, inputEncoding);
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    throw invalidArgType(
        argumentName,
        "of type string or an instance of Buffer, TypedArray, or DataView",
        data,
    );
}

function validateSize(value, name) {
    if (typeof value !== "number") {
        throw invalidArgType(name, "of type number", value);
    }
    if (!Number.isFinite(value)) {
        throw outOfRange(name, ">= 0 && <= " + MAX_LENGTH, value);
    }
    const size = Math.trunc(value);
    if (size < 0 || size > MAX_LENGTH) {
        throw outOfRange(name, ">= 0 && <= " + MAX_LENGTH, value);
    }
    return size;
}

// ---------------------------------------------------------------------------
// Big integers and key material
// ---------------------------------------------------------------------------

function bytesToBigInt(bytes) {
    const view = bufferView(bytes);
    if (view === null || view.byteLength === 0) return 0n;
    return BigInt("0x" + BufferClass.from(view).toString("hex"));
}

function bigIntToBytes(value, length) {
    let hex = value.toString(16);
    if (hex.length % 2 !== 0) hex = "0" + hex;
    let bytes = hex.length === 0 || value === 0n
        ? new Uint8Array(0)
        : codec.encodeString(hex, "hex");
    if (length === undefined) return bytes;
    if (bytes.byteLength > length) {
        bytes = bytes.subarray(bytes.byteLength - length);
    } else if (bytes.byteLength < length) {
        const padded = new Uint8Array(length);
        padded.set(bytes, length - bytes.byteLength);
        bytes = padded;
    }
    return new Uint8Array(bytes);
}

function modPow(base, exponent, modulus) {
    if (modulus <= 0n) throw new RangeError("The modulus must be positive");
    let result = 1n;
    let factor = base % modulus;
    let power = exponent;
    while (power > 0n) {
        if (power & 1n) result = (result * factor) % modulus;
        factor = (factor * factor) % modulus;
        power >>= 1n;
    }
    return result;
}

function bitLength(value) {
    if (value <= 0n) return 0;
    return value.toString(2).length;
}

function cryptoKeyStateOf(value) {
    if (typeof globalThis.__njs_crypto_key_state !== "function") return null;
    return globalThis.__njs_crypto_key_state(value);
}

function secretKeyBytes(value) {
    const state = keyObjectStates.get(value);
    if (state && state.type === "secret") return new Uint8Array(state.secret);
    const cryptoState = cryptoKeyStateOf(value);
    if (cryptoState && cryptoState.type === "secret" && cryptoState.raw) {
        return new Uint8Array(cryptoState.raw);
    }
    return null;
}

// ---------------------------------------------------------------------------
// Hash and HMAC objects
// ---------------------------------------------------------------------------

class HashBase {
    constructor(handle) {
        this._handle = handle;
        this._finalized = false;
    }

    update(data, inputEncoding) {
        if (this._finalized) throw finalizedError();
        this._handle.update(updateBytes(data, inputEncoding, "data"));
        return this;
    }

    digest(encoding) {
        if (this._finalized) throw finalizedError();
        this._finalized = true;
        const buffer = toBuffer(this._handle.digest());
        if (encoding === undefined || encoding === null) return buffer;
        try {
            return buffer.toString(encoding);
        } catch (_) {
            // Node falls back to a Buffer for an unknown output encoding.
            return buffer;
        }
    }

}

class Hash extends HashBase {
    constructor(algorithm) {
        if (typeof algorithm === "string") {
            super(native.hashCreate(canonicalAlgorithm(algorithm, false)));
        } else {
            super(algorithm);
        }
    }

    copy() {
        if (this._finalized) throw finalizedError();
        return new Hash(this._handle.copy());
    }
}

class Hmac extends HashBase {
    constructor(algorithm, key, options) {
        if (typeof algorithm === "string") {
            super(hmacHandleFrom(algorithm, key, options));
        } else {
            super(algorithm);
        }
    }

    digest(encoding) {
        if (this._finalized) {
            // Node returns an empty Buffer/string for a repeated HMAC digest
            // instead of raising ERR_CRYPTO_HASH_FINALIZED.
            const buffer = BufferClass.alloc(0);
            if (encoding === undefined || encoding === null) return buffer;
            try {
                return buffer.toString(encoding);
            } catch (_) {
                return buffer;
            }
        }
        return super.digest(encoding);
    }
}

function canonicalAlgorithm(algorithm, hmac) {
    if (typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    const canonical = native.canonicalAlgorithm(algorithm);
    if (canonical === null || canonical === undefined) {
        if (hmac) {
            throw codeError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", "Invalid digest: " + algorithm);
        }
        throw new Error("Digest method not supported");
    }
    return canonical;
}

function createHash(algorithm, options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "of type object", options);
    }
    return new Hash(native.hashCreate(canonicalAlgorithm(algorithm, false)));
}

function hmacHandleFrom(algorithm, key, options) {
    const canonical = canonicalAlgorithm(algorithm, true);
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "of type object", options);
    }
    let bytes;
    if (typeof key === "string") {
        bytes = codec.encodeString(key, options && options.encoding);
    } else {
        bytes = secretKeyBytes(key);
        if (bytes === null) bytes = bufferView(key);
    }
    if (bytes === null) {
        throw invalidArgType(
            "key",
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey",
            key,
        );
    }
    return native.hmacCreate(canonical, bytes);
}

function createHmac(algorithm, key, options) {
    return new Hmac(hmacHandleFrom(algorithm, key, options));
}

// ---------------------------------------------------------------------------
// Random data
// ---------------------------------------------------------------------------

function randomBytes(size, callback) {
    if (callback !== undefined && typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const length = validateSize(size, "size");
    if (callback === undefined) {
        return toBuffer(native.randomBytes(length));
    }
    try {
        const bytes = toBuffer(native.randomBytes(length));
        defer(() => callback(null, bytes));
    } catch (error) {
        defer(() => callback(error));
    }
    return undefined;
}

function fillRange(view, offset, size) {
    const start = offset === undefined ? 0 : Math.trunc(Number(offset));
    if (!Number.isFinite(start) || start < 0 || start > view.length) {
        throw outOfRange("offset", ">= 0 && <= " + view.length, offset);
    }
    const count = size === undefined ? view.length - start : Math.trunc(Number(size));
    if (!Number.isFinite(count) || count < 0 || count > MAX_LENGTH) {
        throw outOfRange("size", ">= 0 && <= " + MAX_LENGTH, size);
    }
    if (start + count > view.length) {
        throw outOfRange("size + offset", "<= " + view.length, start + count);
    }
    return [start, count];
}

function randomFillSync(buffer, offset, size) {
    const view = bufferView(buffer);
    if (view === null) {
        throw invalidArgType(
            "buf",
            "an instance of ArrayBuffer or ArrayBufferView",
            buffer,
        );
    }
    const [start, count] = fillRange(view, offset, size);
    if (count > 0) {
        native.randomFill(view.subarray(start, start + count));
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
    const view = bufferView(buffer);
    if (view === null) {
        throw invalidArgType(
            "buf",
            "an instance of ArrayBuffer or ArrayBufferView",
            buffer,
        );
    }
    const [rangeStart, rangeCount] = fillRange(view, start, count);
    defer(() => {
        try {
            if (rangeCount > 0) {
                native.randomFill(view.subarray(rangeStart, rangeStart + rangeCount));
            }
            done(null);
        } catch (error) {
            done(error);
        }
    });
    return undefined;
}

function randomUUID(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "of type object", options);
    }
    const bytes = native.randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const HEX = "0123456789abcdef";
    let output = "";
    for (let index = 0; index < 16; index += 1) {
        if (index === 4 || index === 6 || index === 8 || index === 10) output += "-";
        output += HEX[bytes[index] >>> 4] + HEX[bytes[index] & 0x0f];
    }
    return output;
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

// ---------------------------------------------------------------------------
// Key derivation and random integers
// ---------------------------------------------------------------------------

function deriveBytes(value, name) {
    if (typeof value === "string") return codec.encodeString(value, "utf8");
    const view = bufferView(value);
    if (view !== null) return view;
    throw invalidArgType(
        name,
        "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
        value,
    );
}

function checkIterations(value) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2147483647) {
        throw outOfRange("iterations", ">= 1 && <= 2147483647", value);
    }
    return value;
}

function checkKeylen(value) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_LENGTH) {
        throw outOfRange("keylen", ">= 0 && <= " + MAX_LENGTH, value);
    }
    return value;
}

function checkDigest(value) {
    if (typeof value !== "string") {
        throw invalidArgType("digest", "of type string", value);
    }
    const canonical = native.canonicalAlgorithm(value);
    if (canonical === null || canonical === undefined) {
        throw codeError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", "Invalid digest: " + value);
    }
    return canonical;
}

function pbkdf2Sync(password, salt, iterations, keylen, digest) {
    const passwordBytes = deriveBytes(password, "password");
    const saltBytes = deriveBytes(salt, "salt");
    const iterationCount = checkIterations(iterations);
    const length = checkKeylen(keylen);
    const algorithm = checkDigest(digest);
    return toBuffer(native.pbkdf2(passwordBytes, saltBytes, iterationCount, length, algorithm));
}

function pbkdf2(password, salt, iterations, keylen, digest, callback) {
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const passwordBytes = deriveBytes(password, "password");
    const saltBytes = deriveBytes(salt, "salt");
    const iterationCount = checkIterations(iterations);
    const length = checkKeylen(keylen);
    const algorithm = checkDigest(digest);
    if (typeof native.pbkdf2Async === "function") {
        native.pbkdf2Async(passwordBytes, saltBytes, iterationCount, length, algorithm,
            (bytes) => callback(null, toBuffer(bytes)),
            (error) => callback(error));
        return undefined;
    }
    defer(() => {
        try {
            callback(null, toBuffer(native.pbkdf2(
                passwordBytes, saltBytes, iterationCount, length, algorithm,
            )));
        } catch (error) {
            callback(error);
        }
    });
    return undefined;
}

const DIGEST_LENGTHS = { sha1: 20, sha256: 32, sha384: 48, sha512: 64 };

function checkHkdfLength(algorithm, keylen) {
    const maximum = 255 * DIGEST_LENGTHS[algorithm];
    if (keylen > maximum) {
        throw codeError(RangeError, "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length");
    }
    return keylen;
}

function toArrayBuffer(bytes) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function hkdfSync(digest, ikm, salt, info, keylen) {
    const algorithm = checkDigest(digest);
    const ikmBytes = deriveBytes(ikm, "ikm");
    const saltBytes = deriveBytes(salt, "salt");
    const infoBytes = deriveBytes(info, "info");
    const length = checkHkdfLength(algorithm, checkKeylen(keylen));
    return toArrayBuffer(native.hkdf(algorithm, ikmBytes, saltBytes, infoBytes, length));
}

function hkdf(digest, ikm, salt, info, keylen, callback) {
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const algorithm = checkDigest(digest);
    const ikmBytes = deriveBytes(ikm, "ikm");
    const saltBytes = deriveBytes(salt, "salt");
    const infoBytes = deriveBytes(info, "info");
    const length = checkHkdfLength(algorithm, checkKeylen(keylen));
    if (typeof native.hkdfAsync === "function") {
        native.hkdfAsync(algorithm, ikmBytes, saltBytes, infoBytes, length,
            (bytes) => callback(null, toArrayBuffer(bytes)),
            (error) => callback(error));
        return undefined;
    }
    defer(() => {
        try {
            callback(null, toArrayBuffer(native.hkdf(
                algorithm, ikmBytes, saltBytes, infoBytes, length,
            )));
        } catch (error) {
            callback(error);
        }
    });
    return undefined;
}

function randomInt(min, max, callback) {
    let low = min;
    let high = max;
    let done = callback;
    if (typeof high === "function") {
        done = high;
        high = undefined;
    }
    if (high === undefined) {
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
        throw outOfRange("max", "> min", high);
    }
    if (high - low > 281474976710655) {
        throw outOfRange("max - min", "<= 281474976710655", high - low);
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

// ---------------------------------------------------------------------------
// Password hashing and primes
// ---------------------------------------------------------------------------

function checkDerivedLength(value, name) {
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw invalidArgType(name, "of type number", value);
    }
    if (value < 0 || value > MAX_LENGTH) {
        throw outOfRange(name, ">= 0 && <= " + MAX_LENGTH, value);
    }
    return value;
}

function normalizeScryptOptions(options) {
    const opts = options === undefined || options === null ? {} : options;
    if (typeof opts !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    const N = opts.N === undefined ? 16384 : opts.N;
    const r = opts.r === undefined ? 8 : opts.r;
    const p = opts.p === undefined ? 1 : opts.p;
    const maxmem = opts.maxmem === undefined ? 32 * 1024 * 1024 : opts.maxmem;
    if (typeof N !== "number" || !Number.isInteger(N) || N < 2 || !(N > 0) || (N & (N - 1)) !== 0) {
        throw codeError(
            TypeError,
            "ERR_CRYPTO_INVALID_SCRYPT_PARAMS",
            "Invalid scrypt params: N must be a power of two greater than 1",
        );
    }
    if (typeof r !== "number" || !Number.isInteger(r) || r < 1) {
        throw codeError(
            TypeError,
            "ERR_CRYPTO_INVALID_SCRYPT_PARAMS",
            "Invalid scrypt params: r must be a positive integer",
        );
    }
    if (typeof p !== "number" || !Number.isInteger(p) || p < 1) {
        throw codeError(
            TypeError,
            "ERR_CRYPTO_INVALID_SCRYPT_PARAMS",
            "Invalid scrypt params: p must be a positive integer",
        );
    }
    if (typeof maxmem !== "number" || !Number.isInteger(maxmem) || maxmem < 0) {
        throw codeError(
            TypeError,
            "ERR_CRYPTO_INVALID_SCRYPT_PARAMS",
            "Invalid scrypt params: maxmem must be a non-negative integer",
        );
    }
    return { N, r, p, maxmem };
}

function scryptSync(password, salt, keylen, options) {
    const passwordBytes = deriveBytes(password, "password");
    const saltBytes = deriveBytes(salt, "salt");
    const length = checkDerivedLength(keylen, "keylen");
    const opts = normalizeScryptOptions(options);
    return toBuffer(native.scrypt(
        passwordBytes,
        saltBytes,
        length,
        opts.N,
        opts.r,
        opts.p,
        opts.maxmem,
    ));
}

function scrypt(password, salt, keylen, options, callback) {
    let opts = options;
    let done = callback;
    if (typeof opts === "function") {
        done = opts;
        opts = undefined;
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    const passwordBytes = deriveBytes(password, "password");
    const saltBytes = deriveBytes(salt, "salt");
    const length = checkDerivedLength(keylen, "keylen");
    const normalized = normalizeScryptOptions(opts);
    if (typeof native.scryptAsync === "function") {
        native.scryptAsync(
            passwordBytes,
            saltBytes,
            length,
            normalized.N,
            normalized.r,
            normalized.p,
            normalized.maxmem,
            (bytes) => done(null, toBuffer(bytes)),
            (error) => done(error),
        );
        return undefined;
    }
    defer(() => {
        try {
            done(null, toBuffer(native.scrypt(
                passwordBytes,
                saltBytes,
                length,
                normalized.N,
                normalized.r,
                normalized.p,
                normalized.maxmem,
            )));
        } catch (error) {
            done(error);
        }
    });
    return undefined;
}

function argon2Options(algorithm, parameters) {
    if (typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    const name = algorithm.toLowerCase();
    if (name !== "argon2d" && name !== "argon2i" && name !== "argon2id") {
        throw codeError(
            TypeError,
            "ERR_INVALID_ARG_VALUE",
            "The argument 'algorithm' must be one of: 'argon2d', 'argon2i', 'argon2id'. Received '" +
                algorithm + "'",
        );
    }
    if (parameters === null || typeof parameters !== "object") {
        throw invalidArgType("parameters", "of type object", parameters);
    }
    const message = typeof parameters.message === "string"
        ? codec.encodeString(parameters.message, "utf8")
        : deriveBytes(parameters.message, "message");
    const nonce = bufferView(parameters.nonce);
    if (nonce === null) {
        throw invalidArgType(
            "parameters.nonce",
            "an instance of Buffer, TypedArray, or DataView",
            parameters.nonce,
        );
    }
    if (nonce.byteLength < 8) {
        throw codeError(
            RangeError,
            "ERR_OUT_OF_RANGE",
            "The value of \"parameters.nonce\" is out of range. It must be >= 8 bytes",
        );
    }
    const check = (value, label, minimum) => {
        if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) {
            throw codeError(
                RangeError,
                "ERR_OUT_OF_RANGE",
                "The value of \"parameters." + label + "\" is out of range. It must be >= " + minimum,
            );
        }
        return value;
    };
    const parallelism = check(
        parameters.parallelism === undefined ? 1 : parameters.parallelism,
        "parallelism",
        1,
    );
    const tagLength = check(
        parameters.tagLength === undefined ? 32 : parameters.tagLength,
        "tagLength",
        4,
    );
    const memory = check(
        parameters.memory === undefined ? 65536 : parameters.memory,
        "memory",
        8,
    );
    const passes = check(
        parameters.passes === undefined ? 3 : parameters.passes,
        "passes",
        1,
    );
    const secret = parameters.secret === undefined
        ? new Uint8Array(0)
        : deriveBytes(parameters.secret, "parameters.secret");
    const associatedData = parameters.associatedData === undefined
        ? new Uint8Array(0)
        : deriveBytes(parameters.associatedData, "parameters.associatedData");
    return {
        name,
        message,
        nonce,
        parallelism,
        tagLength,
        memory,
        passes,
        secret,
        associatedData,
    };
}

function argon2Sync(algorithm, parameters) {
    const opts = argon2Options(algorithm, parameters);
    return toBuffer(native.argon2(
        opts.name,
        opts.message,
        opts.nonce,
        opts.parallelism,
        opts.tagLength,
        opts.memory,
        opts.passes,
        opts.secret,
        opts.associatedData,
    ));
}

function argon2(algorithm, parameters, callback) {
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const opts = argon2Options(algorithm, parameters);
    if (typeof native.argon2Async === "function") {
        native.argon2Async(
            opts.name,
            opts.message,
            opts.nonce,
            opts.parallelism,
            opts.tagLength,
            opts.memory,
            opts.passes,
            opts.secret,
            opts.associatedData,
            (bytes) => callback(null, toBuffer(bytes)),
            (error) => callback(error),
        );
        return undefined;
    }
    defer(() => {
        try {
            callback(null, toBuffer(native.argon2(
                opts.name,
                opts.message,
                opts.nonce,
                opts.parallelism,
                opts.tagLength,
                opts.memory,
                opts.passes,
                opts.secret,
                opts.associatedData,
            )));
        } catch (error) {
            callback(error);
        }
    });
    return undefined;
}

function primeChecks(options) {
    const opts = options === undefined || options === null ? {} : options;
    if (typeof opts !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    const checks = opts.checks === undefined ? 1 : opts.checks;
    if (typeof checks !== "number" || !Number.isInteger(checks) || checks < 0) {
        throw outOfRange("options.checks", ">= 0", checks);
    }
    return { opts, checks };
}

function candidateBytes(candidate) {
    if (typeof candidate === "bigint") {
        return bigIntToBytes(candidate);
    }
    const view = bufferView(candidate);
    if (view === null) {
        throw invalidArgType(
            "candidate",
            "of type bigint or an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            candidate,
        );
    }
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
        native.checkPrimeAsync(
            bytes,
            checks,
            (value) => done(null, value),
            (error) => done(error),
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
    if (value === undefined) return undefined;
    if (typeof value === "bigint") return bigIntToBytes(value);
    if (typeof value === "number" && Number.isInteger(value)) {
        return bigIntToBytes(BigInt(value));
    }
    const view = bufferView(value);
    if (view !== null) return view;
    throw invalidArgType(
        name,
        "of type bigint, number, or an instance of Buffer, TypedArray, or DataView",
        value,
    );
}

function generatePrimeOptions(options) {
    const { opts, checks } = primeChecks(options);
    const size = opts.size;
    const add = primeOptionBytes(opts.add, "options.add");
    const rem = primeOptionBytes(opts.rem, "options.rem");
    return {
        safe: Boolean(opts.safe),
        bigint: Boolean(opts.bigint),
        add,
        rem,
        checks,
        size,
    };
}

function generatePrimeSync(size, options) {
    if (typeof size !== "number" || !Number.isInteger(size)) {
        throw invalidArgType("size", "of type number", size);
    }
    if (size < 1 || size > MAX_LENGTH) {
        throw outOfRange("size", ">= 1 && <= " + MAX_LENGTH, size);
    }
    if (size === 1) {
        throw codeError(Error, "ERR_OSSL_BN_BITS_TOO_SMALL", "bits too small");
    }
    const opts = generatePrimeOptions(options);
    const bytes = native.generatePrime(size, opts.safe, opts.add, opts.rem, opts.checks);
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
        throw codeError(Error, "ERR_OSSL_BN_BITS_TOO_SMALL", "bits too small");
    }
    const normalized = generatePrimeOptions(opts);
    const finish = (bytes) => done(
        null,
        normalized.bigint ? bytesToBigInt(bytes) : toArrayBuffer(new Uint8Array(bytes)),
    );
    if (typeof native.generatePrimeAsync === "function") {
        native.generatePrimeAsync(
            size,
            normalized.safe,
            normalized.add,
            normalized.rem,
            normalized.checks,
            finish,
            done,
        );
        return undefined;
    }
    defer(() => {
        try {
            finish(native.generatePrime(
                size,
                normalized.safe,
                normalized.add,
                normalized.rem,
                normalized.checks,
            ));
        } catch (error) {
            done(error);
        }
    });
    return undefined;
}

// ---------------------------------------------------------------------------
// AES-GCM ciphers
// ---------------------------------------------------------------------------

const GCM_ALGORITHMS = {
    "aes-128-gcm": 16,
    "aes128-gcm": 16,
    "id-aes128-gcm": 16,
    "aes-256-gcm": 32,
    "aes256-gcm": 32,
    "id-aes256-gcm": 32,
};
const AUTH_TAG_LENGTH = 16;

function normalizeCipherAlgorithm(algorithm) {
    if (typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    const normalized = algorithm.toLowerCase();
    if (!(normalized in GCM_ALGORITHMS)) {
        throw codeError(Error, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
    }
    return normalized;
}

function normalizeKey(algorithm, key) {
    let bytes;
    if (typeof key === "string") {
        bytes = codec.encodeString(key, "utf8");
    } else {
        bytes = secretKeyBytes(key);
        if (bytes === null) bytes = bufferView(key);
    }
    if (bytes === null) {
        throw invalidArgType(
            "key",
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, or KeyObject",
            key,
        );
    }
    if (bytes.byteLength !== GCM_ALGORITHMS[algorithm]) {
        throw codeError(RangeError, "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length");
    }
    return new Uint8Array(bytes);
}

function normalizeIv(iv) {
    let bytes;
    if (typeof iv === "string") {
        bytes = codec.encodeString(iv, "utf8");
    } else {
        bytes = bufferView(iv);
    }
    if (bytes === null) {
        throw invalidArgType(
            "iv",
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            iv,
        );
    }
    // ring implements GCM with its native 96-bit nonce length. Node can derive
    // other IV lengths internally; this layer rejects them instead of running
    // a different construction under the same algorithm name.
    if (bytes.byteLength !== 12) {
        throw codeError(
            RangeError,
            "ERR_CRYPTO_INVALID_IV",
            "Invalid initialization vector: AES-GCM requires a 12-byte IV",
        );
    }
    return new Uint8Array(bytes);
}

function checkAuthTagLength(options) {
    if (options === undefined || options === null) return;
    if (typeof options !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    if (options.authTagLength === undefined) return;
    if (options.authTagLength !== AUTH_TAG_LENGTH) {
        throw codeError(
            RangeError,
            "ERR_CRYPTO_INVALID_AUTH_TAG",
            "Invalid authentication tag length: " + String(options.authTagLength),
        );
    }
}

function cipherUpdateBytes(data, inputEncoding) {
    if (typeof data === "string") return codec.encodeString(data, inputEncoding);
    const view = bufferView(data);
    if (view !== null) return view;
    throw invalidArgType(
        "data",
        "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
        data,
    );
}

function outputChunk(bytes, outputEncoding) {
    const buffer = toBuffer(bytes);
    return outputEncoding === undefined || outputEncoding === null
        ? buffer
        : buffer.toString(outputEncoding);
}

class Cipheriv {
    constructor(algorithm, key, iv, options) {
        checkAuthTagLength(options);
        if (typeof algorithm === "string") algorithm = normalizeCipherAlgorithm(algorithm);
        this._algorithm = algorithm;
        this._key = normalizeKey(algorithm, key);
        this._iv = normalizeIv(iv);
        this._aad = new Uint8Array(0);
        this._chunks = [];
        this._tag = null;
        this._finalized = false;
    }

    update(data, inputEncoding, outputEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Cipher is already finalized");
        }
        const bytes = cipherUpdateBytes(data, inputEncoding);
        this._chunks.push(bytes);
        // AES-GCM authentication and ciphertext are produced together, so the
        // buffered implementation emits the ciphertext from final().
        return outputChunk(new Uint8Array(0), outputEncoding);
    }

    setAAD(aad) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Cipher is already finalized");
        }
        const view = bufferView(aad);
        if (view === null) {
            throw invalidArgType(
                "aad",
                "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
                aad,
            );
        }
        this._aad = new Uint8Array(view);
        return this;
    }

    setAutoPadding() {
        return this;
    }

    final(outputEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Cipher is already finalized");
        }
        this._finalized = true;
        const plaintext = concatChunks(this._chunks);
        const result = native.aesGcmSeal(
            this._algorithm,
            this._key,
            this._iv,
            this._aad,
            plaintext,
        );
        this._tag = toBuffer(result.tag);
        return outputChunk(result.ciphertext, outputEncoding);
    }

    getAuthTag() {
        if (!this._finalized || this._tag === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "Attempting to get an authentication tag before finalizing",
            );
        }
        return this._tag;
    }
}

class Decipheriv {
    constructor(algorithm, key, iv, options) {
        checkAuthTagLength(options);
        this._algorithm = algorithm;
        this._key = normalizeKey(algorithm, key);
        this._iv = normalizeIv(iv);
        this._aad = new Uint8Array(0);
        this._chunks = [];
        this._tag = null;
        this._finalized = false;
    }

    update(data, inputEncoding, outputEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Decipher is already finalized");
        }
        const bytes = cipherUpdateBytes(data, inputEncoding);
        this._chunks.push(bytes);
        return outputChunk(new Uint8Array(0), outputEncoding);
    }

    setAAD(aad) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Decipher is already finalized");
        }
        const view = bufferView(aad);
        if (view === null) {
            throw invalidArgType(
                "aad",
                "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
                aad,
            );
        }
        this._aad = new Uint8Array(view);
        return this;
    }

    setAuthTag(tag) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Decipher is already finalized");
        }
        const view = bufferView(tag);
        if (view === null) {
            throw invalidArgType(
                "tag",
                "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
                tag,
            );
        }
        if (view.byteLength !== AUTH_TAG_LENGTH) {
            throw codeError(
                RangeError,
                "ERR_CRYPTO_INVALID_AUTH_TAG",
                "Invalid authentication tag length",
            );
        }
        this._tag = new Uint8Array(view);
        return this;
    }

    setAutoPadding() {
        return this;
    }

    final(outputEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Decipher is already finalized");
        }
        this._finalized = true;
        if (this._tag === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "Unable to authenticate data without a tag",
            );
        }
        const ciphertext = concatChunks(this._chunks);
        const plaintext = native.aesGcmOpen(
            this._algorithm,
            this._key,
            this._iv,
            this._aad,
            ciphertext,
            this._tag,
        );
        return outputChunk(plaintext, outputEncoding);
    }
}

function concatChunks(chunks) {
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];
    let total = 0;
    for (const chunk of chunks) total += chunk.byteLength;
    const output = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

function createCipheriv(algorithm, key, iv, options) {
    const normalized = normalizeCipherAlgorithm(algorithm);
    checkAuthTagLength(options);
    return new Cipheriv(normalized, key, iv, options);
}

function createDecipheriv(algorithm, key, iv, options) {
    const normalized = normalizeCipherAlgorithm(algorithm);
    return new Decipheriv(normalized, key, iv, options);
}

function getCiphers() {
    return Object.keys(GCM_ALGORITHMS);
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

function getHashes() {
    return native.getHashes();
}

function timingSafeEqual(left, right) {
    const leftBytes = bufferView(left);
    if (leftBytes === null) {
        throw invalidArgType(
            "buf1",
            "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            left,
        );
    }
    const rightBytes = bufferView(right);
    if (rightBytes === null) {
        throw invalidArgType(
            "buf2",
            "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            right,
        );
    }
    if (leftBytes.byteLength !== rightBytes.byteLength) {
        throw codeError(
            RangeError,
            "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
            "Input buffers must have the same byte length",
        );
    }
    return native.timingSafeEqual(leftBytes, rightBytes);
}

// ---------------------------------------------------------------------------
// Key objects and asymmetric signatures
// ---------------------------------------------------------------------------

const keyObjectStates = new WeakMap();

function unsupported(message) {
    return codeError(Error, "ERR_NANOJS_UNSUPPORTED", message);
}

function keyStateOf(key) {
    const state = keyObjectStates.get(key);
    if (!state) {
        throw invalidArgType(
            "key",
            "an instance of KeyObject, a string, or an object with a key property",
            key,
        );
    }
    return state;
}

function pemEncode(label, bytes) {
    const encoded = codec.bytesToBase64(bytes, false);
    let body = "";
    for (let index = 0; index < encoded.length; index += 64) {
        body += encoded.slice(index, index + 64) + "\n";
    }
    return "-----BEGIN " + label + "-----\n" + body + "-----END " + label + "-----\n";
}

function pemLabelFor(type) {
    switch (type) {
        case "pkcs8": return "PRIVATE KEY";
        case "pkcs1_private": return "RSA PRIVATE KEY";
        case "sec1": return "EC PRIVATE KEY";
        case "spki": return "PUBLIC KEY";
        case "pkcs1_public": return "RSA PUBLIC KEY";
        default: return null;
    }
}

function decodePem(text) {
    if (typeof text !== "string") {
        throw invalidArgType("key", "of type string", text);
    }
    if (text.indexOf("ENCRYPTED PRIVATE KEY") !== -1 || text.indexOf("Proc-Type: 4,ENCRYPTED") !== -1) {
        throw codeError(Error, "ERR_CRYPTO_ENCRYPTED_KEY", "Encrypted private keys are not supported");
    }
    const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
    if (!match) {
        throw codeError(Error, "ERR_OSSL_UNSUPPORTED", "Failed to read asymmetric key");
    }
    let body = "";
    for (const line of match[2].split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.indexOf(":") !== -1) continue;
        body += trimmed;
    }
    let der;
    try {
        der = codec.base64ToBytes(body, false);
    } catch (_) {
        throw codeError(Error, "ERR_OSSL_UNSUPPORTED", "Failed to read asymmetric key");
    }
    switch (match[1]) {
        case "PRIVATE KEY":
            return { der, type: "pkcs8", private: true };
        case "RSA PRIVATE KEY":
            return { der, type: "pkcs1", private: true };
        case "EC PRIVATE KEY":
            return { der, type: "sec1", private: true };
        case "PUBLIC KEY":
            return { der, type: "spki", private: false };
        case "RSA PUBLIC KEY":
            return { der, type: "pkcs1", private: false };
        case "ENCRYPTED PRIVATE KEY":
            throw codeError(Error, "ERR_CRYPTO_ENCRYPTED_KEY", "Encrypted private keys are not supported");
        default:
            throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "Unsupported key type: " + match[1]);
    }
}

function decodeKeyInput(input, wantPrivate) {
    if (typeof input === "string") {
        const decoded = decodePem(input);
        return decoded;
    }
    if (ArrayBuffer.isView(input) || input instanceof ArrayBuffer) {
        const view = bufferView(input);
        const text = BufferClass.from(view).toString("latin1");
        if (text.indexOf("-----BEGIN ") !== -1) {
            return decodePem(text);
        }
        return {
            der: new Uint8Array(view),
            type: wantPrivate ? "pkcs8" : "spki",
            private: wantPrivate,
        };
    }
    if (input === null || typeof input !== "object") {
        throw invalidArgType(
            "key",
            "of type string or an instance of Buffer, ArrayBuffer, KeyObject, or an object with a key property",
            input,
        );
    }
    if (input.passphrase !== undefined || input.cipher !== undefined) {
        throw codeError(Error, "ERR_CRYPTO_ENCRYPTED_KEY", "Encrypted private keys are not supported");
    }
    const value = input.key;
    if (typeof value === "string") {
        const decoded = decodePem(value);
        if (input.type !== undefined && String(input.type) !== decoded.type) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "The key type does not match its encoding");
        }
        return decoded;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        const valueText = BufferClass.from(bufferView(value)).toString("latin1");
        if (valueText.indexOf("-----BEGIN ") !== -1 &&
            (input.format === undefined || String(input.format) === "pem")) {
            const decoded = decodePem(valueText);
            if (input.type !== undefined && String(input.type) !== decoded.type) {
                throw codeError(
                    Error,
                    "ERR_CRYPTO_INVALID_KEYTYPE",
                    "The key type does not match its encoding",
                );
            }
            return decoded;
        }
        const format = input.format === undefined ? "der" : String(input.format);
        if (format !== "der") {
            throw codeError(Error, "ERR_INVALID_ARG_VALUE", "The property 'options.format' is invalid. Received '" + format + "'");
        }
        const type = input.type === undefined
            ? (wantPrivate ? "pkcs8" : "spki")
            : String(input.type);
        return {
            der: new Uint8Array(bufferView(value)),
            type,
            private: type === "pkcs8" || type === "pkcs1" || type === "sec1",
        };
    }
    throw invalidArgType(
        "key",
        "a string, Buffer, ArrayBuffer, KeyObject, or an object with a key property",
        input,
    );
}

function detailsFor(details) {
    if (details.kind === "ec") {
        return { namedCurve: details.namedCurve };
    }
    if (details.kind === "rsa") {
        return {
            modulusLength: details.modulusLength,
            publicExponent: details.publicExponent,
        };
    }
    return {};
}

function b64url(bytes) {
    return codec.bytesToBase64(new Uint8Array(bytes), true);
}

function keyJwk(state) {
    const jwk = state.handle.jwk();
    if (state.details.kind === "ed25519") {
        const output = {
            kty: "OKP",
            crv: "Ed25519",
            x: b64url(jwk.x),
        };
        if (jwk.d !== undefined) output.d = b64url(jwk.d);
        return output;
    }
    if (state.details.kind === "ec") {
        const output = {
            kty: "EC",
            x: b64url(jwk.x),
            y: b64url(jwk.y),
            crv: state.details.namedCurve === "prime256v1" ? "P-256" : "P-384",
        };
        if (jwk.d !== undefined) output.d = b64url(jwk.d);
        return output;
    }
    const output = {
        kty: "RSA",
        n: b64url(jwk.n),
        e: b64url(jwk.e),
    };
    if (jwk.d !== undefined) {
        output.d = b64url(jwk.d);
        output.p = b64url(jwk.p);
        output.q = b64url(jwk.q);
        output.dp = b64url(jwk.dp);
        output.dq = b64url(jwk.dq);
        output.qi = b64url(jwk.qi);
    }
    return output;
}

class KeyObject {
    constructor(type, handle, details, secret) {
        if (type === undefined) throw new TypeError("Illegal constructor");
        keyObjectStates.set(this, {
            type,
            handle,
            details: Object.freeze(details),
            secret: secret === undefined ? null : new Uint8Array(secret),
        });
    }

    static from(key) {
        if (typeof globalThis.__njs_is_crypto_key !== "function" || !globalThis.__njs_is_crypto_key(key)) {
            throw invalidArgType("key", "an instance of CryptoKey", key);
        }
        const cryptoState = cryptoKeyStateOf(key);
        if (!cryptoState) {
            throw invalidArgType("key", "an instance of CryptoKey", key);
        }
        if (cryptoState.type === "secret") {
            if (!cryptoState.raw) {
                throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "The CryptoKey has no secret material");
            }
            return createSecretKey(new Uint8Array(cryptoState.raw));
        }
        const details = cryptoState.handle.details();
        return new KeyObject(cryptoState.type, cryptoState.handle, details);
    }

    get type() {
        return keyStateOf(this).type;
    }

    get asymmetricKeyType() {
        const state = keyStateOf(this);
        return state.type === "secret" ? undefined : state.details.kind;
    }

    get asymmetricKeyDetails() {
        const state = keyStateOf(this);
        return state.type === "secret" ? undefined : detailsFor(state.details);
    }

    get symmetricKeySize() {
        const state = keyStateOf(this);
        return state.type === "secret" ? state.secret.byteLength : undefined;
    }

    toCryptoKey(algorithm, extractable, usages) {
        const state = keyStateOf(this);
        if (typeof globalThis.__njs_crypto_key_from_handle !== "function") {
            throw unsupported("CryptoKey conversion requires the WebCrypto bootstrap");
        }
        const descriptor = {
            type: state.type,
            raw: state.type === "secret" ? new Uint8Array(state.secret) : null,
            handle: state.type === "secret" ? null : state.handle,
        };
        try {
            return globalThis.__njs_crypto_key_from_handle(
                descriptor,
                algorithm,
                extractable,
                usages,
            );
        } catch (error) {
            throw error;
        }
    }

    export(options) {
        const state = keyStateOf(this);
        if (state.type === "secret") {
            const format = options === undefined || options === null
                ? "buffer"
                : options.format === undefined
                    ? "buffer"
                    : String(options.format);
            if (format === "jwk") {
                return { kty: "oct", k: b64url(state.secret) };
            }
            if (format !== "buffer") {
                throw codeError(
                    TypeError,
                    "ERR_INVALID_ARG_VALUE",
                    "The property 'options.format' must be one of: undefined, 'buffer', 'jwk'. Received '" + format + "'",
                );
            }
            return toBuffer(new Uint8Array(state.secret));
        }
        if (options === undefined || options === null || typeof options !== "object") {
            throw invalidArgType("options", "of type object", options);
        }
        const format = options.format === undefined ? "pem" : String(options.format);
        if (format === "jwk") {
            return keyJwk(state);
        }
        if (format !== "pem" && format !== "der") {
            throw codeError(
                TypeError,
                "ERR_INVALID_ARG_VALUE",
                "The property 'options.format' is invalid. Received '" + format + "'",
            );
        }
        if (options.cipher !== undefined || options.passphrase !== undefined) {
            throw unsupported("Encrypted key export is not supported");
        }
        const defaultType = state.type === "private" ? "pkcs8" : "spki";
        const type = options.type === undefined ? defaultType : String(options.type);
        let der;
        let label;
        if (state.type === "private") {
            if (type === "pkcs8") {
                der = state.handle.exportPkcs8();
                label = pemLabelFor("pkcs8");
            } else if (type === "pkcs1") {
                der = state.handle.exportPkcs1();
                label = pemLabelFor("pkcs1_private");
            } else if (type === "sec1") {
                der = state.handle.exportSec1();
                label = pemLabelFor("sec1");
            } else {
                throw codeError(
                    Error,
                    "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                    "The selected key encoding " + type + " is not compatible with this private key.",
                );
            }
        } else {
            if (type === "spki") {
                der = state.handle.exportSpki();
                label = pemLabelFor("spki");
            } else if (type === "pkcs1") {
                der = state.handle.exportPkcs1();
                label = pemLabelFor("pkcs1_public");
            } else {
                throw codeError(
                    Error,
                    "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                    "The selected key encoding " + type + " is not compatible with this public key.",
                );
            }
        }
        const bytes = new Uint8Array(der);
        if (format === "der") return toBuffer(bytes);
        return pemEncode(label, bytes);
    }

    equals(other) {
        if (!(other instanceof KeyObject)) return false;
        const left = keyStateOf(this);
        const right = keyStateOf(other);
        if (left.type !== right.type) return false;
        if (left.type === "secret") {
            const a = left.secret;
            const b = right.secret;
            if (a.byteLength !== b.byteLength) return false;
            let difference = 0;
            for (let index = 0; index < a.byteLength; index += 1) {
                difference |= a[index] ^ b[index];
            }
            return difference === 0;
        }
        const leftDer = left.type === "private" ? left.handle.exportPkcs8() : left.handle.exportSpki();
        const rightDer = right.type === "private" ? right.handle.exportPkcs8() : right.handle.exportSpki();
        const a = new Uint8Array(leftDer);
        const b = new Uint8Array(rightDer);
        if (a.byteLength !== b.byteLength) return false;
        for (let index = 0; index < a.byteLength; index += 1) {
            if (a[index] !== b[index]) return false;
        }
        return true;
    }
}

function makeKeyObject(type, handle) {
    return new KeyObject(type, handle, handle.details());
}

function createSecretKey(key, encoding) {
    let bytes;
    if (typeof key === "string") {
        bytes = codec.encodeString(key, encoding);
    } else {
        const view = bufferView(key);
        if (view === null) {
            throw invalidArgType(
                "key",
                "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
                key,
            );
        }
        bytes = view;
    }
    const secret = new Uint8Array(bytes);
    return new KeyObject("secret", null, { kind: "secret" }, secret);
}

function generateKeySync(type, options) {
    if (typeof type !== "string") {
        throw invalidArgType("type", "of type string", type);
    }
    if (options === null || typeof options !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    const name = type.toLowerCase();
    if (name !== "hmac" && name !== "aes") {
        throw codeError(
            TypeError,
            "ERR_INVALID_ARG_VALUE",
            "The argument 'type' must be a supported key type. Received '" + type + "'",
        );
    }
    const length = options.length;
    if (name === "hmac") {
        if (typeof length !== "number" || !Number.isInteger(length)) {
            throw invalidArgType("options.length", "of type number", length);
        }
        if (length < 8 || length > MAX_LENGTH) {
            throw outOfRange("options.length", ">= 8 && <= " + MAX_LENGTH, length);
        }
        return createSecretKey(toBuffer(native.randomBytes(Math.ceil(length / 8))));
    }
    if (length !== 128 && length !== 192 && length !== 256) {
        throw codeError(
            TypeError,
            "ERR_INVALID_ARG_VALUE",
            "The property 'options.length' must be one of: 128, 192, 256. Received " +
                String(length),
        );
    }
    return createSecretKey(toBuffer(native.randomBytes(length / 8)));
}

function generateKey(type, options, callback) {
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    defer(() => {
        try {
            callback(null, generateKeySync(type, options));
        } catch (error) {
            callback(error);
        }
    });
    return undefined;
}

function hash(algorithm, data, outputEncoding) {
    return createHash(algorithm).update(data).digest(outputEncoding);
}

function getMacs() {
    return ["hmac"];
}

function createMac(algorithm, key, options) {
    if (typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    if (algorithm.toLowerCase() !== "hmac") {
        throw codeError(
            TypeError,
            "ERR_INVALID_ARG_VALUE",
            "The argument 'algorithm' must be 'hmac' in this build",
        );
    }
    if (options === null || typeof options !== "object" || typeof options.digest !== "string") {
        throw codeError(
            TypeError,
            "ERR_INVALID_ARG_VALUE",
            "The property 'options.digest' is required for HMAC",
        );
    }
    return createHmac(options.digest, key, options);
}

function createPrivateKey(key) {
    if (key instanceof KeyObject) {
        if (key.type !== "private") {
            throw codeError(
                TypeError,
                "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
                "Invalid key object type public, expected private.",
            );
        }
        return key;
    }
    if (key !== null && typeof key === "object" && key.key instanceof KeyObject) {
        return createPrivateKey(key.key);
    }
    const decoded = decodeKeyInput(key, true);
    if (!decoded.private) {
        throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "Invalid key type: expected a private key");
    }
    let handle;
    if (decoded.type === "pkcs8") {
        handle = native.privateFromPkcs8(decoded.der);
    } else if (decoded.type === "pkcs1") {
        handle = native.privateFromPkcs1(decoded.der);
    } else if (decoded.type === "sec1") {
        handle = native.privateFromSec1(decoded.der, null);
    } else {
        throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "Unsupported private key encoding: " + decoded.type);
    }
    return makeKeyObject("private", handle);
}

function createPublicKey(key) {
    if (key instanceof KeyObject) {
        if (key.type === "public") return key;
        return makeKeyObject("public", native.publicFromPrivate(keyStateOf(key).handle));
    }
    if (key !== null && typeof key === "object" && key.key instanceof KeyObject) {
        return createPublicKey(key.key);
    }
    const decoded = decodeKeyInput(key, false);
    if (decoded.private) {
        return createPublicKey(createPrivateKey(key));
    }
    let handle;
    if (decoded.type === "spki") {
        handle = native.publicFromSpki(decoded.der);
    } else if (decoded.type === "pkcs1") {
        handle = native.publicFromPkcs1(decoded.der);
    } else {
        throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "Unsupported public key encoding: " + decoded.type);
    }
    return makeKeyObject("public", handle);
}

function signatureData(data, name) {
    if (typeof data === "string") return codec.encodeString(data, "utf8");
    const view = bufferView(data);
    if (view === null) {
        throw invalidArgType(
            name,
            "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
            data,
        );
    }
    return view;
}

function signOptions(key) {
    let value = key;
    let dsaEncoding = "der";
    let padding;
    if (
        value !== null &&
        typeof value === "object" &&
        !(value instanceof KeyObject) &&
        !ArrayBuffer.isView(value) &&
        !(value instanceof ArrayBuffer) &&
        "key" in value &&
        !("format" in value) &&
        !("type" in value) &&
        !("passphrase" in value) &&
        !("cipher" in value)
    ) {
        dsaEncoding = value.dsaEncoding === undefined ? "der" : String(value.dsaEncoding);
        padding = value.padding;
        value = value.key;
    }
    if (padding !== undefined && padding !== 1 && padding !== "pkcs1") {
        throw unsupported("Only RSA PKCS#1 v1.5 signing is implemented by this build");
    }
    return { key: value, dsaEncoding };
}

function sign(algorithm, data, key, callback) {
    if (callback !== undefined && typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    if (algorithm !== null && algorithm !== undefined && typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    const options = signOptions(key);
    const privateKey = createPrivateKey(options.key);
    const bytes = signatureData(data, "data");
    const handle = keyStateOf(privateKey).handle;
    const signature = toBuffer(
        new Uint8Array(handle.sign(
            algorithm === undefined ? null : algorithm,
            bytes,
            options.dsaEncoding,
        )),
    );
    if (callback !== undefined) {
        defer(() => callback(null, signature));
        return undefined;
    }
    return signature;
}

function verify(algorithm, data, key, signature, callback) {
    if (callback !== undefined && typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    if (algorithm !== null && algorithm !== undefined && typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    const options = signOptions(key);
    const publicKey = createPublicKey(options.key);
    const bytes = signatureData(data, "data");
    const signatureBytes = bufferView(signature);
    if (signatureBytes === null) {
        throw invalidArgType(
            "signature",
            "an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
            signature,
        );
    }
    const result = keyStateOf(publicKey).handle.verify(
        algorithm === undefined ? null : algorithm,
        bytes,
        new Uint8Array(signatureBytes),
        options.dsaEncoding,
    );
    if (callback !== undefined) {
        defer(() => callback(null, result));
        return undefined;
    }
    return result;
}

function outputString(buffer, encoding) {
    if (encoding === undefined || encoding === null) return buffer;
    try {
        return buffer.toString(encoding);
    } catch (_) {
        return buffer;
    }
}

class Sign {
    constructor(algorithm, options) {
        this._algorithm = algorithm;
        this._chunks = [];
        this._options = options || {};
        this._finalized = false;
    }

    update(data, inputEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Sign is already finalized");
        }
        this._chunks.push(updateBytes(data, inputEncoding, "data"));
        return this;
    }

    sign(key, outputEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Sign is already finalized");
        }
        this._finalized = true;
        const privateKey = createPrivateKey(key);
        const dsaEncoding = this._options.dsaEncoding === undefined
            ? "der"
            : String(this._options.dsaEncoding);
        const signature = toBuffer(new Uint8Array(
            keyStateOf(privateKey).handle.sign(
                this._algorithm,
                concatChunks(this._chunks),
                dsaEncoding,
            ),
        ));
        return outputString(signature, outputEncoding);
    }
}

class Verify {
    constructor(algorithm, options) {
        this._algorithm = algorithm;
        this._chunks = [];
        this._options = options || {};
        this._finalized = false;
    }

    update(data, inputEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Verify is already finalized");
        }
        this._chunks.push(updateBytes(data, inputEncoding, "data"));
        return this;
    }

    verify(key, signature, signatureEncoding) {
        if (this._finalized) {
            throw codeError(Error, "ERR_CRYPTO_INVALID_STATE", "Verify is already finalized");
        }
        this._finalized = true;
        const publicKey = createPublicKey(key);
        let signatureBytes;
        if (typeof signature === "string") {
            signatureBytes = codec.encodeString(signature, signatureEncoding);
        } else {
            signatureBytes = bufferView(signature);
        }
        if (signatureBytes === null) {
            throw invalidArgType(
                "signature",
                "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
                signature,
            );
        }
        const dsaEncoding = this._options.dsaEncoding === undefined
            ? "der"
            : String(this._options.dsaEncoding);
        return keyStateOf(publicKey).handle.verify(
            this._algorithm,
            concatChunks(this._chunks),
            new Uint8Array(signatureBytes),
            dsaEncoding,
        );
    }
}

function createSign(algorithm, options) {
    if (typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    return new Sign(algorithm, options);
}

function createVerify(algorithm, options) {
    if (typeof algorithm !== "string") {
        throw invalidArgType("algorithm", "of type string", algorithm);
    }
    return new Verify(algorithm, options);
}

function nodeCurve(options) {
    const namedCurve = options && options.namedCurve !== undefined
        ? String(options.namedCurve)
        : "prime256v1";
    const normalized = namedCurve.toLowerCase();
    if (normalized === "prime256v1" || normalized === "secp256r1" || normalized === "p-256" || normalized === "p256") {
        return { kind: "p256", name: "prime256v1" };
    }
    if (normalized === "secp384r1" || normalized === "p-384" || normalized === "p384") {
        return { kind: "p384", name: "secp384r1" };
    }
    throw codeError(Error, "ERR_CRYPTO_INVALID_CURVE", "Invalid named curve: " + namedCurve);
}

function encodeKeyOutput(keyObject, encoding, isPrivate) {
    if (encoding === null || typeof encoding !== "object") {
        throw invalidArgType(
            isPrivate ? "privateKeyEncoding" : "publicKeyEncoding",
            "of type object",
            encoding,
        );
    }
    if (encoding.cipher !== undefined || encoding.passphrase !== undefined) {
        throw unsupported("Encrypted private key export is not supported");
    }
    const format = encoding.format === undefined ? "pem" : String(encoding.format);
    const type = encoding.type === undefined
        ? (isPrivate ? "pkcs8" : "spki")
        : String(encoding.type);
    return keyObject.export({ format, type });
}

function generateKeyPairSync(type, options) {
    const typeName = String(type).toLowerCase();
    const opts = options === undefined ? {} : options;
    if (opts === null || typeof opts !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    let kind;
    if (typeName === "ed25519") {
        kind = "ed25519";
    } else if (typeName === "ec" || typeName === "ecdsa") {
        kind = nodeCurve(opts).kind;
    } else if (typeName === "rsa" || typeName === "rsa-pss" || typeName === "dsa" || typeName === "dh"
        || typeName === "x25519" || typeName === "x448" || typeName === "ed448") {
        throw unsupported("Key generation for " + typeName + " is not supported by this build");
    } else {
        throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "Invalid key type: " + type);
    }
    const privateHandle = native.generatePrivateKey(kind);
    const publicHandle = native.publicFromPrivate(privateHandle);
    const publicKey = makeKeyObject("public", publicHandle);
    const privateKey = makeKeyObject("private", privateHandle);
    return {
        publicKey: opts.publicKeyEncoding === undefined
            ? publicKey
            : encodeKeyOutput(publicKey, opts.publicKeyEncoding, false),
        privateKey: opts.privateKeyEncoding === undefined
            ? privateKey
            : encodeKeyOutput(privateKey, opts.privateKeyEncoding, true),
    };
}

function generateKeyPair(type, options, callback) {
    let opts = options;
    let done = callback;
    if (typeof opts === "function") {
        done = opts;
        opts = undefined;
    }
    if (typeof done !== "function") {
        throw invalidArgType("callback", "of type function", done);
    }
    try {
        const pair = generateKeyPairSync(type, opts);
        defer(() => done(null, pair.publicKey, pair.privateKey));
    } catch (error) {
        defer(() => done(error));
    }
    return undefined;
}

function getCurves() {
    return ["prime256v1", "secp384r1"];
}

const CIPHER_INFO = {
    "aes-128-gcm": { mode: "gcm", name: "id-aes128-gcm", nid: 895, blockSize: 1, ivLength: 12, keyLength: 16 },
    "aes128-gcm": { mode: "gcm", name: "id-aes128-gcm", nid: 895, blockSize: 1, ivLength: 12, keyLength: 16 },
    "id-aes128-gcm": { mode: "gcm", name: "id-aes128-gcm", nid: 895, blockSize: 1, ivLength: 12, keyLength: 16 },
    "aes-256-gcm": { mode: "gcm", name: "id-aes256-gcm", nid: 901, blockSize: 1, ivLength: 12, keyLength: 32 },
    "aes256-gcm": { mode: "gcm", name: "id-aes256-gcm", nid: 901, blockSize: 1, ivLength: 12, keyLength: 32 },
    "id-aes256-gcm": { mode: "gcm", name: "id-aes256-gcm", nid: 901, blockSize: 1, ivLength: 12, keyLength: 32 },
};

function getCipherInfo(nameOrNid, options) {
    let info = null;
    if (typeof nameOrNid === "number") {
        if (!Number.isInteger(nameOrNid)) {
            throw invalidArgType("nameOrNid", "of type string or integer", nameOrNid);
        }
        for (const candidate of Object.values(CIPHER_INFO)) {
            if (candidate.nid === nameOrNid) {
                info = candidate;
                break;
            }
        }
    } else if (typeof nameOrNid === "string") {
        info = CIPHER_INFO[nameOrNid.toLowerCase()] || null;
    } else {
        throw invalidArgType("nameOrNid", "of type string or integer", nameOrNid);
    }
    if (info === null) return undefined;
    if (options !== undefined && options !== null) {
        if (typeof options !== "object") {
            throw invalidArgType("options", "of type object", options);
        }
        if (options.keyLength !== undefined && options.keyLength !== info.keyLength) {
            return undefined;
        }
    }
    const output = {
        mode: info.mode,
        name: info.name,
        nid: info.nid,
        blockSize: info.blockSize,
        ivLength: info.ivLength,
        keyLength: info.keyLength,
    };
    if (options !== undefined && options !== null && options.ivLength !== undefined) {
        output.ivLength = options.ivLength;
    }
    return output;
}

function secureHeapUsed() {
    return { total: 0, used: 0, utilization: NaN, min: 2 };
}

function getFips() {
    return 0;
}

function setFips(value) {
    if (value) {
        throw codeError(
            Error,
            "ERR_CRYPTO_FIPS_UNAVAILABLE",
            "FIPS mode is not available in this build",
        );
    }
}

function setEngine(id) {
    if (typeof id !== "string") {
        throw invalidArgType("id", "of type string", id);
    }
    throw codeError(
        Error,
        "ERR_CRYPTO_ENGINE_UNKNOWN",
        'Engine "' + id + '" was not found',
    );
}

// ---------------------------------------------------------------------------
// Diffie-Hellman and ECDH
// ---------------------------------------------------------------------------

function keyBytesFor(value, encoding, name) {
    if (typeof value === "string") return codec.encodeString(value, encoding);
    const view = bufferView(value);
    if (view === null) {
        throw invalidArgType(
            name,
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            value,
        );
    }
    return view;
}

function encodeOutput(bytes, encoding) {
    if (encoding === undefined || encoding === null) return toBuffer(new Uint8Array(bytes));
    return toBuffer(new Uint8Array(bytes)).toString(encoding);
}

function dhPrivateKeySize(primeBits) {
    return Math.max(1, Math.ceil(primeBits / 8));
}

class DiffieHellman {
    constructor(prime, generator, privateKey) {
        this._prime = prime;
        this._generator = generator;
        this._privateKey = privateKey === undefined ? null : privateKey;
        this._publicKey = null;
        this._peerPublicKey = null;
        if (this._privateKey !== null) this._publicKey = this._derivePublic();
    }

    setPrivateKey(key, encoding) {
        const bytes = keyBytesFor(key, encoding, "privateKey");
        const value = bytesToBigInt(bytes);
        if (value <= 1n || value >= this._prime - 1n) {
            throw codeError(Error, "ERR_CRYPTO_OPERATION_FAILED", "Invalid private key");
        }
        this._privateKey = value;
        this._publicKey = this._derivePublic();
        return undefined;
    }

    setPublicKey(key, encoding) {
        this._peerPublicKey = bytesToBigInt(keyBytesFor(key, encoding, "publicKey"));
        return undefined;
    }

    _derivePublic() {
        return modPow(this._generator, this._privateKey, this._prime);
    }

    generateKeys(encoding, format) {
        if (format !== undefined && String(format) !== "buffer") {
            throw codeError(
                TypeError,
                "ERR_INVALID_ARG_VALUE",
                "The property 'format' must be 'buffer'",
            );
        }
        const byteLength = dhPrivateKeySize(bitLength(this._prime));
        let privateKey;
        do {
            privateKey = bytesToBigInt(native.randomBytes(byteLength));
            privateKey %= this._prime - 3n;
            privateKey += 2n;
        } while (privateKey <= 1n || privateKey >= this._prime - 1n);
        this._privateKey = privateKey;
        this._publicKey = this._derivePublic();
        return this.getPublicKey(encoding);
    }

    computeSecret(otherPublicKey, inputEncoding, outputEncoding) {
        if (this._privateKey === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "No private key - did you forget to generate one?",
            );
        }
        const peerBytes = otherPublicKey === undefined
            ? null
            : typeof otherPublicKey === "string"
                ? codec.encodeString(otherPublicKey, inputEncoding)
                : bufferView(otherPublicKey);
        if (otherPublicKey === undefined) {
            if (this._peerPublicKey === null) {
                throw invalidArgType(
                    "otherPublicKey",
                    "an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
                    otherPublicKey,
                );
            }
            const secret = modPow(this._peerPublicKey, this._privateKey, this._prime);
            return encodeOutput(
                bigIntToBytes(secret, dhPrivateKeySize(bitLength(this._prime))),
                typeof inputEncoding === "string" ? inputEncoding : outputEncoding,
            );
        }
        if (peerBytes === null) {
            throw invalidArgType(
                "otherPublicKey",
                "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
                otherPublicKey,
            );
        }
        const peer = bytesToBigInt(peerBytes);
        if (peer <= 1n || peer >= this._prime - 1n) {
            throw codeError(
                Error,
                "ERR_CRYPTO_OPERATION_FAILED",
                "Failed to compute the shared secret",
            );
        }
        const secret = modPow(peer, this._privateKey, this._prime);
        return encodeOutput(
            bigIntToBytes(secret, dhPrivateKeySize(bitLength(this._prime))),
            outputEncoding,
        );
    }

    getPrime(encoding) {
        return encodeOutput(bigIntToBytes(this._prime), encoding);
    }

    getGenerator(encoding) {
        return encodeOutput(bigIntToBytes(this._generator), encoding);
    }

    getPublicKey(encoding) {
        if (this._publicKey === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "No public key - did you forget to generate one?",
            );
        }
        return encodeOutput(
            bigIntToBytes(this._publicKey, dhPrivateKeySize(bitLength(this._prime))),
            encoding,
        );
    }

    getPrivateKey(encoding) {
        if (this._privateKey === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "No private key - did you forget to generate one?",
            );
        }
        return encodeOutput(
            bigIntToBytes(this._privateKey, dhPrivateKeySize(bitLength(this._prime))),
            encoding,
        );
    }
}

class DiffieHellmanGroup extends DiffieHellman {
    constructor(name) {
        if (typeof name !== "string") {
            throw invalidArgType("name", "of type string", name);
        }
        const group = globalThis.__njs_dh_groups
            ? globalThis.__njs_dh_groups[name.toLowerCase()]
            : undefined;
        if (!group) {
            throw codeError(
                Error,
                "ERR_CRYPTO_UNKNOWN_DH_GROUP",
                "Unknown DH group",
            );
        }
        super(BigInt("0x" + group.prime), BigInt("0x" + group.generator));
    }
}

function createDiffieHellman(sizeOrKey, keyEncodingOrGenerator, generatorEncoding) {
    let prime;
    let generator = 2n;
    const privateKey = undefined;
    if (typeof sizeOrKey === "number") {
        if (!Number.isInteger(sizeOrKey) || sizeOrKey < 2) {
            throw codeError(
                TypeError,
                "ERR_INVALID_ARG_VALUE",
                "Invalid DH parameters",
            );
        }
        const generated = native.generatePrime(sizeOrKey, false, undefined, undefined, 1);
        prime = bytesToBigInt(generated);
        if (keyEncodingOrGenerator !== undefined) {
            generator = toBigIntValue(keyEncodingOrGenerator, "generator");
        }
    } else {
        let primeEncoding;
        let generatorValue = keyEncodingOrGenerator;
        let generatorValueEncoding = generatorEncoding;
        if (typeof keyEncodingOrGenerator === "string") {
            primeEncoding = keyEncodingOrGenerator;
            generatorValue = generatorEncoding;
            generatorValueEncoding = arguments[3];
        }
        const primeBytes = keyBytesFor(sizeOrKey, primeEncoding, "sizeOrKey");
        prime = bytesToBigInt(primeBytes);
        if (generatorValue !== undefined) {
            if (typeof generatorValue === "string") {
                generator = bytesToBigInt(
                    codec.encodeString(generatorValue, generatorValueEncoding),
                );
            } else {
                generator = toBigIntValue(generatorValue, "generator");
            }
        }
    }
    if (prime < 3n) {
        throw codeError(Error, "ERR_OSSL_DH_BAD_PRIME", "bad prime");
    }
    if (generator < 2n || generator >= prime - 1n) {
        throw codeError(Error, "ERR_OSSL_DH_BAD_GENERATOR", "bad generator");
    }
    return new DiffieHellman(prime, generator, privateKey);
}

function toBigIntValue(value, name) {
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
    if (typeof value === "string") return BigInt("0x" + value);
    const view = bufferView(value);
    if (view !== null) return bytesToBigInt(view);
    throw invalidArgType(name, "a bigint, integer, string, or Buffer", value);
}

function createDiffieHellmanGroup(name) {
    return new DiffieHellmanGroup(name);
}

function getDiffieHellman(name) {
    return new DiffieHellmanGroup(name);
}

function validCurveName(name) {
    if (typeof name !== "string") {
        throw invalidArgType("curve", "of type string", name);
    }
    const normalized = name.toLowerCase();
    if (normalized === "prime256v1" || normalized === "secp256r1" ||
        normalized === "p-256" || normalized === "p256") {
        return "prime256v1";
    }
    if (normalized === "secp384r1" || normalized === "p-384" || normalized === "p384") {
        return "secp384r1";
    }
    throw codeError(
        Error,
        "ERR_CRYPTO_INVALID_CURVE",
        "Invalid EC curve name",
    );
}

function ecdhFormat(value) {
    if (value === undefined || value === null) return "uncompressed";
    const format = String(value);
    if (format !== "compressed" && format !== "uncompressed" && format !== "hybrid") {
        throw codeError(
            TypeError,
            "ERR_CRYPTO_ECDH_INVALID_FORMAT",
            "Invalid ECDH format: " + format,
        );
    }
    return format;
}

class ECDH {
    constructor(curve) {
        this._curve = validCurveName(curve);
        this._privateKey = null;
        this._publicKey = null;
    }

    static convertKey(key, curve, inputEncoding, outputEncoding, format) {
        const nativeName = validCurveName(curve);
        const normalizedFormat = ecdhFormat(format);
        const input = keyBytesFor(key, inputEncoding, "key");
        const converted = native.ecdhConvertKey(
            nativeName,
            input,
            normalizedFormat === "compressed",
            normalizedFormat === "hybrid",
        );
        if (outputEncoding === undefined || outputEncoding === null) {
            return toBuffer(new Uint8Array(converted));
        }
        return toBuffer(new Uint8Array(converted)).toString(outputEncoding);
    }

    generateKeys(encoding, format) {
        if (format !== undefined && format !== null && String(format) !== "buffer") {
            throw codeError(
                TypeError,
                "ERR_INVALID_ARG_VALUE",
                "The property 'format' must be 'buffer'",
            );
        }
        this._privateKey = new Uint8Array(native.ecdhGenerate(this._curve));
        this._publicKey = new Uint8Array(native.ecdhPublic(this._curve, this._privateKey));
        return this.getPublicKey(encoding);
    }

    setPrivateKey(key, encoding) {
        const bytes = new Uint8Array(keyBytesFor(key, encoding, "privateKey"));
        this._privateKey = bytes;
        this._publicKey = new Uint8Array(native.ecdhPublic(this._curve, bytes));
        return undefined;
    }

    setPublicKey(key, encoding) {
        this._publicKey = new Uint8Array(keyBytesFor(key, encoding, "publicKey"));
        return undefined;
    }

    getPrivateKey(encoding) {
        if (this._privateKey === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "No private key - did you forget to generate one?",
            );
        }
        return encodeOutput(this._privateKey, encoding);
    }

    getPublicKey(encoding, format) {
        if (this._publicKey === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "No public key - did you forget to generate one?",
            );
        }
        const normalizedFormat = ecdhFormat(format);
        const converted = native.ecdhConvertKey(
            this._curve,
            this._publicKey,
            normalizedFormat === "compressed",
            normalizedFormat === "hybrid",
        );
        return encodeOutput(new Uint8Array(converted), encoding);
    }

    computeSecret(otherPublicKey, inputEncoding, outputEncoding) {
        if (this._privateKey === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "No private key - did you forget to generate one?",
            );
        }
        const peer = otherPublicKey === undefined
            ? this._publicKey
            : new Uint8Array(keyBytesFor(otherPublicKey, inputEncoding, "otherPublicKey"));
        if (peer === null) {
            throw codeError(
                Error,
                "ERR_CRYPTO_INVALID_STATE",
                "No public key - did you forget to generate one?",
            );
        }
        const secret = native.ecdhCompute(this._curve, this._privateKey, peer);
        return encodeOutput(new Uint8Array(secret), outputEncoding);
    }
}

function createECDH(curve) {
    return new ECDH(curve);
}

// ---------------------------------------------------------------------------
// RSA encryption and decryption
// ---------------------------------------------------------------------------

function rsaKeyAndOptions(key, wantPrivate, options, defaultPadding) {
    let keyValue = key;
    let merged = options;
    if (key !== null && typeof key === "object" && !(key instanceof KeyObject) &&
        "key" in key) {
        merged = Object.assign({}, key, options);
        keyValue = key.key;
    }
    const keyObject = wantPrivate ? createPrivateKey(keyValue) : createPublicKey(keyValue);
    return { keyObject, options: rsaOptions(merged, defaultPadding) };
}

function rsaOptions(options, defaultPadding) {
    const opts = options === undefined || options === null ? {} : options;
    if (typeof opts !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    const padding = opts.padding === undefined ? defaultPadding : Number(opts.padding);
    const oaepHash = opts.oaepHash === undefined ? "sha1" : String(opts.oaepHash);
    const mgf1Hash = opts.mgf1Hash === undefined ? oaepHash : String(opts.mgf1Hash);
    let oaepLabel = new Uint8Array(0);
    if (opts.oaepLabel !== undefined) {
        const view = bufferView(opts.oaepLabel);
        if (view === null) {
            throw invalidArgType(
                "options.oaepLabel",
                "an instance of Buffer, TypedArray, or DataView",
                opts.oaepLabel,
            );
        }
        oaepLabel = new Uint8Array(view);
    }
    return { padding, oaepHash, mgf1Hash, oaepLabel };
}

function rsaComponents(keyObject) {
    const jwk = keyJwk(keyStateOf(keyObject));
    return {
        n: bytesToBigInt(codec.base64ToBytes(jwk.n, true)),
        e: bytesToBigInt(codec.base64ToBytes(jwk.e, true)),
        d: jwk.d === undefined ? null : bytesToBigInt(codec.base64ToBytes(jwk.d, true)),
    };
}

function mgf1(seed, length, algorithm) {
    const output = new Uint8Array(length);
    let counter = 0;
    let offset = 0;
    while (offset < length) {
        const counterBytes = new Uint8Array(4);
        counterBytes[0] = (counter >>> 24) & 0xff;
        counterBytes[1] = (counter >>> 16) & 0xff;
        counterBytes[2] = (counter >>> 8) & 0xff;
        counterBytes[3] = counter & 0xff;
        const digest = createHash(algorithm)
            .update(seed)
            .update(counterBytes)
            .digest();
        const take = Math.min(digest.byteLength, length - offset);
        output.set(digest.subarray(0, take), offset);
        offset += take;
        counter += 1;
    }
    return output;
}

function rsaEncryptBlock(message, keyObject, padding, options) {
    const { n, e } = rsaComponents(keyObject);
    const k = Math.ceil(bitLength(n) / 8);
    const messageBytes = bufferView(message);
    if (messageBytes === null) {
        throw invalidArgType(
            "buffer",
            "an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
            message,
        );
    }
    let block;
    if (padding === 3) {
        if (messageBytes.byteLength > k) {
            throw codeError(
                Error,
                "ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE",
                "data too large for key size",
            );
        }
        block = new Uint8Array(k);
        block.set(messageBytes, k - messageBytes.byteLength);
    } else if (padding === 4) {
        const hashLength = createHash(options.oaepHash).digest().byteLength;
        const maximum = k - 2 * hashLength - 2;
        if (messageBytes.byteLength > maximum) {
            throw codeError(
                Error,
                "ERR_OSSL_RSA_OAEP_DECODING_ERROR",
                "data too large for key size",
            );
        }
        const labelHash = createHash(options.oaepHash).update(options.oaepLabel).digest();
        const dataBlock = new Uint8Array(k - hashLength - 1);
        dataBlock.set(labelHash, 0);
        const paddingLength = dataBlock.byteLength - hashLength - messageBytes.byteLength - 1;
        dataBlock[hashLength + paddingLength] = 0x01;
        dataBlock.set(messageBytes, hashLength + paddingLength + 1);
        const seed = new Uint8Array(hashLength);
        seed.set(native.randomBytes(hashLength));
        const dbMask = mgf1(seed, dataBlock.byteLength, options.mgf1Hash);
        for (let index = 0; index < dataBlock.byteLength; index += 1) {
            dataBlock[index] ^= dbMask[index];
        }
        const seedMask = mgf1(dataBlock, hashLength, options.mgf1Hash);
        for (let index = 0; index < hashLength; index += 1) {
            seed[index] ^= seedMask[index];
        }
        block = new Uint8Array(k);
        block[0] = 0;
        block.set(seed, 1);
        block.set(dataBlock, 1 + hashLength);
    } else if (padding === 1 || padding === 2) {
        if (messageBytes.byteLength > k - 11) {
            throw codeError(
                Error,
                "ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE",
                "data too large for key size",
            );
        }
        block = new Uint8Array(k);
        block[0] = 0;
        block[1] = 2;
        const paddingLength = k - messageBytes.byteLength - 3;
        const paddingBytes = native.randomBytes(paddingLength);
        for (let index = 0; index < paddingLength; index += 1) {
            block[2 + index] = paddingBytes[index] === 0 ? 1 : paddingBytes[index];
        }
        block[2 + paddingLength] = 0;
        block.set(messageBytes, k - messageBytes.byteLength);
    } else {
        throw codeError(
            Error,
            "ERR_CRYPTO_INVALID_PADDING",
            "Invalid padding: " + padding,
        );
    }
    const value = modPow(bytesToBigInt(block), e, n);
    return toBuffer(bigIntToBytes(value, k));
}

function rsaDecryptBlock(ciphertext, keyObject, padding, options, privateOperation) {
    const { n, d } = rsaComponents(keyObject);
    const k = Math.ceil(bitLength(n) / 8);
    const cipherBytes = bufferView(ciphertext);
    if (cipherBytes === null) {
        throw invalidArgType(
            "buffer",
            "an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
            ciphertext,
        );
    }
    if (cipherBytes.byteLength !== k) {
        throw codeError(
            Error,
            "ERR_OSSL_RSA_DATA_LEN_NOT_EQUAL_TO_MOD_LEN",
            "data length is not equal to the modulus length",
        );
    }
    if (privateOperation && d === null) {
        throw codeError(Error, "ERR_CRYPTO_INVALID_KEYTYPE", "A private key is required");
    }
    const value = modPow(
        bytesToBigInt(cipherBytes),
        privateOperation ? d : rsaComponents(keyObject).e,
        n,
    );
    const block = bigIntToBytes(value, k);
    if (padding === 3) {
        return toBuffer(block);
    }
    if (padding === 4) {
        const hashLength = createHash(options.oaepHash).digest().byteLength;
        if (k < 2 * hashLength + 2) {
            throw codeError(Error, "ERR_OSSL_RSA_OAEP_DECODING_ERROR", "oaep decoding error");
        }
        const labelHash = createHash(options.oaepHash).update(options.oaepLabel).digest();
        const maskedSeed = block.subarray(1, 1 + hashLength);
        const maskedDb = block.subarray(1 + hashLength);
        const seedMask = mgf1(maskedDb, hashLength, options.mgf1Hash);
        const seed = new Uint8Array(hashLength);
        for (let index = 0; index < hashLength; index += 1) {
            seed[index] = maskedSeed[index] ^ seedMask[index];
        }
        const dbMask = mgf1(seed, maskedDb.byteLength, options.mgf1Hash);
        const dataBlock = new Uint8Array(maskedDb.byteLength);
        for (let index = 0; index < maskedDb.byteLength; index += 1) {
            dataBlock[index] = maskedDb[index] ^ dbMask[index];
        }
        let valid = block[0] === 0;
        for (let index = 0; index < hashLength; index += 1) {
            valid = valid && dataBlock[index] === labelHash[index];
        }
        let separator = -1;
        for (let index = hashLength; index < dataBlock.byteLength; index += 1) {
            if (dataBlock[index] === 0) continue;
            if (dataBlock[index] === 1) separator = index;
            break;
        }
        if (!valid || separator === -1) {
            throw codeError(
                Error,
                "ERR_OSSL_RSA_OAEP_DECODING_ERROR",
                "oaep decoding error",
            );
        }
        return toBuffer(dataBlock.subarray(separator + 1));
    }
    if (padding === 1 || padding === 2) {
        let valid = block[0] === 0 && (block[1] === 1 || block[1] === 2);
        let index = 2;
        while (index < block.byteLength && block[index] !== 0) index += 1;
        valid = valid && index > 8 && index < block.byteLength;
        if (!valid) {
            throw codeError(
                Error,
                "ERR_OSSL_BAD_DECRYPT",
                "bad decrypt",
            );
        }
        return toBuffer(block.subarray(index + 1));
    }
    throw codeError(
        Error,
        "ERR_CRYPTO_INVALID_PADDING",
        "Invalid padding: " + padding,
    );
}

function publicEncrypt(key, buffer, options) {
    const resolved = rsaKeyAndOptions(key, false, options, 4);
    return rsaEncryptBlock(buffer, resolved.keyObject, resolved.options.padding, resolved.options);
}

function privateDecrypt(key, buffer, options) {
    const resolved = rsaKeyAndOptions(key, true, options, 4);
    return rsaDecryptBlock(
        buffer,
        resolved.keyObject,
        resolved.options.padding,
        resolved.options,
        true,
    );
}

function privateEncrypt(key, buffer, options) {
    const resolved = rsaKeyAndOptions(key, true, options, 1);
    const keyObject = resolved.keyObject;
    const opts = resolved.options;
    const { n, d } = rsaComponents(keyObject);
    const k = Math.ceil(bitLength(n) / 8);
    const messageBytes = bufferView(buffer);
    if (messageBytes === null) {
        throw invalidArgType(
            "buffer",
            "an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
            buffer,
        );
    }
    if (opts.padding !== 1 && opts.padding !== 2) {
        throw unsupported("Only RSA PKCS#1 v1.5 encryption padding is implemented");
    }
    if (messageBytes.byteLength > k - 11) {
        throw codeError(
            Error,
            "ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE",
            "data too large for key size",
        );
    }
    const block = new Uint8Array(k);
    block[0] = 0;
    block[1] = 1;
    const paddingLength = k - messageBytes.byteLength - 3;
    block.fill(0xff, 2, 2 + paddingLength);
    block[2 + paddingLength] = 0;
    block.set(messageBytes, k - messageBytes.byteLength);
    return toBuffer(bigIntToBytes(modPow(bytesToBigInt(block), d, n), k));
}

function publicDecrypt(key, buffer, options) {
    const resolved = rsaKeyAndOptions(key, false, options, 1);
    const keyObject = resolved.keyObject;
    const opts = resolved.options;
    const { n, e } = rsaComponents(keyObject);
    const k = Math.ceil(bitLength(n) / 8);
    const cipherBytes = bufferView(buffer);
    if (cipherBytes === null) {
        throw invalidArgType(
            "buffer",
            "an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
            buffer,
        );
    }
    if (cipherBytes.byteLength !== k) {
        throw codeError(
            Error,
            "ERR_OSSL_RSA_DATA_LEN_NOT_EQUAL_TO_MOD_LEN",
            "data length is not equal to the modulus length",
        );
    }
    if (opts.padding !== 1 && opts.padding !== 2) {
        throw unsupported("Only RSA PKCS#1 v1.5 encryption padding is implemented");
    }
    const block = bigIntToBytes(modPow(bytesToBigInt(cipherBytes), e, n), k);
    let valid = block[0] === 0 && block[1] === 1;
    let index = 2;
    while (index < block.byteLength && block[index] === 0xff) index += 1;
    valid = valid && index > 2 && index < block.byteLength && block[index] === 0;
    if (!valid) {
        throw codeError(Error, "ERR_OSSL_BAD_DECRYPT", "bad decrypt");
    }
    return toBuffer(block.subarray(index + 1));
}

function diffieHellman(options) {
    if (options === null || typeof options !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    const privateKey = options.privateKey;
    const publicKey = options.publicKey;
    if (!(privateKey instanceof KeyObject)) {
        throw invalidArgType("options.privateKey", "an instance of KeyObject", privateKey);
    }
    if (!(publicKey instanceof KeyObject)) {
        throw invalidArgType("options.publicKey", "an instance of KeyObject", publicKey);
    }
    if (privateKey.type !== "private" || publicKey.type !== "public") {
        throw codeError(
            TypeError,
            "ERR_CRYPTO_INVALID_KEYTYPE",
            "Invalid key object type; expected a private and a public key",
        );
    }
    if (privateKey.asymmetricKeyType !== "ec" || publicKey.asymmetricKeyType !== "ec") {
        throw codeError(
            Error,
            "ERR_CRYPTO_INVALID_KEYTYPE",
            "Only EC key objects are supported by this build",
        );
    }
    const curve = validCurveName(keyStateOf(privateKey).details.namedCurve);
    if (keyStateOf(publicKey).details.namedCurve !== keyStateOf(privateKey).details.namedCurve) {
        throw codeError(
            Error,
            "ERR_CRYPTO_INVALID_KEYTYPE",
            "The private and public keys use different curves",
        );
    }
    const privateJwk = keyJwk(keyStateOf(privateKey));
    const publicJwk = keyJwk(keyStateOf(publicKey));
    const coordinate = curve === "prime256v1" ? 32 : 48;
    const scalar = codec.base64ToBytes(privateJwk.d, true);
    const point = new Uint8Array(1 + coordinate * 2);
    point[0] = 0x04;
    point.set(codec.base64ToBytes(publicJwk.x, true), 1);
    point.set(codec.base64ToBytes(publicJwk.y, true), 1 + coordinate);
    return toBuffer(new Uint8Array(native.ecdhCompute(curve, scalar, point)));
}

// ---------------------------------------------------------------------------
// X.509 certificates
// ---------------------------------------------------------------------------

const NAME_OIDS = {
    "2.5.4.3": "CN",
    "2.5.4.4": "SN",
    "2.5.4.5": "serialNumber",
    "2.5.4.6": "C",
    "2.5.4.7": "L",
    "2.5.4.8": "ST",
    "2.5.4.9": "street",
    "2.5.4.10": "O",
    "2.5.4.11": "OU",
    "2.5.4.12": "title",
    "2.5.4.15": "businessCategory",
    "2.5.4.17": "postalCode",
    "2.5.4.42": "GN",
    "2.5.4.43": "initials",
    "2.5.4.46": "dnQualifier",
    "1.2.840.113549.1.9.1": "emailAddress",
    "1.3.6.1.4.1.311.60.2.1.3": "jurisdictionC",
};

const SIGNATURE_ALGORITHMS = {
    "1.2.840.113549.1.1.5": { name: "sha1WithRSAEncryption", hash: "sha1" },
    "1.2.840.113549.1.1.11": { name: "sha256WithRSAEncryption", hash: "sha256" },
    "1.2.840.113549.1.1.12": { name: "sha384WithRSAEncryption", hash: "sha384" },
    "1.2.840.113549.1.1.13": { name: "sha512WithRSAEncryption", hash: "sha512" },
    "1.2.840.10045.4.3.2": { name: "ecdsa-with-SHA256", hash: "sha256" },
    "1.2.840.10045.4.3.3": { name: "ecdsa-with-SHA384", hash: "sha384" },
    "1.2.840.10045.4.3.4": { name: "ecdsa-with-SHA512", hash: "sha512" },
    "1.3.101.112": { name: "ED25519", hash: null },
    "1.2.840.113549.1.1.10": { name: "RSASSA-PSS", hash: null },
};

function derRead(bytes, offset) {
    if (offset + 2 > bytes.byteLength) {
        throw codeError(Error, "ERR_OSSL_ASN1_HEADER_TOO_LONG", "Invalid DER header");
    }
    const start = offset;
    const tag = bytes[offset];
    let position = offset + 1;
    let length = bytes[position];
    position += 1;
    if (length & 0x80) {
        const count = length & 0x7f;
        if (count === 0 || count > 4 || position + count > bytes.byteLength) {
            throw codeError(Error, "ERR_OSSL_ASN1_HEADER_TOO_LONG", "Invalid DER length");
        }
        length = 0;
        for (let index = 0; index < count; index += 1) {
            length = length * 256 + bytes[position + index];
        }
        position += count;
    }
    const contentStart = position;
    const end = contentStart + length;
    if (end > bytes.byteLength) {
        throw codeError(Error, "ERR_OSSL_ASN1_UNEXPECTED_EOF", "Unexpected end of DER data");
    }
    return { tag, start, contentStart, end };
}

function derChildren(bytes, start, end) {
    const children = [];
    let offset = start;
    while (offset < end) {
        const child = derRead(bytes, offset);
        children.push(child);
        offset = child.end;
    }
    return children;
}

function derContent(bytes, node) {
    return bytes.subarray(node.contentStart, node.end);
}

function derOid(bytes) {
    const content = derContent(bytes, bytes.__node);
    return decodeOidContent(content);
}

function decodeOidContent(content) {
    if (content.byteLength === 0) return "";
    const parts = [];
    let value = 0;
    let first = true;
    let started = false;
    for (let index = 0; index < content.byteLength; index += 1) {
        const byte = content[index];
        if (first) {
            parts.push(Math.floor(byte / 40));
            parts.push(byte % 40);
            first = false;
            continue;
        }
        started = true;
        value = value * 128 + (byte & 0x7f);
        if ((byte & 0x80) === 0) {
            parts.push(value);
            value = 0;
            started = false;
        }
    }
    if (started) {
        throw codeError(Error, "ERR_OSSL_ASN1_OBJECT_DECODE", "Invalid DER object identifier");
    }
    return parts.join(".");
}

function decodeDirectoryString(bytes, node) {
    const content = bytes.subarray(node.contentStart, node.end);
    switch (node.tag) {
        case 0x1e: {
            let text = "";
            for (let index = 0; index + 1 < content.byteLength; index += 2) {
                text += String.fromCharCode((content[index] << 8) | content[index + 1]);
            }
            return text;
        }
        case 0x1c: {
            let text = "";
            for (let index = 0; index + 3 < content.byteLength; index += 4) {
                const code = (content[index] * 0x1000000) +
                    (content[index + 1] << 16) +
                    (content[index + 2] << 8) +
                    content[index + 3];
                text += String.fromCodePoint(code);
            }
            return text;
        }
        case 0x0c:
        case 0x13:
        case 0x16:
        case 0x12:
        case 0x14:
            return BufferClass.from(content).toString("utf8");
        default:
            return BufferClass.from(content).toString("latin1");
    }
}

function parseName(bytes, node) {
    const output = [];
    for (const rdn of derChildren(bytes, node.contentStart, node.end)) {
        for (const attribute of derChildren(bytes, rdn.contentStart, rdn.end)) {
            const parts = derChildren(bytes, attribute.contentStart, attribute.end);
            if (parts.length < 2) continue;
            const oidNode = parts[0];
            oidNode.__node = oidNode;
            const oid = decodeOidContent(derContent(bytes, oidNode));
            const value = decodeDirectoryString(bytes, parts[1]);
            output.push((NAME_OIDS[oid] || oid) + "=" + value);
        }
    }
    return output;
}

function parseAsn1Time(bytes, node) {
    const text = BufferClass.from(bytes.subarray(node.contentStart, node.end)).toString("latin1");
    let year;
    let month;
    let day;
    let hour;
    let minute;
    let second;
    if (node.tag === 0x17) {
        const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z?$/.exec(text);
        if (!match) throw codeError(Error, "ERR_OSSL_ASN1_TIME", "Invalid certificate time");
        const yy = Number(match[1]);
        year = yy < 50 ? 2000 + yy : 1900 + yy;
        month = Number(match[2]);
        day = Number(match[3]);
        hour = Number(match[4]);
        minute = Number(match[5]);
        second = Number(match[6] || 0);
    } else {
        const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/.exec(text);
        if (!match) throw codeError(Error, "ERR_OSSL_ASN1_TIME", "Invalid certificate time");
        year = Number(match[1]);
        month = Number(match[2]);
        day = Number(match[3]);
        hour = Number(match[4]);
        minute = Number(match[5]);
        second = Number(match[6] || 0);
    }
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}

const MONTH_LABELS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function formatCertificateTime(date) {
    const day = String(date.getUTCDate()).padStart(2, " ");
    const pad = (value) => String(value).padStart(2, "0");
    return MONTH_LABELS[date.getUTCMonth()] + " " + day + " " +
        pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + ":" +
        pad(date.getUTCSeconds()) + " " + date.getUTCFullYear() + " GMT";
}

function fingerprintOf(algorithm, bytes) {
    const digest = createHash(algorithm).update(bytes).digest();
    const parts = [];
    for (let index = 0; index < digest.byteLength; index += 1) {
        parts.push(digest[index].toString(16).padStart(2, "0").toUpperCase());
    }
    return parts.join(":");
}

function parseIpv4(text) {
    const parts = text.split(".");
    if (parts.length !== 4) return null;
    const bytes = new Uint8Array(4);
    for (let index = 0; index < 4; index += 1) {
        if (!/^\d+$/.test(parts[index])) return null;
        const value = Number(parts[index]);
        if (value > 255) return null;
        bytes[index] = value;
    }
    return bytes;
}

function parseIpv6(text) {
    const halves = text.split("::");
    if (halves.length > 2) return null;
    const parseHalf = (half) => {
        if (half === "") return [];
        const groups = [];
        for (const piece of half.split(":")) {
            if (piece.indexOf(".") !== -1) {
                const ipv4 = parseIpv4(piece);
                if (ipv4 === null) return null;
                groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
                continue;
            }
            if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
            groups.push(parseInt(piece, 16));
        }
        return groups;
    };
    const head = parseHalf(halves[0]);
    const tail = halves.length === 2 ? parseHalf(halves[1]) : [];
    if (head === null || tail === null) return null;
    let groups;
    if (halves.length === 2) {
        const missing = 8 - head.length - tail.length;
        if (missing < 0) return null;
        groups = head.concat(new Array(missing).fill(0), tail);
    } else {
        groups = head;
    }
    if (groups.length !== 8) return null;
    const bytes = new Uint8Array(16);
    for (let index = 0; index < 8; index += 1) {
        bytes[index * 2] = groups[index] >>> 8;
        bytes[index * 2 + 1] = groups[index] & 0xff;
    }
    return bytes;
}

function ipText(bytes) {
    if (bytes.byteLength === 4) return Array.from(bytes).join(".");
    if (bytes.byteLength === 16) {
        const groups = [];
        for (let index = 0; index < 16; index += 2) {
            groups.push(((bytes[index] << 8) | bytes[index + 1]).toString(16));
        }
        return groups.join(":");
    }
    return null;
}

function decimalString(bytes) {
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
    return value.toString();
}

function parseCertificateExtensions(bytes, extensionsNode) {
    const parsed = {
        subjectAltName: undefined,
        keyUsage: undefined,
        infoAccess: undefined,
        ca: false,
        subjectAltNames: { dns: [], email: [], ip: [], uri: [], other: [] },
    };
    const sequence = derRead(bytes, extensionsNode.contentStart);
    for (const extension of derChildren(bytes, sequence.contentStart, sequence.end)) {
        const parts = derChildren(bytes, extension.contentStart, extension.end);
        if (parts.length < 2) continue;
        const oid = decodeOidContent(derContent(bytes, parts[0]));
        let valueNode = parts[1];
        if (valueNode.tag === 0x01) valueNode = parts[2];
        if (!valueNode || valueNode.tag !== 0x04) continue;
        const value = derContent(bytes, valueNode);
        if (oid === "2.5.29.17") {
            const names = [];
            const sequenceNode = derRead(value, 0);
            for (const name of derChildren(value, sequenceNode.contentStart, sequenceNode.end)) {
                const tag = name.tag;
                const content = derContent(value, name);
                if (tag === 0x82) {
                    const host = BufferClass.from(content).toString("utf8");
                    parsed.subjectAltNames.dns.push(host);
                    names.push("DNS:" + host);
                } else if (tag === 0x81) {
                    const email = BufferClass.from(content).toString("utf8");
                    parsed.subjectAltNames.email.push(email);
                    names.push("email:" + email);
                } else if (tag === 0x86) {
                    const uri = BufferClass.from(content).toString("utf8");
                    parsed.subjectAltNames.uri.push(uri);
                    names.push("URI:" + uri);
                } else if (tag === 0x87) {
                    const address = ipText(content);
                    if (address !== null) {
                        parsed.subjectAltNames.ip.push(address);
                        names.push("IP Address:" + address);
                    }
                } else {
                    names.push("othername:" + BufferClass.from(content).toString("hex"));
                }
            }
            parsed.subjectAltName = names.join(", ");
        } else if (oid === "2.5.29.37") {
            const sequenceNode = derRead(value, 0);
            parsed.keyUsage = derChildren(value, sequenceNode.contentStart, sequenceNode.end)
                .map((node) => decodeOidContent(derContent(value, node)));
        } else if (oid === "2.5.29.19") {
            const sequenceNode = derRead(value, 0);
            for (const child of derChildren(value, sequenceNode.contentStart, sequenceNode.end)) {
                if (child.tag === 0x01) {
                    parsed.ca = value[child.contentStart] !== 0;
                }
            }
        } else if (oid === "1.3.6.1.5.5.7.1.1") {
            const sequenceNode = derRead(value, 0);
            const entries = [];
            for (const access of derChildren(value, sequenceNode.contentStart, sequenceNode.end)) {
                const fields = derChildren(value, access.contentStart, access.end);
                if (fields.length < 2) continue;
                const method = decodeOidContent(derContent(value, fields[0]));
                const location = derContent(value, fields[1]);
                if (fields[1].tag === 0x86) {
                    const label = method === "1.3.6.1.5.5.7.48.1"
                        ? "OCSP - URI:"
                        : method === "1.3.6.1.5.5.7.48.2"
                            ? "CA Issuers - URI:"
                            : method + " - URI:";
                    entries.push(label + BufferClass.from(location).toString("utf8"));
                }
            }
            if (entries.length > 0) parsed.infoAccess = entries.join("\n");
        }
    }
    return parsed;
}

function certificatePem(bytes) {
    return pemEncode("CERTIFICATE", bytes);
}

function parseCertificateInput(input) {
    if (input instanceof X509Certificate) return input;
    let bytes;
    if (typeof input === "string") {
        const match = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(input);
        if (!match) {
            throw codeError(
                TypeError,
                "ERR_INVALID_ARG_TYPE",
                "The \"buffer\" argument must be a certificate string or an instance of Buffer, TypedArray, or DataView",
            );
        }
        let body = "";
        for (const line of match[1].split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed.length === 0) continue;
            body += trimmed;
        }
        bytes = codec.base64ToBytes(body, false);
    } else {
        const view = bufferView(input);
        if (view === null) {
            throw invalidArgType(
                "buffer",
                "of type string or an instance of Buffer, TypedArray, or DataView",
                input,
            );
        }
        bytes = new Uint8Array(view);
    }
    return new X509Certificate(bytes);
}

class X509Certificate {
    constructor(input, options) {
        let bytes;
        if (typeof input === "string") {
            bytes = parseCertificateInput(input).raw;
        } else {
            const view = bufferView(input);
            if (view === null) {
                throw invalidArgType(
                    "buffer",
                    "of type string or an instance of Buffer, TypedArray, or DataView",
                    input,
                );
            }
            const text = BufferClass.from(view).toString("latin1");
            bytes = text.indexOf("-----BEGIN CERTIFICATE-----") !== -1
                ? parseCertificateInput(text).raw
                : view;
        }
        if (bytes === null || bytes === undefined) {
            throw invalidArgType(
                "buffer",
                "of type string or an instance of Buffer, TypedArray, or DataView",
                input,
            );
        }
        this._raw = new Uint8Array(bytes);
        if (options !== undefined && options !== null && typeof options !== "object") {
            throw invalidArgType("options", "of type object", options);
        }
        this._parse();
    }

    _parse() {
        const bytes = this._raw;
        const certificate = derRead(bytes, 0);
        const certificateParts = derChildren(bytes, certificate.contentStart, certificate.end);
        if (certificateParts.length < 3) {
            throw codeError(Error, "ERR_OSSL_ASN1_UNEXPECTED_EOF", "Invalid certificate");
        }
        const tbs = certificateParts[0];
        this._tbs = bytes.subarray(tbs.start, tbs.end);
        const algorithmParts = derChildren(
            bytes,
            certificateParts[1].contentStart,
            certificateParts[1].end,
        );
        const signatureOid = decodeOidContent(derContent(bytes, algorithmParts[0]));
        this._signature = SIGNATURE_ALGORITHMS[signatureOid] || {
            name: signatureOid,
            hash: null,
        };
        this._signatureOid = signatureOid;
        const signatureBits = derContent(bytes, certificateParts[2]);
        this._signatureBytes = signatureBits.subarray(1);

        const fields = derChildren(bytes, tbs.contentStart, tbs.end);
        let index = 0;
        if (fields.length > 0 && fields[0].tag === 0xa0) index += 1;
        const serialNode = fields[index];
        this._serialNumber = BufferClass.from(derContent(bytes, serialNode))
            .toString("hex")
            .toUpperCase()
            .replace(/^0+/, "");
        index += 1;
        const issuerNode = fields[index + 1];
        const validityNode = fields[index + 2];
        const subjectNode = fields[index + 3];
        const spkiNode = fields[index + 4];
        this._issuer = parseName(bytes, issuerNode);
        this._subject = parseName(bytes, subjectNode);
        this._spki = new Uint8Array(bytes.subarray(spkiNode.start, spkiNode.end));
        const validity = derChildren(bytes, validityNode.contentStart, validityNode.end);
        this._validFromDate = parseAsn1Time(bytes, validity[0]);
        this._validToDate = parseAsn1Time(bytes, validity[1]);
        this._extensions = {
            subjectAltName: undefined,
            keyUsage: undefined,
            infoAccess: undefined,
            ca: false,
            subjectAltNames: { dns: [], email: [], ip: [], uri: [], other: [] },
        };
        for (let cursor = index + 5; cursor < fields.length; cursor += 1) {
            if (fields[cursor].tag === 0xa3) {
                this._extensions = parseCertificateExtensions(bytes, fields[cursor]);
                break;
            }
        }
    }

    get ca() {
        return this._extensions.ca;
    }

    get fingerprint() {
        return fingerprintOf("sha1", this._raw);
    }

    get fingerprint256() {
        return fingerprintOf("sha256", this._raw);
    }

    get fingerprint512() {
        return fingerprintOf("sha512", this._raw);
    }

    get serialNumber() {
        return this._serialNumber;
    }

    get subject() {
        return this._subject.join("\n");
    }

    get subjectAltName() {
        return this._extensions.subjectAltName;
    }

    get issuer() {
        return this._issuer.join("\n");
    }

    get issuerCertificate() {
        return undefined;
    }

    get infoAccess() {
        return this._extensions.infoAccess;
    }

    get keyUsage() {
        return this._extensions.keyUsage;
    }

    get validFrom() {
        return formatCertificateTime(this._validFromDate);
    }

    get validTo() {
        return formatCertificateTime(this._validToDate);
    }

    get validFromDate() {
        return this._validFromDate;
    }

    get validToDate() {
        return this._validToDate;
    }

    get signatureAlgorithm() {
        return this._signature.name;
    }

    get signatureAlgorithmOid() {
        return this._signatureOid;
    }

    get raw() {
        return toBuffer(new Uint8Array(this._raw));
    }

    get publicKey() {
        if (!this._publicKey) {
            this._publicKey = createPublicKey({
                key: this._spki,
                format: "der",
                type: "spki",
            });
        }
        return this._publicKey;
    }

    _subjectValue(name) {
        const prefix = name + "=";
        for (const entry of this._subject) {
            if (entry.startsWith(prefix)) return entry.slice(prefix.length);
        }
        return undefined;
    }

    checkHost(name) {
        if (typeof name !== "string") {
            throw invalidArgType("name", "of type string", name);
        }
        const target = name.toLowerCase();
        let result;
        for (const pattern of this._extensions.subjectAltNames.dns) {
            const lowered = pattern.toLowerCase();
            if (lowered === target) {
                result = pattern;
                break;
            }
            if (lowered.startsWith("*.")) {
                const suffix = lowered.slice(1);
                if (target.endsWith(suffix)) {
                    const prefix = target.slice(0, target.length - suffix.length);
                    if (prefix.length > 0 && prefix.indexOf(".") === -1) {
                        result = pattern;
                        break;
                    }
                }
            }
        }
        if (result !== undefined) return result;
        const commonName = this._subjectValue("CN");
        if (commonName !== undefined && commonName.toLowerCase() === target) {
            return commonName;
        }
        return undefined;
    }

    checkIP(address) {
        if (typeof address !== "string") {
            throw invalidArgType("ip", "of type string", address);
        }
        const expected = parseIpv4(address) || parseIpv6(address);
        if (expected === null) return undefined;
        for (const candidate of this._extensions.subjectAltNames.ip) {
            const bytes = parseIpv4(candidate) || parseIpv6(candidate);
            if (bytes === null || bytes.byteLength !== expected.byteLength) continue;
            let equal = true;
            for (let index = 0; index < bytes.byteLength; index += 1) {
                if (bytes[index] !== expected[index]) equal = false;
            }
            if (equal) return candidate;
        }
        return undefined;
    }

    checkEmail(email) {
        if (typeof email !== "string") {
            throw invalidArgType("email", "of type string", email);
        }
        const target = email.toLowerCase();
        for (const candidate of this._extensions.subjectAltNames.email) {
            if (candidate.toLowerCase() === target) return candidate;
        }
        return undefined;
    }

    checkIssued(other) {
        if (!(other instanceof X509Certificate)) {
            throw invalidArgType("otherCert", "an instance of X509Certificate", other);
        }
        return this.verify(other.publicKey);
    }

    checkPrivateKey(pkey) {
        if (!(pkey instanceof KeyObject)) {
            throw invalidArgType("pkey", "an instance of KeyObject", pkey);
        }
        const privateKey = createPrivateKey(pkey);
        const publicKey = createPublicKey(privateKey);
        const left = new Uint8Array(this.publicKey.export({ format: "der", type: "spki" }));
        const right = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
        if (left.byteLength !== right.byteLength) return false;
        let difference = 0;
        for (let index = 0; index < left.byteLength; index += 1) {
            difference |= left[index] ^ right[index];
        }
        return difference === 0;
    }

    verify(key) {
        try {
            const publicKey = key === undefined
                ? this.publicKey
                : createPublicKey(key);
            if (this._signature.hash === null) {
                return verify(null, this._tbs, publicKey, this._signatureBytes);
            }
            return verify(
                this._signature.hash,
                this._tbs,
                publicKey,
                this._signatureBytes,
            );
        } catch (_) {
            return false;
        }
    }

    toLegacyObject() {
        return new Certificate(this);
    }

    toString() {
        return certificatePem(this._raw);
    }

    toJSON() {
        return certificatePem(this._raw);
    }
}

function parseSpkac(input) {
    let bytes;
    if (typeof input === "string") {
        bytes = codec.encodeString(input, "latin1");
    } else {
        const view = bufferView(input);
        if (view === null) return null;
        bytes = new Uint8Array(view);
    }
    try {
        const sequence = derRead(bytes, 0);
        const parts = derChildren(bytes, sequence.contentStart, sequence.end);
        if (parts.length < 3) return null;
        const challengeParts = derChildren(bytes, parts[0].contentStart, parts[0].end);
        if (challengeParts.length < 2) return null;
        const spki = new Uint8Array(bytes.subarray(challengeParts[0].start, challengeParts[0].end));
        const challenge = derContent(bytes, challengeParts[1]);
        const algorithmParts = derChildren(bytes, parts[1].contentStart, parts[1].end);
        const signatureOid = decodeOidContent(derContent(bytes, algorithmParts[0]));
        const signatureAlgorithm = SIGNATURE_ALGORITHMS[signatureOid];
        const signatureBits = derContent(bytes, parts[2]);
        return {
            spki,
            challenge: new Uint8Array(challenge),
            signed: new Uint8Array(bytes.subarray(parts[0].start, parts[0].end)),
            signature: new Uint8Array(signatureBits.subarray(1)),
            signatureAlgorithm,
        };
    } catch (_) {
        return null;
    }
}

class Certificate {
    constructor(certificate) {
        this._certificate = certificate instanceof X509Certificate ? certificate : undefined;
    }

    static exportChallenge(spkac) {
        const parsed = parseSpkac(spkac);
        if (parsed === null) return "";
        return toBuffer(parsed.challenge);
    }

    static exportPublicKey(spkac) {
        const parsed = parseSpkac(spkac);
        if (parsed === null) return "";
        return toBuffer(parsed.spki);
    }

    static verifySpkac(spkac) {
        const parsed = parseSpkac(spkac);
        if (parsed === null || parsed.signatureAlgorithm === null) return false;
        try {
            const publicKey = createPublicKey({
                key: parsed.spki,
                format: "der",
                type: "spki",
            });
            if (parsed.signatureAlgorithm.hash === null) {
                return verify(null, parsed.signed, publicKey, parsed.signature);
            }
            return verify(
                parsed.signatureAlgorithm.hash,
                parsed.signed,
                publicKey,
                parsed.signature,
            );
        } catch (_) {
            return false;
        }
    }

    exportChallenge(spkac) {
        return Certificate.exportChallenge(spkac);
    }

    exportPublicKey(spkac) {
        return Certificate.exportPublicKey(spkac);
    }

    verifySpkac(spkac) {
        return Certificate.verifySpkac(spkac);
    }
}

// ---------------------------------------------------------------------------
// Module object
// ---------------------------------------------------------------------------

// Reuse a pre-registered object when the integration provides one so commonjs
// and ESM observe exactly one module instance.
let crypto = {};
if (typeof globalThis.__njs_get_builtin === "function") {
    try {
        crypto = globalThis.__njs_get_builtin("node:crypto") || {};
    } catch (_) {
        crypto = {};
    }
}
if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:crypto requires __njs_register_builtin");
}

crypto.createHash = createHash;
crypto.createHmac = createHmac;
crypto.randomBytes = randomBytes;
crypto.randomFill = randomFill;
crypto.randomFillSync = randomFillSync;
crypto.randomInt = randomInt;
crypto.randomUUID = randomUUID;
crypto.randomUUIDv7 = randomUUIDv7;
crypto.pbkdf2 = pbkdf2;
crypto.pbkdf2Sync = pbkdf2Sync;
crypto.hkdf = hkdf;
crypto.hkdfSync = hkdfSync;
crypto.scrypt = scrypt;
crypto.scryptSync = scryptSync;
crypto.argon2 = argon2;
crypto.argon2Sync = argon2Sync;
crypto.checkPrime = checkPrime;
crypto.checkPrimeSync = checkPrimeSync;
crypto.generatePrime = generatePrime;
crypto.generatePrimeSync = generatePrimeSync;
crypto.createCipheriv = createCipheriv;
crypto.createDecipheriv = createDecipheriv;
crypto.Cipheriv = Cipheriv;
crypto.Decipheriv = Decipheriv;
crypto.getCiphers = getCiphers;
crypto.getCipherInfo = getCipherInfo;
crypto.getHashes = getHashes;
crypto.getCurves = getCurves;
crypto.getMacs = getMacs;
crypto.createMac = createMac;
crypto.hash = hash;
crypto.timingSafeEqual = timingSafeEqual;
crypto.KeyObject = KeyObject;
crypto.createSecretKey = createSecretKey;
crypto.generateKey = generateKey;
crypto.generateKeySync = generateKeySync;
crypto.createPrivateKey = createPrivateKey;
crypto.createPublicKey = createPublicKey;
crypto.sign = sign;
crypto.verify = verify;
crypto.createSign = createSign;
crypto.createVerify = createVerify;
crypto.Hash = Hash;
crypto.Hmac = Hmac;
crypto.Sign = Sign;
crypto.Verify = Verify;
crypto.Certificate = Certificate;
crypto.X509Certificate = X509Certificate;
crypto.DiffieHellman = DiffieHellman;
crypto.DiffieHellmanGroup = DiffieHellmanGroup;
crypto.createDiffieHellman = createDiffieHellman;
crypto.createDiffieHellmanGroup = createDiffieHellmanGroup;
crypto.getDiffieHellman = getDiffieHellman;
crypto.ECDH = ECDH;
crypto.createECDH = createECDH;
crypto.diffieHellman = diffieHellman;
crypto.publicEncrypt = publicEncrypt;
crypto.privateDecrypt = privateDecrypt;
crypto.privateEncrypt = privateEncrypt;
crypto.publicDecrypt = publicDecrypt;
crypto.getFips = getFips;
crypto.setFips = setFips;
crypto.setEngine = setEngine;
crypto.secureHeapUsed = secureHeapUsed;
crypto.generateKeyPairSync = generateKeyPairSync;
crypto.generateKeyPair = generateKeyPair;
crypto.encapsulate = function encapsulate() {
    throw unsupported("KEM encapsulation is not supported by this build");
};
crypto.decapsulate = function decapsulate() {
    throw unsupported("KEM decapsulation is not supported by this build");
};
crypto.parsePKCS12 = function parsePKCS12() {
    throw unsupported("PKCS#12 parsing is not supported by this build");
};
// Node exposes OpenSSL's option flags and algorithm identifiers through
// `crypto.constants`, and the legacy `node:constants` module flattens the
// whole table.  nanojs implements crypto with ring/rustls rather than OpenSSL,
// but these are public API values: consumers pass them as padding/version
// options and compare capability flags.  Keep the ABI values aligned with the
// OpenSSL 3.x build Node 24 reports.  The cipher lists are descriptive only;
// node:tls is rustls-based and does not accept a `ciphers` option.
const DEFAULT_CIPHER_LIST =
    "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:" +
    "ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:" +
    "ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:" +
    "DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:" +
    "ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:" +
    "DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA";

crypto.constants = Object.freeze({
    OPENSSL_VERSION_NUMBER: 0x30600050, // OpenSSL 3.6.5
    SSL_OP_ALL: 0x80000850,
    SSL_OP_ALLOW_NO_DHE_KEX: 0x400,
    SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION: 0x40000,
    SSL_OP_CIPHER_SERVER_PREFERENCE: 0x400000,
    SSL_OP_CISCO_ANYCONNECT: 0x8000,
    SSL_OP_COOKIE_EXCHANGE: 0x2000,
    SSL_OP_CRYPTOPRO_TLSEXT_BUG: 0x80000000,
    SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS: 0x800,
    SSL_OP_LEGACY_SERVER_CONNECT: 0x4,
    SSL_OP_NO_COMPRESSION: 0x20000,
    SSL_OP_NO_ENCRYPT_THEN_MAC: 0x80000,
    SSL_OP_NO_QUERY_MTU: 0x1000,
    SSL_OP_NO_RENEGOTIATION: 0x40000000,
    SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 0x10000,
    SSL_OP_NO_SSLv2: 0x0,
    SSL_OP_NO_SSLv3: 0x2000000,
    SSL_OP_NO_TICKET: 0x4000,
    SSL_OP_NO_TLSv1: 0x4000000,
    SSL_OP_NO_TLSv1_1: 0x10000000,
    SSL_OP_NO_TLSv1_2: 0x8000000,
    SSL_OP_NO_TLSv1_3: 0x20000000,
    SSL_OP_PRIORITIZE_CHACHA: 0x200000,
    SSL_OP_TLS_ROLLBACK_BUG: 0x800000,
    ENGINE_METHOD_RSA: 0x1,
    ENGINE_METHOD_DSA: 0x2,
    ENGINE_METHOD_DH: 0x4,
    ENGINE_METHOD_RAND: 0x8,
    ENGINE_METHOD_EC: 0x800,
    ENGINE_METHOD_CIPHERS: 0x40,
    ENGINE_METHOD_DIGESTS: 0x80,
    ENGINE_METHOD_PKEY_METHS: 0x200,
    ENGINE_METHOD_PKEY_ASN1_METHS: 0x400,
    ENGINE_METHOD_ALL: 0xffff,
    ENGINE_METHOD_NONE: 0x0,
    DH_CHECK_P_NOT_SAFE_PRIME: 0x2,
    DH_CHECK_P_NOT_PRIME: 0x1,
    DH_UNABLE_TO_CHECK_GENERATOR: 0x4,
    DH_NOT_SUITABLE_GENERATOR: 0x8,
    RSA_PKCS1_PADDING: 1,
    RSA_SSLV23_PADDING: 2,
    RSA_NO_PADDING: 3,
    RSA_PKCS1_OAEP_PADDING: 4,
    RSA_X931_PADDING: 5,
    RSA_PKCS1_PSS_PADDING: 6,
    RSA_PSS_SALTLEN_DIGEST: -1,
    RSA_PSS_SALTLEN_MAX_SIGN: -2,
    RSA_PSS_SALTLEN_AUTO: -2,
    defaultCoreCipherList: DEFAULT_CIPHER_LIST,
    TLS1_VERSION: 0x301,
    TLS1_1_VERSION: 0x302,
    TLS1_2_VERSION: 0x303,
    TLS1_3_VERSION: 0x304,
    POINT_CONVERSION_COMPRESSED: 2,
    POINT_CONVERSION_UNCOMPRESSED: 4,
    POINT_CONVERSION_HYBRID: 6,
    defaultCipherList: DEFAULT_CIPHER_LIST,
});
if (globalThis.crypto && globalThis.crypto.subtle) {
    crypto.webcrypto = globalThis.crypto;
}
if (globalThis.crypto) {
    Object.defineProperty(crypto, "subtle", {
        configurable: false,
        enumerable: true,
        get: () => globalThis.crypto.subtle,
    });
    crypto.getRandomValues = function getRandomValues(array) {
        return globalThis.crypto.getRandomValues(array);
    };
}
let legacyRandomBytes = randomBytes;
Object.defineProperties(crypto, {
    prng: {
        configurable: true,
        enumerable: false,
        get: () => legacyRandomBytes,
        set: (value) => { legacyRandomBytes = value; },
    },
    pseudoRandomBytes: {
        configurable: true,
        enumerable: false,
        get: () => legacyRandomBytes,
        set: (value) => { legacyRandomBytes = value; },
    },
    rng: {
        configurable: true,
        enumerable: false,
        get: () => legacyRandomBytes,
        set: (value) => { legacyRandomBytes = value; },
    },
    fips: {
        configurable: false,
        enumerable: false,
        get: getFips,
        set: setFips,
    },
});
Object.defineProperty(globalThis, "__njs_is_key_object", {
    configurable: true,
    enumerable: false,
    writable: false,
    value: (value) => keyObjectStates.has(value),
});
globalThis.__njs_register_builtin("node:crypto", crypto);
})();
