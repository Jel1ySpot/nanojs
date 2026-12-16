// node:crypto API surface: secret keys, MACs, scrypt/Argon2, primes,
// Diffie-Hellman/ECDH, RSA encryption, KeyObject conversion, and X.509.
// Runs with nanojs only. Certificate and key paths are passed as argv[2]/[3].
import crypto, * as namespace from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const certificatePath = process.argv[2];
const keyPath = process.argv[3];
const require = createRequire(import.meta.url);

function assert(condition, message) {
    if (!condition) throw new Error("node-crypto-surface: " + message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(
            "node-crypto-surface: " + message + ": expected " + String(expected) +
                ", received " + String(actual),
        );
    }
}

function assertBytes(actual, expectedHex, message) {
    const hex = Buffer.from(actual).toString("hex");
    if (hex !== expectedHex) {
        throw new Error(
            "node-crypto-surface: " + message + ": expected " + expectedHex +
                ", received " + hex,
        );
    }
}

function assertThrows(fn, code, label) {
    try {
        fn();
    } catch (error) {
        if (code !== null && error.code !== code) {
            throw new Error(
                "node-crypto-surface: " + label + ": expected code " + code +
                    ", received " + String(error.code),
            );
        }
        return error;
    }
    throw new Error("node-crypto-surface: " + label + ": expected an exception");
}

// ---------------------------------------------------------------------------
// Module shape
// ---------------------------------------------------------------------------

const EXPORTS = [
    "Certificate", "Cipheriv", "Decipheriv", "DiffieHellman", "DiffieHellmanGroup",
    "ECDH", "Hash", "Hmac", "Sign", "Verify", "X509Certificate", "argon2",
    "argon2Sync", "checkPrime", "checkPrimeSync", "createDiffieHellman",
    "createDiffieHellmanGroup", "createECDH", "createMac", "createSecretKey",
    "decapsulate", "diffieHellman", "encapsulate", "generateKey", "generateKeySync",
    "generatePrime", "generatePrimeSync", "getCipherInfo", "getDiffieHellman",
    "getFips", "getMacs", "getRandomValues", "hash", "parsePKCS12", "privateDecrypt",
    "privateEncrypt", "publicDecrypt", "publicEncrypt", "randomUUIDv7", "scrypt",
    "scryptSync", "secureHeapUsed", "setEngine", "setFips", "subtle",
];
for (const name of EXPORTS) {
    assert(name in crypto, "missing export " + name);
    assertEqual(namespace[name], crypto[name], "ESM export identity " + name);
}
assertEqual(crypto.subtle, globalThis.crypto.subtle, "subtle identity");
assertEqual(crypto.rng, crypto.randomBytes, "rng alias");
assertEqual(crypto.prng, crypto.randomBytes, "prng alias");
assertEqual(crypto.pseudoRandomBytes, crypto.randomBytes, "pseudoRandomBytes alias");
assertEqual(crypto.fips, 0, "fips value");
assertEqual(crypto.getFips(), 0, "getFips value");
crypto.setFips(1);
assertEqual(crypto.getFips(), 1, "OpenSSL property query enabled");
crypto.setFips(0);
assertThrows(() => crypto.setEngine("nope"), "ERR_CRYPTO_ENGINE_UNKNOWN", "setEngine");
assertEqual(crypto.secureHeapUsed().total, 0, "secureHeapUsed");
if (process.versions.nanojs) assertEqual(crypto.secureHeapUsed().utilization, 0, "disabled heap");
assertEqual(crypto.getMacs().indexOf("hmac") !== -1, true, "getMacs");
assertEqual(require("node:crypto"), crypto, "CJS identity");

assertEqual(crypto.getCipherInfo("aes-256-gcm").keyLength, 32, "getCipherInfo keyLength");
assertEqual(crypto.getCipherInfo("unknown-cipher"), undefined, "getCipherInfo unknown");
assertEqual(typeof crypto.Hash, "function", "Hash class");
assertEqual(crypto.hash("sha256", "abc", "hex"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "one-shot hash");

const uuid = crypto.randomUUIDv7();
assert(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid),
    "randomUUIDv7 version/variant");

