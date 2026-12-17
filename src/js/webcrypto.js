import { supports } from "./webcrypto/supports.js";
import {
    isAsymmetric,
    usageFor,
    generateAsymmetric,
    importAsymmetric,
    convertAsymmetric,
    exportAsymmetric,
    signature as asymmetricSignature,
    oaep,
} from "./webcrypto/asymmetric.js";
import {
    isCipher,
    cipherLabel,
    cipherLength,
    crypt as symmetricCrypt,
} from "./webcrypto/symmetric.js";
import { seedPkcs8 } from "./webcrypto/pqc.js";
import {
    hybrid,
    hybridPublic,
    hybridPair,
    hybridKem,
    importHybrid,
    exportHybrid,
} from "./webcrypto/hybrid.js";
import { coordinate } from "./webcrypto/jwk.js";
import { inspect as hostInspect } from "./errors.js";
import bridge from "njs:native/webcrypto";
import codec from "./codec.js";
import { bufferView, resizable } from "./byte_views.js";
import webPlatform, { cryptoKeyStates as keyStates } from "./web_platform.js";
import {
    normalizeDigest,
    normalizedName,
    copyBytes,
    typeError,
    webError,
    uint,
    isKmac,
    isKdf,
    kdfName,
    mac,
    kmacLength,
} from "./webcrypto/algorithms.js";
import { derive } from "./webcrypto/derive.js";

// Native key parsers report their own error codes; WebCrypto import failures
// are DataError unless the caller supplied the wrong JavaScript type.
function importHandle(action, label) {
    try {
        return action();
    } catch (error) {
        if (error instanceof TypeError) throw error;
        throw webError("DataError", "Invalid keyData");
    }
}

// ---------------------------------------------------------------------------
// BufferSource and base64url helpers
// ---------------------------------------------------------------------------

function toArrayBuffer(bytes) {
    return new Uint8Array(bytes).buffer;
}

function base64url(bytes) {
    return codec.bytesToBase64(bytes, true);
}

function fromBase64url(text, name) {
    if (typeof text !== "string") {
        throw webError("DataError", 'The JWK "' + name + '" member must be a string');
    }
    try {
        return codec.base64ToBytes(text, true);
    } catch (_) {
        throw webError("DataError", 'The JWK "' + name + '" member is not valid base64url');
    }
}

// ---------------------------------------------------------------------------
// Algorithm normalization
// ---------------------------------------------------------------------------

const CURVES = {
    "P-521": { label: "P-521", native: "p521", nativeName: "secp521r1", coordinate: 66 },
    "P-256": { label: "P-256", native: "p256", nativeName: "prime256v1", coordinate: 32 },
    PRIME256V1: { label: "P-256", native: "p256", nativeName: "prime256v1", coordinate: 32 },
    SECP256R1: { label: "P-256", native: "p256", nativeName: "prime256v1", coordinate: 32 },
    "P-384": { label: "P-384", native: "p384", nativeName: "secp384r1", coordinate: 48 },
    SECP384R1: { label: "P-384", native: "p384", nativeName: "secp384r1", coordinate: 48 },
};

function normalizeHash(algorithm) {
    if (algorithm === undefined || algorithm === null) {
        throw typeError("The algorithm hash parameter is required", "ERR_MISSING_OPTION");
    }
    return normalizeDigest(algorithm);
}

function normalizeCurve(namedCurve) {
    if (typeof namedCurve !== "string") {
        throw typeError("A namedCurve string is required");
    }
    const curve = CURVES[namedCurve.toUpperCase().replace(/[_\s]/g, "-")];
    if (!curve || (!bridge.extendedKeys && curve.native === "p521")) {
        throw webError("NotSupportedError", "Unsupported elliptic curve: " + namedCurve);
    }
    return curve;
}

function normalizeHmac(algorithm, forGeneration) {
    if (normalizedName(algorithm) !== "HMAC") {
        throw webError("NotSupportedError", "Unrecognized algorithm name");
    }
    const length =
        forGeneration && algorithm.length !== undefined
            ? uint(algorithm.length, "length")
            : undefined;
    const hash = normalizeHash(algorithm.hash);
    const result = {
        name: "HMAC",
        hash: { name: hash.label },
        hashKey: hash.key,
        blockBits: hash.blockBits,
    };
    if (length !== undefined) {
        if (typeof length !== "number" || !Number.isInteger(length)) {
            throw typeError("HmacKeyGenParams.length must be an integer");
        }
        if (length <= 0) {
            throw webError("OperationError", "HmacKeyGenParams.length cannot be 0");
        }
        result.length = length;
    }
    return result;
}

function normalizeEcdsa(algorithm) {
    if (normalizedName(algorithm) !== "ECDSA") {
        throw webError("NotSupportedError", "Unrecognized algorithm name");
    }
    return { name: "ECDSA", curve: normalizeCurve(algorithm.namedCurve) };
}

function normalizeEcdsaUsageAlgorithm(algorithm) {
    if (normalizedName(algorithm) !== "ECDSA") {
        throw webError("InvalidAccessError", "Unrecognized algorithm name");
    }
    return normalizeHash(algorithm.hash);
}

function normalizeEd25519(algorithm) {
    if (normalizedName(algorithm) !== "ED25519") {
        throw webError("NotSupportedError", "Unrecognized algorithm name");
    }
    return { name: "Ed25519" };
}

function normalizeEd25519UsageAlgorithm(algorithm) {
    if (normalizedName(algorithm) !== "ED25519") {
        throw webError("InvalidAccessError", "Unrecognized algorithm name");
    }
    return { name: "Ed25519" };
}

function freezeAlgorithm(algorithm) {
    if (algorithm.hash && !Object.isFrozen(algorithm.hash)) {
        Object.freeze(algorithm.hash);
    }
    return Object.freeze(algorithm);
}

// ---------------------------------------------------------------------------
// Key usages and CryptoKey state
// ---------------------------------------------------------------------------

function checkUsages(usages) {
    if (!Array.isArray(usages)) {
        throw typeError("The usages argument must be an array of strings");
    }
    return usages;
}

function validateUsages(usages, allowed, label) {
    const output = [];
    for (const usage of checkUsages(usages)) {
        if (typeof usage !== "string") {
            throw typeError("Invalid key usage");
        }
        if (allowed.indexOf(usage) === -1) {
            throw webError("SyntaxError", "Unsupported key usage for " + label + " key");
        }
        if (output.indexOf(usage) === -1) output.push(usage);
    }
    return allowed.filter((usage) => output.includes(usage));
}

function validateAsymmetricUsages(usages, type, label) {
    if (isAsymmetric(label.toUpperCase()))
        return validateUsages(usages, usageFor(label.toUpperCase(), type), label);
    const allowed =
        label === "ECDH"
            ? type === "private"
                ? ["deriveKey", "deriveBits"]
                : []
            : type === "private"
              ? ["sign"]
              : ["verify"];
    return validateUsages(usages, allowed, label);
}

