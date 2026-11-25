// node:crypto signing and WebCrypto fixture.
// Runs with nanojs and, unmodified, with Node's native implementation as an
// oracle. Unsupported nanojs combinations are asserted only under nanojs.
import crypto, {
    createPrivateKey,
    createPublicKey,
    createSign,
    createVerify,
    generateKeyPairSync,
    sign,
    verify,
} from "node:crypto";
import { createRequire } from "node:module";

const isNanojs = typeof globalThis.njs === "object" && globalThis.njs !== null;

function fail(message) {
    throw new Error("node-crypto-sign-web: " + message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + String(expected) + ", received " + String(actual));
    }
}

function assertBytes(actual, expectedHex, message) {
    const bytes = Buffer.from(actual);
    if (bytes.toString("hex") !== expectedHex) {
        fail(message + ": expected " + expectedHex + ", received " + bytes.toString("hex"));
    }
}

function assertThrows(fn, name, messagePart, label) {
    try {
        fn();
    } catch (error) {
        if (name !== null && error.name !== name) {
            fail(label + ": expected error name " + name + ", received " + error.name);
        }
        if (messagePart !== null && String(error.message).indexOf(messagePart) === -1) {
            fail(label + ": expected message containing " + messagePart + ", received " + error.message);
        }
        return;
    }
    fail(label + ": expected an exception");
}

async function assertRejects(fn, name, label) {
    try {
        await fn();
    } catch (error) {
        if (name !== null && error.name !== name) {
            fail(label + ": expected rejection name " + name + ", received " + error.name);
        }
        return;
    }
    fail(label + ": expected a rejection");
}

// ---------------------------------------------------------------------------
// Ed25519 RFC 8032 test vector 1
// ---------------------------------------------------------------------------

const ED_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const ED_PUBLIC = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const ED_SIGNATURE =
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
    "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";
const ED_PKCS8 = "302e020100300506032b657004220420" + ED_SEED;
const ED_SPKI = "302a300506032b6570032100" + ED_PUBLIC;

const edPrivate = createPrivateKey({
    key: Buffer.from(ED_PKCS8, "hex"),
    format: "der",
    type: "pkcs8",
});
const edPublic = createPublicKey({
    key: Buffer.from(ED_SPKI, "hex"),
    format: "der",
    type: "spki",
});

assertEqual(edPrivate.type, "private", "Ed25519 private KeyObject type");
assertEqual(edPublic.type, "public", "Ed25519 public KeyObject type");
assertEqual(edPrivate.asymmetricKeyType, "ed25519", "Ed25519 private asymmetricKeyType");
assertEqual(edPublic.asymmetricKeyType, "ed25519", "Ed25519 public asymmetricKeyType");

const edSignature = sign(null, Buffer.alloc(0), edPrivate);
assertBytes(edSignature, ED_SIGNATURE, "Ed25519 RFC 8032 signature");
assert(verify(null, Buffer.alloc(0), edPublic, edSignature), "Ed25519 RFC 8032 verify");
const tamperedEd = Buffer.from(edSignature);
tamperedEd[0] ^= 0x80;
assert(!verify(null, Buffer.alloc(0), edPublic, tamperedEd), "Ed25519 tampered signature");

// PEM import and public derivation from the private key.
const edPkcs8Pem = edPrivate.export({ type: "pkcs8", format: "pem" });
const edSpkiPem = edPublic.export({ type: "spki", format: "pem" });
const edPrivateFromPem = createPrivateKey(edPkcs8Pem);
const edPublicFromPrivate = createPublicKey(edPrivateFromPem);
assert(edPrivateFromPem.equals(edPrivate), "Ed25519 PKCS#8 PEM roundtrip");
assert(edPublicFromPrivate.equals(edPublic), "Ed25519 public key from private PEM");
assertBytes(
    edPrivate.export({ type: "pkcs8", format: "der" }),
    ED_PKCS8,
    "Ed25519 PKCS#8 DER export",
);
assertBytes(edPublic.export({ type: "spki", format: "der" }), ED_SPKI, "Ed25519 SPKI export");
assertEqual(
    edPublic.export({ format: "jwk" }).x,
    Buffer.from(ED_PUBLIC, "hex").toString("base64url"),
    "Ed25519 public JWK x",
);
assertEqual(
    createPublicKey(edPublic.export({ type: "spki", format: "pem" })).equals(edPublic),
    true,
    "Ed25519 SPKI PEM roundtrip",
);

