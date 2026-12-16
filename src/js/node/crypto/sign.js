import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { validateInt32, validateFunction, validateString } from "../validators.js";
import codec from "../../codec.js";
import { bufferView } from "../../byte_views.js";
import { defer, toBuffer, updateBytes, keyStateOf } from "./common.js";
import { KeyObject, resolveKey } from "./keys.js";
import { Writable } from "../stream/index.js";
import { Buffer } from "../buffer.js";
import native from "njs:native/crypto";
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
function resolve(key, secret) {
    return keyStateOf(resolveKey(key, secret)).handle;
}
function signatureBytes(value, name) {
    if (typeof value === "string") return codec.encodeString(value);
    const bytes = bufferView(value);
    if (!bytes)
        throw invalidArgType(
            name,
            ["string", "ArrayBuffer", "Buffer", "TypedArray", "DataView"],
            value
        );
    return bytes;
}
function signature(verify, algorithm, data, key, sig, callback, stream = false) {
    if (algorithm != null) validateString(algorithm, "algorithm");
    if (callback !== undefined) validateFunction(callback, "callback");
    const input = signatureBytes(data, "data");
    const options = key instanceof KeyObject ? {} : (key ?? {});
    const { padding, saltLength, dsaEncoding = "der" } = options;
    if (
        padding !== undefined &&
        (!Number.isInteger(padding) || padding < -0x80000000 || padding > 0x7fffffff)
    )
        throw invalidArgValue("options.padding", padding);
    if (
        saltLength !== undefined &&
        (!Number.isInteger(saltLength) || saltLength < -0x80000000 || saltLength > 0x7fffffff)
    )
        throw invalidArgValue("options.saltLength", saltLength);
    if (!["der", "ieee-p1363"].includes(dsaEncoding))
        throw invalidArgValue("options.dsaEncoding", dsaEncoding);
    const context = options.context === undefined ? undefined : bufferView(options.context);
    if (context === null)
        throw invalidArgType(
            "options.context",
            ["Buffer", "TypedArray", "DataView"],
            options.context
        );
    if (context?.length > 255)
        throw codedError(
            "ERR_OUT_OF_RANGE",
            "context string must be at most 255 bytes",
            RangeError
        );
    const value = verify ? signatureBytes(sig, "signature") : null;
    const handle = keyStateOf(
        resolveKey(key, !verify, stream && !verify ? "privateKey" : "key")
    ).handle;
    if (context?.length && algorithm != null) throw new Error("Context parameter is unsupported");
    const run = () =>
        verify
            ? handle.verify(
                  algorithm,
                  input,
                  value,
                  dsaEncoding,
                  padding,
                  saltLength,
                  context,
                  stream
              )
            : toBuffer(
                  handle.sign(algorithm, input, dsaEncoding, padding, saltLength, context, stream)
              );
    if (!callback) return run();
    let result;
    try {
        result = run();
    } catch (error) {
        defer(() => callback(error));
        return;
    }
    defer(() => callback(null, result));
}
export function sign(algorithm, data, key, callback) {
    return signature(false, algorithm, data, key, undefined, callback);
}
export function verify(algorithm, data, key, sig, callback) {
    return signature(true, algorithm, data, key, sig, callback);
}
class SignatureStream extends Writable {
    constructor(algorithm, options) {
        validateString(algorithm, "algorithm");
        if (algorithm.toLowerCase() === "dss1") algorithm = "sha1";
        if (!native.digestSize(algorithm))
            throw codedError("ERR_CRYPTO_INVALID_DIGEST", "Invalid digest");
        super(options);
        this._algorithm = algorithm;
        this._chunks = [];
    }
    update(data, encoding) {
        if (!this._chunks) throw codedError("ERR_CRYPTO_INVALID_STATE", "Not initialised");
        this._chunks.push(new Uint8Array(updateBytes(data, encoding, "data")));
        return this;
    }
    _write(chunk, encoding, callback) {
        this.update(chunk, encoding);
        callback();
    }
    _take() {
        if (!this._chunks) throw codedError("ERR_CRYPTO_INVALID_STATE", "Not initialised");
        return concatChunks(this._chunks);
    }
}
class SignStream extends SignatureStream {
    sign(key, encoding) {
        if (key == null)
            throw codedError("ERR_CRYPTO_SIGN_KEY_REQUIRED", "No key provided to sign");
        const result = signature(
            false,
            this._algorithm,
            this._take(),
            key,
            undefined,
            undefined,
            true
        );
        this._chunks = null;
        return Buffer.isEncoding(encoding) ? result.toString(encoding) : result;
    }
}
class VerifyStream extends SignatureStream {
    verify(key, sig, encoding) {
        const result = signature(
            true,
            this._algorithm,
            this._take(),
            key,
            typeof sig === "string" ? codec.encodeString(sig, encoding) : sig,
            undefined,
            true
        );
        this._chunks = null;
        return result;
    }
}
export function Sign(algorithm, options) {
    return Reflect.construct(SignStream, [algorithm, options], new.target ?? Sign);
}
export function Verify(algorithm, options) {
    return Reflect.construct(VerifyStream, [algorithm, options], new.target ?? Verify);
}
Sign.prototype = SignStream.prototype;
Verify.prototype = VerifyStream.prototype;
Sign.prototype.constructor = Sign;
Verify.prototype.constructor = Verify;
export function createSign(algorithm, options) {
    return new Sign(algorithm, options);
}
export function createVerify(algorithm, options) {
    return new Verify(algorithm, options);
}
function rsa(key, data, secret, reverse) {
    const opts = key ?? {};
    const input =
        typeof data === "string" ? codec.encodeString(data, opts.encoding) : bufferView(data);
    if (!input)
        throw invalidArgType(
            "buffer",
            ["string", "Buffer", "TypedArray", "DataView", "ArrayBuffer"],
            data
        );
    const { padding = reverse ? 1 : 4, oaepHash = "sha1", mgf1Hash = oaepHash, oaepLabel } = opts;
    validateInt32(padding, "options.padding", 1);
    validateString(oaepHash, "options.oaepHash");
    validateString(mgf1Hash, "options.mgf1Hash");
    if (padding === 4 && (!native.digestSize(oaepHash) || !native.digestSize(mgf1Hash)))
        throw codedError("ERR_OSSL_EVP_INVALID_DIGEST", "Invalid digest");
    const label =
        oaepLabel === undefined
            ? new Uint8Array()
            : typeof oaepLabel === "string"
              ? codec.encodeString(oaepLabel, opts.encoding)
              : bufferView(oaepLabel);
    if (!label)
        throw invalidArgType(
            "options.oaepLabel",
            ["string", "Buffer", "TypedArray", "DataView", "ArrayBuffer"],
            oaepLabel
        );
    const handle = resolve(key, secret);
    return toBuffer(
        handle[secret ? "decrypt" : "encrypt"](
            input,
            reverse ? -padding : padding,
            oaepHash,
            mgf1Hash,
            label
        )
    );
}
export function publicEncrypt(key, buffer) {
    return rsa(key, buffer, false, false);
}
export function privateDecrypt(key, buffer) {
    return rsa(key, buffer, true, false);
}
export function privateEncrypt(key, buffer) {
    return rsa(key, buffer, true, true);
}
export function publicDecrypt(key, buffer) {
    return rsa(key, buffer, false, true);
}