const keyViews = new WeakMap();
function receiver(value, name) {
    if (value !== (name === "Crypto" ? crypto : subtle))
        throw typeError('Value of "this" must be of type ' + name, "ERR_INVALID_THIS");
}
function slots(value) {
    const state = keyStates.get(value);
    if (!state) throw typeError('Value of "this" must be of type CryptoKey', "ERR_INVALID_THIS");
    return state;
}
function keyView(value) {
    const state = slots(value);
    let view = keyViews.get(value);
    if (!view) {
        const algorithm = { ...state.algorithm };
        if (Object.hasOwn(algorithm, "hash") && algorithm.hash)
            algorithm.hash = { ...algorithm.hash };
        if (Object.hasOwn(algorithm, "publicExponent") && algorithm.publicExponent)
            algorithm.publicExponent = new Uint8Array(algorithm.publicExponent);
        view = { algorithm, usages: [...state.usages] };
        keyViews.set(value, view);
    }
    return view;
}
class CryptoKey {
    [Symbol.for("nodejs.util.inspect.custom")](depth, options, inspect) {
        const { type, extractable, algorithm, usages } = slots(this);
        inspect ??= hostInspect;
        if (!inspect) return "[object CryptoKey]";
        return "CryptoKey " + inspect({ type, extractable, algorithm, usages }, options);
    }
    constructor() {
        throw typeError("Illegal constructor", "ERR_ILLEGAL_CONSTRUCTOR");
    }
}

Object.defineProperties(CryptoKey.prototype, {
    type: {
        configurable: true,
        get() {
            return slots(this).type;
        },
    },
    extractable: {
        configurable: true,
        get() {
            return slots(this).extractable;
        },
    },
    algorithm: {
        configurable: true,
        get() {
            return keyView(this).algorithm;
        },
    },
    usages: {
        configurable: true,
        get() {
            return keyView(this).usages;
        },
    },
    [Symbol.toStringTag]: {
        configurable: true,
        value: "CryptoKey",
    },
});

function keyState(key) {
    const state = keyStates.get(key);
    if (!state) throw typeError("Value is not a CryptoKey");
    return state;
}

function makeCryptoKey(state) {
    const key = Object.create(CryptoKey.prototype);
    Object.freeze(state.usages);
    keyStates.set(key, state);
    return key;
}

// ---------------------------------------------------------------------------
// SubtleCrypto
// ---------------------------------------------------------------------------

function cipherKey(name, raw, extractable, usages, algorithm) {
    const allowed = validateUsages(
        usages,
        name === "AES-KW"
            ? ["wrapKey", "unwrapKey"]
            : ["encrypt", "decrypt", "wrapKey", "unwrapKey"],
        name
    );
    const bits = raw ? raw.length * 8 : cipherLength(name, algorithm);
    if (name === "CHACHA20-POLY1305" ? bits !== 256 : ![128, 192, 256].includes(bits))
        throw webError("DataError", "Invalid key length");
    if (!bridge.cipherCreate && bits === 192)
        throw webError("NotSupportedError", "Unsupported key length");
    if (!allowed.length)
        throw webError(
            "SyntaxError",
            raw
                ? "Usages cannot be empty when importing a secret key."
                : "Usages cannot be empty when creating a key."
        );
    const metadata = { name: cipherLabel(name) };
    if (name !== "CHACHA20-POLY1305") metadata.length = bits;
    return makeCryptoKey({
        type: "secret",
        algorithm: freezeAlgorithm(metadata),
        extractable,
        raw: raw ?? bridge.randomBytes(bits / 8),
        handle: null,
        usages: allowed,
    });
}
function secretKey(algorithm, raw, extractable, usages) {
    const name = normalizedName(algorithm);
    const kdf = isKdf(name);
    const allowed = validateUsages(
        usages,
        kdf ? ["deriveKey", "deriveBits"] : ["sign", "verify"],
        name
    );
    if (kdf && extractable) throw webError("SyntaxError", name + " keys are not extractable");
    const metadata = { name: kdf ? kdfName(name) : name };
    if (isKmac(name)) {
        metadata.length = kmacLength(algorithm, raw.byteLength * 8);
        if (metadata.length !== raw.byteLength * 8)
            throw webError("DataError", "Invalid key length");
    }
    if (!allowed.length)
        throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
    return makeCryptoKey({
        type: "secret",
        extractable,
        algorithm: freezeAlgorithm(metadata),
        usages: allowed,
        raw,
        handle: null,
    });
}
function crypt(operation, algorithm, state, data) {
    return (state.algorithm.name === "RSA-OAEP" ? oaep : symmetricCrypt)(
        operation,
        algorithm,
        state,
        data
    );
}
function kem(usage, algorithm, key, ciphertext) {
    const state = keyState(key),
        name = normalizedName(algorithm);
    if (!hybrid(name) && (!name.startsWith("ML-KEM-") || !isAsymmetric(name)))
        throw webError("NotSupportedError", "Unrecognized algorithm name");
    if (state.algorithm.name !== name)
        throw webError("InvalidAccessError", "Key algorithm mismatch");
    if (!state.usages.includes(usage))
        throw webError("InvalidAccessError", "Unable to use this key to " + usage);
    const data = usage.startsWith("decapsulate") ? copyBytes(ciphertext, "ciphertext") : null;
    try {
        if (hybrid(name)) return hybridKem(state, data);
        if (data) return state.handle.decapsulate(data).buffer;
        const result = state.handle.encapsulate();
        return { ciphertext: result.ciphertext.buffer, sharedKey: result.sharedKey.buffer };
    } catch (err) {
        throw webError("OperationError", err.message);
    }
}
class SubtleCrypto {
    static supports(operation, algorithm, length) {
        if (arguments.length < 2) throw typeError("2 arguments required", "ERR_MISSING_ARGS");
        if (typeof length === "number" || typeof length === "symbol") uint(length, "length");
        try {
            return supports(operation, algorithm, length);
        } catch (error) {
            if (error instanceof TypeError || error instanceof webPlatform.DOMException)
                return false;
            throw error;
        }
    }
    async getPublicKey(key, usages) {
        const state = keyState(key);
        if (state.type !== "private")
            throw webError("InvalidAccessError", "Expected a private key");
        if (hybrid(state.algorithm.name))
            return makeCryptoKey({
                ...hybridPublic(state),
                extractable: true,
                usages: validateUsages(
                    usages,
                    usageFor(state.algorithm.name, "public"),
                    state.algorithm.name
                ),
            });
        return makeCryptoKey({
            type: "public",
            extractable: true,
            algorithm: state.algorithm,
            usages: validateAsymmetricUsages(usages, "public", state.algorithm.name),
            handle: bridge.publicFromPrivate(state.handle),
            raw: null,
        });
    }

