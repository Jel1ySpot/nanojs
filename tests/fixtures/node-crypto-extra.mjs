// node:crypto derivation, random, and AES-GCM fixture.
// Runs with nanojs and, as a comparison oracle, with Node's native
// implementation. AES-GCM update() output is buffered by nanojs, so every
// assertion concatenates update()/final() instead of checking per-call output.
import crypto, {
    pbkdf2,
    pbkdf2Sync,
    hkdf,
    hkdfSync,
    randomInt,
    randomFill,
    randomFillSync,
    createCipheriv,
    createDecipheriv,
    getCiphers,
} from "node:crypto";
import { createRequire } from "node:module";

function fail(message) {
    throw new Error("node:crypto-extra: " + message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + String(expected) + ", got " + String(actual));
    }
}

function assertBytes(actual, expectedHex, message) {
    const actualHex = Buffer.from(actual).toString("hex");
    if (actualHex !== expectedHex) {
        fail(message + ": expected " + expectedHex + ", got " + actualHex);
    }
}

function assertThrows(fn, ErrorType, code, messagePart, label) {
    let caught = null;
    try {
        fn();
    } catch (error) {
        caught = error;
    }
    if (caught === null) fail(label + ": expected an exception");
    if (ErrorType && !(caught instanceof ErrorType)) {
        fail(label + ": expected " + ErrorType.name + ", got " + String(caught));
    }
    if (code !== null && code !== undefined && caught.code !== code) {
        fail(label + ": expected code " + code + ", got " + String(caught.code));
    }
    if (messagePart && String(caught.message).indexOf(messagePart) === -1) {
        fail(label + ": expected message containing '" + messagePart + "', got '" + caught.message + "'");
    }
    return caught;
}

function callAsync(fn, ...args) {
    return new Promise((resolve, reject) => {
        fn(...args, (error, value) => {
            if (error) reject(error);
            else resolve(value);
        });
    });
}

const isNanojs = typeof globalThis.njs === "object" && globalThis.njs !== null;

// ---------------------------------------------------------------------------
// PBKDF2
// ---------------------------------------------------------------------------

// RFC 6070-style PBKDF2-HMAC-SHA256 vector for "password"/"salt".
assertBytes(
    pbkdf2Sync("password", "salt", 1, 32, "sha256"),
    "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
    "pbkdf2Sync sha256 vector",
);
assert(Buffer.isBuffer(pbkdf2Sync("password", "salt", 1, 32, "sha256")), "pbkdf2Sync must return a Buffer");
assertEqual(pbkdf2Sync("password", "salt", 1, 32, "sha256").length, 32, "pbkdf2Sync length");

const paddedPassword = new Uint8Array(16);
paddedPassword.set(Buffer.from("password"), 3);
const paddedSalt = new Uint8Array(12);
paddedSalt.set(Buffer.from("salt"), 2);
assertBytes(
    pbkdf2Sync(paddedPassword.subarray(3, 11), paddedSalt.subarray(2, 6), 1, 32, "sha256"),
    "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
    "typed-array offsets",
);

let pbkdf2SynchronousCallback = true;
const pbkdf2Promise = new Promise((resolve, reject) => {
    pbkdf2("password", "salt", 1, 32, "sha256", (error, value) => {
        if (error) reject(error);
        else resolve(value);
    });
    pbkdf2SynchronousCallback = false;
});
const asyncDerived = await pbkdf2Promise;
assert(!pbkdf2SynchronousCallback, "pbkdf2 callback must be asynchronous");
assert(Buffer.isBuffer(asyncDerived), "async pbkdf2 must return a Buffer");
assertBytes(asyncDerived, "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b", "async pbkdf2");

assertThrows(
    () => pbkdf2Sync("password", "salt", 0, 32, "sha256"),
    RangeError,
    "ERR_OUT_OF_RANGE",
    "iterations",
    "zero iterations",
);
assertThrows(
    () => pbkdf2Sync("password", "salt", 1, -1, "sha256"),
    RangeError,
    "ERR_OUT_OF_RANGE",
    "keylen",
    "negative keylen",
);
assertThrows(
    () => pbkdf2Sync("password", "salt", 1, 32, "no-such-digest"),
    TypeError,
    "ERR_CRYPTO_INVALID_DIGEST",
    "Invalid digest",
    "unknown digest",
);
assertThrows(
    () => pbkdf2("password", "salt", 1, 32, "sha256"),
    TypeError,
    "ERR_INVALID_ARG_TYPE",
    "callback",
    "pbkdf2 without callback",
);

// ---------------------------------------------------------------------------
// HKDF
// ---------------------------------------------------------------------------

