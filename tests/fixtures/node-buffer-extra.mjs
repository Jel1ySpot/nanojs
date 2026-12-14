// Cross-checks the node:buffer compatibility additions. The file imports the
// shared classes from the module so it also runs under Node.
import assert from "node:assert";
import buffer from "node:buffer";
import { createRequire } from "node:module";
import { URL as URLClass } from "node:url";

const {
    Blob,
    Buffer,
    File,
    isAscii,
    isUtf8,
    kStringMaxLength,
    resolveObjectURL,
    transcode,
} = buffer;
const require = createRequire(import.meta.url);
const cjs = require("node:buffer");

function fail(message) {
    throw new Error("node-buffer-extra: " + message);
}

assert.strictEqual(cjs.Buffer, Buffer);
const copied = { ...Buffer };
for (const key of ["from", "alloc", "allocUnsafe", "allocUnsafeSlow", "isBuffer", "isEncoding", "concat", "compare", "byteLength"]) {
    assert.strictEqual(copied[key], Buffer[key], key);
}
assert.strictEqual(copied.isBuffer(copied.from("wrapped")), true);
assert.strictEqual(Object.keys(Buffer.prototype).includes("toString"), true);
assert.strictEqual(Object.keys(Buffer.prototype).includes("constructor"), false);
assert.strictEqual(cjs.File, File);
assert.strictEqual(cjs.Blob, Blob);
assert.strictEqual(kStringMaxLength, cjs.constants.MAX_STRING_LENGTH);
assert.strictEqual(typeof kStringMaxLength, "number");

assert.strictEqual(isAscii(Buffer.from("plain ascii")), true);
assert.strictEqual(isAscii(Buffer.from([0x7f])), true);
assert.strictEqual(isAscii(Buffer.from([0x80])), false);
assert.strictEqual(isAscii(new Uint8Array([1, 2, 3]).buffer), true);
assert.strictEqual(isUtf8(Buffer.from("héllo 😀")), true);
assert.strictEqual(isUtf8(Buffer.from([0xff])), false);
assert.strictEqual(isUtf8(Buffer.from([0xed, 0xa0, 0x80])), false);
assert.strictEqual(isUtf8(Buffer.from([0xc0, 0xaf])), false);
assert.throws(() => isUtf8("text"), { code: "ERR_INVALID_ARG_TYPE" });
assert.throws(() => isAscii(new DataView(new ArrayBuffer(1))), {
    code: "ERR_INVALID_ARG_TYPE",
});

assert.strictEqual(Buffer.poolSize, 65536);
assert.deepStrictEqual(Array.from(Buffer.of(1, 2, 255, 256, -1)), [1, 2, 255, 0, 255]);
assert.deepStrictEqual(Array.from(Buffer.of()), []);

const typed = new Uint16Array([0x0102, 0x0304]);
assert.deepStrictEqual(Array.from(Buffer.copyBytesFrom(typed)), [2, 1, 4, 3]);
assert.deepStrictEqual(
    Array.from(Buffer.copyBytesFrom(new Uint8Array([1, 2, 3, 4]), 1, 2)),
    [2, 3],
);
assert.deepStrictEqual(Array.from(Buffer.copyBytesFrom(new Uint8Array([1]), 9)), []);
assert.throws(() => Buffer.copyBytesFrom(new DataView(new ArrayBuffer(1))), {
    code: "ERR_INVALID_ARG_TYPE",
});
assert.throws(() => Buffer.copyBytesFrom(new Uint8Array([1]), -1), {
    code: "ERR_OUT_OF_RANGE",
});

const base = Buffer.from(new ArrayBuffer(5));
base.set([1, 2, 3, 4, 5]);
const sliced = base.slice(1, 3);
assert.strictEqual(Buffer.isBuffer(sliced), true);
assert.strictEqual(sliced.buffer, base.buffer);
assert.strictEqual(sliced.offset, 1);
assert.strictEqual(sliced.parent, base.buffer);
sliced[0] = 9;
assert.strictEqual(base[1], 9, "slice must be a view");
const sub = base.subarray(2, 4);
assert.strictEqual(sub.buffer, base.buffer);
assert.strictEqual(sub.offset, 2);
assert.strictEqual(sub.parent, base.buffer);
assert.strictEqual(base.toLocaleString, base.toString);
assert.strictEqual(Buffer.prototype.toLocaleString, Buffer.prototype.toString);