    constructor() {
        throw typeError("Illegal constructor", "ERR_ILLEGAL_CONSTRUCTOR");
    }

    async digest(algorithm, data) {
        const bytes = copyBytes(data, "data");
        const digest = normalizeDigest(algorithm, true);
        if (digest.domain !== undefined)
            return bridge.xof(
                digest.label,
                bytes,
                digest.output,
                digest.domain,
                digest.customization
            ).buffer;
        if (!bridge.hashCreate) return bridge.digest(digest.key, bytes).buffer;
        const hash = bridge.hashCreate(digest.key, digest.output);
        hash.update(bytes);
        return hash.digest().buffer;
    }

    async generateKey(algorithm, extractable, keyUsages) {
        const name = normalizedName(algorithm);
        const extractableFlag = Boolean(extractable);
        const usages = checkUsages(keyUsages);
        if (hybrid(name)) {
            const priv = usageFor(name, "private"),
                pub = usageFor(name, "public");
            const allowed = validateUsages(usages, [...pub, ...priv], name);
            const privateUsages = allowed.filter((u) => priv.includes(u));
            if (!privateUsages.length)
                throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
            const pair = hybridPair(name);
            return {
                publicKey: makeCryptoKey({
                    ...pair.public,
                    extractable: true,
                    usages: allowed.filter((u) => pub.includes(u)),
                }),
                privateKey: makeCryptoKey({
                    ...pair.secret,
                    extractable: extractableFlag,
                    usages: privateUsages,
                }),
            };
        }
        if (isAsymmetric(name)) {
            const priv = usageFor(name, "private"),
                pub = usageFor(name, "public");
            const allowed = validateUsages(usages, [...priv, ...pub], name);
            const pair = await generateAsymmetric(name, algorithm);
            const privateUsages = allowed.filter((usage) => priv.includes(usage));
            if (!privateUsages.length)
                throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
            const metadata = freezeAlgorithm(pair.algorithm);
            return {
                privateKey: makeCryptoKey({
                    type: "private",
                    algorithm: metadata,
                    extractable: extractableFlag,
                    handle: pair.handle,
                    raw: null,
                    usages: privateUsages,
                }),
                publicKey: makeCryptoKey({
                    type: "public",
                    algorithm: metadata,
                    extractable: true,
                    handle: bridge.publicFromPrivate(pair.handle),
                    raw: null,
                    usages: allowed.filter((usage) => pub.includes(usage)),
                }),
            };
        }
        if (isCipher(name)) return cipherKey(name, null, extractableFlag, usages, algorithm);
        if (isKmac(name)) {
            const length = kmacLength(algorithm, Number(name.slice(4)));
            return secretKey(algorithm, bridge.randomBytes(length / 8), extractableFlag, usages);
        }
        switch (name) {
            case "HMAC": {
                const nusages = validateUsages(usages, ["sign", "verify"], "HMAC");
                const params = normalizeHmac(algorithm, true);
                if (params.length === undefined && params.hash.name.startsWith("SHA3-"))
                    throw webError(
                        "NotSupportedError",
                        "Explicit algorithm length member is required"
                    );
                if (nusages.length === 0) {
                    throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
                }
                const bits = params.length === undefined ? params.blockBits : params.length;
                const raw = bridge.randomBytes(Math.ceil(bits / 8));
                if (bits % 8) raw[raw.length - 1] &= 255 << (8 - (bits % 8));
                return makeCryptoKey({
                    type: "secret",
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({
                        name: "HMAC",
                        hash: { name: params.hash.name },
                        length: bits,
                    }),
                    usages: nusages,
                    raw,
                    handle: null,
                });
            }
            case "ECDH":
            case "ECDSA": {
                if (name === "ECDH" && !bridge.extendedKeys)
                    throw webError("NotSupportedError", "ECDH requires a key agreement provider");
                const allowed = validateUsages(
                    usages,
                    name === "ECDH" ? ["deriveKey", "deriveBits"] : ["sign", "verify"],
                    name
                );
                const params = { curve: normalizeCurve(algorithm.namedCurve) };
                const privateUsages = allowed.filter((usage) => usage !== "verify");
                const publicUsages = allowed.filter((usage) => usage === "verify");
                const handle = bridge.generatePrivateKey(params.curve.native);
                return {
                    privateKey: makeCryptoKey({
                        type: "private",
                        extractable: extractableFlag,
                        algorithm: freezeAlgorithm({
                            name,
                            namedCurve: params.curve.label,
                        }),
                        usages: privateUsages,
                        raw: null,
                        handle,
                    }),
                    publicKey: makeCryptoKey({
                        type: "public",
                        extractable: true,
                        algorithm: freezeAlgorithm({
                            name,
                            namedCurve: params.curve.label,
                        }),
                        usages: publicUsages,
                        raw: null,
                        handle: bridge.publicFromPrivate(handle),
                    }),
                };
            }
            case "ED25519": {
                normalizeEd25519(algorithm);
                const allowed = validateUsages(usages, ["sign", "verify"], "Ed25519");
                const privateUsages = allowed.filter((usage) => usage === "sign"),
                    publicUsages = allowed.filter((usage) => usage === "verify");
                const handle = bridge.generatePrivateKey("ed25519");
                return {
                    privateKey: makeCryptoKey({
                        type: "private",
                        extractable: extractableFlag,
                        algorithm: freezeAlgorithm({ name: "Ed25519" }),
                        usages: privateUsages,
                        raw: null,
                        handle,
                    }),
                    publicKey: makeCryptoKey({
                        type: "public",
                        extractable: true,
                        algorithm: freezeAlgorithm({ name: "Ed25519" }),
                        usages: publicUsages,
                        raw: null,
                        handle: bridge.publicFromPrivate(handle),
                    }),
                };
            }
            default:
                throw webError("NotSupportedError", "Unrecognized algorithm name");
        }
    }

