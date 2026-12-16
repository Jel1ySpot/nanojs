import bridge from "njs:native/webcrypto";
import { bufferView, shared } from "../byte_views.js";
import webPlatform from "../web_platform.js";
export function webError(name, message) {
    return new webPlatform.DOMException(message, name);
}
export function typeError(message, code = "ERR_INVALID_ARG_TYPE") {
    return Object.assign(new TypeError(message), { code });
}
export function uint(value, name) {
    const n = Math.trunc(+value);
    if (!(n >= 0 && n <= 0xffffffff))
        throw typeError(name + " is outside the accepted range", "ERR_OUT_OF_RANGE");
    return n;
}
export function copyBytes(value, name) {
    const view = bufferView(value, true);
    if (!view || shared(view.buffer))
        throw typeError(
            'The "' + name + '" argument must be an instance of ArrayBuffer or ArrayBufferView'
        );
    return new Uint8Array(view);
}
export function required(algorithm, field) {
    const value = algorithm[field];
    if (value === undefined)
        throw typeError('The "algorithm.' + field + '" option is required', "ERR_MISSING_OPTION");
    return value;
}
export function normalizedName(algorithm) {
    const value =
        algorithm !== null && typeof algorithm === "object"
            ? required(algorithm, "name")
            : algorithm;
    return String(value).replace(/[a-z]/g, (c) => c.toUpperCase());
}
const digests = new Map([
    ["SHA-1", 512],
    ["SHA-256", 512],
    ["SHA-384", 1024],
    ["SHA-512", 1024],
]);
if (bridge.hashCreate) {
    digests.set("SHA3-256", 1088);
    digests.set("SHA3-384", 832);
    digests.set("SHA3-512", 576);
}
export function normalizeDigest(algorithm, allowXof = false) {
    const label = normalizedName(algorithm);
    if (allowXof && bridge.xof && /^(?:TURBOSHAKE|KT)(128|256)$/.test(label)) {
        const kt = label.startsWith("KT");
        const bits = uint(required(algorithm, "outputLength"), "outputLength");
        if (!bits || bits % 8)
            throw webError(
                "OperationError",
                "Invalid " + (kt ? "KangarooTwelveParams" : "TurboShakeParams") + " outputLength"
            );
        const domain =
            kt || algorithm.domainSeparation === undefined
                ? 31
                : uint(algorithm.domainSeparation, "domainSeparation");
        if (!domain || domain > 127)
            throw webError("OperationError", "Invalid TurboShakeParams domainSeparation");
        const customization =
            kt && algorithm.customization !== undefined
                ? copyBytes(algorithm.customization, "customization")
                : new Uint8Array();
        if (customization.length > 512)
            throw webError(
                "OperationError",
                "KangarooTwelveParams.customization must be at most 512 bytes"
            );
        return { label, domain, customization, output: bits / 8 };
    }
    if (bridge.hashCreate && (label === "CSHAKE128" || label === "CSHAKE256")) {
        const output = outputBytes(algorithm, "CShakeParams");
        for (const field of ["functionName", "customization"]) {
            const value = algorithm[field];
            if (value !== undefined && copyBytes(value, field).length)
                throw webError("NotSupportedError", "Unsupported CShakeParams " + field);
        }
        if (allowXof) return { label, key: label.slice(1).toLowerCase(), output };
    }
    if (!digests.has(label)) throw webError("NotSupportedError", "Unrecognized algorithm name");
    return {
        label,
        key: label.toLowerCase().replace(/^sha-/, "sha"),
        blockBits: digests.get(label),
    };
}
export function outputBytes(algorithm, kind) {
    const length = uint(required(algorithm, "outputLength"), "outputLength");
    if (length % 8) throw webError("NotSupportedError", "Invalid " + kind + " outputLength");
    return length / 8;
}
export function kmacLength(algorithm, fallback) {
    const value = typeof algorithm === "string" ? undefined : algorithm.length;
    const length = value === undefined ? fallback : uint(value, "length");
    if (length < 32 || length % 8) throw webError("NotSupportedError", "Invalid key length");
    return length;
}
export function isKmac(name) {
    return !!bridge.macCreate && (name === "KMAC128" || name === "KMAC256");
}
export function isKdf(name) {
    return (
        name === "HKDF" ||
        name === "PBKDF2" ||
        (!!bridge.argon2 && ["ARGON2D", "ARGON2I", "ARGON2ID"].includes(name))
    );
}
export function kdfName(name) {
    return name.startsWith("ARGON") ? "Argon2" + name.slice(6).toLowerCase() : name;
}
export function mac(algorithm, state, data) {
    const name = state.algorithm.name;
    const params = Object.create(null);
    if (isKmac(name)) {
        params.outputLength = outputBytes(algorithm, "KmacParams");
        if (algorithm.customization !== undefined)
            params.customization = copyBytes(algorithm.customization, "customization");
    } else params.digest = normalizeDigest(state.algorithm.hash).key;
    const handle = bridge.macCreate(name, state.raw, params);
    handle.update(data);
    return handle.digest();
}