// ---------------------------------------------------------------------------
// Secret keys and MACs
// ---------------------------------------------------------------------------

const secret = crypto.createSecretKey(Buffer.from("hello"));
assertEqual(secret.type, "secret", "secret type");
assertEqual(secret.symmetricKeySize, 5, "secret size");
assertEqual(secret.asymmetricKeyType, undefined, "secret asymmetric type");
assertEqual(secret.export().toString(), "hello", "secret export");
assertEqual(secret.export({ format: "jwk" }).k, "aGVsbG8", "secret JWK");
assertEqual(secret.equals(crypto.createSecretKey(Buffer.from("hello"))), true, "secret equals");
assertEqual(secret.equals(crypto.createSecretKey(Buffer.from("hellp"))), false, "secret differs");
assertBytes(
    crypto.createHmac("sha256", secret).update("a").digest(),
    "2305899dd7ff6219a9106e9509c13fa18bb17407c1dbd61bf25bbf8f834499bc",
    "HMAC with KeyObject",
);
const mac = crypto.createMac("hmac", Buffer.from("key"), { digest: "sha256" });
assertEqual(mac.update("x").final("hex"),
    require("node:crypto").createHmac("sha256", "key").update("x").digest("hex"),
    "createMac hmac");

const generated = crypto.generateKeySync("hmac", { length: 128 });
assertEqual(generated.symmetricKeySize, 16, "generateKeySync hmac");
const generatedAes = crypto.generateKeySync("aes", { length: 256 });
assertEqual(generatedAes.symmetricKeySize, 32, "generateKeySync aes");
await new Promise((resolve, reject) => {
    crypto.generateKey("hmac", { length: 64 }, (error, key) => {
        if (error) reject(error);
        else {
            assertEqual(key.symmetricKeySize, 8, "generateKey async");
            resolve();
        }
    });
});

// ---------------------------------------------------------------------------
// scrypt, Argon2, and primes
// ---------------------------------------------------------------------------

assertBytes(
    crypto.scryptSync("password", "salt", 32),
    "745731af4484f323968969eda289aeee005b5903ac561e64a5aca121797bf773",
    "scryptSync vector",
);
await new Promise((resolve, reject) => {
    crypto.scrypt("password", "salt", 32, (error, value) => {
        if (error) reject(error);
        else {
            assertBytes(
                value,
                "745731af4484f323968969eda289aeee005b5903ac561e64a5aca121797bf773",
                "scrypt async",
            );
            resolve();
        }
    });
});
assertThrows(
    () => crypto.scryptSync("p", "s", 32, { N: 16384, r: 8, p: 1, maxmem: 1024 }),
    "ERR_CRYPTO_INVALID_SCRYPT_PARAMS",
    "scrypt maxmem",
);

const argonParameters = {
    message: "password",
    nonce: Buffer.alloc(16, 1),
    parallelism: 1,
    tagLength: 32,
    memory: 65536,
    passes: 3,
};
assertBytes(
    crypto.argon2Sync("argon2id", argonParameters),
    "29661e137750df9054176693d50d858c717c4da4aa852273131a082203946ee1",
    "argon2id vector",
);
await new Promise((resolve, reject) => {
    crypto.argon2("argon2id", argonParameters, (error, value) => {
        if (error) reject(error);
        else {
            assertBytes(
                value,
                "29661e137750df9054176693d50d858c717c4da4aa852273131a082203946ee1",
                "argon2 async",
            );
            resolve();
        }
    });
});

assertEqual(crypto.checkPrimeSync(17n), true, "checkPrimeSync bigint");
assertEqual(crypto.checkPrimeSync(Buffer.from("11", "hex")), true, "checkPrimeSync buffer");
assertEqual(crypto.checkPrimeSync(15n), false, "checkPrimeSync composite");
const prime = crypto.generatePrimeSync(64, { bigint: true });
assertEqual(crypto.checkPrimeSync(prime), true, "generatePrimeSync prime");
assertEqual(crypto.generatePrimeSync(16).constructor, ArrayBuffer, "generatePrimeSync ArrayBuffer");
await new Promise((resolve, reject) => {
    crypto.checkPrime(17n, (error, value) => {
        if (error) reject(error);
        else {
            assertEqual(value, true, "checkPrime async");
            resolve();
        }
    });
});
await new Promise((resolve, reject) => {
    crypto.generatePrime(32, { bigint: true }, (error, value) => {
        if (error) reject(error);
        else {
            assertEqual(crypto.checkPrimeSync(value), true, "generatePrime async");
            resolve();
        }
    });
});