// Ed25519 one-shot signing accepts a string body, matching Node.
assert(verify(null, "hello", edPublic, sign(null, "hello", edPrivate)), "Ed25519 string data");

// ---------------------------------------------------------------------------
// ECDSA key objects
// ---------------------------------------------------------------------------

const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
assertEqual(p256.privateKey.asymmetricKeyType, "ec", "P-256 asymmetricKeyType");
assertEqual(p256.publicKey.asymmetricKeyDetails.namedCurve, "prime256v1", "P-256 namedCurve");
const p256Message = Buffer.from("nanojs ecdsa p256");
const p256Signature = sign("sha256", p256Message, p256.privateKey);
assert(verify("sha256", p256Message, p256.publicKey, p256Signature), "P-256 sign/verify");
assert(!verify("sha256", Buffer.from("other"), p256.publicKey, p256Signature), "P-256 wrong message");
assert(!verify("sha256", p256Message, p256.publicKey, Buffer.alloc(71)), "P-256 malformed signature returns false");

const p256P1363 = sign("sha256", p256Message, {
    key: p256.privateKey,
    dsaEncoding: "ieee-p1363",
});
assertEqual(p256P1363.length, 64, "P-256 IEEE P1363 signature length");
assert(
    verify("sha256", p256Message, {
        key: p256.publicKey,
        dsaEncoding: "ieee-p1363",
    }, p256P1363),
    "P-256 IEEE P1363 verify",
);

const p256Signer = createSign("sha256");
p256Signer.update("chunk one ");
p256Signer.update(Buffer.from("chunk two"));
const p256Streamed = p256Signer.sign(p256.privateKey);
const p256Verifier = createVerify("sha256");
p256Verifier.update("chunk one ");
p256Verifier.update(Buffer.from("chunk two"));
assert(p256Verifier.verify(p256.publicKey, p256Streamed), "createSign/createVerify roundtrip");

// PEM/DER/JWK exports and re-import.
const p256Pkcs8Pem = p256.privateKey.export({ type: "pkcs8", format: "pem" });
const p256SpkiPem = p256.publicKey.export({ type: "spki", format: "pem" });
const p256PrivateAgain = createPrivateKey(p256Pkcs8Pem);
const p256PublicAgain = createPublicKey(p256SpkiPem);
const p256SecondSignature = sign("sha256", p256Message, p256PrivateAgain);
assert(verify("sha256", p256Message, p256PublicAgain, p256SecondSignature), "P-256 PEM roundtrip");
assert(p256PrivateAgain.equals(p256.privateKey), "P-256 private KeyObject equals");
assert(p256PublicAgain.equals(p256.publicKey), "P-256 public KeyObject equals");

const p256Sec1 = p256.privateKey.export({ type: "sec1", format: "der" });
assert(createPrivateKey({ key: p256Sec1, format: "der", type: "sec1" }).equals(p256.privateKey), "P-256 SEC1 re-import");
assertThrows(
    () => p256.publicKey.export({ type: "pkcs1", format: "der" }),
    null,
    "pkcs1",
    "P-256 public PKCS#1 export rejected",
);

const p256Jwk = p256.privateKey.export({ format: "jwk" });
assertEqual(p256Jwk.kty, "EC", "P-256 private JWK kty");
assertEqual(p256Jwk.crv, "P-256", "P-256 private JWK crv");
assertEqual(typeof p256Jwk.d, "string", "P-256 private JWK d");
const p256PublicJwk = p256.publicKey.export({ format: "jwk" });
assertEqual(p256PublicJwk.d, undefined, "P-256 public JWK omits d");

const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
const p384Signature = sign("sha384", Buffer.from("p384"), p384.privateKey);
assert(verify("sha384", Buffer.from("p384"), p384.publicKey, p384Signature), "P-384 sign/verify");
assertEqual(p384.publicKey.asymmetricKeyDetails.namedCurve, "secp384r1", "P-384 namedCurve");

