// Node 24 compatibility additions for node:stream, node:stream/consumers,
// node:stream/web, and node:timers. Runs under nanojs and Node alike.
import Stream, {
    Readable,
    Writable,
    Duplex,
    addAbortSignal,
    compose,
    destroy,
    duplexPair,
    getDefaultHighWaterMark,
    isErrored,
    promises,
    setDefaultHighWaterMark,
    _isArrayBufferView,
    _isUint8Array,
    _uint8ArrayToBuffer,
} from "node:stream";
import { bytes } from "node:stream/consumers";
import * as streamWeb from "node:stream/web";
import timers from "node:timers";

function fail(message) {
    throw new Error("node-stream-compat: " + message);
}

function assert(condition, message) {
    if (!condition) fail(message || "assertion failed");
}

function assertEqual(actual, expected, message) {
    if (!Object.is(actual, expected)) {
        fail((message || "values differ") + ": expected " + String(expected) + ", got " + String(actual));
    }
}

// The legacy streams used by union inherit Stream and emit data directly.
{
    const source = new Stream();
    const dest = new Stream();
    source.readable = dest.writable = true;
    const calls = [];
    source.pause = () => calls.push("pause");
    source.resume = () => calls.push("resume");
    dest.on("pipe", (input) => assertEqual(input, source, "pipe source"));
    dest.write = (data) => { calls.push(data); return false; };
    dest.end = () => calls.push("end");
    assertEqual(source.pipe(dest), dest, "legacy pipe return value");
    source.emit("data", "hello");
    dest.emit("drain");
    source.emit("end");
    source.emit("close");
    source.emit("data", "late");
    assertEqual(calls.join(), "hello,pause,resume,end", "legacy pipe lifecycle");
    assertEqual(dest.listenerCount("drain"), 0, "pipe cleanup");
    source.pipe(dest, { end: false });
    source.emit("end");
    assertEqual(calls.length, 4, "keep destination open");
}

async function readAll(readable) {
    const parts = [];
    for (;;) {
        const step = await readable.read();
        if (step.done) break;
        parts.push(Buffer.from(step.value));
    }
    return Buffer.concat(parts);
}

async function assertExports() {
    assertEqual(typeof Stream.addAbortSignal, "function", "addAbortSignal export");
    assertEqual(typeof Stream.compose, "function", "compose export");
    assertEqual(typeof Stream.destroy, "function", "destroy export");
    assertEqual(typeof Stream.duplexPair, "function", "duplexPair export");
    assertEqual(typeof Stream.getDefaultHighWaterMark, "function", "getDefaultHighWaterMark export");
    assertEqual(typeof Stream.isErrored, "function", "isErrored export");
    assertEqual(typeof Stream.setDefaultHighWaterMark, "function", "setDefaultHighWaterMark export");
    assertEqual(promises, (await import("node:stream/promises")).default, "promises identity");
    assertEqual(typeof _isArrayBufferView, "function", "_isArrayBufferView export");
    assertEqual(typeof _isUint8Array, "function", "_isUint8Array export");
    assertEqual(typeof _uint8ArrayToBuffer, "function", "_uint8ArrayToBuffer export");
    assert(_isArrayBufferView(new DataView(new ArrayBuffer(1))), "_isArrayBufferView DataView");
    assert(!_isArrayBufferView(new ArrayBuffer(1)), "_isArrayBufferView ArrayBuffer");
    assert(_isUint8Array(new Uint8Array(1)), "_isUint8Array");
    assert(Buffer.isBuffer(_uint8ArrayToBuffer(new Uint8Array([1, 2]))), "_uint8ArrayToBuffer");
    assertEqual(getDefaultHighWaterMark(false), 65536, "byte default highWaterMark");
    assertEqual(getDefaultHighWaterMark(true), 16, "object default highWaterMark");
    setDefaultHighWaterMark(true, 8);
    assertEqual(new Readable({ objectMode: true }).readableHighWaterMark, 8, "setDefaultHighWaterMark");
    setDefaultHighWaterMark(true, 16);
    assertEqual(timers.promises, (await import("node:timers/promises")).default, "timers.promises identity");

    const requiredOwn = (target, names, label) => {
        const own = new Set(Object.getOwnPropertyNames(target));
        for (const name of names) assert(own.has(name), label + " owns " + name);
    };
    requiredOwn(Stream.prototype, ["eventNames", "pipe"], "Stream.prototype");
    requiredOwn(Stream, [
        "_isArrayBufferView", "_isUint8Array", "_uint8ArrayToBuffer", "addAbortSignal",
        "compose", "destroy", "duplexPair", "getDefaultHighWaterMark", "isErrored",
        "promises", "setDefaultHighWaterMark",
    ], "Stream");
    requiredOwn(Readable, ["ReadableState", "_fromList", "wrap"], "Readable");
    requiredOwn(Readable.prototype, [
        "_destroy", "_read", "_undestroy", "closed", "compose", "destroy", "destroyed",
        "drop", "errored", "every", "find", "flatMap", "off", "readable", "readableAborted",
        "readableBuffer", "readableDidRead", "removeAllListeners", "removeListener", "some",
        "take", "wrap",
    ], "Readable.prototype");
    requiredOwn(Writable, ["WritableState"], "Writable");
    requiredOwn(Writable.prototype, [
        "_destroy", "_undestroy", "_writev", "closed", "destroy", "destroyed", "errored",
        "pipe", "writable", "writableAborted", "writableBuffer",
    ], "Writable.prototype");
    requiredOwn(Duplex, ["from"], "Duplex");
    requiredOwn(Duplex.prototype, ["_writev", "destroy", "destroyed", "writable", "writableBuffer"], "Duplex.prototype");
    assertEqual(typeof Readable.ReadableState, "function", "ReadableState");
    assertEqual(typeof Writable.WritableState, "function", "WritableState");
    assertEqual(typeof Readable._fromList, "function", "Readable._fromList");
    assertEqual(typeof Duplex.from, "function", "Duplex.from");
}

