import { getBuiltin } from "../../registry.js";
import { check as checkPermission, readStoreFile } from "../permission.js";
import urls from "../../url.js";
import { isPq, seedPkcs8 } from "../../webcrypto/pqc.js";
import { exportJwk, importJwk } from "../../webcrypto/jwk.js";
import { outOfRange, codedError, invalidArgType, invalidArgValue } from "../errors.js";
import {
    validateObject,
    validateUint32,
    validateInt32,
    validateString,
    validateFunction,
} from "../validators.js";
import native from "njs:native/crypto";
import { cryptoKeyFromHandle, cryptoKeyStateOf } from "../../webcrypto.js";
import groups from "../crypto_dh_groups.js";
import { keyObjectStates, equalKeys, isKeyObject } from "../key_object.js";
import { Buffer as BufferClass } from "../buffer.js";
import codec from "../../codec.js";
import { bufferView } from "../../byte_views.js";
import { defer, MAX_LENGTH, toBuffer, keyStateOf, warnCryptoKey } from "./common.js";

function pemEncode(label, bytes) {
    const encoded = codec.bytesToBase64(bytes, false);
    let body = "";
    for (let index = 0; index < encoded.length; index += 64) {
        body += encoded.slice(index, index + 64) + "\n";
    }
    return "-----BEGIN " + label + "-----\n" + body + "-----END " + label + "-----\n";
}