// ---------------------------------------------------------------------------
// WebCrypto identity and digest
// ---------------------------------------------------------------------------

assertEqual(crypto.webcrypto, globalThis.crypto, "node:crypto webcrypto identity");
assertEqual(globalThis.crypto.subtle, globalThis.crypto.subtle, "subtle singleton");
assert(typeof globalThis.crypto.getRandomValues, "function", "crypto.getRandomValues");
assert(typeof globalThis.crypto.randomUUID, "function", "crypto.randomUUID");

const randomBytes = new Uint8Array(24);
globalThis.crypto.getRandomValues(randomBytes);
assert(randomBytes.some((byte) => byte !== 0), "getRandomValues generated non-zero bytes");
assertThrows(
    () => globalThis.crypto.getRandomValues(new Float32Array(1)),
    "TypeMismatchError",
    null,
    "getRandomValues rejects Float32Array",
);
assertThrows(
    () => globalThis.crypto.getRandomValues(new Uint8Array(65537)),
    "QuotaExceededError",
    null,
    "getRandomValues quota",
);

const subtle = globalThis.crypto.subtle;
const digest = Buffer.from(await subtle.digest("SHA-256", Buffer.from("abc")));
assertBytes(
    digest,
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "WebCrypto SHA-256 digest",
);
await assertRejects(() => subtle.digest("SHA-999", new Uint8Array(1)), "NotSupportedError", "unknown digest");

// ---------------------------------------------------------------------------
// WebCrypto HMAC (RFC 4231 test case 2)
// ---------------------------------------------------------------------------

const hmacKey = await subtle.importKey(
    "raw",
    Buffer.from("Jefe"),
    { name: "HMAC", hash: "SHA-256" },
    true,
    ["sign", "verify"],
);
assertEqual(hmacKey.type, "secret", "HMAC CryptoKey type");
assertEqual(hmacKey.algorithm.name, "HMAC", "HMAC algorithm name");
assertEqual(hmacKey.algorithm.hash.name, "SHA-256", "HMAC hash");
assertEqual(hmacKey.extractable, true, "HMAC extractable");
const hmacSignature = Buffer.from(
    await subtle.sign("HMAC", hmacKey, Buffer.from("what do ya want for nothing?")),
);
assertBytes(
    hmacSignature,
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    "HMAC-SHA256 RFC 4231",
);
assert(
    await subtle.verify(
        "HMAC",
        hmacKey,
        hmacSignature,
        Buffer.from("what do ya want for nothing?"),
    ),
    "WebCrypto HMAC verify",
);
assert(
    !(await subtle.verify("HMAC", hmacKey, hmacSignature, Buffer.from("other"))),
    "WebCrypto HMAC verify mismatch",
);

const hmacRaw = new Uint8Array(await subtle.exportKey("raw", hmacKey));
assertEqual(Buffer.from(hmacRaw).toString(), "Jefe", "HMAC raw export");
const hmacJwk = await subtle.exportKey("jwk", hmacKey);
assertEqual(hmacJwk.kty, "oct", "HMAC JWK kty");
assertEqual(hmacJwk.alg, "HS256", "HMAC JWK alg");
const hmacImportedJwk = await subtle.importKey(
    "jwk",
    hmacJwk,
    { name: "HMAC", hash: "SHA-256" },
    true,
    ["sign", "verify"],
);
assert(
    await subtle.verify("HMAC", hmacImportedJwk, hmacSignature, Buffer.from("what do ya want for nothing?")),
    "HMAC JWK roundtrip",
);

const generatedHmac = await subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, true, [
    "sign",
    "verify",
]);
assertEqual(generatedHmac.algorithm.length, 256, "HMAC generated length");
assertEqual(new Uint8Array(await subtle.exportKey("raw", generatedHmac)).length, 32, "HMAC generated bytes");
if (isNanojs) {
    assertThrows(
        () => generatedHmac.usages.push("encrypt"),
        "TypeError",
        null,
        "CryptoKey usages are read-only",
    );
}