    async importKey(format, keyData, algorithm, extractable, keyUsages) {
        if (arguments.length < 5) throw typeError("5 arguments required", "ERR_MISSING_ARGS");
        let formatName = String(format);
        if (
            ![
                "jwk",
                "spki",
                "pkcs8",
                "raw",
                "raw-private",
                "raw-secret",
                "raw-public",
                "raw-seed",
            ].includes(formatName)
        )
            throw typeError(
                "'" + formatName + "' is not a valid enum value of type KeyFormat",
                "ERR_INVALID_ARG_VALUE"
            );
        if (keyData !== null && typeof keyData !== "object") throw typeError("Invalid key data");
        const name = normalizedName(algorithm);
        const binary = ArrayBuffer.isView(keyData) || keyData instanceof ArrayBuffer;
        if (!binary && keyData != null && typeof keyData === "object") {
            const jwk = {};
            for (const property of [
                "alg",
                "pub",
                "priv",
                "crv",
                "d",
                "dp",
                "dq",
                "e",
                "ext",
                "k",
                "key_ops",
                "kty",
                "n",
                "oth",
                "p",
                "q",
                "qi",
                "use",
                "x",
                "y",
            ]) {
                const member = keyData[property];
                if (member !== undefined) jwk[property] = member;
            }
            keyData = jwk;
        }
        if (
            !hybrid(name) &&
            !isAsymmetric(name) &&
            !["HMAC", "ED25519", "ECDSA", "ECDH"].includes(name) &&
            !isCipher(name) &&
            !isKdf(name) &&
            !isKmac(name)
        )
            throw webError("NotSupportedError", "Unrecognized algorithm name");
        if (formatName === "raw" && isKmac(name))
            throw webError("NotSupportedError", "Unable to import " + name + " using raw format");
        if (hybrid(name)) {
            const imported = importHybrid(name, formatName, keyData);
            const type =
                formatName === "raw-seed" || (formatName === "jwk" && keyData.priv !== undefined)
                    ? "private"
                    : "public";
            const usages = validateUsages(keyUsages, usageFor(name, type), name);
            if (type === "private" && !usages.length)
                throw webError(
                    "SyntaxError",
                    "Usages cannot be empty when importing a private key."
                );
            if (formatName === "jwk") {
                const ops = keyData.key_ops;
                if (ops !== undefined) {
                    if (new Set(ops).size !== ops.length)
                        throw webError("DataError", "Duplicate key operation");
                    if (usages.some((u) => !ops.includes(u)))
                        throw webError("DataError", "Key operations and usage mismatch");
                }
                if (keyData.ext === false && extractable)
                    throw webError("DataError", 'JWK "ext" Parameter and extractable mismatch');
            }
            return makeCryptoKey({
                ...imported,
                extractable: !!extractable,
                usages,
            });
        }
        if (formatName === "jwk") {
            if (binary) throw typeError("Expected a JSON Web Key");
            if (!keyData?.kty) throw webError("DataError", "Invalid keyData");
            if (isAsymmetric(name) || ["ED25519", "ECDSA", "ECDH"].includes(name))
                validateAsymmetricUsages(
                    keyUsages,
                    keyData.d !== undefined || keyData.priv !== undefined ? "private" : "public",
                    name
                );
            if (["ECDSA", "ECDH", "ED25519"].includes(name)) {
                if (!keyData.x || !keyData.crv || (name !== "ED25519" && !keyData.y))
                    throw webError("DataError", "Invalid keyData");
                const expected = name === "ED25519" ? "Ed25519" : algorithm.namedCurve;
                if (keyData.crv !== expected)
                    throw webError(
                        "DataError",
                        name === "ED25519"
                            ? 'JWK "crv" Parameter and algorithm name mismatch'
                            : 'JWK "crv" does not match the requested algorithm'
                    );
                if (keyData.use !== undefined && keyData.use !== (name === "ECDH" ? "enc" : "sig"))
                    throw webError("DataError", 'Invalid JWK "use" Parameter');
                if (
                    keyData.alg !== undefined &&
                    ((name === "ED25519" && !["EdDSA", "Ed25519"].includes(keyData.alg)) ||
                        (name === "ECDSA" &&
                            keyData.alg !==
                                { "P-256": "ES256", "P-384": "ES384", "P-521": "ES512" }[expected]))
                )
                    throw webError("DataError", 'JWK "alg" does not match the requested algorithm');
            }
            const ops = keyData.key_ops;
            if (Array.isArray(ops) && new Set(ops).size !== ops.length)
                throw webError("DataError", "Duplicate key operation");
            if (
                ops !== undefined &&
                (!Array.isArray(ops) || keyUsages.some((usage) => !ops.includes(usage)))
            )
                throw webError("DataError", "Key operations and usage mismatch");
            if (keyData.ext === false && extractable)
                throw webError("DataError", 'JWK "ext" Parameter and extractable mismatch');
        }
        if (
            (formatName === "raw-secret" &&
                !isAsymmetric(name) &&
                !["ECDSA", "ECDH", "ED25519", "ED448", "X25519", "X448"].includes(name)) ||
            (formatName === "raw-public" &&
                ["ECDSA", "ECDH", "ED25519", "ED448", "X25519", "X448"].includes(name))
        )
            formatName = "raw";
        if (isAsymmetric(name)) {
            const result = importAsymmetric(name, algorithm, formatName, keyData);
            const usages = validateAsymmetricUsages(keyUsages, result.type, name);
            if (!usages.length && result.type === "private")
                throw webError(
                    "SyntaxError",
                    "Usages cannot be empty when importing a private key."
                );
            return makeCryptoKey({
                ...result,
                algorithm: freezeAlgorithm(result.algorithm),
                raw: null,
                extractable: !!extractable,
                usages,
            });
        }
        if (isCipher(name)) {
            let raw;
            if (formatName === "raw") raw = copyBytes(keyData, "keyData");
            else if (formatName === "jwk") {
                if (keyData.kty !== "oct")
                    throw webError("DataError", 'Invalid JWK "kty" Parameter');
                if (typeof keyData.k !== "string") throw webError("DataError", "Invalid keyData");
                if (keyData.use !== undefined && keyData.use !== "enc")
                    throw webError("DataError", 'Invalid JWK "use" Parameter');
                raw = fromBase64url(keyData.k, "k");
                const expected =
                    name === "CHACHA20-POLY1305" ? "C20P" : "A" + raw.length * 8 + name.slice(4);
                if (keyData.alg !== undefined && keyData.alg !== expected)
                    throw webError("DataError", 'JWK "alg" does not match the requested algorithm');
            } else
                throw webError(
                    "NotSupportedError",
                    "Unable to import " + cipherLabel(name) + " using " + formatName + " format"
                );
            return cipherKey(name, raw, !!extractable, keyUsages);
        }
        if (isKdf(name) || isKmac(name)) {
            let raw;
            if (formatName === "raw") raw = copyBytes(keyData, "keyData");
            else if (isKmac(name) && formatName === "jwk" && keyData.kty === "oct") {
                if (keyData.alg !== undefined && keyData.alg !== "K" + name.slice(4))
                    throw webError("DataError", 'JWK "alg" does not match the requested algorithm');
                raw = fromBase64url(keyData.k, "k");
            } else
                throw webError(
                    "NotSupportedError",
                    "Unable to import " + kdfName(name) + " using " + formatName + " format"
                );
            if (!keyUsages.length)
                throw webError(
                    "SyntaxError",
                    "Usages cannot be empty when importing a secret key."
                );
            return secretKey(algorithm, raw, !!extractable, keyUsages);
        }
        const extractableFlag = Boolean(extractable);
        const usages = checkUsages(keyUsages);
        switch (name) {
            case "HMAC": {
                if (algorithm.length === 0)
                    throw webError("DataError", "HmacImportParams.length cannot be 0");
                const params = normalizeHmac(algorithm, true);
                const nusages = validateUsages(usages, ["sign", "verify"], "HMAC");
                if (nusages.length === 0) {
                    throw webError(
                        "SyntaxError",
                        "Usages cannot be empty when importing a secret key."
                    );
                }
                let raw;
                if (formatName === "raw") {
                    raw = copyBytes(keyData, "keyData");
                } else if (formatName === "jwk") {
                    if (!keyData || keyData.kty !== "oct") {
                        throw webError("DataError", "Invalid JWK key type");
                    }
                    if (
                        keyData.alg !== undefined &&
                        !params.hash.name.startsWith("SHA3-") &&
                        keyData.alg !== hmacJwkAlgorithm(params.hash.name)
                    )
                        throw webError(
                            "DataError",
                            'JWK "alg" does not match the requested algorithm'
                        );
                    raw = fromBase64url(keyData.k, "k");
                } else {
                    throw webError(
                        "NotSupportedError",
                        "Unable to import HMAC using " + formatName + " format"
                    );
                }
                const bits = params.length ?? raw.length * 8;
                if (bits === 0 || Math.ceil(bits / 8) !== raw.length)
                    throw webError("DataError", "Invalid key length");
                if (bits % 8) raw[raw.length - 1] &= 255 << (8 - (bits % 8));
                return makeCryptoKey({
                    type: "secret",
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({
                        name: "HMAC",
                        hash: { name: params.hash.name },
                        length: bits,
                    }),
                    usages: nusages,
                    raw: new Uint8Array(raw),
                    handle: null,
                });
            }
            case "ECDH":
            case "ECDSA": {
                if (name === "ECDH" && !bridge.extendedKeys)
                    throw webError("NotSupportedError", "ECDH requires a key agreement provider");
                const params = { curve: normalizeCurve(algorithm.namedCurve) };
                const type =
                    formatName === "pkcs8"
                        ? "private"
                        : formatName === "jwk" && keyData && keyData.d !== undefined
                          ? "private"
                          : "public";
                const nusages = validateAsymmetricUsages(usages, type, name);
                if (type === "private" && !nusages.length)
                    throw webError(
                        "SyntaxError",
                        "Usages cannot be empty when importing a private key."
                    );
                let handle;
                let raw = null;
                if (formatName === "spki") {
                    const bytes = copyBytes(keyData, "keyData");
                    handle = importHandle(() => bridge.publicFromSpki(bytes), "ECDSA");
                } else if (formatName === "pkcs8") {
                    const bytes = copyBytes(keyData, "keyData");
                    handle = importHandle(() => bridge.privateFromPkcs8(bytes), "ECDSA");
                } else if (formatName === "raw") {
                    const bytes = copyBytes(keyData, "keyData");
                    handle = importHandle(
                        () => bridge.publicFromRaw(params.curve.native, bytes),
                        "ECDSA"
                    );
                } else if (formatName === "jwk") {
                    const imported = importEcJwk(keyData, params.curve);
                    if (imported.type !== type) {
                        throw webError("DataError", "The JWK key type does not match its encoding");
                    }
                    handle = imported.handle;
                } else {
                    throw webError(
                        "NotSupportedError",
                        "Unable to import " + name + " using " + formatName + " format"
                    );
                }
                const curve = keyCurve(handle);
                if (curve !== params.curve.nativeName) {
                    throw webError(
                        "DataError",
                        "The imported key curve does not match the algorithm"
                    );
                }
                return makeCryptoKey({
                    type,
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({ name, namedCurve: params.curve.label }),
                    usages: nusages,
                    raw,
                    handle,
                });
            }
            case "ED25519": {
                normalizeEd25519(algorithm);
                const type =
                    formatName === "pkcs8"
                        ? "private"
                        : formatName === "jwk" && keyData && keyData.d !== undefined
                          ? "private"
                          : "public";
                const nusages = validateAsymmetricUsages(usages, type, "Ed25519");
                if (type === "private" && !nusages.length)
                    throw webError(
                        "SyntaxError",
                        "Usages cannot be empty when importing a private key."
                    );
                let handle;
                let raw = null;
                if (formatName === "spki") {
                    const bytes = copyBytes(keyData, "keyData");
                    handle = importHandle(() => bridge.publicFromSpki(bytes), "Ed25519");
                } else if (formatName === "pkcs8") {
                    const bytes = copyBytes(keyData, "keyData");
                    handle = importHandle(() => bridge.privateFromPkcs8(bytes), "Ed25519");
                } else if (formatName === "raw") {
                    const bytes = copyBytes(keyData, "keyData");
                    handle = importHandle(() => bridge.publicFromRaw("ed25519", bytes), "Ed25519");
                } else if (formatName === "jwk") {
                    const imported = importEd25519Jwk(keyData);
                    if (imported.type !== type) {
                        throw webError("DataError", "The JWK key type does not match its encoding");
                    }
                    handle = imported.handle;
                } else {
                    throw webError(
                        "NotSupportedError",
                        "Unable to import Ed25519 using " + formatName + " format"
                    );
                }
                if (handle.details().kind !== "ed25519") {
                    throw webError("DataError", "Invalid key type");
                }
                return makeCryptoKey({
                    type,
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({ name: "Ed25519" }),
                    usages: nusages,
                    raw,
                    handle,
                });
            }
            default:
                throw webError("NotSupportedError", "Unrecognized algorithm name");
        }
    }