// ---------------------------------------------------------------------------
// Diffie-Hellman and ECDH
// ---------------------------------------------------------------------------

const groupA = crypto.getDiffieHellman("modp1");
const groupB = crypto.createDiffieHellmanGroup("modp1");
assertEqual(groupA.getPrime().length, 96, "modp1 prime length");
const groupPublicA = groupA.generateKeys();
const groupPublicB = groupB.generateKeys();
assert(groupA.computeSecret(groupPublicB).equals(groupB.computeSecret(groupPublicA)),
    "MODP shared secret");
assertThrows(() => crypto.getDiffieHellman("modp3"), "ERR_CRYPTO_UNKNOWN_DH_GROUP", "unknown group");

const dhA = crypto.createDiffieHellman(512);
const dhB = crypto.createDiffieHellman(dhA.getPrime(), 2);
const dhPublicA = dhA.generateKeys();
const dhPublicB = dhB.generateKeys();
assert(dhA.computeSecret(dhPublicB).equals(dhB.computeSecret(dhPublicA)),
    "createDiffieHellman shared secret");

const ecdhA = crypto.createECDH("prime256v1");
const ecdhB = crypto.createECDH("prime256v1");
const ecdhPublicA = ecdhA.generateKeys();
const ecdhPublicB = ecdhB.generateKeys();
assert(ecdhA.computeSecret(ecdhPublicB).equals(ecdhB.computeSecret(ecdhPublicA)),
    "ECDH shared secret");
const scalar = crypto.createECDH("prime256v1");
const padded = Buffer.alloc(32);
padded[31] = 1;
scalar.setPrivateKey(padded);
assertBytes(scalar.getPrivateKey(), "01", "ECDH omits leading zero bytes");
padded[0] = 1;
scalar.setPrivateKey(padded);
assertBytes(scalar.getPrivateKey(), padded.toString("hex"), "ECDH full-width scalar");
assertEqual(ecdhA.getPublicKey(null, "compressed").length, 33, "ECDH compressed length");
assertEqual(crypto.ECDH.convertKey(ecdhPublicA, "prime256v1", null, null, "compressed").length,
    33,
    "ECDH.convertKey");
const ecdhCopy = crypto.createECDH("prime256v1");
ecdhCopy.setPrivateKey(ecdhA.getPrivateKey());
assert(ecdhCopy.getPublicKey().equals(ecdhPublicA), "ECDH setPrivateKey");

const pairA = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pairB = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
assert(
    crypto.diffieHellman({ privateKey: pairA.privateKey, publicKey: pairB.publicKey }).equals(
        crypto.diffieHellman({ privateKey: pairB.privateKey, publicKey: pairA.publicKey }),
    ),
    "crypto.diffieHellman",
);

// ---------------------------------------------------------------------------
// RSA encryption
// ---------------------------------------------------------------------------

