import bridge from "njs:native/webcrypto";
import codec from "../codec.js";
import { copyBytes, webError } from "./algorithms.js";

// CFRG concrete hybrid KEMs: component parameters and combiner labels.
const suites = new Map([
    [
        "MLKEM768-P256",
        {
            pq: "ml-kem-768",
            pk: 1184,
            ct: 1088,
            group: "p256",
            point: 65,
            width: 32,
            expanded: 128,
            order: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
        },
    ],
    [
        "MLKEM768-X25519",
        {
            pq: "ml-kem-768",
            pk: 1184,
            ct: 1088,
            group: "x25519",
            point: 32,
            width: 32,
            expanded: 32,
            order: null,
        },
    ],
    [
        "MLKEM1024-P384",
        {
            pq: "ml-kem-1024",
            pk: 1568,
            ct: 1568,
            group: "p384",
            point: 97,
            width: 48,
            expanded: 48,
            order: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
        },
    ],
]);
export function hybrid(name) {
    return !!bridge.hashCreate && suites.has(name);
}
function range(bytes, start, length) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset + start, length);
}
function concat(left, right) {
    const result = new Uint8Array(left.length + right.length);
    result.set(left);
    result.set(right, left.length);
    return result;
}
function invalid() {
    throw webError("DataError", "Invalid keyData");
}
function groupPoint(config, data, offset) {
    if (data.length !== offset + config.point || (config.order && data[offset] !== 4)) invalid();
    return bridge.publicFromRaw(config.group, range(data, offset, config.point));
}
function expand(name, seed) {
    if (seed.length !== 32) invalid();
    const config = suites.get(name);
    const xof = bridge.hashCreate("shake256", 64 + config.expanded);
    xof.update(seed);
    const bytes = xof.digest();
    const pq = bridge.privateFromRaw(config.pq, range(bytes, 0, 64), undefined);
    for (let i = 64; i + config.width <= bytes.length; i += config.width) {
        const scalar = range(bytes, i, config.width);
        if (config.order) {
            let n = 0n;
            for (const byte of scalar) n = n * 256n + BigInt(byte);
            if (n === 0n || n >= config.order) continue;
        }
        const group = bridge.privateFromRaw(config.group, scalar, undefined);
        return { pq, group };
    }
    invalid();
}
function publicPart(pair) {
    return { pq: bridge.publicFromPrivate(pair.pq), group: bridge.publicFromPrivate(pair.group) };
}
function serialize(pair) {
    return concat(pair.pq.exportRaw(), pair.group.exportRaw());
}
function state(name, type, raw, handle) {
    return { type, algorithm: Object.freeze({ name }), raw, handle };
}
export function hybridPublic(privateState) {
    const handle = publicPart(privateState.handle);
    return state(privateState.algorithm.name, "public", serialize(handle), handle);
}
export function hybridPair(name) {
    const raw = bridge.randomBytes(32);
    const secret = state(name, "private", raw, expand(name, raw));
    return { secret, public: hybridPublic(secret) };
}
export function importHybrid(name, format, data) {
    const config = suites.get(name);
    if (!["raw-public", "raw-seed", "jwk"].includes(format))
        throw webError(
            "NotSupportedError",
            "Unable to import " + name + " using " + format + " format"
        );
    const jwk = format === "jwk";
    if (
        jwk &&
        (data.kty !== "AKP" ||
            data.alg !== name ||
            typeof data.pub !== "string" ||
            (data.use !== undefined && data.use !== "enc"))
    )
        invalid();
    const bytes = jwk ? null : copyBytes(data, "keyData");
    try {
        const pub = jwk ? codec.base64ToBytes(data.pub, true) : bytes;
        if (format === "raw-seed" || (jwk && data.priv !== undefined)) {
            const seed = jwk ? codec.base64ToBytes(data.priv, true) : bytes;
            const pair = expand(name, seed);
            if (jwk) {
                const expected = serialize(publicPart(pair));
                if (expected.length !== pub.length || !bridge.timingSafeEqual(expected, pub))
                    invalid();
            }
            return state(name, "private", seed, pair);
        }
        const group = groupPoint(config, pub, config.pk);
        const pq = bridge.publicFromRaw(config.pq, range(pub, 0, config.pk));
        return state(name, "public", pub, { pq, group });
    } catch (error) {
        invalid();
    }
}
export function exportHybrid(key, format) {
    const {
        algorithm: { name },
        type,
        raw,
    } = key;
    if (format === (type === "private" ? "raw-seed" : "raw-public"))
        return new Uint8Array(raw).buffer;
    if (format !== "jwk") throw webError("NotSupportedError", "Unsupported hybrid key format");
    const pub = type === "public" ? raw : hybridPublic(key).raw;
    const result = {
        kty: "AKP",
        alg: name,
        pub: codec.bytesToBase64(pub, true),
        key_ops: [...key.usages],
        ext: key.extractable,
    };
    if (type === "private") result.priv = codec.bytesToBase64(raw, true);
    return result;
}
function combine(name, pq, shared, ephemeral, recipient) {
    const hash = bridge.hashCreate("sha3-256", undefined);
    hash.update(pq);
    hash.update(shared);
    hash.update(ephemeral);
    hash.update(recipient);
    hash.update(
        name === "MLKEM768-X25519"
            ? new Uint8Array([92, 46, 47, 47, 94, 92])
            : codec.encodeString(name, "ascii")
    );
    return hash.digest().buffer;
}
export function hybridKem(state, input) {
    const name = state.algorithm.name,
        config = suites.get(name),
        { group, pq } = state.handle;
    if (input) {
        const ephemeral = groupPoint(config, input, config.ct);
        const pqSecret = pq.decapsulate(range(input, 0, config.ct));
        return combine(
            name,
            pqSecret,
            group.derive(ephemeral),
            ephemeral.exportRaw(),
            bridge.publicFromPrivate(group).exportRaw()
        );
    }
    const { sharedKey, ciphertext } = pq.encapsulate();
    const sender = bridge.generatePrivateKey(config.group);
    const point = bridge.publicFromPrivate(sender).exportRaw();
    return {
        sharedKey: combine(name, sharedKey, sender.derive(group), point, group.exportRaw()),
        ciphertext: concat(ciphertext, point).buffer,
    };
}