function password(value) {
    if (typeof value === "string") return codec.encodeString(value, "utf8");
    const bytes = bufferView(value);
    if (!bytes)
        throw invalidArgType(
            "options.passphrase",
            ["string", "Buffer", "TypedArray", "DataView", "ArrayBuffer"],
            value
        );
    return bytes;
}
function validateCurve(name) {
    validateString(name, "options.namedCurve");
    if (!getCurves().includes(name) && !["P-256", "P-384", "P-521", "secp256r1"].includes(name))
        throw codedError("ERR_CRYPTO_INVALID_CURVE", "Invalid EC curve name", TypeError);
}
function rawKind(type, format) {
    if (
        !isPq(type) &&
        !["rsa", "rsa-pss", "dsa", "dh", "ec", "ed25519", "ed448", "x25519", "x448"].includes(type)
    )
        throw codedError(
            "ERR_INVALID_ARG_VALUE",
            "Invalid asymmetricKeyType: " + String(type).split("\0")[0],
            TypeError
        );
    if (
        ["rsa", "rsa-pss", "dsa", "dh"].includes(type) ||
        (format !== "raw-public" && (format === "raw-seed") !== type.startsWith("ml-"))
    )
        throw codedError(
            "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
            "The selected key encoding " + format + " is not compatible with this key."
        );
}
const urlString = Function.prototype.call.bind(urls.URL.prototype.toString);
function decodeKeyInput(input, wantPrivate, path = "key") {
    const url = input instanceof urls.URL ? input : input?.key;
    if (wantPrivate && url instanceof urls.URL) {
        checkPermission("openssl.store", "");
        const href = urlString(url);
        const properties = input.properties;
        if (properties !== undefined) {
            validateString(properties, "options.properties");
            if (properties.includes("\0")) throw invalidArgValue("options.properties", properties);
        }
        if (properties)
            throw codedError("ERR_OSSL_OSSL_STORE_UNSUPPORTED", "Unsupported key store");
        if (/%00/i.test(href)) throw invalidArgValue("key", href);
        let bytes;
        try {
            const file = href.startsWith("file:") ? getBuiltin("url").fileURLToPath(href) : href;
            bytes = BufferClass.from(readStoreFile(file));
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            if (!href.startsWith("file:"))
                throw codedError("ERR_OSSL_OSSL_STORE_UNSUPPORTED", "Unsupported key store");
            throw new Error("No such file or directory", { cause: error });
        }
        if (bytes[0] !== 45 && bytes[0] !== 48)
            throw codedError("ERR_CRYPTO_OPERATION_FAILED", "Failed to load private key");
        if (
            input.passphrase === undefined &&
            bytes[0] === 45 &&
            bytes.toString("ascii").includes("ENCRYPTED")
        )
            throw codedError(
                "ERR_MISSING_PASSPHRASE",
                "Passphrase required for encrypted key",
                TypeError
            );
        return decodeKeyInput({ key: bytes, passphrase: input.passphrase }, true);
    }

    const options =
        typeof input === "string" || ArrayBuffer.isView(input) || input instanceof ArrayBuffer
            ? { key: input }
            : input;
    const key = options?.key;
    if (options?.format === "jwk") {
        validateObject(key, path + ".key");
        try {
            return { handle: importJwk(key, wantPrivate), private: wantPrivate };
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            throw codedError(
                "ERR_CRYPTO_INVALID_JWK",
                "Invalid JWK " + key.kty + " key",
                TypeError
            );
        }
    }
    if (["raw-public", "raw-private", "raw-seed"].includes(options?.format)) {
        const { format, asymmetricKeyType: type } = options;
        if (wantPrivate && format === "raw-public") throw invalidArgValue("options.format", format);
        validateString(type, "options.asymmetricKeyType");
        rawKind(type, format);
        const raw = bufferView(key);
        if (!raw) throw invalidArgType("key.key", "Buffer", key);
        const name = type === "ec" ? options.namedCurve : type;
        if (type === "ec") validateCurve(name);
        const secret = format !== "raw-public";
        if (type === "ec" && secret) {
            const size = {
                prime256v1: 32,
                "P-256": 32,
                secp256k1: 32,
                "P-384": 48,
                secp384r1: 48,
                "P-521": 66,
                secp521r1: 66,
                secp224r1: 28,
            }[name];
            if (raw.length !== size) throw invalidArgValue("key", "invalid key data");
        }
        try {
            return {
                handle: secret
                    ? native.privateFromRaw(name, raw, undefined)
                    : native.publicFromRaw(name, raw),
                private: secret,
            };
        } catch (err) {
            if (!err.code) throw err;
            throw codedError("ERR_INVALID_ARG_VALUE", "Invalid key data", TypeError);
        }
    }
    const bytes =
        typeof key === "string" ? codec.encodeString(key, options.encoding) : bufferView(key);
    if (!bytes)
        throw invalidArgType(
            input === options && input && typeof input === "object" ? path + ".key" : path,
            [
                "string",
                "ArrayBuffer",
                "Buffer",
                "TypedArray",
                "DataView",
                "KeyObject",
                "CryptoKey",
                ...(wantPrivate ? ["URL"] : []),
            ],
            key ?? input
        );
    if (options.format !== undefined && !["pem", "der"].includes(options.format))
        throw invalidArgValue(path + ".format", options.format);
    if (
        options.type !== undefined &&
        !(wantPrivate ? ["pkcs1", "pkcs8", "sec1"] : ["pkcs1", "pkcs8", "sec1", "spki"]).includes(
            options.type
        )
    )
        throw invalidArgValue(path + ".type", options.type);
    const pem = options.format !== "der" && (typeof key === "string" || bytes[0] === 45);
    if (pem) {
        const text = codec.decodeBytes(bytes, "latin1");
        const match =
            /-----BEGIN ((?:[A-Z0-9]+ )*(?:PRIVATE KEY|PUBLIC KEY)|CERTIFICATE)-----([\s\S]*?)-----END \1-----/.exec(
                text
            );
        if (!match)
            throw codedError(
                "ERR_OSSL_UNSUPPORTED",
                "error:1E08010C:DECODER routines::unsupported"
            );
        if (match[1] === "ENCRYPTED PRIVATE KEY" || match[2].includes("Proc-Type: 4,ENCRYPTED")) {
            if (options.passphrase === undefined)
                throw codedError(
                    "ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED",
                    "error:07880109:common libcrypto routines::interrupted or cancelled"
                );
            return {
                private: true,
                handle: native.privateFromEncrypted(bytes, password(options.passphrase), true),
            };
        }
        const der = codec.base64ToBytes(match[2], false);
        if (match[1] === "CERTIFICATE" && !wantPrivate)
            return { private: false, handle: native.publicFromCertificate(der) };
        return {
            der,
            private: match[1].includes("PRIVATE KEY"),
            type: match[1] === "RSA PUBLIC KEY" ? "pkcs1" : "spki",
        };
    }
    const type = options.type ?? (wantPrivate ? "pkcs8" : "spki");
    const first = bytes[0] === 48 ? 2 + (bytes[1] > 128 ? bytes[1] - 128 : 0) : 0;
    const version = bytes[first] === 2 && bytes[first + 1] === 1 && bytes[first + 2] <= 1;
    if (type === "pkcs1" && version) return { der: bytes, type, private: true };
    if (type === "pkcs8" && bytes[first] === 48 && options.passphrase === undefined)
        throw codedError(
            "ERR_MISSING_PASSPHRASE",
            "Passphrase required for encrypted key",
            TypeError
        );
    if (type === "pkcs8" && bytes[first] === 48 && options.passphrase !== undefined)
        return {
            private: true,
            handle: native.privateFromEncrypted(bytes, password(options.passphrase), false),
        };
    return { der: bytes, type, private: wantPrivate || type === "pkcs8" || type === "sec1" };
}
function detailsFor(details) {
    if (details.kind === "ec") {
        return { namedCurve: details.namedCurve };
    }
    if (details.kind === "dsa")
        return { modulusLength: details.modulusLength, divisorLength: details.divisorLength };
    if (details.kind === "rsa" || details.kind === "rsa-pss") {
        return {
            modulusLength: details.modulusLength,
            publicExponent: BigInt(details.publicExponent),
            ...(details.saltLength === undefined
                ? {}
                : {
                      saltLength: details.saltLength,
                      hashAlgorithm: details.hashAlgorithm,
                      mgf1HashAlgorithm: details.mgf1HashAlgorithm,
                  }),
        };
    }
    return {};
}

