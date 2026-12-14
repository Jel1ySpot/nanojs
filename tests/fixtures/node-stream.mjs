// node:stream behavioral fixture. Runs with nanojs and, for comparison, with
// Node's native implementation; no assertion helper module is imported.
import Stream, {
    Readable,
    Writable,
    Duplex,
    Transform,
    PassThrough,
    pipeline,
    finished,
} from "node:stream";
import * as streamPromises from "node:stream/promises";

function fail(message) {
    throw new Error("node:stream: " + message);
}

function deepEqual(left, right, path) {
    path = path || "value";
    if (left === right) return;
    if (typeof left !== typeof right) fail(path + ": type mismatch");
    if (left === null || right === null) fail(path + ": null mismatch");
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right)) fail(path + ": array mismatch");
        if (left.length !== right.length) {
            fail(path + ": length " + left.length + " !== " + right.length);
        }
        for (let index = 0; index < left.length; index += 1) {
            deepEqual(left[index], right[index], path + "[" + index + "]");
        }
        return;
    }
    if (typeof left === "object") {
        const leftKeys = Object.keys(left);
        const rightKeys = Object.keys(right);
        if (leftKeys.length !== rightKeys.length) fail(path + ": key count mismatch");
        for (const key of leftKeys) deepEqual(left[key], right[key], path + "." + key);
        return;
    }
    fail(path + ": " + String(left) + " !== " + String(right));
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail((message || "equality") + ": " + String(actual) + " !== " + String(expected));
    }
}

function assertDeep(actual, expected, message) {
    try {
        deepEqual(actual, expected);
    } catch (error) {
        fail((message || "deep equality") + ": " + error.message);
    }
}

function assertTruthy(value, message) {
    if (!value) fail(message || "expected a truthy value");
}

function once(emitter, event) {
    return new Promise((resolve, reject) => {
        const onEvent = (...args) => {
            cleanup();
            resolve(args.length > 1 ? args : args[0]);
        };
        const onError = (error) => {
            cleanup();
            reject(error);
        };
        function cleanup() {
            emitter.removeListener(event, onEvent);
            emitter.removeListener("error", onError);
        }
        emitter.on(event, onEvent);
        emitter.on("error", onError);
    });
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

let completed = false;
const watchdog = setTimeout(() => {
    if (!completed) {
        process.stderr.write("node:stream fixture timed out\n");
        process.exitCode = 1;
    }
}, 5000);

async function testExports() {
    assertEqual(typeof Stream, "function", "default export is the Stream constructor");
    assertEqual(Stream.Readable, Readable, "default.Readable");
    assertEqual(Stream.Writable, Writable, "default.Writable");
    assertEqual(Stream.PassThrough, PassThrough, "default.PassThrough");
    assertEqual(typeof pipeline, "function", "pipeline export");
    assertEqual(typeof finished, "function", "finished export");
    assertEqual(typeof streamPromises.pipeline, "function", "promises.pipeline export");
    assertEqual(typeof streamPromises.finished, "function", "promises.finished export");
    assertEqual(typeof Readable.from, "function", "Readable.from");
    assertEqual(typeof new Readable({ read() {} })[Symbol.asyncIterator], "function", "async iterator");
    const duplex = new PassThrough();
    assertTruthy(duplex instanceof Readable, "Duplex is Readable");
    assertTruthy(duplex instanceof Writable, "Duplex is Writable");
    class Input extends Readable {}
    class Output extends Writable {}
    assertEqual(duplex instanceof Input, false, "unrelated readable subclass");
    assertEqual(duplex instanceof Output, false, "unrelated writable subclass");
    assertTruthy(new Input() instanceof Input, "own readable subclass");
    assertTruthy(new Output() instanceof Output, "own writable subclass");
    assertEqual({ _readableState: {} } instanceof Readable, false, "fake readable state");
    assertEqual({ _writableState: {} } instanceof Writable, false, "fake writable state");
    assertTruthy(duplex instanceof Transform, "PassThrough is Transform");
}

async function testSubclassing() {
    class SocketLike extends Duplex {
        constructor() {
            super({
                allowHalfOpen: false,
                read() {},
                write(chunk, encoding, callback) {
                    callback();
                },
                final(callback) {
                    callback();
                },
                destroy(error, callback) {
                    callback(error);
                },
            });
        }
    }
    const socket = new SocketLike();
    assertTruthy(socket instanceof Duplex, "subclass instanceof Duplex");
    assertTruthy(socket instanceof Readable, "subclass instanceof Readable");
    assertTruthy(socket instanceof Writable, "subclass instanceof Writable");
    const finishPromise = once(socket, "finish");
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk.toString()));
    socket.push(Buffer.from("x"));
    socket.push(null);
    await once(socket, "end");
    await finishPromise;
    assertDeep(chunks, ["x"], "subclass readable data");

    class MessageLike extends Readable {
        constructor() {
            super({ read() {} });
            this.push("m");
            this.push(null);
        }
    }
    const message = new MessageLike();
    await once(message, "readable");
    assertEqual(message.read().toString(), "m", "Readable subclass constructor push");

    class SinkLike extends Writable {
        constructor() {
            super({
                write(chunk, encoding, callback) {
                    callback();
                },
            });
        }
    }
    const sink = new SinkLike();
    sink.end("z");
    await once(sink, "finish");
    assertEqual(sink.writableFinished, true, "Writable subclass finish");
}

