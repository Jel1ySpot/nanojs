// node:stream/web, Blob, stream/consumers, string_decoder, and Web bridge
// behavioral fixture. Runs with nanojs and Node 24 as the oracle.
import Stream, { Readable, Writable, Duplex } from "node:stream";
import * as streamWeb from "node:stream/web";
import * as consumers from "node:stream/consumers";
import { StringDecoder } from "node:string_decoder";
import { Blob } from "node:buffer";
import { createRequire } from "node:module";

function writeStdout(text) {
    if (typeof console !== "undefined" && typeof console.log === "function") console.log(text);
    else if (typeof njs !== "undefined" && njs.process && njs.process.stdout) {
        njs.process.stdout.write(text + "\n");
    }
}

function writeStderr(text) {
    if (typeof console !== "undefined" && typeof console.error === "function") console.error(text);
    else if (typeof njs !== "undefined" && njs.process && njs.process.stderr) {
        njs.process.stderr.write(text + "\n");
    }
}

function fail(message) {
    throw new Error("node-stream-gap: " + message);
}

function assertEqual(actual, expected, message) {
    if (!Object.is(actual, expected)) {
        fail((message || "values differ") + ": expected " + String(expected) + ", got " + String(actual));
    }
}

function assertBytes(actual, expected, message) {
    const view = actual instanceof Uint8Array
        ? actual
        : new Uint8Array(actual.buffer || actual, actual.byteOffset || 0, actual.byteLength);
    const wanted = Array.from(expected);
    const seen = Array.from(view);
    if (seen.length !== wanted.length || seen.some((value, index) => value !== wanted[index])) {
        fail((message || "bytes differ") + ": expected [" + wanted + "], got [" + seen + "]");
    }
}

function assertTruthy(value, message) {
    if (!value) fail(message || "expected a truthy value");
}

async function assertRejects(fn, message) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    fail(message || "expected a rejection");
}

function once(emitter, event) {
    return new Promise((resolve, reject) => {
        emitter.once(event, resolve);
        emitter.once("error", reject);
    });
}

async function collectBytes(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks);
}

function testModuleIdentity() {
    const require = createRequire(process.cwd() + "/node-stream-gap.js");
    const cjsStream = require("node:stream");
    const cjsWeb = require("node:stream/web");
    const cjsConsumers = require("node:stream/consumers");
    const cjsDecoder = require("node:string_decoder");
    const cjsBuffer = require("node:buffer");
    assertEqual(cjsStream.Stream, Stream, "CJS/ESM node:stream identity");
    assertEqual(cjsStream.Readable, Readable, "CJS/ESM Readable identity");
    assertEqual(cjsWeb.ReadableStream, streamWeb.ReadableStream, "CJS/ESM ReadableStream identity");
    assertEqual(cjsWeb.WritableStream, streamWeb.WritableStream, "CJS/ESM WritableStream identity");
    assertEqual(cjsConsumers.text, consumers.text, "CJS/ESM consumers text identity");
    assertEqual(cjsConsumers.buffer, consumers.buffer, "CJS/ESM consumers buffer identity");
    assertEqual(cjsDecoder.StringDecoder, StringDecoder, "CJS/ESM StringDecoder identity");
    assertEqual(cjsBuffer.Blob, Blob, "CJS/ESM Blob identity");
    assertEqual(require("stream/web").ReadableStream, streamWeb.ReadableStream, "bare stream/web alias");
    assertEqual(require("string_decoder").StringDecoder, StringDecoder, "bare string_decoder alias");
}

