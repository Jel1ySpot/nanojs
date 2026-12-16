import { isCipher, cipherLength } from "./symmetric.js";
import bridge from "njs:native/webcrypto";
import { cryptoKeyStates } from "../web_platform.js";
import {
    copyBytes,
    webError,
    typeError,
    normalizeDigest,
    normalizedName,
    required,
    isKdf,
    isKmac,
    kmacLength,
    uint,
} from "./algorithms.js";
function invalid(message) {
    throw webError("OperationError", message);
}
export function keyLength(algorithm) {
    const name = normalizedName(algorithm);
    if (isKdf(name)) return null;
    if (isKmac(name)) return kmacLength(algorithm, Number(name.slice(4)));
    if (name === "HMAC") {
        const hash = normalizeDigest(required(algorithm, "hash"));
        if (algorithm.length === undefined) {
            if (hash.label.startsWith("SHA3-"))
                throw webError("NotSupportedError", "Explicit algorithm length member is required");
            return hash.blockBits;
        }
        const bits = uint(algorithm.length, "length");
        if (!bits) throw typeError("Invalid key length");
        return bits;
    }
    if (isCipher(name)) return cipherLength(name, algorithm);
    throw webError("NotSupportedError", "Unrecognized algorithm name");
}
function field(algorithm, name) {
    return copyBytes(required(algorithm, name), name);
}
export function parameters(algorithm, bits) {
    const name = normalizedName(algorithm);
    if (!isKdf(name)) throw webError("NotSupportedError", "Unrecognized algorithm name");
    const length = bits == null ? null : uint(bits, "length");
    if (length === null) invalid("length cannot be null");
    if (length % 8) invalid("length must be a multiple of 8");
    const size = length / 8;
    if (name.startsWith("ARGON")) {
        const lanes = uint(required(algorithm, "parallelism"), "parallelism"),
            memory = uint(required(algorithm, "memory"), "memory"),
            passes = uint(required(algorithm, "passes"), "passes"),
            nonce = field(algorithm, "nonce");
        const version = uint(algorithm.version === undefined ? 0x13 : algorithm.version, "version");
        if (version !== 0x13) invalid(version + " is not a valid Argon2 version");
        if (!passes) invalid("passes must be > 0");
        if (lanes < 1 || lanes > 0xffffff) invalid("Invalid parallelism");
        if (memory < 8 * lanes) invalid("Invalid memory");
        if (nonce.length < 8) invalid("Invalid nonce");
        if (size < 4) invalid("Invalid tag length");
        const secret = copyBytes(algorithm.secretValue ?? new Uint8Array(), "secretValue"),
            ad = copyBytes(algorithm.associatedData ?? new Uint8Array(), "associatedData");
        return (raw) =>
            (bridge.argon2Async ?? bridge.argon2)(
                name.toLowerCase(),
                raw,
                nonce,
                lanes,
                size,
                memory,
                passes,
                secret,
                ad
            );
    }
    const digest = normalizeDigest(required(algorithm, "hash")).key,
        salt = field(algorithm, "salt");
    if (name === "HKDF") {
        const info = field(algorithm, "info");
        if (info.length > 1024) invalid("algorithm.info must be at most 1024 bytes");
        if (size > 255 * bridge.digestSize(digest))
            invalid("length exceeds the maximum derived bit length");
        return (raw) => (bridge.hkdfAsync ?? bridge.hkdf)(digest, raw, salt, info, size);
    }
    const count = uint(required(algorithm, "iterations"), "iterations");
    if (!count || (size && count > 0x7fffffff)) invalid("Invalid iterations");
    return (raw) =>
        size === 0
            ? new Uint8Array()
            : (bridge.pbkdf2Async ?? bridge.pbkdf2)(raw, salt, count, size, digest);
}
export async function derive(algorithm, state, usage, length) {
    const name = normalizedName(algorithm);
    if (name !== state.algorithm.name.toUpperCase())
        throw webError("InvalidAccessError", "Key algorithm mismatch");
    if (!state.usages.includes(usage))
        throw webError("InvalidAccessError", "baseKey does not have " + usage + " usage");
    const bits = usage === "deriveKey" ? keyLength(length) : length;
    if (name === "ECDH" || name === "X25519" || name === "X448") {
        const pub = cryptoKeyStates.get(required(algorithm, "public"));
        if (!pub) throw typeError("Expected a public CryptoKey");
        if (pub.type !== "public" || pub.algorithm.name !== name)
            throw webError("InvalidAccessError", "key algorithm mismatch");
        if (pub.algorithm.namedCurve !== state.algorithm.namedCurve)
            throw webError("InvalidAccessError", "Named curve mismatch");
        let data;
        try {
            data = state.handle.derive(pub.handle);
        } catch (error) {
            invalid("The operation failed for an operation-specific reason");
        }
        const requested = bits == null ? data.length * 8 : uint(bits, "length");
        if (requested > data.length * 8) invalid("derived bit length is too small");
        const out = new Uint8Array(Math.ceil(requested / 8));
        out.set(data.subarray(0, out.length));
        if (requested % 8) out[out.length - 1] &= 255 << (8 - (requested % 8));
        return out.buffer;
    }
    const perform = parameters(algorithm, bits);
    try {
        return (await perform(state.raw)).buffer;
    } catch (err) {
        throw webError("OperationError", err.message);
    }
}