async function testWritableBackpressureAndFlush() {
    const seen = [];
    let finalCalled = false;
    const writable = new Writable({
        highWaterMark: 2,
        write(chunk, encoding, callback) {
            setTimeout(() => {
                seen.push(chunk.toString());
                callback();
            }, 1);
        },
        final(callback) {
            finalCalled = true;
            callback();
        },
    });
    assertEqual(writable.write("ab"), false, "first write applies backpressure");
    assertEqual(writable.write("cd"), false, "second write applies backpressure");
    await once(writable, "drain");
    const finishPromise = once(writable, "finish");
    writable.end("ef");
    await finishPromise;
    assertDeep(seen, ["ab", "cd", "ef"], "writes stay ordered through _final");
    assertTruthy(finalCalled, "final hook ran");
    assertEqual(writable.writableFinished, true, "writableFinished");
    if (!writable.closed) await once(writable, "close");
}

async function testWritableSyncCallbacksAndCork() {
    const seen = [];
    const writable = new Writable({
        write(chunk, encoding, callback) {
            seen.push(chunk.toString());
            callback();
        },
    });
    writable.cork();
    writable.write("a");
    writable.write("b");
    assertDeep(seen, [], "cork buffers");
    writable.uncork();
    await delay(5);
    assertDeep(seen, ["a", "b"], "uncork flushes in order");
    writable.end();
    await once(writable, "finish");
}

async function testWritableErrorOnce() {
    let errors = 0;
    let closes = 0;
    const writable = new Writable({
        highWaterMark: 1,
        write(chunk, encoding, callback) {
            callback(new Error("boom"));
        },
    });
    writable.on("error", () => {
        errors += 1;
    });
    const closePromise = new Promise((resolve) => {
        writable.on("close", () => {
            closes += 1;
            resolve();
        });
    });
    writable.write("a");
    writable.write("b");
    await closePromise;
    assertEqual(errors, 1, "error emitted once");
    assertEqual(closes, 1, "close emitted once");
}

async function testWriteAfterEnd() {
    const writable = new Writable({
        write(chunk, encoding, callback) {
            callback();
        },
    });
    writable.end();
    await once(writable, "finish");
    const error = await new Promise((resolve) => {
        assertEqual(
            writable.write("late", (writeError) => resolve(writeError)),
            false,
            "late write returns false",
        );
    });
    assertEqual(error.code, "ERR_STREAM_WRITE_AFTER_END", "late write code");
}

async function testDestroyPendingWrites() {
    let errors = 0;
    let closes = 0;
    const writable = new Writable({
        highWaterMark: 1,
        write(chunk, encoding, callback) {
            void callback;
        },
    });
    writable.on("error", () => {
        errors += 1;
    });
    writable.on("close", () => {
        closes += 1;
    });
    writable.write("a");
    writable.write("b");
    writable.destroy(new Error("stop"));
    await once(writable, "error");
    if (!writable.closed) await once(writable, "close");
    assertEqual(errors, 1, "destroy error once");
    assertEqual(closes, 1, "destroy close once");
    assertEqual(writable.destroyed, true, "destroyed");
    assertEqual(writable.closed, true, "closed");
}

