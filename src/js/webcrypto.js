(function bootstrapWebCrypto() {
"use strict";

// Shared WinterTC/Node WebCrypto facade. Loaded before the Node bootstrap so
// `require("node:crypto").webcrypto === globalThis.crypto` is a single object.
// The native bridge owns key material and every cryptographic operation; this
// file owns WebCrypto argument normalization, CryptoKey state, usages, and
// DOMException error names.

if (globalThis.crypto && globalThis.crypto.subtle && typeof globalThis.CryptoKey === "function") {
    return;
}

const bridge = globalThis.__njs_webcrypto;
delete globalThis.__njs_webcrypto;
const codec = globalThis.__njs_codec;
if (!bridge || !codec) {
    throw new Error("nanojs:webcrypto requires the native WebCrypto bridge and codec");
}

if (typeof globalThis.DOMException !== "function") {
    class DOMException extends Error {
        constructor(message = "", name = "Error") {
            super(String(message));
            this.name = String(name);
        }
    }
    globalThis.DOMException = DOMException;
}
const DOMExceptionClass = globalThis.DOMException;

function webError(name, message) {
    return new DOMExceptionClass(message, name);
}

function typeError(message) {
    return new TypeError(message);
}

// Native key parsers report their own error codes; WebCrypto import failures
// are DataError unless the caller supplied the wrong JavaScript type.
function importHandle(action, label) {
    try {
        return action();
    } catch (error) {
        if (error instanceof TypeError) throw error;
        throw webError("DataError", "Invalid " + label + " key data");
    }
}

// ---------------------------------------------------------------------------
// BufferSource and base64url helpers
// ---------------------------------------------------------------------------

function toView(value) {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return null;
}

function copyBytes(value, name) {
    const view = toView(value);
    if (view === null) {
        throw typeError(
            'The "' + name + '" argument must be an instance of ArrayBuffer or ArrayBufferView',
        );
    }
    return new Uint8Array(view);
}

function toArrayBuffer(bytes) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function bytesEqual(left, right) {
    if (left.byteLength !== right.byteLength) return false;
    let difference = 0;
    for (let index = 0; index < left.byteLength; index += 1) {
        difference |= left[index] ^ right[index];
    }
    return difference === 0;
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

const DIGESTS = {
    "SHA-1": { key: "sha1", label: "SHA-1", blockBits: 512 },
    "SHA-256": { key: "sha256", label: "SHA-256", blockBits: 512 },
    "SHA-384": { key: "sha384", label: "SHA-384", blockBits: 1024 },
    "SHA-512": { key: "sha512", label: "SHA-512", blockBits: 1024 },
};

const CURVES = {
    "P-256": { label: "P-256", native: "p256", nativeName: "prime256v1", coordinate: 32 },
    "PRIME256V1": { label: "P-256", native: "p256", nativeName: "prime256v1", coordinate: 32 },
    "SECP256R1": { label: "P-256", native: "p256", nativeName: "prime256v1", coordinate: 32 },
    "P-384": { label: "P-384", native: "p384", nativeName: "secp384r1", coordinate: 48 },
    "SECP384R1": { label: "P-384", native: "p384", nativeName: "secp384r1", coordinate: 48 },
};

function algorithmName(algorithm) {
    if (typeof algorithm === "string") return algorithm;
    if (algorithm !== null && typeof algorithm === "object" && typeof algorithm.name === "string") {
        return algorithm.name;
    }
    throw typeError("Failed to normalize algorithm: passed algorithm has no name");
}

function normalizedName(algorithm) {
    return algorithmName(algorithm).toUpperCase().replace(/[_\s]/g, "-");
}

function normalizeDigest(algorithm) {
    const name = normalizedName(algorithm);
    const digest = DIGESTS[name];
    if (!digest) {
        throw webError("NotSupportedError", "Unrecognized algorithm name");
    }
    return digest;
}

function normalizeHash(algorithm) {
    if (algorithm === undefined || algorithm === null) {
        throw typeError("The algorithm hash parameter is required");
    }
    return normalizeDigest(algorithm);
}

function normalizeCurve(namedCurve) {
    if (typeof namedCurve !== "string") {
        throw typeError("A namedCurve string is required");
    }
    const curve = CURVES[namedCurve.toUpperCase().replace(/[_\s]/g, "-")];
    if (!curve) {
        throw webError("NotSupportedError", "Unsupported elliptic curve: " + namedCurve);
    }
    return curve;
}

function normalizeHmacOperation(algorithm) {
    if (normalizedName(algorithm) !== "HMAC") {
        throw webError("InvalidAccessError", "Unrecognized algorithm name");
    }
    return { name: "HMAC" };
}

function normalizeHmac(algorithm, forGeneration) {
    if (normalizedName(algorithm) !== "HMAC") {
        throw webError("NotSupportedError", "Unrecognized algorithm name");
    }
    const hash = normalizeHash(algorithm.hash);
    const result = { name: "HMAC", hash: { name: hash.label }, hashKey: hash.key, blockBits: hash.blockBits };
    if (forGeneration && algorithm.length !== undefined) {
        const length = algorithm.length;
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

function normalizeAesGcm(algorithm, forGeneration) {
    if (normalizedName(algorithm) !== "AES-GCM") {
        throw webError("NotSupportedError", "Unrecognized algorithm name");
    }
    if (!forGeneration) return { name: "AES-GCM" };
    const length = algorithm.length;
    if (length === undefined) {
        throw typeError(
            "Failed to normalize algorithm: passed algorithm cannot be converted to 'AesKeyGenParams' because 'length' is required in 'AesKeyGenParams'.",
        );
    }
    if (typeof length !== "number" || !Number.isInteger(length)) {
        throw typeError("AesKeyGenParams.length must be an integer");
    }
    if (length === 192) {
        throw webError("NotSupportedError", "AES-192-GCM is not supported by this build");
    }
    if (length !== 128 && length !== 256) {
        throw webError("OperationError", "Invalid AES key length");
    }
    return { name: "AES-GCM", length };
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
    return output;
}

function validateAsymmetricUsages(usages, type, label) {
    const allowed = type === "private" ? ["sign"] : ["verify"];
    return validateUsages(usages, allowed, label);
}

const keyStates = new WeakMap();

class CryptoKey {
    constructor() {
        throw typeError("Illegal constructor");
    }
}

Object.defineProperties(CryptoKey.prototype, {
    type: {
        configurable: true,
        get() { return keyState(this).type; },
    },
    extractable: {
        configurable: true,
        get() { return keyState(this).extractable; },
    },
    algorithm: {
        configurable: true,
        get() { return keyState(this).algorithm; },
    },
    usages: {
        configurable: true,
        get() { return keyState(this).usages; },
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
    return Object.freeze(key);
}

// ---------------------------------------------------------------------------
// SubtleCrypto
// ---------------------------------------------------------------------------

class SubtleCrypto {
    constructor() {
        throw typeError("Illegal constructor");
    }

    async digest(algorithm, data) {
        const digest = normalizeDigest(algorithm);
        const bytes = copyBytes(data, "data");
        return toArrayBuffer(bridge.digest(digest.key, bytes));
    }

    async generateKey(algorithm, extractable, keyUsages) {
        const name = normalizedName(algorithm);
        const extractableFlag = Boolean(extractable);
        const usages = checkUsages(keyUsages);
        switch (name) {
            case "HMAC": {
                const params = normalizeHmac(algorithm, true);
                const nusages = validateUsages(usages, ["sign", "verify"], "HMAC");
                if (nusages.length === 0) {
                    throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
                }
                const bits = params.length === undefined ? params.blockBits : params.length;
                const raw = new Uint8Array(bridge.randomBytes(Math.ceil(bits / 8)));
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
            case "AES-GCM": {
                const params = normalizeAesGcm(algorithm, true);
                const nusages = validateUsages(usages, ["encrypt", "decrypt"], "AES-GCM");
                if (nusages.length === 0) {
                    throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
                }
                const raw = new Uint8Array(bridge.randomBytes(params.length / 8));
                return makeCryptoKey({
                    type: "secret",
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({ name: "AES-GCM", length: params.length }),
                    usages: nusages,
                    raw,
                    handle: null,
                });
            }
            case "ECDSA": {
                const params = normalizeEcdsa(algorithm);
                validateUsages(usages, ["sign", "verify"], "ECDSA");
                const privateUsages = usages.filter((usage) => usage === "sign");
                const publicUsages = usages.filter((usage) => usage === "verify");
                const handle = bridge.generatePrivateKey(params.curve.native);
                return {
                    privateKey: makeCryptoKey({
                        type: "private",
                        extractable: extractableFlag,
                        algorithm: freezeAlgorithm({ name: "ECDSA", namedCurve: params.curve.label }),
                        usages: privateUsages,
                        raw: null,
                        handle,
                    }),
                    publicKey: makeCryptoKey({
                        type: "public",
                        extractable: extractableFlag,
                        algorithm: freezeAlgorithm({ name: "ECDSA", namedCurve: params.curve.label }),
                        usages: publicUsages,
                        raw: null,
                        handle: bridge.publicFromPrivate(handle),
                    }),
                };
            }
            case "ED25519": {
                normalizeEd25519(algorithm);
                validateUsages(usages, ["sign", "verify"], "Ed25519");
                const privateUsages = usages.filter((usage) => usage === "sign");
                const publicUsages = usages.filter((usage) => usage === "verify");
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
                        extractable: extractableFlag,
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
        const name = normalizedName(algorithm);
        const formatName = String(format).toLowerCase();
        const extractableFlag = Boolean(extractable);
        const usages = checkUsages(keyUsages);
        switch (name) {
            case "HMAC": {
                const params = normalizeHmac(algorithm, true);
                const nusages = validateUsages(usages, ["sign", "verify"], "HMAC");
                if (nusages.length === 0) {
                    throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
                }
                let raw;
                if (formatName === "raw") {
                    raw = copyBytes(keyData, "keyData");
                } else if (formatName === "jwk") {
                    if (!keyData || keyData.kty !== "oct") {
                        throw webError("DataError", "Invalid JWK key type");
                    }
                    raw = new Uint8Array(fromBase64url(keyData.k, "k"));
                } else {
                    throw webError("NotSupportedError", "Unsupported import format for HMAC");
                }
                return makeCryptoKey({
                    type: "secret",
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({
                        name: "HMAC",
                        hash: { name: params.hash.name },
                        length: raw.byteLength * 8,
                    }),
                    usages: nusages,
                    raw: new Uint8Array(raw),
                    handle: null,
                });
            }
            case "AES-GCM": {
                normalizeAesGcm(algorithm, false);
                const nusages = validateUsages(usages, ["encrypt", "decrypt"], "AES-GCM");
                if (nusages.length === 0) {
                    throw webError("SyntaxError", "Usages cannot be empty when creating a key.");
                }
                let raw;
                if (formatName === "raw") {
                    raw = copyBytes(keyData, "keyData");
                } else if (formatName === "jwk") {
                    if (!keyData || keyData.kty !== "oct") {
                        throw webError("DataError", "Invalid JWK key type");
                    }
                    raw = new Uint8Array(fromBase64url(keyData.k, "k"));
                } else {
                    throw webError("NotSupportedError", "Unsupported import format for AES-GCM");
                }
                const bits = raw.byteLength * 8;
                if (bits === 192) {
                    throw webError("NotSupportedError", "AES-192-GCM is not supported by this build");
                }
                if (bits !== 128 && bits !== 256) {
                    throw webError("DataError", "Invalid AES key length");
                }
                return makeCryptoKey({
                    type: "secret",
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({ name: "AES-GCM", length: bits }),
                    usages: nusages,
                    raw: new Uint8Array(raw),
                    handle: null,
                });
            }
            case "ECDSA": {
                const params = normalizeEcdsa(algorithm);
                const type = formatName === "pkcs8"
                    ? "private"
                    : formatName === "jwk" && keyData && keyData.d !== undefined
                        ? "private"
                        : "public";
                const nusages = validateAsymmetricUsages(usages, type, "ECDSA");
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
                    handle = importHandle(() => bridge.publicFromRaw(params.curve.native, bytes), "ECDSA");
                } else if (formatName === "jwk") {
                    const imported = importEcJwk(keyData, params.curve);
                    if (imported.type !== type) {
                        throw webError("DataError", "The JWK key type does not match its encoding");
                    }
                    handle = imported.handle;
                } else {
                    throw webError("NotSupportedError", "Unsupported import format for ECDSA");
                }
                const curve = keyCurve(handle);
                if (curve !== params.curve.nativeName) {
                    throw webError("DataError", "The imported key curve does not match the algorithm");
                }
                return makeCryptoKey({
                    type,
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({ name: "ECDSA", namedCurve: params.curve.label }),
                    usages: nusages,
                    raw,
                    handle,
                });
            }
            case "ED25519": {
                normalizeEd25519(algorithm);
                const type = formatName === "pkcs8"
                    ? "private"
                    : formatName === "jwk" && keyData && keyData.d !== undefined
                        ? "private"
                        : "public";
                const nusages = validateAsymmetricUsages(usages, type, "Ed25519");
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
                    throw webError("NotSupportedError", "Unsupported import format for Ed25519");
                }
                if (handle.details().kind !== "ed25519") {
                    throw webError("DataError", "The imported key is not an Ed25519 key");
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
        const formatName = String(format).toLowerCase();
        const name = state.algorithm.name;
        if (name === "HMAC" || name === "AES-GCM") {
            if (formatName === "raw") {
                return toArrayBuffer(state.raw);
            }
            if (formatName === "jwk") {
                return secretJwk(state);
            }
            throw webError("NotSupportedError", "Unsupported export format for " + name);
        }
        if (name === "ECDSA" || name === "Ed25519") {
            if (state.type === "private") {
                if (formatName === "pkcs8") {
                    return toArrayBuffer(state.handle.exportPkcs8());
                }
                if (formatName === "jwk") {
                    return asymmetricJwk(state);
                }
                throw webError(
                    "NotSupportedError",
                    "Unable to export " + name + " private key using " + formatName + " format",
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
        if (state.usages.indexOf("sign") === -1) {
            throw webError("InvalidAccessError", "Unable to use this key to sign");
        }
        const bytes = copyBytes(data, "data");
        if (state.algorithm.name === "HMAC") {
            normalizeHmacOperation(algorithm);
            return toArrayBuffer(bridge.hmacSign(digestKeyOf(state.algorithm.hash.name), state.raw, bytes));
        }
        if (state.algorithm.name === "ECDSA") {
            const digest = normalizeEcdsaUsageAlgorithm(algorithm);
            if (state.type !== "private") {
                throw webError("InvalidAccessError", "Unable to use this key to sign");
            }
            ensureEcdsaSignCombination(state, digest);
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
        if (state.usages.indexOf("verify") === -1) {
            throw webError("InvalidAccessError", "Unable to use this key to verify");
        }
        const signatureBytes = copyBytes(signature, "signature");
        const bytes = copyBytes(data, "data");
        if (state.algorithm.name === "HMAC") {
            normalizeHmacOperation(algorithm);
            return bridge.hmacVerify(digestKeyOf(state.algorithm.hash.name), state.raw, bytes, signatureBytes);
        }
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

    async encrypt(algorithm, key, data) {
        const state = keyState(key);
        if (state.usages.indexOf("encrypt") === -1) {
            throw webError("InvalidAccessError", "Unable to use this key to encrypt");
        }
        if (state.algorithm.name !== "AES-GCM") {
            throw webError("InvalidAccessError", "Unrecognized algorithm name");
        }
        const params = normalizeAesGcmParameters(algorithm);
        const plaintext = copyBytes(data, "data");
        const result = bridge.aesGcmSeal(
            state.algorithm.length === 128 ? "aes-128-gcm" : "aes-256-gcm",
            state.raw,
            params.iv,
            params.aad,
            plaintext,
        );
        const ciphertext = new Uint8Array(result.ciphertext);
        const tag = new Uint8Array(result.tag);
        const output = new Uint8Array(ciphertext.byteLength + tag.byteLength);
        output.set(ciphertext, 0);
        output.set(tag, ciphertext.byteLength);
        return toArrayBuffer(output);
    }

    async decrypt(algorithm, key, data) {
        const state = keyState(key);
        if (state.usages.indexOf("decrypt") === -1) {
            throw webError("InvalidAccessError", "Unable to use this key to decrypt");
        }
        if (state.algorithm.name !== "AES-GCM") {
            throw webError("InvalidAccessError", "Unrecognized algorithm name");
        }
        const params = normalizeAesGcmParameters(algorithm);
        const input = copyBytes(data, "data");
        if (input.byteLength < 16) {
            throw webError("OperationError", "The AES-GCM input is shorter than the authentication tag");
        }
        const ciphertext = input.subarray(0, input.byteLength - 16);
        const tag = input.subarray(input.byteLength - 16);
        try {
            return toArrayBuffer(
                bridge.aesGcmOpen(
                    state.algorithm.length === 128 ? "aes-128-gcm" : "aes-256-gcm",
                    state.raw,
                    params.iv,
                    params.aad,
                    ciphertext,
                    tag,
                ),
            );
        } catch (error) {
            throw webError("OperationError", "The operation failed for an operation-specific reason");
        }
    }

    async wrapKey() {
        throw webError("NotSupportedError", "wrapKey is not implemented by this build");
    }

    async unwrapKey() {
        throw webError("NotSupportedError", "unwrapKey is not implemented by this build");
    }

    async deriveKey() {
        throw webError("NotSupportedError", "deriveKey is not implemented by this build");
    }

    async deriveBits() {
        throw webError("NotSupportedError", "deriveBits is not implemented by this build");
    }
}

Object.defineProperty(SubtleCrypto.prototype, Symbol.toStringTag, {
    configurable: true,
    value: "SubtleCrypto",
});

const subtle = Object.freeze(Object.create(SubtleCrypto.prototype));

function normalizeAesGcmParameters(algorithm) {
    if (normalizedName(algorithm) !== "AES-GCM") {
        throw webError("InvalidAccessError", "Unrecognized algorithm name");
    }
    const iv = copyBytes(algorithm.iv, "iv");
    if (iv.byteLength !== 12) {
        throw webError(
            "NotSupportedError",
            "This build implements AES-GCM with 12-byte initialization vectors only",
        );
    }
    const tagLength = algorithm.tagLength === undefined ? 128 : algorithm.tagLength;
    if (tagLength !== 128) {
        throw webError(
            "NotSupportedError",
            "This build implements AES-GCM with 128-bit authentication tags only",
        );
    }
    const aad = algorithm.additionalData === undefined
        ? new Uint8Array(0)
        : copyBytes(algorithm.additionalData, "additionalData");
    return { iv, aad };
}

function digestKeyOf(label) {
    const digest = DIGESTS[label];
    return digest ? digest.key : null;
}

function curveCoordinate(label) {
    return label === "P-384" ? 48 : 32;
}

function ensureEcdsaSignCombination(state, digest) {
    if (state.algorithm.namedCurve === "P-256" && digest.key !== "sha256") {
        throw webError("NotSupportedError", "ECDSA P-256 signing is implemented for SHA-256 only");
    }
    if (state.algorithm.namedCurve === "P-384" && digest.key !== "sha384") {
        throw webError("NotSupportedError", "ECDSA P-384 signing is implemented for SHA-384 only");
    }
}

function keyCurve(handle) {
    const details = handle.details();
    if (!details || typeof details.namedCurve !== "string") {
        throw webError("DataError", "The imported key is not an elliptic curve key");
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
    const x = new Uint8Array(fromBase64url(jwk.x, "x"));
    const y = new Uint8Array(fromBase64url(jwk.y, "y"));
    if (x.byteLength !== curve.coordinate || y.byteLength !== curve.coordinate) {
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
            key_ops: state.usages,
            ext: true,
            alg: hmacJwkAlgorithm(state.algorithm.hash.name),
            kty: "oct",
            k: base64url(state.raw),
        };
    }
    return {
        key_ops: state.usages,
        ext: true,
        alg: "A" + state.algorithm.length + "GCM",
        kty: "oct",
        k: base64url(state.raw),
    };
}

function hmacJwkAlgorithm(label) {
    switch (label) {
        case "SHA-1": return "HS1";
        case "SHA-256": return "HS256";
        case "SHA-384": return "HS384";
        case "SHA-512": return "HS512";
        default: return "HS256";
    }
}

function asymmetricJwk(state) {
    const jwk = state.handle.jwk();
    const output = {
        key_ops: state.usages,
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
        throw typeError("Illegal constructor");
    }

    get subtle() {
        return subtle;
    }

    getRandomValues(array) {
        let valid = false;
        for (const constructor of INTEGER_VIEWS) {
            if (array instanceof constructor) {
                valid = true;
                break;
            }
        }
        if (!valid || array instanceof DataView) {
            throw webError("TypeMismatchError", "The data argument must be an integer-type TypedArray");
        }
        if (array.byteLength > 65536) {
            throw webError("QuotaExceededError", "The requested length exceeds 65,536 bytes");
        }
        if (array.byteLength > 0) {
            bridge.randomFill(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
        }
        return array;
    }

    randomUUID() {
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

const crypto = Object.freeze(Object.create(Crypto.prototype));

if (typeof globalThis.Crypto !== "function") globalThis.Crypto = Crypto;
if (typeof globalThis.SubtleCrypto !== "function") globalThis.SubtleCrypto = SubtleCrypto;
if (typeof globalThis.CryptoKey !== "function") globalThis.CryptoKey = CryptoKey;
Object.defineProperty(globalThis, "__njs_is_crypto_key", {
    configurable: true,
    enumerable: false,
    writable: false,
    value: (value) => keyStates.has(value),
});
Object.defineProperty(globalThis, "__njs_crypto_key_state", {
    configurable: true,
    enumerable: false,
    writable: false,
    value: (value) => {
        const state = keyStates.get(value);
        if (!state) return null;
        return {
            type: state.type,
            raw: state.raw ? new Uint8Array(state.raw) : null,
            handle: state.handle,
            algorithm: state.algorithm,
        };
    },
});
Object.defineProperty(globalThis, "__njs_crypto_key_from_handle", {
    configurable: true,
    enumerable: false,
    writable: false,
    value: (descriptor, algorithm, extractable, usages) => {
        const type = descriptor.type;
        const raw = descriptor.raw ? new Uint8Array(descriptor.raw) : null;
        const handle = descriptor.handle;
        const checkedUsages = checkUsages(usages);
        const extractableFlag = Boolean(extractable);
        if (type === "secret") {
            if (raw === null) throw typeError("The key material is missing");
            const name = normalizedName(algorithm);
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
            if (name === "AES-GCM") {
                normalizeAesGcm(algorithm, false);
                if (raw.byteLength !== 16 && raw.byteLength !== 32) {
                    throw webError(
                        "NotSupportedError",
                        "This build implements AES-GCM with 128-bit and 256-bit keys only",
                    );
                }
                const allowed = validateUsages(checkedUsages, ["encrypt", "decrypt"], "AES-GCM");
                return makeCryptoKey({
                    type: "secret",
                    extractable: extractableFlag,
                    algorithm: freezeAlgorithm({
                        name: "AES-GCM",
                        length: raw.byteLength * 8,
                    }),
                    usages: allowed,
                    raw,
                    handle: null,
                });
            }
            throw webError("NotSupportedError", "Unsupported secret key algorithm");
        }
        if (handle === null || handle === undefined) {
            throw typeError("The key handle is missing");
        }
        const details = handle.details();
        const kind = details && details.kind;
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
                throw webError(
                    "InvalidAccessError",
                    "The algorithm namedCurve does not match the key",
                );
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
            "This build cannot convert " + String(kind) + " keys to CryptoKey",
        );
    },
});
Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    enumerable: false,
    writable: false,
    value: crypto,
});
})();