    async exportKey(format, key) {
        const state = keyState(key);
        if (!state.extractable) {
            throw webError("InvalidAccessError", "key is not extractable");
        }
        const kind = String(format).toLowerCase();
        if (hybrid(state.algorithm.name)) return exportHybrid(state, kind);
        if (
            state.type === "private" &&
            (["spki", "raw-public"].includes(kind) ||
                (kind === "raw" && !state.algorithm.name.startsWith("ML-")))
        )
            throw webError("InvalidAccessError", "Key must be a public key");
        if (state.type === "public" && kind === "pkcs8")
            throw webError("InvalidAccessError", "Key must be a private key");
        const formatName = kind === "raw-" + state.type ? "raw" : kind;
        const name = state.algorithm.name;
        if (name.startsWith("ML-")) {
            if (kind === "pkcs8" && state.type === "private") {
                try {
                    return seedPkcs8(name.toLowerCase(), state.handle.seed()).buffer;
                } catch (cause) {
                    const error = webError(
                        "OperationError",
                        "The operation failed for an operation-specific reason"
                    );
                    cause.message = "Failed to get raw seed";
                    error.cause = cause;
                    throw error;
                }
            }
            if (kind === "raw-seed" && state.type === "public")
                throw webError("InvalidAccessError", "Key must be a private key");
            if (kind === "raw-seed" && state.type === "private") {
                try {
                    return state.handle.seed().buffer;
                } catch (error) {
                    throw webError("OperationError", error.message);
                }
            }
            if (
                kind === "raw" ||
                (kind.startsWith("raw-") && !(kind === "raw-public" && state.type === "public"))
            )
                throw webError(
                    "NotSupportedError",
                    "Unable to export " + name + " " + state.type + " key using " + kind + " format"
                );
        }
        if (name === "HMAC" || isCipher(name.toUpperCase()) || isKmac(name)) {
            if (formatName === "raw") {
                return toArrayBuffer(state.raw);
            }
            if (formatName === "jwk") {
                return secretJwk(state);
            }
            throw webError("NotSupportedError", "Unsupported export format for " + name);
        }
        if (isAsymmetric(name.toUpperCase()) && formatName === "jwk")
            return exportAsymmetric(state);
        if (
            isAsymmetric(name.toUpperCase()) ||
            name === "ECDSA" ||
            name === "ECDH" ||
            name === "Ed25519"
        ) {
            if (state.type === "private") {
                if (formatName === "pkcs8") {
                    return toArrayBuffer(state.handle.exportPkcs8());
                }
                if (formatName === "jwk") {
                    return asymmetricJwk(state);
                }
                throw webError(
                    "NotSupportedError",
                    "Unable to export " + name + " private key using " + formatName + " format"
                );
            }
            if (formatName === "spki") {
                return toArrayBuffer(state.handle.exportSpki());
            }
            if (formatName === "raw") {
                return toArrayBuffer(state.handle.exportRaw());
            }
            if (formatName === "jwk") {
                return asymmetricJwk(state);
            }
            throw webError("NotSupportedError", "Unsupported export format for " + name);
        }
        throw webError("NotSupportedError", "Unsupported key type");
    }