async function testReadablePausedAndEncoding() {
    const readable = new Readable({ read() {} });
    readable.setEncoding("utf8");
    const endPromise = once(readable, "end");
    readable.push(Buffer.from([0xc3]));
    readable.push(Buffer.from([0xa9, 0x21]));
    readable.push(null);
    await once(readable, "readable");
    assertEqual(readable.read(), "\u00e9!", "UTF-8 split across pushes");
    assertEqual(readable.read(), null, "EOF read");
    await endPromise;
    assertEqual(readable.readableEnded, true, "readableEnded");
}

async function testReadableListenerStartsRead() {
    let readCalls = 0;
    const chunks = [];
    const readable = new Readable({
        objectMode: true,
        read() {
            readCalls += 1;
            if (readCalls === 1) {
                setImmediate(() => {
                    readable.push("one");
                    readable.push("two");
                    readable.push(null);
                });
            }
        },
    });
    const endPromise = once(readable, "end");
    let readableEvents = 0;
    readable.on("readable", () => {
        readableEvents += 1;
        let chunk;
        while ((chunk = readable.read()) !== null) chunks.push(chunk);
    });
    await endPromise;
    assertTruthy(readCalls > 0, "readable listener starts _read");
    assertDeep(chunks, ["one", "two"], "readable listener drains pushed chunks");
    assertTruthy(readableEvents > 0, "readable event emitted");
}

async function testReadableEofAndOnce() {
    const order = [];
    const readable = new Readable({
        objectMode: true,
        read() {
            readable.push(null);
        },
    });
    const endPromise = once(readable, "end");
    readable.once("readable", () => {
        order.push("readable");
        assertEqual(readable.read(), null, "EOF readable read");
    });
    readable.on("end", () => order.push("end"));
    await endPromise;
    assertDeep(order, ["readable", "end"], "EOF readable precedes end");
}

async function testReadableListenerPausesDataFlow() {
    let readCalls = 0;
    const readable = new Readable({
        objectMode: true,
        read() {
            readCalls += 1;
            if (readCalls === 1) {
                setImmediate(() => {
                    readable.push("a");
                    readable.push(null);
                });
            }
        },
    });
    const data = [];
    let readableEvents = 0;
    const onreadable = () => {
        readableEvents += 1;
    };
    readable.addListener("readable", onreadable);
    readable.on("data", (chunk) => data.push(chunk));
    await delay(5);
    assertDeep(data, [], "data stays paused while a readable listener is installed");
    assertTruthy(readableEvents > 0, "readable emitted while data paused");
    const endPromise = once(readable, "end");
    readable.removeListener("readable", onreadable);
    await endPromise;
    assertDeep(data, ["a"], "removing the last readable listener resumes data flow");
}

async function testReadZeroDoesNotConsume() {
    const readable = new Readable({ objectMode: true, read() {} });
    readable.push("x");
    assertEqual(readable.read(0), null, "read(0) returns null");
    assertEqual(readable.readableLength, 1, "read(0) does not consume buffered data");
    assertEqual(readable.read(), "x", "buffered data remains readable");
}

async function testReadableFlowingAndPause() {
    const chunks = [];
    const readable = new Readable({ read() {} });
    const endPromise = once(readable, "end");
    readable.push("a");
    readable.on("data", (chunk) => {
        chunks.push(chunk.toString());
        readable.pause();
    });
    await delay(5);
    assertDeep(chunks, ["a"], "pause stops flow");
    readable.push("b");
    readable.push(null);
    readable.resume();
    await endPromise;
    assertDeep(chunks, ["a", "b"], "resume continues flow");
}

async function testReadableFrom() {
    const out = [];
    for await (const chunk of Readable.from(["a", "b", "c"])) out.push(chunk);
    assertDeep(out, ["a", "b", "c"], "Readable.from sync iterable");

    async function* generate() {
        yield "x";
        await Promise.resolve();
        yield "y";
    }
    const asyncOut = [];
    for await (const chunk of Readable.from(generate())) asyncOut.push(chunk);
    assertDeep(asyncOut, ["x", "y"], "Readable.from async iterable");
}

async function testPassThroughPipe() {
    const pass = new PassThrough();
    const out = [];
    const sink = new Writable({
        write(chunk, encoding, callback) {
            out.push(chunk.toString());
            callback();
        },
    });
    pass.pipe(sink);
    pass.write("a");
    pass.end("b");
    await once(sink, "finish");
    assertDeep(out, ["a", "b"], "PassThrough preserves chunks");
}