function b64url(bytes) {
    return codec.bytesToBase64(new Uint8Array(bytes), true);
}

function keyJwk(state) {
    const jwk = exportJwk(state.handle);
    if (jwk.kty === "EC" && !["P-256", "P-384", "P-521", "secp256k1"].includes(jwk.crv))
        throw codedError(
            "ERR_CRYPTO_JWK_UNSUPPORTED_CURVE",
            "Unsupported JWK EC curve: " + jwk.crv + "."
        );
    return jwk;
}

const createToken = Symbol();
function slots(value, secret) {
    const state = keyObjectStates.get(value);
    if (!state || (secret !== undefined && (state.type === "secret") !== secret))
        throw codedError(
            "ERR_INVALID_THIS",
            'Value of "this" must be of type KeyObject',
            TypeError
        );
    return state;
}
class KeyObject {
    constructor(type, handle, token) {
        if (!["secret", "public", "private"].includes(type)) throw invalidArgValue("type", type);
        if (token !== createToken) validateObject(handle, "handle");
        if (token !== createToken) throw invalidArgValue("handle", handle);
        keyObjectStates.set(
            this,
            type === "secret"
                ? { type, secret: handle }
                : { type, handle, details: Object.freeze(handle.details()) }
        );
    }
    get [Symbol.toStringTag]() {
        return "KeyObject";
    }

    static from(key) {
        const cryptoState = cryptoKeyStateOf(key);
        if (!cryptoState) {
            throw invalidArgType("key", "an instance of CryptoKey", key);
        }
        if (cryptoState.algorithm.name.startsWith("MLKEM"))
            throw invalidArgValue("key", key, "cannot be represented by a single KeyObject");
        if (cryptoState.type === "secret") {
            if (!cryptoState.raw) {
                throw codedError(
                    "ERR_CRYPTO_INVALID_KEYTYPE",
                    "The CryptoKey has no secret material"
                );
            }
            return createSecretKey(new Uint8Array(cryptoState.raw));
        }
        return makeKeyObject(cryptoState.type, cryptoState.handle);
    }

    get type() {
        return slots(this).type;
    }
    toCryptoKey(algorithm, extractable, usages) {
        const state = keyStateOf(this);
        const descriptor = {
            type: state.type,
            raw: state.type === "secret" ? new Uint8Array(state.secret) : null,
            handle: state.type === "secret" ? null : state.handle,
        };
        return cryptoKeyFromHandle(descriptor, algorithm, extractable, usages);
    }

