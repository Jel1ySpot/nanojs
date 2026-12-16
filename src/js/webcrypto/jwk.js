import { isPq, pqLabel } from "./pqc.js";
import bridge from "njs:native/webcrypto";
import codec from "../codec.js";
export function coordinate(data, size) {
    let offset = 0;
    while (offset < data.length && data[offset] === 0) offset++;
    const length = data.length - offset;
    if (!size || length > size)
        throw Object.assign(new TypeError("Invalid JWK EC key"), {
            code: "ERR_CRYPTO_INVALID_JWK",
        });
    if (data.length === size) return data;
    const out = new Uint8Array(size);
    out.set(data.subarray(offset), size - length);
    return out;
}
export function exportJwk(handle) {
    const parts = handle.jwk();
    for (const [key, value] of Object.entries(parts))
        if (value instanceof Uint8Array) parts[key] = codec.bytesToBase64(value, true);
    if (parts.oth)
        for (const item of parts.oth)
            for (const field of ["r", "d", "t"])
                item[field] = codec.bytesToBase64(item[field], true);
    return parts;
}
export function importJwk(jwk, secret) {
    const part = (name) => {
        const text = jwk[name];
        if (typeof text !== "string")
            throw Object.assign(new TypeError("Invalid JWK " + name), {
                code: "ERR_CRYPTO_INVALID_JWK",
            });
        return codec.base64ToBytes(text, true);
    };
    if (jwk.kty === "RSA") {
        const parts = { n: part("n"), e: part("e") };
        if (secret) for (const k of ["d", "p", "q", "dp", "dq", "qi"]) parts[k] = part(k);
        if (secret && jwk.oth !== undefined) {
            if (!Array.isArray(jwk.oth) || !jwk.oth.length)
                throw Object.assign(new TypeError("Invalid JWK RSA key"), {
                    code: "ERR_CRYPTO_INVALID_JWK",
                });
            parts.oth = jwk.oth.map((item) => {
                const row = {};
                for (const field of ["r", "d", "t"]) {
                    if (typeof item?.[field] !== "string")
                        throw Object.assign(new TypeError("Invalid JWK RSA key"), {
                            code: "ERR_CRYPTO_INVALID_JWK",
                        });
                    row[field] = codec.base64ToBytes(item[field], true);
                }
                return row;
            });
        }
        return bridge.rsaFromJwk(parts, secret);
    }
    if (jwk.kty === "AKP" || jwk.kty === "OKP") {
        const akp = jwk.kty === "AKP",
            label = akp ? jwk.alg : jwk.crv,
            kind = String(label).toLowerCase();
        const invalid = () =>
            Object.assign(new TypeError("Invalid JWK " + jwk.kty + " key"), {
                code: "ERR_CRYPTO_INVALID_JWK",
            });
        if (akp && (!isPq(kind) || pqLabel(kind) !== label))
            throw Object.assign(new TypeError('Unsupported JWK AKP "alg"'), {
                code: "ERR_CRYPTO_INVALID_JWK",
            });
        if (!akp && !["Ed25519", "Ed448", "X25519", "X448"].includes(label)) throw invalid();
        const pub = jwk[akp ? "pub" : "x"],
            priv = secret ? jwk[akp ? "priv" : "d"] : undefined;
        if (akp && secret && priv === undefined)
            throw Object.assign(new TypeError("JWK does not contain private key material"), {
                code: "ERR_CRYPTO_INVALID_JWK",
            });
        if (typeof pub !== "string" || (secret && typeof priv !== "string")) throw invalid();
        try {
            const raw = codec.base64ToBytes(pub, true);
            return secret
                ? bridge.privateFromRaw(kind, codec.base64ToBytes(priv, true), raw)
                : bridge.publicFromRaw(kind, raw);
        } catch (error) {
            if (error.code || error instanceof SyntaxError) throw invalid();
            throw error;
        }
    }

    if (jwk.kty === "EC") {
        const size = { "P-256": 32, "P-384": 48, "P-521": 66, secp256k1: 32 }[jwk.crv];
        if (!size && typeof jwk.crv === "string")
            throw Object.assign(new TypeError("Invalid EC curve name"), {
                code: "ERR_CRYPTO_INVALID_CURVE",
            });
        const x = coordinate(part("x"), size),
            y = coordinate(part("y"), size);
        const point = new Uint8Array(1 + size * 2);
        point[0] = 4;
        point.set(x, 1);
        point.set(y, 1 + size);
        if (!secret) return bridge.publicFromRaw(jwk.crv, point);
        const scalar = part("d");
        if (scalar.length !== size)
            throw Object.assign(new TypeError("Invalid JWK EC key"), {
                code: "ERR_CRYPTO_INVALID_JWK",
            });
        try {
            return bridge.privateFromRaw(jwk.crv, scalar, point);
        } catch (error) {
            if (!error.code) throw error;
            throw Object.assign(new TypeError("Invalid JWK EC key"), {
                code: "ERR_CRYPTO_INVALID_JWK",
            });
        }
    }
    throw Object.assign(new TypeError("Invalid JWK key type"), { code: "ERR_CRYPTO_INVALID_JWK" });
}
