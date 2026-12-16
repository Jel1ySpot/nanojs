import bridge from "njs:native/webcrypto";
import {
    normalizedName,
    normalizeDigest,
    webError,
    copyBytes,
    typeError,
    required,
    uint,
} from "./algorithms.js";
import { importJwk, exportJwk } from "./jwk.js";
const names = new Map(
    [
        "RSA-PSS",
        "RSA-OAEP",
        "RSASSA-PKCS1-v1_5",
        "Ed448",
        "X25519",
        "X448",
        "ML-KEM-512",
        "ML-KEM-768",
        "ML-KEM-1024",
        "ML-DSA-44",
        "ML-DSA-65",
        "ML-DSA-87",
    ].map((label) => [label.toUpperCase(), label])
);
export function isAsymmetric(name) {
    return bridge.extendedKeys && names.has(name);
}
function rsa(name) {
    return name.startsWith("RSA");
}
export function usageFor(name, type) {
    if (name.startsWith("ML-KEM-") || name.startsWith("MLKEM"))
        return type === "public"
            ? ["encapsulateKey", "encapsulateBits"]
            : ["decapsulateKey", "decapsulateBits"];
    if (name === "RSA-OAEP")
        return type === "public" ? ["encrypt", "wrapKey"] : ["decrypt", "unwrapKey"];
    if (name.startsWith("X")) return type === "public" ? [] : ["deriveKey", "deriveBits"];
    return type === "public" ? ["verify"] : ["sign"];
}
function metadata(name, handle, hash) {
    const details = handle.details();
    if (details.kind !== (rsa(name) ? "rsa" : name.toLowerCase()))
        throw webError("DataError", "Invalid key type");
    const result = { name: names.get(name) };
    if (rsa(name)) {
        result.modulusLength = details.modulusLength;
        result.hash = { name: hash.label };
        let exponent = BigInt(details.publicExponent);
        const bytes = [];
        while (exponent) {
            bytes.unshift(Number(exponent & 255n));
            exponent >>= 8n;
        }
        result.publicExponent = new Uint8Array(bytes);
    }
    return result;
}
function jwkAlg(name, hash) {
    if (name.startsWith("ML-")) return name;
    if (name === "ED448") return "Ed448";
    if (!hash || !hash.startsWith("SHA-")) return;
    const bits = hash.slice(4);
    return name === "RSA-OAEP"
        ? name + (bits === "1" ? "" : "-" + bits)
        : (name === "RSA-PSS" ? "PS" : "RS") + bits;
}
export function exportAsymmetric(state) {
    let jwk;
    try {
        jwk = exportJwk(state.handle);
    } catch (error) {
        if (error.code === "ERR_CRYPTO_OPERATION_FAILED")
            throw webError("OperationError", error.message);
        throw error;
    }
    const alg = jwkAlg(state.algorithm.name.toUpperCase(), state.algorithm.hash?.name);
    if (alg) jwk.alg = alg;
    jwk.key_ops = [...state.usages];
    jwk.ext = state.extractable;
    return jwk;
}
export function importAsymmetric(name, algorithm, format, keyData) {
    if (name.startsWith("ML-")) {
        let handle;
        const type =
            format === "raw-seed" ||
            format === "pkcs8" ||
            (format === "jwk" && keyData.priv !== undefined)
                ? "private"
                : "public";
        if (!["raw-public", "raw-seed", "spki", "pkcs8", "jwk"].includes(format))
            throw webError(
                "NotSupportedError",
                "Unable to import " + name + " using " + format + " format"
            );
        if (format === "jwk") {
            if (!keyData.alg || !keyData.pub) throw webError("DataError", "Invalid keyData");
            if (keyData.alg !== name)
                throw webError("DataError", 'JWK "alg" Parameter and algorithm name mismatch');
            if (keyData.kty !== "AKP") throw webError("DataError", 'Invalid JWK "kty" Parameter');
            if (
                keyData.use !== undefined &&
                keyData.use !== (name.startsWith("ML-KEM") ? "enc" : "sig")
            )
                throw webError("DataError", 'Invalid JWK "use" Parameter');
        }
        const data = format === "jwk" ? keyData : copyBytes(keyData, "keyData");
        try {
            if (format === "jwk") handle = importJwk(data, type === "private");
            else if (format === "spki") handle = bridge.publicFromSpki(data);
            else if (format === "pkcs8") handle = bridge.privateFromPkcs8(data);
            else if (format === "raw-seed")
                handle = bridge.privateFromRaw(name.toLowerCase(), data, undefined);
            else handle = bridge.publicFromRaw(name.toLowerCase(), data);
        } catch (error) {
            throw webError("DataError", "Invalid keyData");
        }
        if (format === "pkcs8") {
            try {
                handle.seed();
            } catch (error) {
                throw webError(
                    "NotSupportedError",
                    "Importing an " +
                        name.slice(0, 6) +
                        " PKCS#8 key without a seed is not supported"
                );
            }
        }
        return { type, handle, algorithm: metadata(name, handle) };
    }
    const hash = rsa(name) ? normalizeDigest(required(algorithm, "hash")) : null;
    const type =
        format === "pkcs8" || (format === "jwk" && keyData.d !== undefined) ? "private" : "public";
    let handle;
    if (format === "jwk") {
        if (!rsa(name)) {
            if (!keyData.crv || !keyData.x) throw webError("DataError", "Invalid keyData");
            if (keyData.crv !== names.get(name))
                throw webError("DataError", 'JWK "crv" Parameter and algorithm name mismatch');
        }
        if (
            keyData.alg !== undefined &&
            keyData.alg !== jwkAlg(name, hash?.label) &&
            !(name.startsWith("X") && keyData.alg === "ECDH-ES") &&
            !(name === "ED448" && keyData.alg === "EdDSA")
        )
            throw webError("DataError", 'JWK "alg" does not match the requested algorithm');
        if (
            keyData.use !== undefined &&
            keyData.use !== (name === "RSA-OAEP" || name.startsWith("X") ? "enc" : "sig")
        )
            throw webError("DataError", 'Invalid JWK "use" Parameter');
        try {
            handle = importJwk(keyData, type === "private");
        } catch (error) {
            throw webError("DataError", "Invalid keyData");
        }
    } else {
        const bytes = copyBytes(keyData, "keyData");
        try {
            if (format === "pkcs8") handle = bridge.privateFromPkcs8(bytes);
            else if (format === "spki") handle = bridge.publicFromSpki(bytes);
            else if (format === "raw" && !rsa(name))
                handle = bridge.publicFromRaw(name.toLowerCase(), bytes);
            else
                throw webError(
                    "NotSupportedError",
                    "Unable to import " + name + " using " + format + " format"
                );
        } catch (error) {
            if (error.name === "NotSupportedError") throw error;
            throw webError("DataError", "Invalid keyData");
        }
    }
    return { handle, type, algorithm: metadata(name, handle, hash) };
}
export function convertAsymmetric(name, algorithm, handle) {
    return metadata(name, handle, rsa(name) ? normalizeDigest(required(algorithm, "hash")) : null);
}
export function generation(name, algorithm) {
    if (!rsa(name)) return { kind: name.toLowerCase(), options: {} };
    const hash = normalizeDigest(required(algorithm, "hash"));
    const modulusLength = uint(required(algorithm, "modulusLength"), "modulusLength");
    const exp = required(algorithm, "publicExponent");
    if (!(exp instanceof Uint8Array)) throw typeError("Expected a Uint8Array");
    let publicExponent = 0;
    for (const byte of exp) {
        publicExponent = publicExponent * 256 + byte;
        if (publicExponent > 0xffffffff) break;
    }
    if (
        modulusLength < 512 ||
        publicExponent > 0xffffffff ||
        publicExponent < 3 ||
        !(publicExponent & 1)
    )
        throw webError("OperationError", "The operation failed for an operation-specific reason");
    return { kind: "rsa", options: { modulusLength, publicExponent }, hash };
}
export async function generateAsymmetric(name, algorithm) {
    const { kind, options, hash } = generation(name, algorithm);
    try {
        const handle = await (bridge.generatePrivateKeyAsync ?? bridge.generatePrivateKey)(
            kind,
            options
        );
        return { handle, algorithm: metadata(name, handle, hash) };
    } catch (error) {
        throw webError("OperationError", error.message);
    }
}
export function signature(algorithm, state, input, signature) {
    const { name, hash } = state.algorithm;
    const md = hash ? normalizeDigest(hash).key : null;
    const context =
        md || algorithm.context === undefined ? undefined : copyBytes(algorithm.context, "context");
    if (context?.length > 255)
        throw webError("OperationError", "ContextParams.context must be at most 255 bytes");
    const padding = name === "RSA-PSS" ? 6 : undefined;
    const salt = padding ? uint(required(algorithm, "saltLength"), "saltLength") : undefined;
    if (signature && salt > 0x7fffffff) return false;
    if (salt > 0x7fffffff) throw webError("OperationError", "Invalid salt length");
    try {
        return signature
            ? state.handle.verify(md, input, signature, "der", padding, salt, context)
            : state.handle.sign(md, input, "der", padding, salt, context).buffer;
    } catch (error) {
        throw webError("OperationError", error.message);
    }
}
export function oaep(operation, algorithm, state, data) {
    if (normalizedName(algorithm) !== "RSA-OAEP")
        throw webError("InvalidAccessError", "Key algorithm mismatch");
    if (!state.usages.includes(operation))
        throw webError("InvalidAccessError", "Unable to use this key to " + operation);
    const label =
            algorithm.label === undefined ? new Uint8Array() : copyBytes(algorithm.label, "label"),
        input = copyBytes(data, "data"),
        hash = normalizeDigest(state.algorithm.hash).key;
    try {
        return state.handle[
            operation === "encrypt" || operation === "wrapKey" ? "encrypt" : "decrypt"
        ](input, 4, hash, hash, label).buffer;
    } catch (error) {
        throw webError("OperationError", "The operation failed for an operation-specific reason");
    }
}