    export(options) {
        const state = keyStateOf(this);
        if (state.type === "secret") {
            const format =
                options === undefined || options === null
                    ? "buffer"
                    : options.format === undefined
                      ? "buffer"
                      : String(options.format);
            if (format === "jwk") {
                return { kty: "oct", k: b64url(state.secret) };
            }
            if (format !== "buffer") {
                throw codedError(
                    "ERR_INVALID_ARG_VALUE",
                    "The property 'options.format' must be one of: undefined, 'buffer', 'jwk'. Received '" +
                        format +
                        "'",
                    TypeError
                );
            }
            return toBuffer(new Uint8Array(state.secret));
        }
        if (options === undefined || options === null || typeof options !== "object") {
            throw invalidArgType("options", "of type object", options);
        }
        const format = options.format === undefined ? "pem" : String(options.format);
        if (format === "jwk") {
            if (options.cipher !== undefined || options.passphrase !== undefined)
                throw codedError(
                    "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                    "The selected key encoding jwk does not support encryption."
                );
            return keyJwk(state);
        }
        if (["raw-public", "raw-private", "raw-seed"].includes(format)) {
            if ((format === "raw-public") !== (state.type === "public"))
                throw invalidArgValue("options.format", format);
            rawKind(state.details.kind, format);
            if (options.cipher !== undefined || options.passphrase !== undefined)
                throw codedError(
                    "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                    "Raw keys do not support encryption"
                );
            if (format === "raw-seed") return toBuffer(state.handle.seed());
            if (
                format === "raw-public" &&
                state.details.kind === "ec" &&
                options.type !== undefined &&
                !["compressed", "uncompressed"].includes(options.type)
            )
                throw invalidArgValue("options.type", options.type);
            if (
                format === "raw-public" &&
                state.details.kind === "ec" &&
                options.type === "compressed"
            )
                return toBuffer(state.handle.compressed());
            return toBuffer(state.handle.exportRaw());
        }
        if (format !== "pem" && format !== "der") throw invalidArgValue("options.format", format);
        const type = options.type ?? (state.type === "private" ? "pkcs8" : "spki");
        if (
            (type === "pkcs1" && state.details.kind !== "rsa") ||
            (type === "sec1" && state.details.kind !== "ec")
        )
            throw codedError(
                "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                "The selected key encoding " + type + " is not compatible with this key."
            );
        if (state.type === "private") {
            const { cipher, passphrase } = options;
            if (cipher === undefined && passphrase !== undefined)
                throw invalidArgValue(
                    "options.cipher",
                    cipher,
                    "is required when a passphrase is specified"
                );
            if (cipher !== undefined) {
                validateString(cipher, "options.cipher");
                const info = native.cipherInfo(cipher);
                if (!info) throw codedError("ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
                if (info.nid === undefined)
                    throw codedError(
                        "ERR_OSSL_ASN1_CIPHER_HAS_NO_OBJECT_IDENTIFIER",
                        "cipher has no object identifier"
                    );
                if (format === "der" && type !== "pkcs8")
                    throw codedError(
                        "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                        "The selected key encoding " + type + " does not support encryption."
                    );
            }
            const pass = cipher === undefined ? undefined : password(passphrase);
            if (type === "pkcs8" && !cipher && state.details.kind.startsWith("ml-")) {
                let seed;
                try {
                    seed = state.handle.seed();
                } catch (error) {
                    if (error.code !== "ERR_CRYPTO_OPERATION_FAILED") throw error;
                }
                if (seed) {
                    const der = seedPkcs8(state.details.kind, seed);
                    return format === "der" ? toBuffer(der) : pemEncode("PRIVATE KEY", der);
                }
            }
            const encoded = state.handle.encode(format, type, cipher, pass);
            return format === "pem" ? codec.decodeBytes(encoded, "utf8") : toBuffer(encoded);
        }
        if (type !== "pkcs1" && type !== "spki") throw invalidArgValue("options.type", type);
        const encoded = type === "pkcs1" ? state.handle.exportPkcs1() : state.handle.exportSpki();
        return format === "pem"
            ? pemEncode(type === "pkcs1" ? "RSA PUBLIC KEY" : "PUBLIC KEY", encoded)
            : toBuffer(encoded);
    }

    equals(other) {
        slots(this);
        if (!isKeyObject(other)) throw invalidArgType("otherKeyObject", "KeyObject", other);
        return equalKeys(this, other);
    }
}
class SecretKeyObject extends KeyObject {
    get symmetricKeySize() {
        return slots(this, true).secret.byteLength;
    }
}
class AsymmetricKeyObject extends KeyObject {
    get asymmetricKeyType() {
        return slots(this, false).details.kind;
    }
    get asymmetricKeyDetails() {
        return detailsFor(slots(this, false).details);
    }
}
class PrivateKeyObject extends AsymmetricKeyObject {}
class PublicKeyObject extends AsymmetricKeyObject {}
function makeKeyObject(type, handle) {
    const Type = type === "private" ? PrivateKeyObject : PublicKeyObject;
    return new Type(type, handle, createToken);
}
export function resolveKey(value, secret, path = "key") {
    let key = isKeyObject(value) || cryptoKeyStateOf(value) ? value : value?.key;
    if (!isKeyObject(key) && cryptoKeyStateOf(key)) {
        warnCryptoKey();
        key = KeyObject.from(key);
    }
    if (!isKeyObject(key)) return secret ? privateKeyFrom(value, path) : createPublicKey(value);
    const state = keyStateOf(key);
    if (state.type === "secret" || (secret && state.type !== "private"))
        throw codedError(
            "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
            "Invalid key object type " +
                state.type +
                ", expected " +
                (secret ? "private" : "private or public") +
                ".",
            TypeError
        );
    return !secret && state.type === "private"
        ? makeKeyObject("public", native.publicFromPrivate(state.handle))
        : key;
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
                key
            );
        }
        bytes = view;
    }
    const secret = new Uint8Array(bytes);
    return new SecretKeyObject("secret", secret, createToken);
}