async function assertIteratorHelpers() {
    const source = Readable.from([1, 2, 3, 4], { objectMode: true });
    assertEqual(JSON.stringify(await source.drop(1).take(2).toArray()), "[2,3]", "drop/take");
    const mapped = Readable.from([1, 2], { objectMode: true }).flatMap((value) => [value, value * 10]);
    assertEqual(JSON.stringify(await mapped.toArray()), "[1,10,2,20]", "flatMap");
    assertEqual(await Readable.from([1, 2, 3], { objectMode: true }).every((value) => value < 4), true, "every");
    assertEqual(await Readable.from([1, 2, 3], { objectMode: true }).some((value) => value === 2), true, "some");
    assertEqual(await Readable.from([1, 2, 3], { objectMode: true }).find((value) => value > 1), 2, "find");

    const readableBuffer = new Readable({ read() {} });
    readableBuffer.push(Buffer.from("ab"));
    assertEqual(String(readableBuffer.readableBuffer[0]), "ab", "readableBuffer content");
    assertEqual(readableBuffer.readableDidRead, false, "readableDidRead before read");
    readableBuffer.read(1);
    assertEqual(readableBuffer.readableDidRead, true, "readableDidRead after read");
    readableBuffer.destroy();
    assertEqual(readableBuffer.closed, true, "closed after destroy");
    await new Promise((resolve) => readableBuffer.once("close", resolve));
    assertEqual(readableBuffer.closed, true, "closed after close event");
    assertEqual(readableBuffer.readableAborted, true, "readableAborted");
}

async function assertComposition() {
    const pair = duplexPair();
    pair[0].write("pair");
    const pairData = await new Promise((resolve, reject) => {
        pair[1].once("data", (chunk) => resolve(String(chunk)));
        pair[1].once("error", reject);
    });
    assertEqual(pairData, "pair", "duplexPair data");

    const composed = compose(
        Readable.from(["a"]),
        new Stream.PassThrough(),
        new Stream.PassThrough(),
    );
    assertEqual(typeof composed.pipe, "function", "compose duplex");
    const composedText = await new Promise((resolve, reject) => {
        const chunks = [];
        composed.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        composed.on("end", () => resolve(Buffer.concat(chunks).toString()));
        composed.on("error", reject);
    });
    assertEqual(composedText, "a", "compose data");
}

async function assertWebClasses() {
    assertEqual(typeof streamWeb.TextEncoderStream, "function", "TextEncoderStream export");
    assertEqual(typeof streamWeb.TextDecoderStream, "function", "TextDecoderStream export");
    assertEqual(typeof streamWeb.CompressionStream, "function", "CompressionStream export");
    assertEqual(typeof streamWeb.DecompressionStream, "function", "DecompressionStream export");
    assertEqual(typeof streamWeb.ReadableStreamTee, "function", "ReadableStreamTee export");

    const encoder = new streamWeb.TextEncoderStream();
    const encoderWriter = encoder.writable.getWriter();
    const encoderRead = readAll(encoder.readable.getReader());
    await encoderWriter.write("a");
    await encoderWriter.write("\ud83d");
    await encoderWriter.write("\ude00");
    await encoderWriter.close();
    assertEqual((await encoderRead).toString(), "a\u{1f600}", "TextEncoderStream");

    const decoder = new streamWeb.TextDecoderStream();
    const decoderWriter = decoder.writable.getWriter();
    const decoderRead = (async () => {
        const reader = decoder.readable.getReader();
        let text = "";
        for (;;) {
            const step = await reader.read();
            if (step.done) break;
            text += step.value;
        }
        return text;
    })();
    await decoderWriter.write(new Uint8Array([0x61]));
    await decoderWriter.write(new Uint8Array([0xe2, 0x82, 0xac]));
    await decoderWriter.close();
    assertEqual(await decoderRead, "a\u20ac", "TextDecoderStream");

    const input = new Uint8Array([1, 2, 3, 4, 5]);
    for (const format of ["gzip", "deflate", "deflate-raw", "brotli"]) {
        const compressor = new streamWeb.CompressionStream(format);
        const writer = compressor.writable.getWriter();
        const compressedRead = readAll(compressor.readable.getReader());
        await writer.write(input);
        await writer.close();
        const compressed = await compressedRead;

        const decompressor = new streamWeb.DecompressionStream(format);
        const decompressWriter = decompressor.writable.getWriter();
        const outputRead = readAll(decompressor.readable.getReader());
        await decompressWriter.write(compressed);
        await decompressWriter.close();
        assert((await outputRead).equals(Buffer.from(input)), format + " round trip");
    }

    const teeSource = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue("x");
            controller.close();
        },
    });
    const branches = streamWeb.ReadableStreamTee(teeSource);
    assertEqual(branches.length, 2, "ReadableStreamTee branches");
}

async function assertConsumersBytes() {
    const output = await bytes(Readable.from(["ab", Buffer.from("c")]));
    assert(output instanceof Uint8Array, "bytes returns Uint8Array");
    assert(!Buffer.isBuffer(output), "bytes does not return Buffer");
    assertEqual(Buffer.from(output).toString(), "abc", "bytes content");
}

await assertExports();
await assertIteratorHelpers();
await assertComposition();
await assertWebClasses();
await assertConsumersBytes();
process.stdout.write("node-stream-compat: ok\n");