const sample = Buffer.from("hello");
assert.strictEqual(sample.utf8Slice(1, 4), "ell");
assert.strictEqual(sample.utf8Slice(), "hello");
assert.strictEqual(Buffer.from([0x41, 0xff]).asciiSlice(), "A\u007f");
assert.strictEqual(Buffer.from([0x41, 0xff]).latin1Slice(), "A\u00ff");
assert.strictEqual(Buffer.from("hi", "utf16le").ucs2Slice(), "hi");
assert.strictEqual(Buffer.from([0, 1, 15, 16]).hexSlice(), "00010f10");
assert.strictEqual(Buffer.from("hello").base64Slice(), "aGVsbG8=");
assert.strictEqual(Buffer.from("hello").base64urlSlice(), "aGVsbG8");
assert.throws(() => sample.utf8Slice(-1), { code: "ERR_OUT_OF_RANGE" });

const written = Buffer.alloc(16);
assert.strictEqual(written.utf8Write("hé", 0), 3);
assert.strictEqual(written.toString("utf8", 0, 3), "hé");
assert.strictEqual(written.asciiWrite("AZ", 4), 2);
assert.strictEqual(written.toString("latin1", 4, 6), "AZ");
assert.strictEqual(written.latin1Write("\u00ff", 6), 1);
assert.strictEqual(written[6], 0xff);
assert.strictEqual(written.ucs2Write("hi", 8), 4);
assert.strictEqual(written.toString("utf16le", 8, 12), "hi");
assert.strictEqual(written.hexWrite("deadbeef", 0), 4);
assert.strictEqual(written.toString("hex", 0, 4), "deadbeef");
assert.strictEqual(written.base64Write("aGk=", 4), 2);
assert.strictEqual(written.toString("latin1", 4, 6), "hi");
assert.strictEqual(written.base64urlWrite("aGk", 6), 2);
assert.strictEqual(written.toString("latin1", 6, 8), "hi");
assert.throws(() => written.utf8Write("x", 99), {
    code: "ERR_BUFFER_OUT_OF_BOUNDS",
});
assert.throws(() => written.utf8Write(1, 0), {
    code: "ERR_INVALID_ARG_TYPE",
});

assert.strictEqual(Buffer.from([1, 2, 3]).inspect(), "<Buffer 01 02 03>");
assert.strictEqual(Buffer.alloc(0).inspect(), "<Buffer >");
const savedMax = buffer.INSPECT_MAX_BYTES;
buffer.INSPECT_MAX_BYTES = 3;
assert.strictEqual(
    Buffer.from([1, 2, 3, 4, 5]).inspect(),
    "<Buffer 01 02 03 ... 2 more bytes>",
);
buffer.INSPECT_MAX_BYTES = savedMax;

assert.strictEqual(
    transcode(Buffer.from("hé"), "utf8", "utf16le").toString("utf16le"),
    "hé",
);
assert.strictEqual(
    transcode(Buffer.from("hé", "utf16le"), "utf16le", "utf8").toString("utf8"),
    "hé",
);
assert.strictEqual(
    transcode(Buffer.from([0x68, 0xe9]), "latin1", "utf8").toString("utf8"),
    "hé",
);
assert.deepStrictEqual(
    Array.from(transcode(Buffer.from("€", "utf8"), "utf8", "ascii")),
    [0x3f],
);
assert.strictEqual(
    transcode(Buffer.from("hello"), "UTF8", "UTF-8").toString(),
    "hello",
);
assert.strictEqual(transcode(Buffer.from("hi")).toString(), "hi");
assert.throws(() => transcode(Buffer.from("hi"), "hex", "utf8"), {
    code: "U_ILLEGAL_ARGUMENT_ERROR",
});
assert.throws(() => transcode("hi", "utf8", "utf8"), {
    code: "ERR_INVALID_ARG_TYPE",
});

const file = new File(["hello"], "greeting.txt", {
    type: "text/plain",
    lastModified: 123,
});
assert.strictEqual(file instanceof Blob, true);
assert.strictEqual(file instanceof File, true);
assert.strictEqual(file.name, "greeting.txt");
assert.strictEqual(file.size, 5);
assert.strictEqual(file.type, "text/plain");
assert.strictEqual(file.lastModified, 123);
assert.strictEqual(await file.text(), "hello");
assert.strictEqual(Object.prototype.toString.call(file), "[object File]");
assert.strictEqual(file[Symbol.toStringTag], "File");
assert.strictEqual(new File([], 123).name, "123");
assert.throws(() => new File(), { code: "ERR_MISSING_ARGS" });

const objectURL = URLClass.createObjectURL(new Blob(["payload"]));
assert.strictEqual(objectURL.startsWith("blob:nodedata:"), true);
assert.strictEqual(resolveObjectURL(objectURL).size, 7);
URLClass.revokeObjectURL(objectURL);
assert.strictEqual(resolveObjectURL(objectURL), undefined);
assert.strictEqual(resolveObjectURL("not a blob url"), undefined);

process.stdout.write("buffer-extra-ok\n");
