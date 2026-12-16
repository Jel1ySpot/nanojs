import { codedError, invalidArgType } from "../errors.js";
import { validateString } from "../validators.js";
import { getCurves } from "./keys.js";
import native from "njs:native/crypto";
import { Buffer } from "../buffer.js";
import { bufferView } from "../../byte_views.js";
function curve(name) {
    validateString(name, "curve");
    const id =
        {
            "p-256": "prime256v1",
            "p-384": "secp384r1",
            "p-521": "secp521r1",
            secp256r1: "prime256v1",
        }[name.toLowerCase()] ?? name;
    if (!getCurves().includes(id))
        throw codedError("ERR_CRYPTO_INVALID_CURVE", "Invalid EC curve name", TypeError);
    return id;
}
function data(value, encoding) {
    if (typeof value === "string") return Buffer.from(value, encoding);
    const bytes = bufferView(value);
    if (!bytes)
        throw invalidArgType(
            "key",
            ["string", "Buffer", "ArrayBuffer", "TypedArray", "DataView"],
            value
        );
    return bytes;
}
function output(bytes, encoding) {
    const buffer = Buffer.from(bytes);
    return !encoding || encoding === "buffer" ? buffer : buffer.toString(encoding);
}
function point(handle, encoding, format) {
    if (format != null && !["uncompressed", "compressed", "hybrid"].includes(format))
        throw codedError(
            "ERR_CRYPTO_ECDH_INVALID_FORMAT",
            "Invalid ECDH format: " + format,
            TypeError
        );
    const raw = format === "compressed" ? handle.compressed() : handle.exportRaw();
    if (format === "hybrid") raw[0] = 6 | (raw.at(-1) & 1);
    return output(raw, encoding);
}
function publicPoint(name, bytes) {
    try {
        return native.publicFromRaw(name, bytes);
    } catch (error) {
        throw codedError("ERR_CRYPTO_OPERATION_FAILED", "Failed to convert Buffer to EC_POINT");
    }
}
export function ECDH(name) {
    if (!new.target) return new ECDH(name);
    this._curve = curve(name);
}
ECDH.convertKey = function (key, name, inputEncoding, outputEncoding, format) {
    const id = curve(name);
    const bytes = data(key, inputEncoding);
    return point(publicPoint(id, bytes), outputEncoding, format);
};
ECDH.prototype.generateKeys = function (encoding, format) {
    this._private = native.generatePrivateKey(this._curve);
    this._public = native.publicFromPrivate(this._private);
    return this.getPublicKey(encoding, format);
};
ECDH.prototype.setPrivateKey = function (key, encoding) {
    const bytes = data(key, encoding);
    let secret;
    try {
        secret = native.privateFromRaw(this._curve, bytes, undefined);
    } catch (error) {
        throw codedError(
            "ERR_CRYPTO_INVALID_KEYTYPE",
            "Private key is not valid for specified curve",
            RangeError
        );
    }
    this._private = secret;
    this._public = native.publicFromPrivate(secret);
    return this;
};
ECDH.prototype.setPublicKey = function (key, encoding) {
    this._public = publicPoint(this._curve, data(key, encoding));
    return this;
};
ECDH.prototype.getPublicKey = function (encoding, format) {
    if (!this._public) throw new Error("Failed to get ECDH public key");
    return point(this._public, encoding, format);
};
ECDH.prototype.getPrivateKey = function (encoding) {
    if (!this._private) throw new Error("Failed to get ECDH private key");
    const bytes = this._private.exportRaw();
    let offset = 0;
    while (bytes[offset] === 0) offset++;
    return output(bytes.subarray(offset), encoding);
};
ECDH.prototype.computeSecret = function (value, inputEncoding, outputEncoding) {
    const bytes = data(value, inputEncoding);
    if (!this._private || !this._private.matches(this._public))
        throw codedError("ERR_CRYPTO_INVALID_KEYPAIR", "Invalid key pair", RangeError);
    let peer;
    try {
        peer = native.publicFromRaw(this._curve, bytes);
    } catch (error) {
        throw codedError(
            "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY",
            "Public key is not valid for specified curve"
        );
    }
    return output(this._private.derive(peer), outputEncoding);
};
export function createECDH(name) {
    return new ECDH(name);
}
