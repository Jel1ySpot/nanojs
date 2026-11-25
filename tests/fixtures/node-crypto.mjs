import crypto, {
    createHash,
    createHmac,
    randomBytes,
    randomFillSync,
    randomUUID,
    getHashes,
    timingSafeEqual,
} from "node:crypto";
import { createRequire } from "node:module";

function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + String(expected) + ", got " + String(actual));
    }
}

function assertNotEqual(actual, unexpected, message) {
    if (actual === unexpected) {
        fail(message + ": expected a value different from " + String(unexpected));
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
    if (!(caught instanceof ErrorType)) {
        fail(label + ": expected " + ErrorType.name + ", got " + String(caught));
    }
    if (code !== null && caught.code !== code) {
        fail(label + ": expected code " + code + ", got " + String(caught.code));
    }
    if (messagePart && String(caught.message).indexOf(messagePart) === -1) {
        fail(label + ": expected message containing '" + messagePart + "', got '" + caught.message + "'");
    }
    return caught;
}

// ---------------------------------------------------------------------------
// Module shape
// ---------------------------------------------------------------------------

assertEqual(typeof crypto, "object", "default export must be an object");
for (const [name, value] of [
    ["createHash", createHash],
    ["createHmac", createHmac],
    ["randomBytes", randomBytes],
    ["randomFillSync", randomFillSync],
    ["randomUUID", randomUUID],
    ["getHashes", getHashes],
    ["timingSafeEqual", timingSafeEqual],
]) {
    assertEqual(typeof value, "function", name + " must be a function");
    assertEqual(crypto[name], value, "default and named export " + name + " must be identical");
}

const require = createRequire(import.meta.url);
const cjs = require("node:crypto");
assertEqual(cjs, crypto, "commonjs and ESM must expose the same module object");

const hashes = getHashes();
assert(Array.isArray(hashes), "getHashes must return an array");
for (const name of ["sha1", "sha256", "sha384", "sha512"]) {
    assert(hashes.indexOf(name) !== -1, "getHashes must include " + name);
}
for (const name of hashes) {
    assert(Buffer.isBuffer(createHash(name).update("x").digest()), "getHashes entry is unusable: " + name);
}

// ---------------------------------------------------------------------------
// Digest vectors
// ---------------------------------------------------------------------------

const digestVectors = {
    sha1: "a9993e364706816aba3e25717850c26c9cd0d89d",
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    sha384: "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
    sha512: "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
};

for (const name of Object.keys(digestVectors)) {
    const expected = digestVectors[name];
    assertEqual(createHash(name).update("abc").digest("hex"), expected, name + " vector");
    assertEqual(
        createHash(name).update("a").update("b").update("c").digest("hex"),
        expected,
        name + " chunked vector",
    );
    assertEqual(
        createHash(name).update(Buffer.from("abc")).digest("hex"),
        expected,
        name + " Buffer vector",
    );
}

assertEqual(createHash("sha-256").update("abc").digest("hex"), digestVectors.sha256, "sha-256 alias");
assertEqual(createHash("RSA-SHA256").update("abc").digest("hex"), digestVectors.sha256, "RSA-SHA256 alias");
assertEqual(
    createHash("sha256").update("616263", "hex").digest("hex"),
    digestVectors.sha256,
    "hex input encoding",
);

const padded = new Uint8Array([0, 0x61, 0x62, 0x63, 0]);
assertEqual(
    createHash("sha256").update(padded.subarray(1, 4)).digest("hex"),
    digestVectors.sha256,
    "typed array exact range",
);

const viewBuffer = new ArrayBuffer(5);
const viewBytes = new Uint8Array(viewBuffer);
viewBytes.set([9, 0x61, 0x62, 0x63, 9]);
assertEqual(
    createHash("sha256").update(new DataView(viewBuffer, 1, 3)).digest("hex"),
    digestVectors.sha256,
    "DataView exact range",
);

const emptyDigest = createHash("sha256").digest();
assert(Buffer.isBuffer(emptyDigest), "digest() must return a Buffer");
assertEqual(emptyDigest.toString("hex"), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "empty sha256");
assertEqual(
    createHash("sha256").update("abc").digest("base64"),
    Buffer.from(digestVectors.sha256, "hex").toString("base64"),
    "base64 output",
);
assertEqual(
    createHash("sha256").update("abc").digest("base64url"),
    Buffer.from(digestVectors.sha256, "hex").toString("base64url"),
    "base64url output",
);

const updating = createHash("sha256");
assertEqual(updating.update("a"), updating, "update must return the hash instance");

const original = createHash("sha256");
original.update("a");
const copied = original.copy();
original.update("b");
copied.update("c");
assertEqual(original.digest("hex"), createHash("sha256").update("ab").digest("hex"), "original after copy");
assertEqual(copied.digest("hex"), createHash("sha256").update("ac").digest("hex"), "copy independence");

const finalized = createHash("sha256");
finalized.digest();
assertThrows(() => finalized.digest(), Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called", "double digest");
assertThrows(() => finalized.update("x"), Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called", "update after digest");
assertThrows(() => finalized.copy(), Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called", "copy after digest");

assertThrows(() => createHash("nope"), Error, null, "Digest method not supported", "invalid digest name");
assertThrows(() => createHash(5), TypeError, "ERR_INVALID_ARG_TYPE", '"algorithm"', "non-string algorithm");
assertThrows(() => createHash("sha256").update(123), TypeError, "ERR_INVALID_ARG_TYPE", '"data"', "numeric update");
assertThrows(
    () => createHash("sha256").update(new ArrayBuffer(2)),
    TypeError,
    "ERR_INVALID_ARG_TYPE",
    '"data"',
    "ArrayBuffer update",
);

// ---------------------------------------------------------------------------
// HMAC vectors
// ---------------------------------------------------------------------------

const hmacMessage = "The quick brown fox jumps over the lazy dog";
const hmacVectors = {
    sha1: "de7c9b85b8b78aa6bc8a7a36f70a90701c9db4d9",
    sha256: "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    sha384: "d7f4727e2c0b39ae0f1e40cc96f60242d5b7801841cea6fc592c5d3e1ae50700582a96cf35e1e554995fe4e03381c237",
    sha512: "b42af09057bac1e2d41708e48a902e09b5ff7f12ab428a4fe86653c73dd248fb82f948a549f7b791a5b41915ee4d1ec3935357e4e2317250d0372afa2ebeeb3a",
};

for (const name of Object.keys(hmacVectors)) {
    assertEqual(
        createHmac(name, "key").update(hmacMessage).digest("hex"),
        hmacVectors[name],
        name + " HMAC vector",
    );
}

const hmacChunked = createHmac("sha256", "key");
hmacChunked.update("The quick brown fox ");
hmacChunked.update("jumps over the lazy dog");
assertEqual(hmacChunked.digest("hex"), hmacVectors.sha256, "chunked HMAC");

assertEqual(
    createHmac("sha256", Buffer.from("key")).update(hmacMessage).digest("hex"),
    hmacVectors.sha256,
    "Buffer HMAC key",
);
assertEqual(
    createHmac("sha256", new Uint8Array([0x6b, 0x65, 0x79]).buffer).update(hmacMessage).digest("hex"),
    hmacVectors.sha256,
    "ArrayBuffer HMAC key",
);
const keyView = new Uint8Array([0, 0x6b, 0x65, 0x79, 0]).buffer;
assertEqual(
    createHmac("sha256", new DataView(keyView, 1, 3)).update(hmacMessage).digest("hex"),
    hmacVectors.sha256,
    "DataView HMAC key range",
);
assertEqual(
    createHmac("sha256", "6b6579", { encoding: "hex" }).update(hmacMessage).digest("hex"),
    hmacVectors.sha256,
    "hex HMAC key encoding",
);
assertEqual(
    createHmac("sha256", "").digest("hex"),
    "b613679a0814d9ec772f95d778c35fc5ff1697c493715653c6c712144292c5ad",
    "empty HMAC key and message",
);

assertEqual(
    typeof createHmac("sha256", "k").copy,
    "undefined",
    "Hmac.copy must not exist, matching Node",
);

const hmacFinalized = createHmac("sha256", "k");
hmacFinalized.digest();
assertEqual(hmacFinalized.digest("hex"), "", "repeated HMAC digest encoding must be empty");
const repeatedDigest = hmacFinalized.digest();
assert(Buffer.isBuffer(repeatedDigest), "repeated HMAC digest must return a Buffer");
assertEqual(repeatedDigest.length, 0, "repeated HMAC digest Buffer must be empty");
assertThrows(() => hmacFinalized.update("x"), Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called", "HMAC update after digest");

assertThrows(() => createHmac("nope", "k"), TypeError, "ERR_CRYPTO_INVALID_DIGEST", "Invalid digest: nope", "invalid HMAC algorithm");
assertThrows(() => createHmac("sha256"), TypeError, "ERR_INVALID_ARG_TYPE", '"key"', "missing HMAC key");
assertThrows(() => createHmac("sha256", null), TypeError, "ERR_INVALID_ARG_TYPE", '"key"', "null HMAC key");
assertThrows(() => createHmac("sha256", 7), TypeError, "ERR_INVALID_ARG_TYPE", '"key"', "numeric HMAC key");
assertThrows(() => createHmac("sha256", "k").update(7), TypeError, "ERR_INVALID_ARG_TYPE", '"data"', "numeric HMAC update");

// ---------------------------------------------------------------------------
// randomBytes
// ---------------------------------------------------------------------------

assertEqual(randomBytes(0).length, 0, "randomBytes(0)");
const firstRandom = randomBytes(32);
assert(Buffer.isBuffer(firstRandom), "randomBytes must return a Buffer");
assertEqual(firstRandom.length, 32, "randomBytes length");
assertNotEqual(
    firstRandom.compare(randomBytes(32)),
    0,
    "randomBytes must not repeat 32-byte output",
);

let callbackOrder = [];
await new Promise((resolve, reject) => {
    const returned = randomBytes(8, (error, buffer) => {
        try {
            assertEqual(error, null, "randomBytes callback error");
            assert(Buffer.isBuffer(buffer), "randomBytes callback Buffer");
            assertEqual(buffer.length, 8, "randomBytes callback length");
            assertEqual(callbackOrder[0], "after", "randomBytes callback must be asynchronous");
            resolve();
        } catch (problem) {
            reject(problem);
        }
    });
    assertEqual(returned, undefined, "randomBytes with callback returns undefined");
    callbackOrder.push("after");
});

assertThrows(() => randomBytes(-1), RangeError, "ERR_OUT_OF_RANGE", "Received -1", "negative randomBytes");
assertThrows(() => randomBytes(NaN), RangeError, "ERR_OUT_OF_RANGE", "NaN", "NaN randomBytes");
assertThrows(() => randomBytes("3"), TypeError, "ERR_INVALID_ARG_TYPE", '"size"', "string randomBytes size");
assertThrows(() => randomBytes(1, 5), TypeError, "ERR_INVALID_ARG_TYPE", '"callback"', "non-function callback");

// ---------------------------------------------------------------------------
// randomFillSync
// ---------------------------------------------------------------------------

const sentinel = 0xaa;
const partial = Buffer.alloc(8, sentinel);
assertEqual(randomFillSync(partial), partial, "randomFillSync must return its buffer");
assertEqual(partial.length, 8, "randomFillSync preserves length");

const ranged = Buffer.alloc(8, sentinel);
randomFillSync(ranged, 2, 3);
for (const index of [0, 1, 5, 6, 7]) {
    assertEqual(ranged[index], sentinel, "randomFillSync wrote outside the selected range at " + index);
}

const untouched = Buffer.alloc(4, sentinel);
randomFillSync(untouched, 4, 0);
for (const value of untouched) assertEqual(value, sentinel, "zero-size randomFillSync changed the buffer");

const filledA = Buffer.alloc(32);
const filledB = Buffer.alloc(32);
randomFillSync(filledA);
randomFillSync(filledB);
assertNotEqual(filledA.compare(filledB), 0, "randomFillSync must not repeat 32-byte output");

const rawBuffer = new ArrayBuffer(4);
assertEqual(randomFillSync(rawBuffer), rawBuffer, "randomFillSync ArrayBuffer identity");

const dataViewBuffer = new ArrayBuffer(8);
const dataViewBytes = new Uint8Array(dataViewBuffer);
dataViewBytes.fill(sentinel);
randomFillSync(new DataView(dataViewBuffer), 2, 3);
for (const index of [0, 1, 5, 6, 7]) {
    assertEqual(dataViewBytes[index], sentinel, "randomFillSync DataView wrote outside range at " + index);
}

randomFillSync(ranged, 1.9, 1.9);
assertThrows(() => randomFillSync(partial, 9), RangeError, "ERR_OUT_OF_RANGE", '"offset"', "offset out of range");
assertThrows(() => randomFillSync(partial, 2, 7), RangeError, "ERR_OUT_OF_RANGE", '"size + offset"', "size + offset out of range");
assertThrows(() => randomFillSync(partial, -1), RangeError, "ERR_OUT_OF_RANGE", '"offset"', "negative offset");
assertThrows(() => randomFillSync(partial, 1, -1), RangeError, "ERR_OUT_OF_RANGE", '"size"', "negative size");
assertThrows(() => randomFillSync("abc"), TypeError, "ERR_INVALID_ARG_TYPE", '"buf"', "string randomFillSync target");

// ---------------------------------------------------------------------------
// randomUUID
// ---------------------------------------------------------------------------

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuid = randomUUID();
assert(UUID_PATTERN.test(uuid), "randomUUID must return a lowercase RFC 4122 v4 UUID: " + uuid);
assertNotEqual(uuid, randomUUID(), "randomUUID must produce distinct values");
assert(UUID_PATTERN.test(randomUUID({ disableEntropyCache: true })), "randomUUID options");

// ---------------------------------------------------------------------------
// timingSafeEqual
// ---------------------------------------------------------------------------

assertEqual(timingSafeEqual(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3])), true, "equal buffers");
assertEqual(timingSafeEqual(new Uint8Array([1, 2, 3]), Buffer.from([1, 2, 4])), false, "different buffers");
assertEqual(
    timingSafeEqual(new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2])),
    true,
    "ArrayBuffer comparison",
);
assertEqual(
    timingSafeEqual(new DataView(new Uint8Array([1, 2, 3]).buffer, 0, 2), new Uint8Array([1, 2])),
    true,
    "DataView comparison",
);
assertThrows(
    () => timingSafeEqual(Buffer.from("a"), Buffer.from("bb")),
    RangeError,
    "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
    "same byte length",
    "timingSafeEqual length mismatch",
);
assertThrows(
    () => timingSafeEqual("a", "b"),
    TypeError,
    "ERR_INVALID_ARG_TYPE",
    '"buf1"',
    "timingSafeEqual string input",
);