const hkdfIkm = Buffer.alloc(22, 0x0b);
const hkdfSalt = Buffer.from("000102030405060708090a0b0c", "hex");
const hkdfInfo = Buffer.from("f0f1f2f3f4f5f6f7f8f9", "hex");

// RFC 5869 test case 1 (SHA-256 and SHA-1).
assertBytes(
    hkdfSync("sha256", hkdfIkm, hkdfSalt, hkdfInfo, 42),
    "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    "hkdfSync sha256 rfc5869",
);
const hkdfLongIkm = Buffer.from(Array.from({ length: 80 }, (_, index) => index));
const hkdfLongSalt = Buffer.from(Array.from({ length: 80 }, (_, index) => 0x60 + index));
const hkdfLongInfo = Buffer.from(Array.from({ length: 80 }, (_, index) => 0xb0 + index));

assertBytes(
    hkdfSync("sha1", hkdfLongIkm, hkdfLongSalt, hkdfLongInfo, 42),
    "0bd770a74d1160f7c9f12cd5912a06ebff6adcae899d92191fe4305673ba2ffe8fa3f1a4e5ad79f3f334",
    "hkdfSync sha1 rfc5869 A.3",
);
assertEqual(hkdfSync("sha256", hkdfIkm, hkdfSalt, hkdfInfo, 42).byteLength, 42, "hkdfSync ArrayBuffer");
const asyncHkdf = await callAsync(hkdf, "sha256", hkdfIkm, hkdfSalt, hkdfInfo, 42);
assertEqual(asyncHkdf.byteLength, 42, "async hkdf ArrayBuffer length");
assertBytes(
    asyncHkdf,
    "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    "async hkdf",
);
assertThrows(
    () => hkdfSync("no-such-digest", hkdfIkm, hkdfSalt, hkdfInfo, 16),
    TypeError,
    "ERR_CRYPTO_INVALID_DIGEST",
    "Invalid digest",
    "hkdf unknown digest",
);
assertThrows(
    () => hkdfSync("sha256", hkdfIkm, hkdfSalt, hkdfInfo, 255 * 32 + 1),
    RangeError,
    "ERR_CRYPTO_INVALID_KEYLEN",
    "Invalid key length",
    "hkdf output too long",
);

// ---------------------------------------------------------------------------
// randomInt / randomFill
// ---------------------------------------------------------------------------

for (let index = 0; index < 200; index += 1) {
    const value = randomInt(5, 10);
    assert(Number.isInteger(value) && value >= 5 && value < 10, "randomInt range: " + value);
}
for (let index = 0; index < 50; index += 1) {
    const value = randomInt(3);
    assert(Number.isInteger(value) && value >= 0 && value < 3, "randomInt one-argument range");
}
let randomIntAsyncSeen = false;
const randomIntValue = await new Promise((resolve, reject) => {
    const returned = randomInt(1, 4, (error, value) => {
        randomIntAsyncSeen = true;
        if (error) reject(error);
        else resolve(value);
    });
    assertEqual(returned, undefined, "randomInt callback return value");
});
assert(randomIntAsyncSeen, "randomInt callback must be asynchronous");
assert(Number.isInteger(randomIntValue) && randomIntValue >= 1 && randomIntValue < 4, "randomInt async range");
assertThrows(() => randomInt(1, 1), RangeError, "ERR_OUT_OF_RANGE", "max", "empty range");
assertThrows(() => randomInt(0, 2 ** 49), RangeError, "ERR_OUT_OF_RANGE", "max - min", "range too wide");
assertThrows(() => randomInt(1.5, 3), TypeError, "ERR_INVALID_ARG_TYPE", "min", "non-integer min");

const fillTarget = Buffer.alloc(8, 0xaa);
assertEqual(randomFillSync(fillTarget, 2, 3), fillTarget, "randomFillSync returns the buffer");
assert(fillTarget[0] === 0xaa && fillTarget[1] === 0xaa, "randomFillSync offset prefix untouched");
assert(fillTarget[5] === 0xaa && fillTarget[7] === 0xaa, "randomFillSync suffix untouched");

const fillAsyncTarget = Buffer.alloc(6, 0xbb);
let fillAsyncSeen = false;
await new Promise((resolve, reject) => {
    const returned = randomFill(fillAsyncTarget, 1, 2, (error) => {
        fillAsyncSeen = true;
        if (error) reject(error);
        else resolve();
    });
    assertEqual(returned, undefined, "randomFill callback return value");
});
assert(fillAsyncSeen, "randomFill callback must be asynchronous");
assert(fillAsyncTarget[0] === 0xbb && fillAsyncTarget[3] === 0xbb, "randomFill offset/size boundaries");
await new Promise((resolve) => randomFill(Buffer.alloc(1), () => resolve()));

