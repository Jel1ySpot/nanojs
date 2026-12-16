import bridge from "njs:native/webcrypto";
import { cryptoKeyStates } from "../web_platform.js";
import { isCipher, cipherLength, cipherParams } from "./symmetric.js";
import { hybrid } from "./hybrid.js";
import { isAsymmetric, generation } from "./asymmetric.js";
import {
    copyBytes,
    normalizeDigest,
    normalizedName,
    isKdf,
    isKmac,
    kmacLength,
    outputBytes,
    required,
    uint,
} from "./algorithms.js";
import { keyLength, parameters } from "./derive.js";
const curves = new Map([
    ["P-256", 256],
    ["P-384", 384],
    ["P-521", 528],
]);
export function supports(operation, algorithm, extra) {
    const name = normalizedName(algorithm);
    if (
        !bridge.extendedKeys &&
        (name.startsWith("RSA") ||
            ["ECDH", "ED448", "X25519", "X448"].includes(name) ||
            (name === "ECDSA" && algorithm.namedCurve === "P-521"))
    )
        return false;
    const kem = hybrid(name) || (name.startsWith("ML-KEM-") && isAsymmetric(name));
    const asymmetric = kem || isAsymmetric(name) || ["ECDH", "ECDSA", "ED25519"].includes(name);
    const secret = isCipher(name) || isKmac(name) || name === "HMAC";
    const target = extra !== null && ["object", "string"].includes(typeof extra);
    switch (operation) {
        case "digest":
            normalizeDigest(algorithm, true);
            return true;
        case "exportKey":
            return asymmetric || secret;
        case "getPublicKey":
            return asymmetric;
        case "encapsulateBits":
        case "decapsulateBits":
            return kem;
        case "encapsulateKey":
        case "decapsulateKey": {
            if (!kem || !target) return kem;
            const label = normalizedName(extra);
            if (!isKdf(label) && !isCipher(label) && !isKmac(label) && label !== "HMAC")
                return false;
            if (
                (label === "HMAC" || isKmac(label)) &&
                typeof extra === "object" &&
                extra.length !== undefined &&
                Math.ceil(extra.length / 8) !== 32
            )
                return false;
            return supports("importKey", extra);
        }
        case "deriveBits":
        case "deriveKey": {
            if (operation === "deriveBits" && extra != null && typeof extra !== "number")
                return false;
            if (operation === "deriveKey" && !target) return false;
            const bits = operation === "deriveKey" ? keyLength(extra) : extra;
            if (["ECDH", "X25519", "X448"].includes(name)) {
                const peer = cryptoKeyStates.get(algorithm.public);
                if (peer?.type !== "public" || peer.algorithm.name !== name) return false;
                const max =
                    name === "ECDH"
                        ? curves.get(peer.algorithm.namedCurve)
                        : name === "X448"
                          ? 448
                          : 256;
                return bits == null || bits <= max;
            }
            parameters(algorithm, bits);
            return true;
        }
        case "importKey":
        case "generateKey": {
            const generate = operation === "generateKey";
            if (isKdf(name)) return !generate;
            if (name === "HMAC") {
                const hash = normalizeDigest(required(algorithm, "hash"));
                if (algorithm.length === undefined)
                    return !generate || !hash.label.startsWith("SHA3-");
                return uint(algorithm.length, "length") > 0;
            }
            if (isKmac(name)) {
                kmacLength(algorithm, Number(name.slice(4)));
                return true;
            }
            if (isCipher(name)) {
                if (generate) cipherLength(name, algorithm);
                return true;
            }
            if (name === "ECDH" || name === "ECDSA") return curves.has(algorithm.namedCurve);
            if (name.startsWith("RSA") && asymmetric) {
                if (generate) generation(name, algorithm);
                else normalizeDigest(required(algorithm, "hash"));
            }
            return asymmetric;
        }
        case "sign":
        case "verify": {
            if (isKmac(name)) {
                outputBytes(algorithm, "KmacParams");
                if (
                    algorithm.customization !== undefined &&
                    copyBytes(algorithm.customization, "customization").length > 512
                )
                    return false;
                return true;
            }
            if (name === "ECDSA") {
                normalizeDigest(required(algorithm, "hash"));
                return true;
            }
            if (name === "RSA-PSS")
                return uint(required(algorithm, "saltLength"), "saltLength") <= 0x7fffffff;
            if (name === "ED448" || (name.startsWith("ML-DSA-") && asymmetric))
                return (
                    algorithm.context === undefined ||
                    copyBytes(algorithm.context, "context").length <= 255
                );
            return ["ED25519", "HMAC", "RSASSA-PKCS1-V1_5"].includes(name);
        }
        case "wrapKey":
        case "unwrapKey":
        case "encrypt":
        case "decrypt": {
            if (
                operation.endsWith("Key") &&
                target &&
                !supports(operation === "wrapKey" ? "exportKey" : "importKey", extra)
            )
                return false;
            if (name === "RSA-OAEP") {
                if (algorithm.label !== undefined) copyBytes(algorithm.label, "label");
                return true;
            }
            if (name === "AES-KW") return operation.endsWith("Key") && isCipher(name);
            cipherParams(algorithm, name);
            return true;
        }
        default:
            return false;
    }
}
