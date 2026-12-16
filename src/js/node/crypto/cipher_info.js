import native from "njs:native/crypto";
import { invalidArgType } from "../errors.js";
import { validateInt32, validateObject } from "../validators.js";

const modes = new Map();
const cache = new Map();
function register(mode, ...names) {
    for (const name of names) modes.set(name, mode);
}
for (const bits of [128, 192, 256]) {
    for (const mode of [
        "cbc",
        "ccm",
        "cfb",
        "cfb1",
        "cfb8",
        "ctr",
        "ecb",
        "gcm",
        "ocb",
        "ofb",
        "siv",
        "gcm-siv",
        "wrap",
        "wrap-pad",
        "wrap-inv",
        "wrap-pad-inv",
        "xts",
        "cbc-cts",
    ]) {
        const kind = mode.includes("wrap")
            ? "wrap"
            : mode.startsWith("cfb")
              ? "cfb"
              : mode === "cbc-cts"
                ? "cbc"
                : mode;
        register(kind, "aes-" + bits + "-" + mode);
        if (kind === "wrap") register(kind, "aes" + bits + "-" + mode);
        if (["gcm", "ccm", "wrap", "wrap-pad"].includes(mode))
            register(kind, "id-aes" + bits + "-" + mode);
    }
    register("cbc", "aes" + bits);
    for (const mode of ["cbc", "ecb", "cfb", "ofb", "ctr"])
        register(mode, "camellia-" + bits + "-" + mode);
}
for (const mode of ["cbc", "ecb", "cfb", "ofb", "ctr", "xts", "gcm", "ccm"])
    register(mode, "sm4-" + mode);
for (const mode of ["cbc", "ecb", "cfb", "ofb"])
    register(
        mode,
        "des-ede3-" + mode,
        "des-ede-" + mode,
        "aria-128-" + mode,
        "aria-192-" + mode,
        "aria-256-" + mode
    );
register("stream", "chacha20", "chacha20-poly1305");
register("cbc", "des3");
register("ecb", "des-ede", "des-ede3");
function lookup(name) {
    if (cache.has(name)) return cache.get(name);
    if (typeof name === "number") {
        for (const key of modes.keys()) {
            if (lookup(key)?.nid === name) return cache.get(name);
        }
        return;
    }
    if (!modes.has(name)) return;
    const info = native.cipherInfo(name);
    if (!info) {
        cache.set(name, undefined);
        return;
    }
    info.mode = modes.get(name);
    if (info.mode === "stream") delete info.blockSize;
    cache.set(name, info);
    if (info.nid !== undefined) cache.set(info.nid, info);
    return info;
}
export function validIv(info, length) {
    switch (info.mode) {
        case "gcm":
            return length >= 1 && length <= 128;
        case "ccm":
            return length >= 7 && length <= 13;
        case "ocb":
            return length >= 1 && length <= 15;
        default:
            return length === (info.ivLength ?? 0);
    }
}
export function getCipherInfo(name, options = {}) {
    if (typeof name === "number") validateInt32(name, "nameOrNid");
    else if (typeof name === "string") name = name.toLowerCase();
    else throw invalidArgType("nameOrNid", ["string", "number"], name);
    validateObject(options, "options");
    const { keyLength, ivLength } = options;
    if (keyLength !== undefined) validateInt32(keyLength, "options.keyLength");
    if (ivLength !== undefined) validateInt32(ivLength, "options.ivLength");
    const info = lookup(name);
    if (
        !info ||
        (keyLength !== undefined && keyLength !== info.keyLength) ||
        (ivLength !== undefined && !validIv(info, ivLength))
    )
        return;
    const result = { ...info };
    if (ivLength !== undefined && ivLength) result.ivLength = ivLength;
    return result;
}
export function getCiphers() {
    return [...modes.keys()].filter(lookup).sort();
}
