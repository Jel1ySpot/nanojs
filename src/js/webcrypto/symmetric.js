import bridge from "njs:native/webcrypto";
import { copyBytes, normalizedName, webError, uint, required } from "./algorithms.js";
export function isCipher(name) {
    return (
        name === "AES-GCM" ||
        (!!bridge.cipherCreate &&
            ["AES-CBC", "AES-CTR", "AES-OCB", "AES-KW", "CHACHA20-POLY1305"].includes(name))
    );
}
export function cipherLength(name, algorithm) {
    if (name === "CHACHA20-POLY1305") return 256;
    const length = uint(required(algorithm, "length"), "length");
    if (![128, 192, 256].includes(length)) invalid("Invalid AES key length");
    if (!bridge.cipherCreate && length === 192)
        throw webError("NotSupportedError", "Unsupported key length");
    return length;
}
export function cipherLabel(name) {
    return name === "CHACHA20-POLY1305" ? "ChaCha20-Poly1305" : name;
}
function invalid(message) {
    throw webError("OperationError", message);
}
export function cipherParams(algorithm, name = normalizedName(algorithm)) {
    if (!isCipher(name)) throw webError("NotSupportedError", "Unrecognized algorithm name");
    if (name === "AES-KW") return { name, iv: new Uint8Array(8).fill(0xa6) };
    if (name === "AES-CTR") {
        const iv = copyBytes(required(algorithm, "counter"), "counter"),
            bits = uint(required(algorithm, "length"), "length");
        if (iv.length !== 16 || bits < 1 || bits > 128) invalid("Invalid AES-CTR parameters");
        return { name, iv, bits };
    }
    const iv = copyBytes(required(algorithm, "iv"), "iv");
    if (name === "AES-CBC") {
        if (iv.length !== 16) invalid("algorithm.iv must contain exactly 16 bytes");
        return { name, iv };
    }
    const tag = algorithm.tagLength,
        tagBits = tag === undefined ? 128 : uint(tag, "tagLength"),
        aad = algorithm.additionalData;
    if (
        name === "CHACHA20-POLY1305"
            ? iv.length !== 12
            : iv.length === 0 || iv.length > (name === "AES-OCB" ? 15 : 128)
    )
        invalid("Invalid initialization vector");
    if (
        !(
            name === "CHACHA20-POLY1305"
                ? [128]
                : name === "AES-OCB"
                  ? [64, 96, 128]
                  : [32, 64, 96, 104, 112, 120, 128]
        ).includes(tagBits)
    )
        invalid(tagBits + " is not a valid " + cipherLabel(name) + " tag length");
    return {
        name,
        iv,
        tagLength: tagBits / 8,
        aad: aad === undefined ? new Uint8Array() : copyBytes(aad, "additionalData"),
    };
}
function join(...parts) {
    let size = 0;
    for (const part of parts) size += part.length;
    const result = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result.buffer;
}
function counterMode(input, counter, bits, create) {
    const modulus = 1n << BigInt(bits);
    const blocks = BigInt(Math.ceil(input.length / 16));
    if (blocks > modulus) invalid("The operation failed for an operation-specific reason");
    let start = 0n;
    for (const byte of counter) start = (start << 8n) | BigInt(byte);
    const remaining = modulus - (start % modulus);
    const first = create(counter);
    if (blocks <= remaining) return join(first.update(input), first.finish());
    const offset = Number(remaining) * 16;
    let base = start - (start % modulus);
    const reset = new Uint8Array(16);
    for (let i = 15; i >= 0; i--) {
        reset[i] = Number(base & 255n);
        base >>= 8n;
    }
    const next = create(reset);
    return join(
        first.update(input.subarray(0, offset)),
        first.finish(),
        next.update(input.subarray(offset)),
        next.finish()
    );
}
export function crypt(operation, algorithm, state, data) {
    const name = normalizedName(algorithm);
    const encrypt = operation === "encrypt" || operation === "wrapKey";
    if (
        name === "AES-CTR" &&
        typeof algorithm.length === "number" &&
        !Number.isFinite(algorithm.length)
    )
        throw new TypeError("Invalid length");
    if (name !== state.algorithm.name.toUpperCase())
        throw webError("InvalidAccessError", "Key algorithm mismatch");
    if (!state.usages.includes(operation))
        throw webError("InvalidAccessError", "Unable to use this key to " + operation);
    const { iv, bits, aad, tagLength } = cipherParams(algorithm, name);
    const input = copyBytes(data, "data");
    if (name === "AES-KW" && (input.length % 8 || input.length < (encrypt ? 16 : 24)))
        invalid("Invalid wrapped key length");
    if (!encrypt && input.length < tagLength)
        invalid("The input is shorter than the authentication tag");
    const mode = name.slice(4).toLowerCase();
    const cipher =
        name === "CHACHA20-POLY1305"
            ? "chacha20-poly1305"
            : "aes-" + state.algorithm.length + "-" + (mode === "kw" ? "wrap" : mode);
    const body = encrypt || !tagLength ? input : input.subarray(0, input.length - tagLength);
    const tag = !encrypt && tagLength ? input.subarray(body.length) : undefined;
    if (!bridge.cipherCreate && (iv.length !== 12 || tagLength !== 16))
        throw webError("NotSupportedError", "Unsupported AES-GCM parameters");
    try {
        if (!bridge.cipherCreate) {
            if (!encrypt) return bridge.aesGcmOpen(cipher, state.raw, iv, aad, body, tag).buffer;
            const result = bridge.aesGcmSeal(cipher, state.raw, iv, aad, body);
            return join(result.ciphertext, result.tag);
        }
        const create = (nonce) =>
            bridge.cipherCreate(
                cipher,
                encrypt,
                state.raw,
                nonce,
                mode === "ocb" ? tagLength : undefined,
                undefined
            );
        if (bits) return counterMode(body, iv, bits, create);
        const handle = create(iv);
        if (tag) handle.set_tag(tag);
        if (aad?.length) handle.aad(aad, undefined);
        const output = handle.update(body),
            last = handle.finish();
        return encrypt && tagLength
            ? join(output, last, handle.tag(tagLength))
            : join(output, last);
    } catch (error) {
        if (error.code === undefined) throw error;
        invalid("The operation failed for an operation-specific reason");
    }
}