async function testWebStreamModule() {
    assertEqual(typeof streamWeb.ReadableStream, "function", "ReadableStream export");
    assertEqual(typeof streamWeb.WritableStream, "function", "WritableStream export");
    assertEqual(typeof streamWeb.TransformStream, "function", "TransformStream export");
    assertEqual(typeof streamWeb.ByteLengthQueuingStrategy, "function", "ByteLengthQueuingStrategy export");
    assertEqual(typeof streamWeb.CountQueuingStrategy, "function", "CountQueuingStrategy export");

    const hasWinterGlobals = typeof globalThis.ReadableStream !== "undefined";
    assertEqual(hasWinterGlobals, typeof globalThis.Blob !== "undefined", "WinterTC global set is all-or-nothing");
    if (hasWinterGlobals) {
        assertEqual(streamWeb.ReadableStream, globalThis.ReadableStream, "shared global ReadableStream");
        assertEqual(streamWeb.WritableStream, globalThis.WritableStream, "shared global WritableStream");
        assertEqual(streamWeb.TransformStream, globalThis.TransformStream, "shared global TransformStream");
        assertEqual(streamWeb.ByteLengthQueuingStrategy, globalThis.ByteLengthQueuingStrategy, "shared global ByteLengthQueuingStrategy");
        assertEqual(streamWeb.CountQueuingStrategy, globalThis.CountQueuingStrategy, "shared global CountQueuingStrategy");
    } else {
        assertEqual(typeof globalThis.ReadableStream, "undefined", "node-only hides ReadableStream global");
        assertEqual(typeof globalThis.WritableStream, "undefined", "node-only hides WritableStream global");
        assertEqual(typeof globalThis.TransformStream, "undefined", "node-only hides TransformStream global");
        assertEqual(typeof globalThis.ByteLengthQueuingStrategy, "undefined", "node-only hides ByteLengthQueuingStrategy global");
        assertEqual(typeof globalThis.CountQueuingStrategy, "undefined", "node-only hides CountQueuingStrategy global");
    }

    const strategy = new streamWeb.ByteLengthQueuingStrategy({ highWaterMark: 4 });
    assertEqual(strategy.size({ byteLength: 3 }), 3, "byte length strategy size");
    assertEqual(strategy.highWaterMark, 4, "byte length strategy highWaterMark");

    const readable = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue("a");
            controller.enqueue("b");
            controller.close();
        },
    });
    const reader = readable.getReader();
    assertEqual((await reader.read()).value, "a", "web read 1");
    assertEqual((await reader.read()).value, "b", "web read 2");
    assertEqual((await reader.read()).done, true, "web read done");
    reader.releaseLock();

    const written = [];
    const writable = new streamWeb.WritableStream({
        write(chunk) {
            written.push(chunk);
        },
    });
    const writer = writable.getWriter();
    await writer.write("x");
    await writer.close();
    assertEqual(written.join(""), "x", "web writable sink");

    const transform = new streamWeb.TransformStream({
        transform(chunk, controller) {
            controller.enqueue(chunk + "!");
        },
    });
    const transformWriter = transform.writable.getWriter();
    const transformed = transform.readable.getReader();
    void transformWriter.write("a");
    assertEqual((await transformed.read()).value, "a!", "transform output");
    await transformWriter.close();
    assertEqual((await transformed.read()).done, true, "transform done");

    const cancellable = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue(1);
        },
        cancel(reason) {
            cancellable.cancelReason = reason;
        },
    });
    const cancelReader = cancellable.getReader();
    await cancelReader.read();
    await cancelReader.cancel("stop");
    assertEqual(cancellable.cancelReason, "stop", "web cancel reason");
}

async function testReadableBridges() {
    const source = Readable.from(["a", "b"]);
    const web = Readable.toWeb(source);
    assertTruthy(web instanceof streamWeb.ReadableStream, "Readable.toWeb type");
    const webReader = web.getReader();
    assertEqual((await webReader.read()).value, "a", "toWeb first");
    assertEqual((await webReader.read()).value, "b", "toWeb second");
    assertEqual((await webReader.read()).done, true, "toWeb done");

    const cancellable = new Readable({
        read() {
            this.push(Buffer.from("never"));
        },
    });
    const cancelWeb = Readable.toWeb(cancellable);
    const cancelReader = cancelWeb.getReader();
    await cancelReader.cancel("cancelled");
    assertEqual(cancellable.destroyed, true, "toWeb cancel destroys stream");

    const erroring = new Readable({
        read() {
            this.destroy(new Error("boom"));
        },
    });
    const errorWeb = Readable.toWeb(erroring);
    const errorReader = errorWeb.getReader();
    const readError = await assertRejects(() => errorReader.read(), "toWeb error propagates");
    assertEqual(readError.message, "boom", "toWeb error message");

    const webSource = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array([0x68, 0x69]));
            controller.enqueue("!");
            controller.close();
        },
    });
    const nodeReadable = Readable.fromWeb(webSource);
    assertEqual(nodeReadable.readableObjectMode, false, "fromWeb objectMode default");
    assertEqual((await collectBytes(nodeReadable)).toString(), "hi!", "fromWeb data");

    const objectSource = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue({ n: 1 });
            controller.close();
        },
    });
    const objectNode = Readable.fromWeb(objectSource, { objectMode: true });
    const values = [];
    for await (const value of objectNode) values.push(value.n);
    assertEqual(JSON.stringify(values), "[1]", "fromWeb objectMode");

    const cancelledWeb = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue("x");
        },
        cancel() {
            cancelledWeb.cancelled = true;
        },
    });
    const cancelledNode = Readable.fromWeb(cancelledWeb);
    await cancelledNode.destroy();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEqual(cancelledWeb.cancelled, true, "fromWeb destroy cancels web stream");

    const premature = new Readable({ read() {} });
    const prematureWeb = Readable.toWeb(premature);
    const prematureReader = prematureWeb.getReader();
    const pendingRead = prematureReader.read();
    premature.destroy();
    const abort = await assertRejects(() => pendingRead, "toWeb close rejects pending read");
    assertEqual(abort.code, "ABORT_ERR", "toWeb premature close code");
}

