import { codedError, invalidArgType, invalidArgValue } from "../errors.js";
import { validateString, validateInt32, validateObject, validateFunction } from "../validators.js";
import native from "njs:native/crypto";
import { Buffer } from "../buffer.js";
import groups from "../crypto_dh_groups.js";
import { bufferView } from "../../byte_views.js";
import { defer, toBuffer, bytesToBigInt, bigIntToBytes, keyStateOf } from "./common.js";
import { isKeyObject } from "../key_object.js";
import { resolveKey } from "./keys.js";
export { ECDH, createECDH } from "./ecdh.js";
function input(value, encoding, name) {
    if (typeof value === "string") return Buffer.from(value, encoding);
    const view = bufferView(value);
    if (!view)
        throw invalidArgType(
            name,
            ["string", "ArrayBuffer", "Buffer", "TypedArray", "DataView"],
            value
        );
    return view;
}
function output(value, encoding) {
    if (!value)
        throw codedError("ERR_CRYPTO_INVALID_STATE", "No key - did you forget to generate one?");
    const bytes = Buffer.from(value);
    return !encoding || encoding === "buffer" ? bytes : bytes.toString(encoding);
}
function init(dh, prime, generator, known = false) {
    dh._p = Buffer.from(prime);
    dh._g = Buffer.from(generator);
    dh._verify = known ? 0 : undefined;
}
class Agreement {
    get verifyError() {
        if (this._verify === undefined) {
            const p = this._p.toString("hex");
            this._verify =
                this._g.length === 1 &&
                this._g[0] === 2 &&
                Object.values(groups).some((group) => group.prime === p)
                    ? 0
                    : native.dhCheck(this._p, this._g);
        }
        return this._verify;
    }
    getPrime(encoding) {
        return output(this._p, encoding);
    }
    getGenerator(encoding) {
        return output(this._g, encoding);
    }
    getPrivateKey(encoding) {
        return output(this._private, encoding);
    }
    getPublicKey(encoding) {
        return output(this._public, encoding);
    }
    generateKeys(encoding) {
        const { privateKey, publicKey } = native.dhGenerate(this._p, this._g, this._private);
        this._private = privateKey;
        this._public = publicKey;
        return output(publicKey, encoding);
    }
    computeSecret(value, inputEncoding, outputEncoding) {
        const peer = input(value, inputEncoding, "key");
        const n = bytesToBigInt(peer);
        if (n < 2n || n >= bytesToBigInt(this._p) - 1n)
            throw codedError(
                "ERR_CRYPTO_INVALID_KEYLEN",
                n < 2n ? "Supplied key is too small" : "Supplied key is too large",
                RangeError
            );
        if (!this._private)
            throw codedError(
                "ERR_CRYPTO_INVALID_STATE",
                "No private key - did you forget to generate one?"
            );
        return output(native.dhCompute(this._p, this._g, this._private, peer), outputEncoding);
    }
}
export function DiffieHellman(sizeOrKey, encoding, generator, generatorEncoding) {
    if (!new.target) return new DiffieHellman(sizeOrKey, encoding, generator, generatorEncoding);
    if (encoding !== undefined && encoding !== "buffer" && !Buffer.isEncoding(encoding)) {
        generatorEncoding = generator;
        generator = encoding;
        encoding = undefined;
    }
    if (generator === undefined || generator === 0) generator = 2;
    if (typeof generator === "number") validateInt32(generator, "generator");
    const g =
        typeof generator === "number"
            ? BigInt(generator)
            : bytesToBigInt(input(generator, generatorEncoding, "generator"));
    if (g < 2n) throw codedError("ERR_OSSL_DH_BAD_GENERATOR", "bad generator");
    let prime;
    if (typeof sizeOrKey === "number") {
        validateInt32(sizeOrKey, "sizeOrKey");
        if (sizeOrKey < 512) throw codedError("ERR_OSSL_DH_MODULUS_TOO_SMALL", "modulus too small");
        if (sizeOrKey > 10000 || g > 2147483647n)
            throw codedError("ERR_INVALID_ARG_VALUE", "Invalid DH parameters");
        prime = native.dhPrime(sizeOrKey, Number(g));
    } else {
        const p = bytesToBigInt(input(sizeOrKey, encoding, "sizeOrKey"));
        if (p > 2n && g >= p) throw codedError("ERR_OSSL_DH_BAD_GENERATOR", "bad generator");
        prime = bigIntToBytes(p);
    }
    init(this, prime, bigIntToBytes(g));
}
Object.setPrototypeOf(DiffieHellman.prototype, Agreement.prototype);
DiffieHellman.prototype.setPrivateKey = function (key, encoding) {
    this._private = Buffer.from(input(key, encoding, "key"));
    return this;
};
DiffieHellman.prototype.setPublicKey = function (key, encoding) {
    this._public = Buffer.from(input(key, encoding, "key"));
    return this;
};
export function DiffieHellmanGroup(name) {
    if (!new.target) return new DiffieHellmanGroup(name);
    validateString(name, "name");
    const id = name.toLowerCase();
    if (!Object.hasOwn(groups, id))
        throw codedError("ERR_CRYPTO_UNKNOWN_DH_GROUP", "Unknown DH group");
    const group = groups[id];
    init(this, Buffer.from(group.prime, "hex"), Buffer.from(group.generator, "hex"), true);
}
Object.setPrototypeOf(DiffieHellmanGroup.prototype, Agreement.prototype);
export function createDiffieHellman(...args) {
    return new DiffieHellman(...args);
}
export function createDiffieHellmanGroup(name) {
    return new DiffieHellmanGroup(name);
}
function parse(value, secret) {
    const path = secret ? "options.privateKey" : "options.publicKey";
    if (value === undefined) throw invalidArgValue(path, value);
    if (!isKeyObject(value) && value?.format !== undefined) {
        if (!["pem", "der", "jwk", "raw-public", "raw-private", "raw-seed"].includes(value.format))
            throw invalidArgValue(path + ".format", value.format);
        if (value.type !== undefined && !["pkcs8", "pkcs1", "sec1", "spki"].includes(value.type))
            throw invalidArgValue(path + ".type", value.type);
    }
    return keyStateOf(resolveKey(value, secret));
}
export function diffieHellman(options, callback) {
    validateObject(options, "options");
    if (callback !== undefined) validateFunction(callback, "callback");
    const a = parse(options.privateKey, true),
        b = parse(options.publicKey, false);
    if (
        a.details.kind !== b.details.kind ||
        !["dh", "ec", "x25519", "x448"].includes(a.details.kind)
    )
        throw codedError("ERR_CRYPTO_INCOMPATIBLE_KEY", "Incompatible key types");
    const run = () => toBuffer(a.handle.derive(b.handle));
    if (!callback) return run();
    let result;
    try {
        result = run();
    } catch (err) {
        defer(() => callback(err));
        return;
    }
    defer(() => callback(null, result));
}