// ---------------------------------------------------------------------------
// AES-GCM
// ---------------------------------------------------------------------------

const gcmKey = Buffer.alloc(32, 0);
const gcmIv = Buffer.alloc(12, 0);
const gcmPlaintext = Buffer.alloc(16, 0);
const cipher = createCipheriv("aes-256-gcm", gcmKey, gcmIv);
const ciphertext = Buffer.concat([cipher.update(gcmPlaintext), cipher.final()]);
const tag = cipher.getAuthTag();
assertBytes(ciphertext, "cea7403d4d606b6e074ec5d3baf39d18", "aes-256-gcm ciphertext vector");
assertBytes(tag, "d0d1c8a799996bf0265b98b5d48ab919", "aes-256-gcm tag vector");

const decipher = createDecipheriv("aes-256-gcm", gcmKey, gcmIv);
decipher.setAuthTag(tag);
const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
assertEqual(decrypted.toString("hex"), gcmPlaintext.toString("hex"), "aes-256-gcm roundtrip");

// AAD and non-zero key/IV roundtrip, including a typed-array key with a
// non-zero byte offset.
const aad = Buffer.from("additional data");
const keyBytes = Buffer.from(
    "feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308",
    "hex",
);
const paddedKey = Buffer.concat([Buffer.from([1, 2, 3]), keyBytes]);
const iv = Buffer.from("cafebabefacedbaddecaf888", "hex");
const message = Buffer.from("The quick brown fox jumps over the lazy dog");
const seal = createCipheriv("aes-256-gcm", paddedKey.subarray(3, 35), iv);
seal.setAAD(aad);
const sealed = Buffer.concat([seal.update(message), seal.final()]);
const sealTag = seal.getAuthTag();
const open = createDecipheriv("aes-256-gcm", keyBytes, iv);
open.setAAD(aad);
open.setAuthTag(sealTag);
assertEqual(
    Buffer.concat([open.update(sealed), open.final()]).toString(),
    message.toString(),
    "aes-gcm with aad and offset key",
);

// Tampered tag must fail.
const tampered = Buffer.from(sealTag);
tampered[0] ^= 0xff;
const bad = createDecipheriv("aes-256-gcm", keyBytes, iv);
bad.setAAD(aad);
bad.setAuthTag(tampered);
bad.update(sealed);
assertThrows(
    () => bad.final(),
    Error,
    null,
    "authenticate",
    "tampered tag",
);

assertThrows(
    () => createCipheriv("no-such-cipher", gcmKey, gcmIv),
    Error,
    "ERR_CRYPTO_UNKNOWN_CIPHER",
    "Unknown cipher",
    "unknown cipher",
);
assertThrows(
    () => createCipheriv("aes-256-gcm", Buffer.alloc(16), gcmIv),
    RangeError,
    "ERR_CRYPTO_INVALID_KEYLEN",
    "Invalid key length",
    "wrong key length",
);
assert(getCiphers().indexOf("aes-256-gcm") !== -1, "getCiphers must list aes-256-gcm");
assert(getCiphers().indexOf("aes-128-gcm") !== -1, "getCiphers must list aes-128-gcm");

const cipher128 = createCipheriv("aes-128-gcm", Buffer.alloc(16, 7), iv);
const sealed128 = Buffer.concat([cipher128.update("abc"), cipher128.final()]);
const open128 = createDecipheriv("aes-128-gcm", Buffer.alloc(16, 7), iv);
open128.setAuthTag(cipher128.getAuthTag());
assertEqual(Buffer.concat([open128.update(sealed128), open128.final()]).toString(), "abc", "aes-128-gcm roundtrip");

if (isNanojs) {
    // ring's GCM uses its native 96-bit nonce; other Node-supported IV lengths
    // are documented as unsupported by this runtime.
    assertThrows(
        () => createCipheriv("aes-256-gcm", gcmKey, Buffer.alloc(16)),
        RangeError,
        "ERR_CRYPTO_INVALID_IV",
        "12-byte IV",
        "non-96-bit IV",
    );
    // ring only exposes full 128-bit tags, so shorter truncated tags are
    // rejected instead of being accepted with a deprecation warning.
    assertThrows(
        () => createDecipheriv("aes-256-gcm", gcmKey, gcmIv).setAuthTag(Buffer.alloc(4)),
        RangeError,
        "ERR_CRYPTO_INVALID_AUTH_TAG",
        "Invalid authentication tag",
        "short auth tag",
    );
}

// CJS and ESM must observe one module instance.
const require = createRequire(import.meta.url);
assertEqual(require("node:crypto"), crypto, "commonjs and ESM crypto identity");

globalThis.__nanojs_crypto_extra_done = true;