async function testTransform() {
    const transform = new Transform({
        transform(chunk, encoding, callback) {
            callback(null, Buffer.from(chunk.toString().toUpperCase()));
        },
    });
    const out = [];
    const sink = new Writable({
        objectMode: true,
        write(chunk, encoding, callback) {
            out.push(chunk.toString());
            callback();
        },
    });
    transform.pipe(sink);
    transform.write("ab");
    transform.end("cd");
    await once(sink, "finish");
    assertDeep(out, ["AB", "CD"], "Transform output chunks");
}

async function testPipelineBackpressure() {
    const received = [];
    const source = new Readable({ highWaterMark: 2, read() {} });
    for (let index = 0; index < 6; index += 1) source.push(Buffer.from("c" + index));
    source.push(null);
    const sink = new Writable({
        highWaterMark: 2,
        write(chunk, encoding, callback) {
            setTimeout(() => {
                received.push(chunk.toString());
                callback();
            }, 1);
        },
    });
    await streamPromises.pipeline(source, sink);
    assertDeep(received, ["c0", "c1", "c2", "c3", "c4", "c5"], "pipeline ordering");
    assertEqual(sink.writableFinished, true, "pipeline finished sink");
}

async function testPipelineCallbackAndFinished() {
    const out = [];
    const sink = new Writable({
        write(chunk, encoding, callback) {
            out.push(chunk.toString());
            callback();
        },
    });
    await new Promise((resolve, reject) => {
        pipeline(Readable.from(["p", "q"]), sink, (error) => {
            if (error) reject(error);
            else resolve();
        });
    });
    assertDeep(out, ["p", "q"], "pipeline callback");

    const writable = new Writable({
        write(chunk, encoding, callback) {
            callback();
        },
    });
    const done = streamPromises.finished(writable);
    writable.end("z");
    await done;
    assertEqual(writable.writableFinished, true, "finished promise");

    const failing = new Writable({
        write(chunk, encoding, callback) {
            callback(new Error("nope"));
        },
    });
    let caught = null;
    const failed = streamPromises.finished(failing);
    failing.write("trigger");
    try {
        await failed;
    } catch (error) {
        caught = error;
    }
    assertEqual(caught && caught.message, "nope", "finished rejects on error");
}

async function testDuplexHalfOpen() {
    const duplex = new Duplex({
        allowHalfOpen: false,
        read() {},
        write(chunk, encoding, callback) {
            callback();
        },
    });
    const finishPromise = once(duplex, "finish");
    duplex.push(null);
    duplex.resume();
    await once(duplex, "end");
    await finishPromise;
    assertEqual(duplex.writableEnded, true, "allowHalfOpen false closes writable side");
}

async function testObjectMode() {
    const values = [];
    const writable = new Writable({
        objectMode: true,
        write(chunk, encoding, callback) {
            values.push(chunk);
            callback();
        },
    });
    writable.write({ a: 1 });
    writable.write([1, 2]);
    writable.end("last");
    await once(writable, "finish");
    assertDeep(values, [{ a: 1 }, [1, 2], "last"], "object mode");
}

(async () => {
    const tests = [
        testExports,
        testSubclassing,
        testWritableBackpressureAndFlush,
        testWritableSyncCallbacksAndCork,
        testWritableErrorOnce,
        testWriteAfterEnd,
        testDestroyPendingWrites,
        testReadablePausedAndEncoding,
        testReadableListenerStartsRead,
        testReadableEofAndOnce,
        testReadableListenerPausesDataFlow,
        testReadZeroDoesNotConsume,
        testReadableFlowingAndPause,
        testReadableFrom,
        testPassThroughPipe,
        testTransform,
        testPipelineBackpressure,
        testPipelineCallbackAndFinished,
        testDuplexHalfOpen,
        testObjectMode,
    ];
    for (const test of tests) await test();
    process.stdout.write("node:stream fixture passed\n");
    completed = true;
    clearTimeout(watchdog);
    setTimeout(() => {}, 20);
})().catch((error) => {
    completed = true;
    clearTimeout(watchdog);
    process.stderr.write(String(error && error.stack ? error.stack : error) + "\n");
    process.exitCode = 1;
});