    async sign(algorithm, key, data) {
        const state = keyState(key);
        if (normalizedName(algorithm) !== state.algorithm.name.toUpperCase())
            throw webError("InvalidAccessError", "Key algorithm mismatch");
        if (state.usages.indexOf("sign") === -1) {
            throw webError("InvalidAccessError", "Unable to use this key to sign");
        }
        const bytes = copyBytes(data, "data");
        if (isAsymmetric(state.algorithm.name.toUpperCase()))
            return asymmetricSignature(algorithm, state, bytes);
        if (isKmac(state.algorithm.name) || (state.algorithm.name === "HMAC" && bridge.macCreate))
            return mac(algorithm, state, bytes).buffer;
        if (state.algorithm.name === "HMAC")
            return bridge.hmacSign(normalizeDigest(state.algorithm.hash).key, state.raw, bytes)
                .buffer;
        if (state.algorithm.name === "ECDSA") {
            const digest = normalizeEcdsaUsageAlgorithm(algorithm);
            if (state.type !== "private") {
                throw webError("InvalidAccessError", "Unable to use this key to sign");
            }

            return toArrayBuffer(state.handle.sign(digest.key, bytes, "ieee-p1363"));
        }
        if (state.algorithm.name === "Ed25519") {
            normalizeEd25519UsageAlgorithm(algorithm);
            if (state.type !== "private") {
                throw webError("InvalidAccessError", "Unable to use this key to sign");
            }
            return toArrayBuffer(state.handle.sign(null, bytes, "der"));
        }
        throw webError("InvalidAccessError", "Unrecognized algorithm name");
    }

    async verify(algorithm, key, signature, data) {
        const state = keyState(key);
        if (normalizedName(algorithm) !== state.algorithm.name.toUpperCase())
            throw webError("InvalidAccessError", "Key algorithm mismatch");
        if (state.usages.indexOf("verify") === -1) {
            throw webError("InvalidAccessError", "Unable to use this key to verify");
        }
        const signatureBytes = copyBytes(signature, "signature");
        const bytes = copyBytes(data, "data");
        if (isAsymmetric(state.algorithm.name.toUpperCase()))
            return asymmetricSignature(algorithm, state, bytes, signatureBytes);
        if (isKmac(state.algorithm.name) || (state.algorithm.name === "HMAC" && bridge.macCreate)) {
            const expected = mac(algorithm, state, bytes);
            return (
                signatureBytes.length === expected.length &&
                bridge.timingSafeEqual(expected, signatureBytes)
            );
        }
        if (state.algorithm.name === "HMAC")
            return bridge.hmacVerify(
                normalizeDigest(state.algorithm.hash).key,
                state.raw,
                bytes,
                signatureBytes
            );
        if (state.algorithm.name === "ECDSA") {
            const digest = normalizeEcdsaUsageAlgorithm(algorithm);
            if (state.type !== "public") {
                throw webError("InvalidAccessError", "Unable to use this key to verify");
            }
            const expected = curveCoordinate(state.algorithm.namedCurve) * 2;
            if (signatureBytes.byteLength !== expected) return false;
            try {
                return state.handle.verify(digest.key, bytes, signatureBytes, "ieee-p1363");
            } catch (_) {
                return false;
            }
        }
        if (state.algorithm.name === "Ed25519") {
            normalizeEd25519UsageAlgorithm(algorithm);
            if (state.type !== "public") {
                throw webError("InvalidAccessError", "Unable to use this key to verify");
            }
            if (signatureBytes.byteLength !== 64) return false;
            return state.handle.verify(null, bytes, signatureBytes, "der");
        }
        throw webError("InvalidAccessError", "Unrecognized algorithm name");
    }

    async encapsulateBits(algorithm, key) {
        return kem("encapsulateBits", algorithm, key);
    }
    async decapsulateBits(algorithm, key, ciphertext) {
        return kem("decapsulateBits", algorithm, key, ciphertext);
    }
    async encapsulateKey(algorithm, key, target, extractable, usages) {
        const { sharedKey, ciphertext } = kem("encapsulateKey", algorithm, key);
        return {
            sharedKey: await importDerived.call(
                subtle,
                "raw-secret",
                sharedKey,
                target,
                extractable,
                usages
            ),
            ciphertext,
        };
    }
    async decapsulateKey(algorithm, key, ciphertext, target, extractable, usages) {
        const raw = kem("decapsulateKey", algorithm, key, ciphertext);
        return importDerived.call(subtle, "raw-secret", raw, target, extractable, usages);
    }
    async encrypt(algorithm, key, data) {
        return crypt("encrypt", algorithm, keyState(key), data);
    }
    async decrypt(algorithm, key, data) {
        return crypt("decrypt", algorithm, keyState(key), data);
    }
    async wrapKey(format, key, wrappingKey, algorithm) {
        const state = keyState(wrappingKey);
        if (normalizedName(algorithm) !== state.algorithm.name.toUpperCase())
            throw webError("InvalidAccessError", "Key algorithm mismatch");
        if (!state.usages.includes("wrapKey"))
            throw webError("InvalidAccessError", "Unable to use this key to wrapKey");
        let data = await exportWrapped.call(subtle, format, key);
        if (format === "jwk") {
            let text = JSON.stringify(data);
            if (normalizedName(algorithm) === "AES-KW")
                text = text.padEnd(Math.ceil(text.length / 8) * 8, " ");
            data = codec.encodeString(text, "utf8");
        }
        return crypt("wrapKey", algorithm, state, data);
    }
    async unwrapKey(format, data, unwrappingKey, algorithm, target, extractable, usages) {
        let bytes = crypt("unwrapKey", algorithm, keyState(unwrappingKey), data);
        if (format === "jwk") {
            try {
                bytes = JSON.parse(codec.decodeBytes(new Uint8Array(bytes), "utf8"));
            } catch (error) {
                throw webError("DataError", "Invalid wrapped JWK");
            }
        }
        return importDerived.call(subtle, format, bytes, target, extractable, usages);
    }
    async deriveKey(algorithm, key, target, extractable, usages) {
        const raw = await derive(algorithm, keyState(key), "deriveKey", target);
        return importDerived.call(subtle, "raw-secret", raw, target, extractable, usages);
    }
    async deriveBits(algorithm, key, length) {
        return derive(algorithm, keyState(key), "deriveBits", length);
    }
}
const exportWrapped = SubtleCrypto.prototype.exportKey;
const importDerived = SubtleCrypto.prototype.importKey;
for (const name of Object.getOwnPropertyNames(SubtleCrypto.prototype)) {
    if (name === "constructor") continue;
    const method = SubtleCrypto.prototype[name];
    const wrapper = {
        [name](...args) {
            if (this !== subtle)
                return Promise.reject(
                    typeError('Value of "this" must be of type SubtleCrypto', "ERR_INVALID_THIS")
                );
            return Reflect.apply(method, this, args);
        },
    }[name];
    Object.defineProperty(wrapper, "length", { value: method.length });
    SubtleCrypto.prototype[name] = wrapper;
}