const privateKey = crypto.createPrivateKey(readFileSync(keyPath));
const publicKey = crypto.createPublicKey(privateKey);
for (const [label, options, message] of [
    ["OAEP", {}, Buffer.from("rsa oaep")],
    [
        "OAEP-SHA256",
        { padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
        Buffer.from("rsa oaep sha256"),
    ],
    ["PKCS1", { padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from("rsa pkcs1")],
    [
        "raw",
        { padding: crypto.constants.RSA_NO_PADDING },
        Buffer.alloc(256, 0x5a),
    ],
]) {
    const ciphertext = crypto.publicEncrypt({ ...options, key: publicKey }, message);
    assert(
        crypto.privateDecrypt({ ...options, key: privateKey }, ciphertext).equals(message),
        "RSA roundtrip " + label,
    );
}
const signedBlock = crypto.privateEncrypt(privateKey, Buffer.from("private encrypt"));
assertEqual(
    crypto.publicDecrypt(publicKey, signedBlock).toString(),
    "private encrypt",
    "privateEncrypt/publicDecrypt",
);

// ---------------------------------------------------------------------------
// KeyObject conversion
// ---------------------------------------------------------------------------

const hmacCryptoKey = await crypto.webcrypto.subtle.importKey(
    "raw",
    Buffer.from("hello"),
    { name: "HMAC", hash: "SHA-256" },
    true,
    ["sign", "verify"],
);
const fromCryptoKey = crypto.KeyObject.from(hmacCryptoKey);
assertEqual(fromCryptoKey.export().toString(), "hello", "KeyObject.from secret");
const converted = fromCryptoKey.toCryptoKey({ name: "HMAC", hash: "SHA-256" }, true, [
    "sign",
    "verify",
]);
assertEqual(converted.algorithm.name, "HMAC", "toCryptoKey HMAC");
const aesCryptoKey = generatedAes.toCryptoKey({ name: "AES-GCM" }, true, [
    "encrypt",
    "decrypt",
]);
assertEqual(aesCryptoKey.algorithm.length, 256, "toCryptoKey AES");

const edPair = crypto.generateKeyPairSync("ed25519");
const edCryptoKey = await crypto.webcrypto.subtle.importKey(
    "pkcs8",
    edPair.privateKey.export({ format: "der", type: "pkcs8" }),
    { name: "Ed25519" },
    true,
    ["sign"],
);
const edKeyObject = crypto.KeyObject.from(edCryptoKey);
assertEqual(edKeyObject.asymmetricKeyType, "ed25519", "KeyObject.from Ed25519");
const edRoundtrip = edKeyObject.toCryptoKey({ name: "Ed25519" }, true, ["sign"]);
assertEqual(edRoundtrip.type, "private", "toCryptoKey Ed25519");

// ---------------------------------------------------------------------------
// X.509 certificates
// ---------------------------------------------------------------------------

const certificate = new crypto.X509Certificate(readFileSync(certificatePath));
assertEqual(certificate.subject, "CN=localhost", "certificate subject");
assertEqual(certificate.issuer, "CN=nanojs Test CA", "certificate issuer");
assertEqual(certificate.serialNumber, "2B9C39ABC3AAC5582D6EBB3D9E10ED67A810B21C",
    "certificate serial");
assertEqual(certificate.ca, false, "certificate ca");
assertEqual(certificate.checkHost("localhost"), "localhost", "checkHost");
assertEqual(certificate.checkHost("elsewhere.example"), undefined, "checkHost mismatch");
assertEqual(certificate.checkIP("127.0.0.1"), "127.0.0.1", "checkIP");
assertEqual(certificate.checkEmail("dev@example.com"), undefined, "checkEmail");
assertEqual(certificate.fingerprint,
    "91:15:12:5D:03:31:12:A1:4D:5E:19:95:42:CB:74:6A:C5:73:3F:DB",
    "certificate fingerprint");
assertEqual(certificate.validFrom, "Nov 19 04:51:08 2026 GMT", "certificate validFrom");
assertEqual(certificate.toJSON().indexOf("-----BEGIN CERTIFICATE-----"), 0, "toJSON PEM");
assertEqual(certificate.raw.length, 852, "certificate raw");
const issuer = new crypto.X509Certificate(readFileSync(certificatePath.replace("localhost", "ca")));
assertEqual(issuer.ca, true, "CA ca flag");
assertEqual(certificate.checkIssued(issuer), true, "checkIssued");
assertEqual(certificate.checkPrivateKey(privateKey), true, "checkPrivateKey");
assertEqual(issuer.checkPrivateKey(privateKey), false, "checkPrivateKey CA mismatch");
assertEqual(new crypto.Certificate().verifySpkac(Buffer.alloc(0)), false, "empty SPKAC");
assertEqual(new crypto.Certificate().exportChallenge(Buffer.alloc(0)), "", "empty SPKAC challenge");

process.stdout.write("node-crypto-surface ok\n");