await assertRejects(
    () => subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, []),
    "SyntaxError",
    "HMAC empty usages",
);

// ---------------------------------------------------------------------------
// WebCrypto AES-GCM
// ---------------------------------------------------------------------------

const aesKey = await subtle.importKey(
    "raw",
    new Uint8Array(32),
    { name: "AES-GCM" },
    true,
    ["encrypt", "decrypt"],
);
const zeroIv = new Uint8Array(12);
const zeroPlaintext = new Uint8Array(16);
const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: zeroIv }, aesKey, zeroPlaintext));
assertBytes(
    sealed,
    "cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919",
    "AES-256-GCM WebCrypto vector",
);
const opened = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: zeroIv }, aesKey, sealed));
assertBytes(opened, Buffer.alloc(16).toString("hex"), "AES-256-GCM WebCrypto decrypt");

const aadSeal = new Uint8Array(
    await subtle.encrypt(
        { name: "AES-GCM", iv: zeroIv, additionalData: new Uint8Array([1, 2, 3]) },
        aesKey,
        Buffer.from("authenticated"),
    ),
);
const aadOpen = new Uint8Array(
    await subtle.decrypt(
        { name: "AES-GCM", iv: zeroIv, additionalData: new Uint8Array([1, 2, 3]) },
        aesKey,
        aadSeal,
    ),
);
assertEqual(Buffer.from(aadOpen).toString(), "authenticated", "AES-GCM AAD roundtrip");
const altered = new Uint8Array(aadSeal);
altered[altered.length - 1] ^= 1;
await assertRejects(
    () => subtle.decrypt({ name: "AES-GCM", iv: zeroIv, additionalData: new Uint8Array([1, 2, 3]) }, aesKey, altered),
    "OperationError",
    "AES-GCM tampered tag",
);

const aesJwk = await subtle.exportKey("jwk", aesKey);
assertEqual(aesJwk.alg, "A256GCM", "AES JWK alg");
assertEqual(Buffer.from(await subtle.exportKey("raw", aesKey)).length, 32, "AES raw export");

const generatedAes = await subtle.generateKey({ name: "AES-GCM", length: 128 }, true, ["encrypt", "decrypt"]);
assertEqual(generatedAes.algorithm.length, 128, "AES generated length");
const generatedAesSealed = await subtle.encrypt(
    { name: "AES-GCM", iv: new Uint8Array(12) },
    generatedAes,
    Buffer.from("generated"),
);
assertEqual(
    Buffer.from(
        await subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, generatedAes, generatedAesSealed),
    ).toString(),
    "generated",
    "AES-128-GCM generated roundtrip",
);

const nonExtractable = await subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["encrypt"]);
await assertRejects(() => subtle.exportKey("raw", nonExtractable), "InvalidAccessError", "non-extractable export");

if (isNanojs) {
    await assertRejects(
        () => subtle.generateKey({ name: "AES-GCM", length: 192 }, true, ["encrypt"]),
        "NotSupportedError",
        "AES-192 unsupported",
    );
    await assertRejects(
        () => subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(16) }, aesKey, new Uint8Array(1)),
        "NotSupportedError",
        "AES-GCM 16-byte IV unsupported",
    );
    await assertRejects(
        () => subtle.encrypt({ name: "AES-GCM", iv: zeroIv, tagLength: 96 }, aesKey, new Uint8Array(1)),
        "NotSupportedError",
        "AES-GCM 96-bit tag unsupported",
    );
}

// ---------------------------------------------------------------------------
// WebCrypto Ed25519 (RFC 8032 cross-check with node:crypto)
// ---------------------------------------------------------------------------