Object.defineProperty(SubtleCrypto.prototype, Symbol.toStringTag, {
    configurable: true,
    value: "SubtleCrypto",
});

const subtle = Object.create(SubtleCrypto.prototype);

function curveCoordinate(label) {
    return CURVES[label].coordinate;
}

function keyCurve(handle) {
    const details = handle.details();
    if (!details || typeof details.namedCurve !== "string") {
        throw webError("DataError", "Invalid key type");
    }
    return details.namedCurve;
}

function importEcJwk(jwk, curve) {
    if (!jwk || jwk.kty !== "EC") {
        throw webError("DataError", "Invalid JWK key type");
    }
    if (jwk.crv !== curve.label) {
        throw webError("DataError", "The JWK curve does not match the algorithm");
    }
    let x, y;
    try {
        x = coordinate(fromBase64url(jwk.x, "x"), curve.coordinate);
        y = coordinate(fromBase64url(jwk.y, "y"), curve.coordinate);
    } catch (error) {
        throw webError("DataError", "The JWK coordinates have the wrong length");
    }
    const point = new Uint8Array(1 + curve.coordinate * 2);
    point[0] = 0x04;
    point.set(x, 1);
    point.set(y, 1 + curve.coordinate);
    if (jwk.d !== undefined) {
        const d = new Uint8Array(fromBase64url(jwk.d, "d"));
        if (d.byteLength !== curve.coordinate) {
            throw webError("DataError", "The JWK private scalar has the wrong length");
        }
        return {
            type: "private",
            handle: importHandle(() => bridge.privateFromRaw(curve.native, d, point), "ECDSA"),
        };
    }
    return {
        type: "public",
        handle: importHandle(() => bridge.publicFromRaw(curve.native, point), "ECDSA"),
    };
}

function importEd25519Jwk(jwk) {
    if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519") {
        throw webError("DataError", "Invalid Ed25519 JWK");
    }
    const x = new Uint8Array(fromBase64url(jwk.x, "x"));
    if (x.byteLength !== 32) {
        throw webError("DataError", "The JWK public key has the wrong length");
    }
    if (jwk.d !== undefined) {
        const d = new Uint8Array(fromBase64url(jwk.d, "d"));
        if (d.byteLength !== 32) {
            throw webError("DataError", "The JWK private key has the wrong length");
        }
        return {
            type: "private",
            handle: importHandle(() => bridge.privateFromRaw("ed25519", d, x), "Ed25519"),
        };
    }
    return {
        type: "public",
        handle: importHandle(() => bridge.publicFromRaw("ed25519", x), "Ed25519"),
    };
}

function secretJwk(state) {
    const name = state.algorithm.name;
    if (name === "HMAC") {
        return {
            key_ops: [...state.usages],
            ext: true,
            ...(state.algorithm.hash.name.startsWith("SHA3")
                ? {}
                : { alg: hmacJwkAlgorithm(state.algorithm.hash.name) }),
            kty: "oct",
            k: base64url(state.raw),
        };
    }
    return {
        key_ops: [...state.usages],
        ext: true,
        alg: isKmac(name)
            ? "K" + name.slice(4)
            : name === "ChaCha20-Poly1305"
              ? "C20P"
              : "A" + state.algorithm.length + name.slice(4),
        kty: "oct",
        k: base64url(state.raw),
    };
}

function hmacJwkAlgorithm(label) {
    switch (label) {
        case "SHA-1":
            return "HS1";
        case "SHA-256":
            return "HS256";
        case "SHA-384":
            return "HS384";
        case "SHA-512":
            return "HS512";
        default:
            return "HS256";
    }
}

function asymmetricJwk(state) {
    const jwk = state.handle.jwk();
    const output = {
        key_ops: [...state.usages],
        ext: true,
    };
    if (state.algorithm.name === "Ed25519") {
        output.alg = "Ed25519";
        output.kty = "OKP";
        output.crv = "Ed25519";
        output.x = base64url(new Uint8Array(jwk.x));
        if (jwk.d !== undefined) output.d = base64url(new Uint8Array(jwk.d));
        return output;
    }
    output.kty = "EC";
    output.x = base64url(new Uint8Array(jwk.x));
    output.y = base64url(new Uint8Array(jwk.y));
    output.crv = state.algorithm.namedCurve;
    if (jwk.d !== undefined) output.d = base64url(new Uint8Array(jwk.d));
    return output;
}

// ---------------------------------------------------------------------------
// Crypto
// ---------------------------------------------------------------------------

const INTEGER_VIEWS = [
    typeof Int8Array === "function" ? Int8Array : null,
    typeof Uint8Array === "function" ? Uint8Array : null,
    typeof Uint8ClampedArray === "function" ? Uint8ClampedArray : null,
    typeof Int16Array === "function" ? Int16Array : null,
    typeof Uint16Array === "function" ? Uint16Array : null,
    typeof Int32Array === "function" ? Int32Array : null,
    typeof Uint32Array === "function" ? Uint32Array : null,
    typeof BigInt64Array === "function" ? BigInt64Array : null,
    typeof BigUint64Array === "function" ? BigUint64Array : null,
].filter((constructor) => constructor !== null);

const HEX = "0123456789abcdef";

