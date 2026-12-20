import { callableConstructor } from "../compat_helpers.js";
import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { validateObject, validateString, validateUint32 } from "../validators.js";
import native from "njs:native/crypto";
import { Buffer as BufferClass } from "../buffer.js";
import codec from "../../codec.js";
import { bufferView } from "../../byte_views.js";
import Transform from "../stream/transform.js";
import { toBuffer, updateBytes, secretKeyBytes } from "./common.js";

const copyToken = Symbol("copy");
function finalizedError() {
    return codedError("ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
}
function digestOptions(algorithm, options, oneShot = false) {
    validateString(algorithm, "algorithm");
    if (options !== undefined) validateObject(options, "options");
    const size = native.digestSize(algorithm);
    if (!size)
        throw new Error(
            oneShot
                ? "Digest method " + algorithm + " is not supported"
                : "Digest method not supported"
        );
    const length = options?.outputLength;
    if (length !== undefined)
        validateUint32(length, oneShot ? "outputLength" : "options.outputLength");
    if (/^shake-?(128|256)$/i.test(algorithm)) return length ?? size;
    if (length !== undefined && length !== size) {
        if (oneShot)
            throw new Error(
                "Output length " +
                    length +
                    " is invalid for " +
                    algorithm +
                    ", which does not support XOF"
            );
        throw codedError("ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH", "not XOF or invalid length");
    }
}
function output(buffer, encoding) {
    return typeof encoding === "string" && BufferClass.isEncoding(encoding)
        ? buffer.toString(encoding)
        : buffer;
}
class HashBase extends Transform {
    constructor(handle, options) {
        super({ defaultEncoding: options?.defaultEncoding, highWaterMark: options?.highWaterMark });
        this._handle = handle;
        this._finalized = false;
    }
    update(data, inputEncoding) {
        if (this._finalized || this._result) throw finalizedError();
        this._handle.update(updateBytes(data, inputEncoding, "data"));
        return this;
    }
    digest(encoding) {
        if (this._finalized) throw finalizedError();
        const label = `${encoding}`;
        this._finalized = true;
        return output(this._result ?? toBuffer(this._handle.digest()), label);
    }
    _transform(chunk, encoding, done) {
        try {
            this.update(chunk, encoding);
        } catch (e) {
            done(e);
            return;
        }
        done();
    }
    _flush(done) {
        try {
            this._result = toBuffer(this._handle.digest());
        } catch (e) {
            done(e);
            return;
        }
        done(null, this._result);
    }
}
class Hash extends HashBase {
    constructor(algorithm, options, handle) {
        if (algorithm === copyToken) {
            super(handle, options);
            return;
        }
        super(native.hashCreate(algorithm, digestOptions(algorithm, options)), options);
        this._algorithm = algorithm;
    }
    copy(options) {
        if (this._finalized || this._result) throw finalizedError();
        const length = digestOptions(this._algorithm, options);
        const copy = new Hash(copyToken, options, this._handle.copy(length));
        copy._algorithm = this._algorithm;
        return copy;
    }
}
class Hmac extends HashBase {
    constructor(algorithm, key, options) {
        validateString(algorithm, "algorithm");
        if (options !== undefined) validateObject(options, "options");
        if (!native.digestSize(algorithm) || /^shake/i.test(algorithm))
            throw codedError(
                "ERR_CRYPTO_INVALID_DIGEST",
                "Invalid digest: " + algorithm,
                TypeError
            );
        const bytes =
            typeof key === "string"
                ? codec.encodeString(key, options?.encoding)
                : (secretKeyBytes(key) ?? bufferView(key));
        if (!bytes)
            throw invalidArgType(
                "key",
                [
                    "string",
                    "ArrayBuffer",
                    "Buffer",
                    "TypedArray",
                    "DataView",
                    "KeyObject",
                    "CryptoKey",
                ],
                key
            );
        super(native.macCreate("hmac", bytes, { digest: algorithm }), options);
    }
    digest(encoding) {
        return this._finalized ? output(BufferClass.alloc(0), encoding) : super.digest(encoding);
    }
}
function createHash(algorithm, options) {
    return new Hash(algorithm, options);
}
function createHmac(algorithm, key, options) {
    return new Hmac(algorithm, key, options);
}
function hash(algorithm, data, options) {
    if (typeof options === "string") options = { outputEncoding: options };
    const length = digestOptions(algorithm, options, true);
    const encoding = options?.outputEncoding ?? "hex";
    validateString(encoding, "outputEncoding");
    if (encoding !== "buffer" && !BufferClass.isEncoding(encoding))
        throw invalidArgValue("outputEncoding", encoding);
    const handle = native.hashCreate(algorithm, length);
    handle.update(updateBytes(data, undefined, "data"));
    return output(toBuffer(handle.digest()), encoding);
}
const digests = [
    "md5",
    "md5-sha1",
    "ripemd160",
    "sha1",
    "sha224",
    "sha256",
    "sha384",
    "sha512",
    "sha512-224",
    "sha512-256",
    "sha3-224",
    "sha3-256",
    "sha3-384",
    "sha3-512",
    "shake128",
    "shake256",
    "sm3",
    "blake2b512",
    "blake2s256",
];
function getHashes() {
    return digests
        .concat(
            digests
                .filter((name) => /^(sha|md5$)/.test(name))
                .map((name) => "RSA-" + name.toUpperCase())
        )
        .filter((name) => native.digestSize(name))
        .sort();
}
function timingSafeEqual(left, right) {
    const leftBytes = bufferView(left);
    if (leftBytes === null) {
        throw invalidArgType(
            "buf1",
            "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            left
        );
    }
    const rightBytes = bufferView(right);
    if (rightBytes === null) {
        throw invalidArgType(
            "buf2",
            "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            right
        );
    }
    if (leftBytes.byteLength !== rightBytes.byteLength) {
        throw codedError(
            "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
            "Input buffers must have the same byte length",
            RangeError
        );
    }
    return native.timingSafeEqual(leftBytes, rightBytes);
}

const publicHmac = callableConstructor(Hmac);
export { createHash, Hash, publicHmac as Hmac, createHmac, hash, getHashes, timingSafeEqual };