function generateKeySync(type, options) {
    if (typeof type !== "string") {
        throw invalidArgType("type", "of type string", type);
    }
    if (options === null || typeof options !== "object") {
        throw invalidArgType("options", "of type object", options);
    }
    validateObject(options, "options");
    const name = type.toLowerCase();
    if (name !== "hmac" && name !== "aes") {
        throw codedError(
            "ERR_INVALID_ARG_VALUE",
            "The argument 'type' must be a supported key type. Received '" + type + "'",
            TypeError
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
        return createSecretKey(toBuffer(native.randomBytes(Math.floor(length / 8))));
    }
    if (length !== 128 && length !== 192 && length !== 256) {
        throw codedError(
            "ERR_INVALID_ARG_VALUE",
            "The property 'options.length' must be one of: 128, 192, 256. Received " +
                String(length),
            TypeError
        );
    }
    return createSecretKey(toBuffer(native.randomBytes(length / 8)));
}

function generateKey(type, options, callback) {
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "of type function", callback);
    }
    const key = generateKeySync(type, options);
    defer(() => callback(null, key));
}

function createPrivateKey(key) {
    return privateKeyFrom(key, "key");
}
function privateKeyFrom(key, path) {
    if (isKeyObject(key))
        throw invalidArgType(
            "key",
            ["string", "ArrayBuffer", "Buffer", "TypedArray", "DataView"],
            key
        );
    const decoded = decodeKeyInput(key, true, path);
    if (!decoded.private) {
        throw codedError("ERR_CRYPTO_INVALID_KEYTYPE", "Invalid key type: expected a private key");
    }
    return makeKeyObject("private", decoded.handle ?? native.privateFromPkcs8(decoded.der));
}

