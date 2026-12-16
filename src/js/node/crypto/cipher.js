import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { validateString, validateOneOf, validateEncoding } from "../validators.js";
import native from "njs:native/crypto";
import codec from "../../codec.js";
import { bufferView } from "../../byte_views.js";
import { toBuffer, secretKeyBytes } from "./common.js";
import { Buffer } from "../buffer.js";
import Transform from "../stream/transform.js";
import decoder from "../string_decoder.js";
import { getCipherInfo, validIv } from "./cipher_info.js";
export { getCipherInfo, getCiphers } from "./cipher_info.js";

function bytes(value, name, encoding) {
    if (typeof value === "string") {
        validateEncoding(value, encoding);
        return codec.encodeString(value, encoding);
    }
    const view = bufferView(value);
    if (!view)
        throw invalidArgType(
            name,
            ["string", "ArrayBuffer", "Buffer", "TypedArray", "DataView"],
            value
        );
    return view;
}
function invalidState(method) {
    return codedError("ERR_CRYPTO_INVALID_STATE", "Invalid state for operation " + method);
}
function invalidTag(length) {
    return codedError(
        "ERR_CRYPTO_INVALID_AUTH_TAG",
        "Invalid authentication tag length: " + length,
        TypeError
    );
}
function checkTag(mode, length) {
    if (
        length < 1 ||
        length > 16 ||
        (mode === "gcm" && ![4, 8, 12, 13, 14, 15, 16].includes(length)) ||
        (mode === "ccm" && (length < 4 || length % 2)) ||
        (mode.endsWith("siv") && length !== 16)
    )
        throw invalidTag(length);
}
function cipherOptions(options) {
    const authTagLength = options?.authTagLength;
    if (
        authTagLength != null &&
        (!Number.isInteger(authTagLength) || authTagLength < 0 || authTagLength > 0xffffffff)
    )
        throw invalidArgValue("options.authTagLength", authTagLength);
    const ctsMode = options?.ctsMode;
    if (ctsMode != null) validateString(ctsMode, "options.ctsMode");
    const xtsStandard = options?.xtsStandard;
    if (xtsStandard != null) validateString(xtsStandard, "options.xtsStandard");
    if (ctsMode != null) validateOneOf(ctsMode, "options.ctsMode", ["CS1", "CS2", "CS3"]);
    if (xtsStandard != null) validateOneOf(xtsStandard, "options.xtsStandard", ["GB", "IEEE"]);
    return { authTagLength, ctsMode, xtsStandard };
}
function init(stream, encrypt, algorithm, key, iv, options) {
    validateString(algorithm, "cipher");
    const { authTagLength, ctsMode, xtsStandard } = cipherOptions(options);
    const name = algorithm.toLowerCase(),
        info = getCipherInfo(name);
    if (!info) throw codedError("ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
    const keyBytes = secretKeyBytes(key) ?? bytes(key, "key", options?.encoding),
        ivBytes = iv === null ? new Uint8Array() : bytes(iv, "iv", options?.encoding);
    if (!validIv(info, ivBytes.length))
        throw codedError("ERR_CRYPTO_INVALID_IV", "Invalid initialization vector", TypeError);
    if (keyBytes.length !== info.keyLength)
        throw codedError("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length", RangeError);
    if ((ctsMode != null && !name.endsWith("-cts")) || (xtsStandard != null && name !== "sm4-xts"))
        throw codedError("ERR_CRYPTO_UNSUPPORTED_OPERATION", "Unsupported cipher option");
    const mode = info.mode,
        needLength = mode === "ccm" || mode === "ocb";
    if (needLength && authTagLength == null)
        throw codedError(
            "ERR_CRYPTO_INVALID_AUTH_TAG",
            "authTagLength required for " + name,
            TypeError
        );
    const authenticated =
        needLength || mode === "gcm" || mode.endsWith("siv") || name === "chacha20-poly1305";
    if (authenticated && authTagLength != null) checkTag(mode, authTagLength);
    Transform.call(stream, {
        highWaterMark: options?.highWaterMark,
        defaultEncoding: options?.defaultEncoding,
    });
    stream._handle = native.cipherCreate(
        name,
        encrypt,
        keyBytes,
        ivBytes,
        needLength ? authTagLength : undefined,
        ctsMode ?? xtsStandard
    );
    stream._mode = mode;
    stream._encrypt = encrypt;
    stream._auth = authenticated;
    stream._tagLength = authTagLength ?? (name === "chacha20-poly1305" ? 16 : undefined);
    if (mode === "ccm") stream._limit = 2 ** (8 * (15 - ivBytes.length)) - 1;
    if (mode === "siv") stream._aadCount = 0;
    stream._once =
        mode === "xts" ||
        mode === "wrap" ||
        mode === "ccm" ||
        mode.endsWith("siv") ||
        name.endsWith("-cts");
    stream._minInput = mode === "xts" || name.endsWith("-cts") ? 16 : 0;
    stream._updated = false;
}
function encode(stream, chunk, encoding, last) {
    const buf = toBuffer(chunk);
    if (!encoding || encoding === "buffer") return buf;
    if (!Buffer.isEncoding(encoding))
        throw codedError("ERR_UNKNOWN_ENCODING", "Unknown encoding: " + encoding, TypeError);
    if (!stream._decoder) stream._decoder = new decoder.StringDecoder(encoding);
    if (stream._decoder.encoding !== codec.normalizeEncoding(encoding))
        throw invalidArgValue(
            "outputEncoding",
            encoding,
            "cannot be changed from '" + stream._decoder.encoding + "'"
        );
    return last ? stream._decoder.end(buf) : stream._decoder.write(buf);
}
class CipherBase extends Transform {
    update(data, inputEncoding, outputEncoding) {
        const input = bytes(data, "data", inputEncoding);
        if (!this._handle || (this._once && (this._updated || input.length < this._minInput)))
            throw new Error("Trying to add data in unsupported state");
        if (input.length > this._limit)
            throw codedError("ERR_CRYPTO_INVALID_MESSAGELEN", "Invalid message length");
        let output;
        try {
            output = this._handle.update(input);
        } catch (error) {
            if (this._encrypt || (this._mode !== "ccm" && !this._mode.endsWith("siv"))) throw error;
            this._authError = error;
            output = new Uint8Array();
        }
        this._updated = true;
        return encode(this, output, outputEncoding, false);
    }
    final(encoding) {
        const handle = this._handle;
        if (!handle) throw invalidState("final");
        if (this._mode === "ccm" && this._encrypt && !this._updated) this.update(new Uint8Array());
        this._handle = null;
        if (
            (this._once && !this._updated) ||
            (this._auth &&
                ((!this._encrypt && !this._tagSet) ||
                    this._authError ||
                    (this._mode.endsWith("siv") && !this._updated)))
        )
            throw new Error("Unsupported state or unable to authenticate data", {
                cause: this._authError,
            });
        let output;
        try {
            output = handle.finish();
        } catch (error) {
            if (!this._auth) throw error;
            throw new Error("Unsupported state or unable to authenticate data", { cause: error });
        }
        if (this._auth && this._encrypt) this._tag = toBuffer(handle.tag(this._tagLength ?? 16));
        return encode(this, output, encoding, true);
    }
    setAAD(data, options) {
        if (!this._auth || !this._handle || this._updated) throw invalidState("setAAD");
        const input = bytes(data, "buffer", options?.encoding);
        let length;
        if (this._mode === "ccm") {
            length = options?.plaintextLength;
            if (length === undefined)
                throw codedError(
                    "ERR_MISSING_ARGS",
                    "options.plaintextLength required for CCM mode with AAD",
                    TypeError
                );
            if (!Number.isInteger(length) || length < 0)
                throw invalidArgValue("options.plaintextLength", length);
        }
        if (length > this._limit)
            throw codedError("ERR_CRYPTO_INVALID_MESSAGELEN", "Invalid message length");
        if (this._mode === "siv" && this._aadCount >= 126) throw invalidState("setAAD");
        this._handle.aad(input, length);
        if (this._mode === "siv") this._aadCount++;
        return this;
    }
    setAutoPadding(value = true) {
        if (!this._handle) throw invalidState("setAutoPadding");
        this._handle.padding(!!value);
        return this;
    }
    _transform(chunk, encoding, done) {
        let output;
        try {
            output = this.update(chunk, encoding);
        } catch (e) {
            done(e);
            return;
        }
        done(null, output);
    }
    _flush(done) {
        let output;
        try {
            output = this.final();
        } catch (e) {
            done(e);
            return;
        }
        done(null, output);
    }
}
export function Cipheriv(algorithm, key, iv, options) {
    if (!new.target) return new Cipheriv(algorithm, key, iv, options);
    init(this, true, algorithm, key, iv, options);
}
export function Decipheriv(algorithm, key, iv, options) {
    if (!new.target) return new Decipheriv(algorithm, key, iv, options);
    init(this, false, algorithm, key, iv, options);
}
Object.setPrototypeOf(Cipheriv.prototype, CipherBase.prototype);
Object.setPrototypeOf(Decipheriv.prototype, CipherBase.prototype);
Cipheriv.prototype.getAuthTag = function () {
    if (!this._tag) throw invalidState("getAuthTag");
    return Buffer.from(this._tag);
};
Decipheriv.prototype.setAuthTag = function (tag, encoding) {
    if (
        !this._auth ||
        !this._handle ||
        this._tagSet ||
        (this._updated && (this._mode === "ccm" || this._mode.endsWith("siv")))
    )
        throw invalidState("setAuthTag");
    const input = bytes(tag, "buffer", encoding);
    checkTag(this._mode, input.length);
    if (this._tagLength != null && input.length !== this._tagLength) throw invalidTag(input.length);
    this._handle.set_tag(input);
    this._tagSet = true;
    return this;
};
export function createCipheriv(algorithm, key, iv, options) {
    return new Cipheriv(algorithm, key, iv, options);
}
export function createDecipheriv(algorithm, key, iv, options) {
    return new Decipheriv(algorithm, key, iv, options);
}