const edCryptoPrivate = await subtle.importKey(
    "pkcs8",
    Buffer.from(ED_PKCS8, "hex"),
    { name: "Ed25519" },
    true,
    ["sign"],
);
const edCryptoPublic = await subtle.importKey(
    "spki",
    Buffer.from(ED_SPKI, "hex"),
    { name: "Ed25519" },
    true,
    ["verify"],
);
assertEqual(edCryptoPrivate.type, "private", "WebCrypto Ed25519 private type");
assertEqual(edCryptoPublic.type, "public", "WebCrypto Ed25519 public type");
assertEqual(edCryptoPrivate.algorithm.name, "Ed25519", "WebCrypto Ed25519 algorithm");
const edCryptoSignature = Buffer.from(await subtle.sign({ name: "Ed25519" }, edCryptoPrivate, new Uint8Array(0)));
assertBytes(edCryptoSignature, ED_SIGNATURE, "WebCrypto Ed25519 signature");
assert(await subtle.verify({ name: "Ed25519" }, edCryptoPublic, edCryptoSignature, new Uint8Array(0)), "WebCrypto Ed25519 verify");
assert(verify(null, Buffer.alloc(0), edPublic, edCryptoSignature), "Node verifies WebCrypto Ed25519 signature");
assert(await subtle.verify({ name: "Ed25519" }, edCryptoPublic, edSignature, new Uint8Array(0)), "WebCrypto verifies Node Ed25519 signature");

const edCryptoPkcs8 = await subtle.exportKey("pkcs8", edCryptoPrivate);
const edImportedAgain = await subtle.importKey("pkcs8", edCryptoPkcs8, { name: "Ed25519" }, true, ["sign"]);
assertBytes(
    Buffer.from(await subtle.sign({ name: "Ed25519" }, edImportedAgain, new Uint8Array(0))),
    ED_SIGNATURE,
    "WebCrypto Ed25519 PKCS#8 roundtrip",
);
const edCryptoJwk = await subtle.exportKey("jwk", edCryptoPrivate);
assertEqual(edCryptoJwk.kty, "OKP", "WebCrypto Ed25519 JWK kty");
assertEqual(edCryptoJwk.crv, "Ed25519", "WebCrypto Ed25519 JWK crv");
assertEqual(edCryptoJwk.alg, "Ed25519", "WebCrypto Ed25519 JWK alg");
const edFromJwk = await subtle.importKey("jwk", edCryptoJwk, { name: "Ed25519" }, true, ["sign"]);
assertBytes(
    Buffer.from(await subtle.sign({ name: "Ed25519" }, edFromJwk, new Uint8Array(0))),
    ED_SIGNATURE,
    "WebCrypto Ed25519 JWK roundtrip",
);
const edPublicRaw = await subtle.importKey(
    "raw",
    Buffer.from(ED_PUBLIC, "hex"),
    { name: "Ed25519" },
    true,
    ["verify"],
);
assert(
    await subtle.verify({ name: "Ed25519" }, edPublicRaw, edCryptoSignature, new Uint8Array(0)),
    "WebCrypto Ed25519 raw public import",
);

// ---------------------------------------------------------------------------
// WebCrypto ECDSA cross-check with node:crypto
// ---------------------------------------------------------------------------

const webEc = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
assertEqual(webEc.privateKey.type, "private", "WebCrypto ECDSA private type");
assertEqual(webEc.privateKey.usages.join(","), "sign", "WebCrypto ECDSA private usages");
assertEqual(webEc.publicKey.usages.join(","), "verify", "WebCrypto ECDSA public usages");
const webEcMessage = Buffer.from("webcrypto ecdsa");
const webEcSignature = Buffer.from(
    await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, webEc.privateKey, webEcMessage),
);
assertEqual(webEcSignature.length, 64, "WebCrypto ECDSA P1363 signature length");
assert(
    await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, webEc.publicKey, webEcSignature, webEcMessage),
    "WebCrypto ECDSA verify",
);
assert(!(await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, webEc.publicKey, webEcSignature, Buffer.from("other"))), "WebCrypto ECDSA verify mismatch");

