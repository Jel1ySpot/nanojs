import { outOfRange, codedError, invalidArgType } from "../errors.js";
import {
    validateObject,
    validateString,
    validateInt32,
    validateUint32,
    validateFunction,
    validateInteger,
    validateOneOf,
} from "../validators.js";
import native from "njs:native/crypto";
import codec from "../../codec.js";
import { bufferView } from "../../byte_views.js";
import { defer, toBuffer, secretKeyBytes } from "./common.js";

function deriveBytes(value, name) {
    if (typeof value === "string") return codec.encodeString(value, "utf8");
    const view = bufferView(value);
    if (view !== null) return view;
    throw invalidArgType(
        name,
        "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer",
        value
    );
}

function checkIterations(value) {
    validateInt32(value, "iterations", 1);
    return value;
}
function checkKeylen(value) {
    validateInt32(value, "keylen", 0);
    return value;
}
function checkDigest(value) {
    if (typeof value !== "string") {
        throw invalidArgType("digest", "of type string", value);
    }
    if (!native.digestSize(value) || /^shake/i.test(value))
        throw codedError("ERR_CRYPTO_INVALID_DIGEST", "Invalid digest: " + value, TypeError);
    return value;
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
    if (typeof digest === "function") {
        callback = digest;
        digest = undefined;
    }
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const passwordBytes = deriveBytes(password, "password");
    const saltBytes = deriveBytes(salt, "salt");
    const iterationCount = checkIterations(iterations);
    const length = checkKeylen(keylen);
    const algorithm = checkDigest(digest);
    if (typeof native.pbkdf2Async === "function") {
        native.pbkdf2Async(passwordBytes, saltBytes, iterationCount, length, algorithm).then(
            (bytes) => callback(null, toBuffer(bytes)),
            (error) => callback(error)
        );
        return undefined;
    }
    defer(() => {
        try {
            callback(
                null,
                toBuffer(native.pbkdf2(passwordBytes, saltBytes, iterationCount, length, algorithm))
            );
        } catch (error) {
            callback(error);
        }
    });
    return undefined;
}

function checkHkdfLength(algorithm, keylen) {
    const maximum = 255 * native.digestSize(algorithm);
    if (keylen > maximum) {
        throw codedError("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length", RangeError);
    }
    return keylen;
}

function toArrayBuffer(bytes) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function hkdfArgs(digest, ikm, salt, info, keylen) {
    validateString(digest, "digest");
    const ikmBytes = secretKeyBytes(ikm) ?? deriveBytes(ikm, "ikm");
    const saltBytes = deriveBytes(salt, "salt");
    const infoBytes = deriveBytes(info, "info");
    validateInt32(keylen, "length", 0);
    if (infoBytes.length > 1024)
        throw outOfRange("info", "must not contain more than 1024 bytes", infoBytes.length);
    const algorithm = checkDigest(digest);
    return [algorithm, ikmBytes, saltBytes, infoBytes, checkHkdfLength(algorithm, keylen)];
}
function hkdfSync(digest, ikm, salt, info, keylen) {
    return toArrayBuffer(native.hkdf(...hkdfArgs(digest, ikm, salt, info, keylen)));
}
function hkdf(digest, ikm, salt, info, keylen, callback) {
    const [algorithm, ikmBytes, saltBytes, infoBytes, length] = hkdfArgs(
        digest,
        ikm,
        salt,
        info,
        keylen
    );
    validateFunction(callback, "callback");
    if (typeof native.hkdfAsync === "function") {
        native.hkdfAsync(algorithm, ikmBytes, saltBytes, infoBytes, length).then(
            (bytes) => callback(null, toArrayBuffer(bytes)),
            (error) => callback(error)
        );
        return undefined;
    }
    defer(() => {
        try {
            callback(
                null,
                toArrayBuffer(native.hkdf(algorithm, ikmBytes, saltBytes, infoBytes, length))
            );
        } catch (error) {
            callback(error);
        }
    });
    return undefined;
}