async function testWritableBridges() {
    const received = [];
    const sink = new Writable({
        write(chunk, encoding, callback) {
            received.push(Buffer.from(chunk).toString());
            callback();
        },
    });
    const webWritable = Writable.toWeb(sink);
    assertTruthy(webWritable instanceof streamWeb.WritableStream, "Writable.toWeb type");
    const writer = webWritable.getWriter();
    await writer.write("one");
    await writer.write("two");
    await writer.close();
    assertEqual(received.join("|"), "one|two", "toWeb sink data");
    assertEqual(sink.writableFinished, true, "toWeb ends the Node stream");

    const webSink = [];
    const webWritableTarget = new streamWeb.WritableStream({
        write(chunk) {
            webSink.push(Buffer.from(chunk).toString());
        },
    });
    const nodeWritable = Writable.fromWeb(webWritableTarget);
    assertEqual(nodeWritable.writableObjectMode, false, "fromWeb writable objectMode default");
    await new Promise((resolve, reject) => {
        nodeWritable.write("x", (error) => (error ? reject(error) : resolve()));
    });
    await new Promise((resolve, reject) => nodeWritable.end((error) => (error ? reject(error) : resolve())));
    assertEqual(webSink.join(""), "x", "fromWeb web sink");

    const abortTarget = new streamWeb.WritableStream({});
    const abortNode = Writable.fromWeb(abortTarget);
    abortNode.on("error", () => {});
    await abortNode.destroy(new Error("abort-node"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEqual(abortNode.destroyed, true, "fromWeb destroy");
}

async function testDuplexBridges() {
    const duplex = new Duplex({
        read() {},
        write(chunk, encoding, callback) {
            duplex.written = (duplex.written || "") + Buffer.from(chunk).toString();
            callback();
        },
    });
    const webPair = Duplex.toWeb(duplex);
    assertTruthy(webPair.readable instanceof streamWeb.ReadableStream, "Duplex.toWeb readable");
    assertTruthy(webPair.writable instanceof streamWeb.WritableStream, "Duplex.toWeb writable");
    const pairWriter = webPair.writable.getWriter();
    const pairReader = webPair.readable.getReader();
    await pairWriter.write("p");
    duplex.push(Buffer.from("r"));
    duplex.push(null);
    await pairWriter.close();
    assertEqual(duplex.written, "p", "Duplex.toWeb writable path");
    assertEqual(Buffer.from((await pairReader.read()).value).toString(), "r", "Duplex.toWeb readable path");
    assertEqual((await pairReader.read()).done, true, "Duplex.toWeb readable done");

    const transform = new streamWeb.TransformStream({
        transform(chunk, controller) {
            controller.enqueue(Buffer.from(chunk).toString().toUpperCase());
        },
    });
    const fromWeb = Duplex.fromWeb({ readable: transform.readable, writable: transform.writable });
    assertEqual(fromWeb.readable, true, "Duplex.fromWeb readable flag");
    assertEqual(fromWeb.writable, true, "Duplex.fromWeb writable flag");
    const collected = collectBytes(fromWeb);
    fromWeb.write("a");
    fromWeb.end("b");
    const text = (await collected).toString();
    assertEqual(text, "AB", "Duplex.fromWeb round trip");
}

async function testBlob() {
    assertEqual(typeof Blob, "function", "Blob export");
    if (typeof globalThis.Blob !== "undefined") {
        assertEqual(Blob, globalThis.Blob, "shared global Blob");
    } else {
        assertEqual(typeof globalThis.Blob, "undefined", "node-only hides Blob global");
    }
    const view = new Uint8Array([9, 1, 2, 3, 9]);
    const blob = new Blob([view.subarray(1, 4), "x", new Blob(["y"])], { type: "Text/Plain" });
    assertEqual(blob.size, 5, "Blob size");
    assertEqual(blob.type, "text/plain", "Blob type normalization");
    assertEqual(new Blob([], { type: "bad\u0001type" }).type, "", "Blob invalid type");
    assertEqual(Object.prototype.toString.call(blob), "[object Blob]", "Blob toStringTag");

    view[1] = 99;
    assertEqual(await blob.text(), "\u0001\u0002\u0003xy", "Blob immutable copy");
    assertBytes(await blob.bytes(), [1, 2, 3, 120, 121], "Blob bytes");
    const arrayBuffer = await blob.arrayBuffer();
    assertEqual(arrayBuffer.byteLength, 5, "Blob arrayBuffer length");
    assertBytes(new Uint8Array(arrayBuffer), [1, 2, 3, 120, 121], "Blob arrayBuffer bytes");

    assertEqual(blob.slice(1, -1).size, 3, "Blob slice positive");
    assertEqual(blob.slice(-2).size, 2, "Blob slice negative start");
    assertEqual(blob.slice(2, 1).size, 0, "Blob slice inverted");
    assertEqual(blob.slice(0, 0, "Y/Z").type, "y/z", "Blob slice type");

    const stream = blob.stream();
    assertTruthy(stream instanceof streamWeb.ReadableStream, "Blob.stream type");
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    assertTruthy(chunks.length >= 1, "Blob.stream chunks");
    assertBytes(Buffer.concat(chunks), [1, 2, 3, 120, 121], "Blob.stream bytes");

    assertEqual((await new Blob([]).arrayBuffer()).byteLength, 0, "empty Blob");
    assertEqual(new Blob([new Uint8Array([1, 2])]).size, 2, "Blob accepts a single view");
    assertEqual((await assertRejects(() => Promise.reject(new Blob("nope")))).code, "ERR_INVALID_ARG_TYPE", "Blob rejects string sources");
}

async function testStringDecoder() {
    const utf8 = new StringDecoder("utf8");
    assertEqual(utf8.write(Buffer.from([0xc3])), "", "utf8 holds lead byte");
    assertEqual(utf8.write(Buffer.from([0xa9, 0x41])), "\u00e9A", "utf8 completes sequence");
    assertEqual(utf8.end(), "", "utf8 clean end");

    const split = new StringDecoder("utf8");
    assertEqual(split.write(Buffer.from([0xf0, 0x9f])), "", "utf8 four-byte hold 1");
    assertEqual(split.write(Buffer.from([0x98])), "", "utf8 four-byte hold 2");
    assertEqual(split.write(Buffer.from([0x80])), "\u{1f600}", "utf8 four-byte complete");
    assertEqual(split.lastNeed, 0, "utf8 lastNeed after complete");
    assertEqual(split.end(), "", "utf8 end after complete");

    const partial = new StringDecoder("utf8");
    partial.write(Buffer.from([0xf0, 0x9f]));
    assertEqual(partial.lastNeed, 2, "utf8 lastNeed");
    assertEqual(partial.lastTotal, 4, "utf8 lastTotal");
    assertTruthy(partial.lastChar.length >= 2, "utf8 lastChar length");
    assertEqual(partial.end(), "\ufffd", "utf8 end flushes replacement");

    const bad = new StringDecoder("utf8");
    assertEqual(bad.write(Buffer.from([0xff, 0xfe, 0x41])), "\ufffd\ufffdA", "utf8 invalid bytes");
    assertEqual(bad.end(), "", "utf8 invalid end");

    const euro = new StringDecoder("utf8");
    assertEqual(euro.end(Buffer.from([0xe2, 0x82, 0xac])), "\u20ac", "utf8 end with buffer");

    const utf16 = new StringDecoder("utf16le");
    assertEqual(utf16.write(Buffer.from([0x41])), "", "utf16 holds odd byte");
    assertEqual(utf16.write(Buffer.from([0x00])), "A", "utf16 completes unit");
    assertEqual(utf16.end(Buffer.from([0x42])), "", "utf16 drops odd end byte");

    const b64 = new StringDecoder("base64");
    assertEqual(b64.write(Buffer.from([0xc3])), "", "base64 holds one byte");
    assertEqual(b64.write(Buffer.from([0xa9, 0x41])), "w6lB", "base64 encodes group");
    assertEqual(b64.end(), "", "base64 clean end");
    const b64End = new StringDecoder("base64");
    assertEqual(b64End.end(Buffer.from([0xc3])), "ww==", "base64 end padding");
    const b64urlEnd = new StringDecoder("base64url");
    assertEqual(b64urlEnd.end(Buffer.from([0xc3])), "ww", "base64url end no padding");

    assertEqual(new StringDecoder("latin1").write(Buffer.from([0xc3, 0xa9])), "\u00c3\u00a9", "latin1");
    assertEqual(new StringDecoder("ascii").write(Buffer.from([0xc3, 0x29])), "C)", "ascii");
    assertEqual(new StringDecoder("hex").write(Buffer.from([0xc3, 0xa9, 0x41])), "c3a941", "hex");

    const restart = new StringDecoder("utf8");
    assertEqual(restart.write(Buffer.from([0xc3])), "", "restart hold");
    if (typeof restart.reset === "function") {
        restart.reset();
        assertEqual(restart.write(Buffer.from([0xa9])), "\ufffd", "reset clears pending");
    }
    const textDecoder = new StringDecoder("utf8");
    textDecoder.write(Buffer.from([0xc3]));
    assertEqual(textDecoder.text(Buffer.from([0xa9])), "\ufffd", "text resets pending");

    let unknown = null;
    try {
        new StringDecoder("nope");
    } catch (error) {
        unknown = error;
    }
    assertEqual(unknown && unknown.code, "ERR_UNKNOWN_ENCODING", "unknown encoding code");
}

async function testConsumers() {
    const source = () => Readable.from(
        [Buffer.from("he"), "llo", new Uint8Array([33])],
        { objectMode: false },
    );
    assertEqual(await consumers.text(source()), "hello!", "consumers text");
    assertEqual((await consumers.buffer(source())).toString(), "hello!", "consumers buffer");
    assertEqual(Buffer.from(await consumers.arrayBuffer(source())).toString(), "hello!", "consumers arrayBuffer");
    assertEqual(JSON.stringify(await consumers.json(Readable.from(['{"a":', "1}"]))), '{"a":1}', "consumers json");
    const blob = await consumers.blob(source());
    assertEqual(blob.constructor, Blob, "consumers blob class");
    assertEqual(blob.type, "", "consumers blob type");
    assertEqual(await blob.text(), "hello!", "consumers blob text");

    const web = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue("a");
            controller.enqueue(new Uint8Array([98]));
            controller.close();
        },
    });
    assertEqual(await consumers.text(web), "ab", "consumers web text");
    assertEqual(web.locked, false, "consumers releases web reader");

    let cleaned = false;
    async function* generating() {
        try {
            yield "x";
            yield Buffer.from("y");
        } finally {
            cleaned = true;
        }
    }
    assertEqual(await consumers.text(generating()), "xy", "consumers async iterable");
    assertEqual(cleaned, true, "consumers completes generator");

    let cleanedOnError = false;
    async function* failing() {
        try {
            yield "ok";
            yield { bad: true };
        } finally {
            cleanedOnError = true;
        }
    }
    const objectError = await assertRejects(() => consumers.text(failing()), "consumers rejects object chunk");
    assertEqual(objectError.code, "ERR_INVALID_ARG_TYPE", "consumers object chunk code");
    assertEqual(cleanedOnError, true, "consumers calls iterator.return on error");

    async function* lenient() {
        yield "ok";
        yield { bad: true };
    }
    assertEqual(
        (await consumers.buffer(lenient())).toString(),
        "ok[object Object]",
        "consumers buffer coerces object chunks",
    );

    const utf8 = new streamWeb.ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array([0xe2, 0x82]));
            controller.enqueue(new Uint8Array([0xac]));
            controller.close();
        },
    });
    assertEqual(await consumers.text(utf8), "\u20ac", "consumers UTF-8 across chunks");

    const offsetView = Buffer.from([9, 0x68, 0x69, 9]).subarray(1, 3);
    assertEqual(await consumers.text(Readable.from([offsetView])), "hi", "consumers view offset");
}

let completed = false;
const watchdog = setTimeout(() => {
    if (!completed) {
        writeStderr("node-stream-gap: watchdog timeout");
        if (typeof process !== "undefined" && process && typeof process.exit === "function") {
            process.exit(1);
        }
    }
}, 15000);

(async () => {
    testModuleIdentity();
    await testWebStreamModule();
    await testReadableBridges();
    await testWritableBridges();
    await testDuplexBridges();
    await testBlob();
    await testStringDecoder();
    await testConsumers();
    completed = true;
    clearTimeout(watchdog);
    writeStdout("node-stream-gap: ok");
})().catch((error) => {
    clearTimeout(watchdog);
    writeStderr(error && error.stack ? error.stack : String(error));
    if (typeof process !== "undefined" && process && typeof process.exit === "function") {
        process.exit(1);
    }
    throw error;
});