const webEcSpki = await subtle.exportKey("spki", webEc.publicKey);
const webEcPublicNode = createPublicKey({ key: Buffer.from(webEcSpki), format: "der", type: "spki" });
assert(
    verify("sha256", webEcMessage, {
        key: webEcPublicNode,
        dsaEncoding: "ieee-p1363",
    }, webEcSignature),
    "node:crypto verifies WebCrypto ECDSA signature",
);
const nodeEcSignature = sign("sha256", webEcMessage, {
    key: p256.privateKey,
    dsaEncoding: "ieee-p1363",
});
const p256Spki = p256.publicKey.export({ type: "spki", format: "der" });
const webEcPublicFromNode = await subtle.importKey("spki", p256Spki, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
assert(
    await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, webEcPublicFromNode, nodeEcSignature, webEcMessage),
    "WebCrypto verifies node:crypto ECDSA signature",
);

const webP384 = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
const webP384Signature = new Uint8Array(
    await subtle.sign({ name: "ECDSA", hash: "SHA-384" }, webP384.privateKey, webEcMessage),
);
assertEqual(webP384Signature.length, 96, "WebCrypto ECDSA P-384 signature length");
assert(
    await subtle.verify({ name: "ECDSA", hash: "SHA-384" }, webP384.publicKey, webP384Signature, webEcMessage),
    "WebCrypto ECDSA P-384 verify",
);
const webP384Spki = await subtle.exportKey("spki", webP384.publicKey);
assertEqual(webP384Spki.byteLength, 120, "WebCrypto ECDSA P-384 SPKI length");
const webP384Imported = await subtle.importKey("spki", webP384Spki, { name: "ECDSA", namedCurve: "P-384" }, true, ["verify"]);
assert(
    await subtle.verify({ name: "ECDSA", hash: "SHA-384" }, webP384Imported, webP384Signature, webEcMessage),
    "WebCrypto ECDSA P-384 SPKI roundtrip",
);

const webEcJwk = await subtle.exportKey("jwk", webEc.privateKey);
assertEqual(webEcJwk.crv, "P-256", "WebCrypto ECDSA JWK crv");
const webEcFromJwk = await subtle.importKey("jwk", webEcJwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
const webEcJwkSignature = Buffer.from(
    await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, webEcFromJwk, webEcMessage),
);
assert(
    await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, webEc.publicKey, webEcJwkSignature, webEcMessage),
    "WebCrypto ECDSA JWK roundtrip",
);

await assertRejects(
    () => subtle.sign({ name: "ECDSA", hash: "SHA-256" }, webEc.publicKey, webEcMessage),
    "InvalidAccessError",
    "WebCrypto ECDSA public sign rejected",
);
await assertRejects(
    () => subtle.exportKey("raw", webEc.privateKey),
    "NotSupportedError",
    "WebCrypto ECDSA private raw export rejected",
);
await assertRejects(
    () => subtle.importKey("raw", new Uint8Array(32), { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]),
    "SyntaxError",
    "WebCrypto ECDSA raw private import rejected",
);
await assertRejects(
    () => subtle.importKey("raw", new Uint8Array(65), { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]),
    "DataError",
    "WebCrypto ECDSA malformed point rejected",
);
const offCurve = new Uint8Array(65);
offCurve[0] = 0x04;
await assertRejects(
    () => subtle.importKey("raw", offCurve, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]),
    "DataError",
    "WebCrypto ECDSA off-curve point rejected",
);

if (isNanojs) {
    await assertRejects(
        () => subtle.generateKey({ name: "AES-CBC", length: 128 }, true, ["encrypt"]),
        "NotSupportedError",
        "AES-CBC unsupported",
    );
    await assertRejects(
        () =>
            subtle.generateKey(
                { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
                true,
                ["sign", "verify"],
            ),
        "NotSupportedError",
        "RSA WebCrypto generation unsupported",
    );
    await assertRejects(
        () => subtle.sign({ name: "ECDSA", hash: "SHA-384" }, webEc.privateKey, webEcMessage),
        "NotSupportedError",
        "P-256/SHA-384 signing unsupported",
    );
    assertThrows(
        () => generateKeyPairSync("rsa", { modulusLength: 2048 }),
        null,
        "not supported",
        "RSA KeyObject generation unsupported",
    );
}

if (isNanojs) {
    const require = createRequire(import.meta.url);
    assertEqual(require("node:crypto"), crypto, "commonjs and ESM crypto identity");
}

if (typeof console === "object") console.log("node-crypto-sign-web: ok");