class Crypto {
    constructor() {
        throw typeError("Illegal constructor", "ERR_ILLEGAL_CONSTRUCTOR");
    }

    get subtle() {
        receiver(this, "Crypto");
        return subtle;
    }

    getRandomValues(array) {
        receiver(this, "Crypto");
        if (!ArrayBuffer.isView(array))
            throw typeError("The data argument must be an ArrayBufferView");
        const bytes = bufferView(array);
        if (bytes.buffer instanceof SharedArrayBuffer || resizable(bytes.buffer))
            throw typeError("Expected a fixed, non-shared ArrayBuffer");
        let valid = false;
        for (const constructor of INTEGER_VIEWS) {
            if (array instanceof constructor) {
                valid = true;
                break;
            }
        }
        if (!valid || array instanceof DataView) {
            throw webError(
                "TypeMismatchError",
                "The data argument must be an integer-type TypedArray"
            );
        }
        if (bytes.byteLength > 65536) {
            throw webError("QuotaExceededError", "The requested length exceeds 65,536 bytes");
        }
        if (bytes.byteLength) bridge.randomFill(bytes);
        return array;
    }

    randomUUID() {
        receiver(this, "Crypto");
        const bytes = new Uint8Array(bridge.randomBytes(16));
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        let output = "";
        for (let index = 0; index < 16; index += 1) {
            if (index === 4 || index === 6 || index === 8 || index === 10) output += "-";
            output += HEX[bytes[index] >>> 4] + HEX[bytes[index] & 0x0f];
        }
        return output;
    }
}

Object.defineProperty(Crypto.prototype, Symbol.toStringTag, {
    configurable: true,
    value: "Crypto",
});

const crypto = Object.create(Crypto.prototype);

export function cryptoKeyStateOf(value) {
    const state = keyStates.get(value);
    if (!state) return null;
    return {
        type: state.type,
        raw: state.raw ? new Uint8Array(state.raw) : null,
        handle: state.handle,
        algorithm: state.algorithm,
    };
}

export function cryptoKeyFromHandle(descriptor, algorithm, extractable, usages) {
    const type = descriptor.type;
    const raw = descriptor.raw ? new Uint8Array(descriptor.raw) : null;
    const handle = descriptor.handle;
    const checkedUsages = checkUsages(usages);
    const extractableFlag = Boolean(extractable);
    if (type === "secret") {
        if (raw === null) throw typeError("The key material is missing");
        const name = normalizedName(algorithm);
        if (isKdf(name) || isKmac(name))
            return secretKey(algorithm, raw, extractableFlag, checkedUsages);
        if (name === "HMAC") {
            const params = normalizeHmac(algorithm, false);
            const allowed = validateUsages(checkedUsages, ["sign", "verify"], "HMAC");
            return makeCryptoKey({
                type: "secret",
                extractable: extractableFlag,
                algorithm: freezeAlgorithm({
                    name: "HMAC",
                    hash: { name: params.hash.name },
                    length: raw.byteLength * 8,
                }),
                usages: allowed,
                raw,
                handle: null,
            });
        }
        if (isCipher(name)) return cipherKey(name, raw, extractableFlag, checkedUsages);
        throw webError("NotSupportedError", "Unsupported secret key algorithm");
    }
    if (handle === null || handle === undefined) {
        throw typeError("The key handle is missing");
    }
    const details = handle.details();
    const kind = details && details.kind;
    const requested = normalizedName(algorithm);
    if (isAsymmetric(requested))
        return makeCryptoKey({
            type,
            handle,
            algorithm: freezeAlgorithm(convertAsymmetric(requested, algorithm, handle)),
            raw: null,
            extractable: extractableFlag,
            usages: validateAsymmetricUsages(checkedUsages, type, requested),
        });
    if (kind === "ed25519") {
        normalizeEd25519(algorithm);
        if (type === "private") {
            return makeCryptoKey({
                type: "private",
                extractable: extractableFlag,
                algorithm: freezeAlgorithm({ name: "Ed25519" }),
                usages: validateAsymmetricUsages(checkedUsages, "private", "Ed25519"),
                raw: null,
                handle,
            });
        }
        return makeCryptoKey({
            type: "public",
            extractable: extractableFlag,
            algorithm: freezeAlgorithm({ name: "Ed25519" }),
            usages: validateAsymmetricUsages(checkedUsages, "public", "Ed25519"),
            raw: null,
            handle,
        });
    }
    if (kind === "ec") {
        const params = normalizeEcdsa(algorithm);
        if (params.curve.nativeName !== details.namedCurve) {
            throw webError("InvalidAccessError", "The algorithm namedCurve does not match the key");
        }
        const algorithmObject = freezeAlgorithm({
            name: "ECDSA",
            namedCurve: params.curve.label,
        });
        if (type === "private") {
            return makeCryptoKey({
                type: "private",
                extractable: extractableFlag,
                algorithm: algorithmObject,
                usages: validateAsymmetricUsages(checkedUsages, "private", "ECDSA"),
                raw: null,
                handle,
            });
        }
        return makeCryptoKey({
            type: "public",
            extractable: extractableFlag,
            algorithm: algorithmObject,
            usages: validateAsymmetricUsages(checkedUsages, "public", "ECDSA"),
            raw: null,
            handle,
        });
    }
    throw webError(
        "NotSupportedError",
        "This build cannot convert " + String(kind) + " keys to CryptoKey"
    );
}

export function encodeCryptoKey(key) {
    const { type, algorithm, extractable, usages, raw, handle } = slots(key);
    const data =
        type === "secret" || hybrid(algorithm.name)
            ? raw
            : type === "private"
              ? handle.exportPkcs8()
              : handle.exportSpki();
    return {
        type,
        algorithm:
            Object.hasOwn(algorithm, "publicExponent") && algorithm.publicExponent
                ? { ...algorithm, publicExponent: [...algorithm.publicExponent] }
                : algorithm,
        extractable,
        usages,
        data: base64url(data),
    };
}
export function decodeCryptoKey(record) {
    const { type, algorithm, extractable, usages, data } = record;
    if (Object.hasOwn(algorithm, "publicExponent") && algorithm.publicExponent)
        algorithm.publicExponent = new Uint8Array(algorithm.publicExponent);
    const bytes = fromBase64url(data, "data");
    if (hybrid(algorithm.name))
        return makeCryptoKey({
            ...importHybrid(algorithm.name, type === "private" ? "raw-seed" : "raw-public", bytes),
            extractable,
            usages,
        });
    const handle =
        type === "secret"
            ? null
            : type === "private"
              ? bridge.privateFromPkcs8(bytes)
              : bridge.publicFromSpki(bytes);
    return makeCryptoKey({
        type,
        algorithm: freezeAlgorithm(algorithm),
        extractable,
        usages,
        raw: type === "secret" ? bytes : null,
        handle,
    });
}
export { crypto, Crypto, SubtleCrypto, CryptoKey };