function createPublicKey(key) {
    if (isKeyObject(key)) {
        const state = slots(key);
        if (state.type !== "private")
            throw codedError(
                "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
                "Invalid key object type " + state.type + ", expected private.",
                TypeError
            );
        return makeKeyObject("public", native.publicFromPrivate(state.handle));
    }
    const decoded = decodeKeyInput(key, false);
    if (decoded.private)
        return makeKeyObject(
            "public",
            native.publicFromPrivate(decoded.handle ?? native.privateFromPkcs8(decoded.der))
        );
    if (decoded.handle) return makeKeyObject("public", decoded.handle);
    let handle;
    if (decoded.type === "spki") {
        handle = native.publicFromSpki(decoded.der);
    } else if (decoded.type === "pkcs1") {
        handle = native.publicFromPkcs1(decoded.der);
    } else {
        throw codedError(
            "ERR_CRYPTO_INVALID_KEYTYPE",
            "Unsupported public key encoding: " + decoded.type
        );
    }
    return makeKeyObject("public", handle);
}

function pairOptions(type, opts) {
    validateString(type, "type");
    if (
        !isPq(type) &&
        !["ec", "dh", "rsa", "rsa-pss", "dsa", "ed25519", "ed448", "x25519", "x448"].includes(type)
    )
        throw invalidArgValue("type", type, "must be a supported key type");
    if (opts === undefined && (isPq(type) || ["x25519", "x448", "ed25519", "ed448"].includes(type)))
        opts = {};
    validateObject(opts, "options");
    if (type === "rsa" || type === "rsa-pss" || type === "dsa") {
        validateUint32(opts.modulusLength, "options.modulusLength");
        if (opts.publicExponent !== undefined)
            validateUint32(opts.publicExponent, "options.publicExponent");
    }
    if (type === "dsa" && opts.divisorLength !== undefined)
        validateInt32(opts.divisorLength, "options.divisorLength", 0);
    if (type === "dh") {
        for (const [a, b] of [
            ["group", "prime"],
            ["group", "primeLength"],
            ["group", "generator"],
            ["prime", "primeLength"],
        ])
            if (opts[a] !== undefined && opts[b] !== undefined)
                throw codedError(
                    "ERR_INCOMPATIBLE_OPTION_PAIR",
                    'Option "' + a + '" cannot be used in combination with option "' + b + '"',
                    TypeError
                );
        if (opts.group === undefined && opts.prime === undefined && opts.primeLength === undefined)
            throw codedError(
                "ERR_MISSING_OPTION",
                "At least one of the group, prime, or primeLength options is required",
                TypeError
            );
        let prime;
        if (opts.group !== undefined) {
            validateString(opts.group, "options.group");
            const name = opts.group.toLowerCase();
            if (!Object.hasOwn(groups, name))
                throw codedError("ERR_CRYPTO_UNKNOWN_DH_GROUP", "Unknown DH group");
            prime = BufferClass.from(groups[name].prime, "hex");
        } else if (opts.prime !== undefined) {
            prime = bufferView(opts.prime);
            if (!prime) throw invalidArgType("options.prime", "Buffer", opts.prime);
        } else validateInt32(opts.primeLength, "options.primeLength", 0);
        if (opts.generator !== undefined) validateInt32(opts.generator, "options.generator", 0);
        opts = { ...opts, prime };
    }
    if (type === "rsa-pss") {
        for (const alias of ["hash", "mgf1Hash"])
            if (
                opts[alias] !== undefined &&
                opts[alias + "Algorithm"] !== undefined &&
                opts[alias] !== opts[alias + "Algorithm"]
            )
                throw invalidArgValue("options." + alias, opts[alias]);
        const { hashAlgorithm = opts.hash, mgf1HashAlgorithm = opts.mgf1Hash } = opts;
        for (const [field, value] of [
            ["hashAlgorithm", hashAlgorithm],
            ["mgf1HashAlgorithm", mgf1HashAlgorithm],
        ])
            if (value !== undefined) {
                validateString(value, "options." + field);
                if (!native.digestSize(value))
                    throw codedError(
                        "ERR_CRYPTO_INVALID_DIGEST",
                        (field === "hashAlgorithm" ? "Invalid digest: " : "Invalid MGF1 digest: ") +
                            value,
                        TypeError
                    );
            }
        if (opts.saltLength !== undefined) validateInt32(opts.saltLength, "options.saltLength", 0);
        opts = { ...opts, hashAlgorithm, mgf1HashAlgorithm };
    }
    if (type === "ec") {
        validateCurve(opts.namedCurve);
        if (opts.paramEncoding !== undefined && !["named", "explicit"].includes(opts.paramEncoding))
            throw invalidArgValue("options.paramEncoding", opts.paramEncoding);
    }
    for (const field of ["publicKeyEncoding", "privateKeyEncoding"])
        if (opts[field] !== undefined) {
            const encoding = opts[field];
            const path = "options." + field;
            if (!encoding || typeof encoding !== "object" || Array.isArray(encoding))
                throw invalidArgValue(path, encoding);
            if (
                !["pem", "der", "jwk", "raw-private", "raw-public", "raw-seed"].includes(
                    encoding.format
                )
            )
                throw invalidArgValue(path + ".format", encoding.format);
            if (
                ["pem", "der"].includes(encoding.format) &&
                !(
                    field === "publicKeyEncoding" ? ["spki", "pkcs1"] : ["pkcs8", "pkcs1", "sec1"]
                ).includes(encoding.type)
            )
                throw invalidArgValue(path + ".type", encoding.type);
            if (
                (encoding.type === "pkcs1" && type !== "rsa") ||
                (encoding.type === "sec1" && type !== "ec")
            )
                throw codedError(
                    "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                    "The selected key encoding " +
                        encoding.type +
                        " can only be used for " +
                        (encoding.type === "pkcs1" ? "RSA" : "EC") +
                        " keys."
                );
            if (encoding.cipher !== undefined) {
                if (typeof encoding.cipher !== "string")
                    throw invalidArgValue(path + ".cipher", encoding.cipher);
                if (typeof encoding.passphrase !== "string" && !bufferView(encoding.passphrase))
                    throw invalidArgValue(path + ".passphrase", encoding.passphrase);
                if (!native.cipherInfo(encoding.cipher))
                    throw codedError("ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher");
            }
            if (encoding.format?.startsWith("raw-")) {
                if ((encoding.format === "raw-public") !== (field === "publicKeyEncoding"))
                    throw invalidArgValue("options." + field + ".format", encoding.format);
                rawKind(type, encoding.format);
            }
            if (encoding.format === "jwk" && encoding.cipher !== undefined)
                throw codedError(
                    "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS",
                    "The selected key encoding jwk does not support encryption."
                );
        }
    return [type === "ec" ? opts.namedCurve : type, opts];
}
function pair(handle, opts) {
    const pub = makeKeyObject("public", native.publicFromPrivate(handle)),
        priv = makeKeyObject("private", handle);
    return {
        publicKey: opts.publicKeyEncoding ? pub.export(opts.publicKeyEncoding) : pub,
        privateKey: opts.privateKeyEncoding ? priv.export(opts.privateKeyEncoding) : priv,
    };
}
function generateKeyPairSync(type, options) {
    const [kind, opts] = pairOptions(type, options);
    return pair(native.generatePrivateKey(kind, opts), opts);
}
function generateKeyPair(type, options, callback) {
    if (typeof options === "function") {
        callback = options;
        options = undefined;
    }
    const [kind, opts] = pairOptions(type, options);
    validateFunction(callback, "callback");
    const promise = native.generatePrivateKeyAsync
        ? native.generatePrivateKeyAsync(kind, opts)
        : Promise.resolve().then(() => native.generatePrivateKey(kind, opts));
    promise
        .then((handle) => pair(handle, opts))
        .then(
            ({ publicKey, privateKey }) => defer(() => callback(null, publicKey, privateKey)),
            (error) => defer(() => callback(error))
        );
}
Object.defineProperty(generateKeyPair, Symbol.for("nodejs.util.promisify.custom"), {
    value: (type, opts) =>
        new Promise((resolve, reject) =>
            generateKeyPair(type, opts, (err, publicKey, privateKey) =>
                err ? reject(err) : resolve({ publicKey, privateKey })
            )
        ),
});
function getCurves() {
    return ["prime256v1", "secp224r1", "secp256k1", "secp384r1", "secp521r1"];
}

export {
    KeyObject,
    createPrivateKey,
    createPublicKey,
    pemEncode,
    createSecretKey,
    generateKeySync,
    generateKey,
    generateKeyPairSync,
    generateKeyPair,
    getCurves,
};