function normalizeScryptOptions(options = {}) {
    validateObject(options, "options");
    function parameter(short, long, fallback) {
        const a = options[short],
            b = options[long];
        if (a !== undefined && b !== undefined)
            throw codedError(
                "ERR_INCOMPATIBLE_OPTION_PAIR",
                'Option "' + short + '" cannot be used in combination with option "' + long + '"',
                TypeError
            );
        const value = a !== undefined ? a : b;
        if (value === undefined) return fallback;
        validateUint32(value, a !== undefined ? short : long);
        return value || fallback;
    }
    const N = parameter("N", "cost", 16384),
        r = parameter("r", "blockSize", 8),
        p = parameter("p", "parallelization", 1);
    const { maxmem = 32 * 1024 * 1024 } = options;
    validateInteger(maxmem, "maxmem", 0);
    const limit = maxmem || 32 * 1024 * 1024;
    if (N < 2 || (N & (N - 1)) !== 0)
        throw codedError("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", "Invalid scrypt params", RangeError);
    if (N >= 2 ** (16 * r) || p * r >= 2 ** 30 || 128 * r * (N + p + 2) > limit)
        throw codedError(
            "ERR_CRYPTO_INVALID_SCRYPT_PARAMS",
            "Invalid scrypt params: memory limit exceeded",
            RangeError
        );
    return { N, r, p, maxmem: limit };
}
function scryptSync(password, salt, keylen, options) {
    const passwordBytes = deriveBytes(password, "password");
    const saltBytes = deriveBytes(salt, "salt");
    const length = checkKeylen(keylen);
    const opts = normalizeScryptOptions(options);
    return toBuffer(
        native.scrypt(passwordBytes, saltBytes, length, opts.N, opts.r, opts.p, opts.maxmem)
    );
}

function scrypt(password, salt, keylen, options, callback) {
    let opts = options;
    let done = callback;
    if (typeof opts === "function") {
        done = opts;
        opts = undefined;
    }
    const passwordBytes = deriveBytes(password, "password");
    const saltBytes = deriveBytes(salt, "salt");
    const length = checkKeylen(keylen);
    const normalized = normalizeScryptOptions(opts);
    validateFunction(done, "callback");
    if (typeof native.scryptAsync === "function") {
        native
            .scryptAsync(
                passwordBytes,
                saltBytes,
                length,
                normalized.N,
                normalized.r,
                normalized.p,
                normalized.maxmem
            )
            .then(
                (bytes) => done(null, toBuffer(bytes)),
                (error) => done(error)
            );
        return undefined;
    }
    defer(() => {
        try {
            done(
                null,
                toBuffer(
                    native.scrypt(
                        passwordBytes,
                        saltBytes,
                        length,
                        normalized.N,
                        normalized.r,
                        normalized.p,
                        normalized.maxmem
                    )
                )
            );
        } catch (error) {
            done(error);
        }
    });
    return undefined;
}

function argon2Options(name, parameters) {
    validateString(name, "algorithm");
    validateOneOf(name, "algorithm", ["argon2d", "argon2i", "argon2id"]);
    validateObject(parameters, "parameters");
    const message = deriveBytes(parameters.message, "parameters.message"),
        nonce = deriveBytes(parameters.nonce, "parameters.nonce");
    const { parallelism, tagLength, memory, passes } = parameters;
    validateInteger(nonce.byteLength, "parameters.nonce.byteLength", 8, 0xffffffff);
    validateInteger(parallelism, "parameters.parallelism", 1, 0xffffff);
    validateInteger(tagLength, "parameters.tagLength", 4, 0xffffffff);
    validateInteger(memory, "parameters.memory", 8 * parallelism, 0xffffffff);
    validateUint32(passes, "parameters.passes", true);
    const secret =
        parameters.secret === undefined
            ? new Uint8Array(0)
            : deriveBytes(parameters.secret, "parameters.secret");
    const associatedData =
        parameters.associatedData === undefined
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
    return toBuffer(
        native.argon2(
            opts.name,
            opts.message,
            opts.nonce,
            opts.parallelism,
            opts.tagLength,
            opts.memory,
            opts.passes,
            opts.secret,
            opts.associatedData
        )
    );
}

function argon2(algorithm, parameters, callback) {
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const opts = argon2Options(algorithm, parameters);
    if (typeof native.argon2Async === "function") {
        native
            .argon2Async(
                opts.name,
                opts.message,
                opts.nonce,
                opts.parallelism,
                opts.tagLength,
                opts.memory,
                opts.passes,
                opts.secret,
                opts.associatedData
            )
            .then(
                (bytes) => callback(null, toBuffer(bytes)),
                (error) => callback(error)
            );
        return undefined;
    }
    defer(() => {
        try {
            callback(
                null,
                toBuffer(
                    native.argon2(
                        opts.name,
                        opts.message,
                        opts.nonce,
                        opts.parallelism,
                        opts.tagLength,
                        opts.memory,
                        opts.passes,
                        opts.secret,
                        opts.associatedData
                    )
                )
            );
        } catch (error) {
            callback(error);
        }
    });
    return undefined;
}

export {
    toArrayBuffer,
    pbkdf2Sync,
    pbkdf2,
    hkdfSync,
    hkdf,
    scryptSync,
    scrypt,
    argon2Sync,
    argon2,
};
