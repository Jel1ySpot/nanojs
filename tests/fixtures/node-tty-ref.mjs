import { ReadStream } from "node:tty";

function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + String(expected) + ", received " + String(actual));
    }
}

assertEqual(typeof ReadStream.prototype.ref, "function", "ReadStream ref method");
assertEqual(typeof ReadStream.prototype.unref, "function", "ReadStream unref method");
assertEqual(typeof process.stdin.ref, "function", "process.stdin ref method");
assertEqual(typeof process.stdin.unref, "function", "process.stdin unref method");
assertEqual(process.stdin.ref(), process.stdin, "process.stdin ref identity");
assertEqual(process.stdin.unref(), process.stdin, "process.stdin unref identity");
process.stdin.ref();

const mode = process.env.NJS_TTY_REF_MODE;
assert(
    mode === "unref" || mode === "ref" || mode === "replace",
    "NJS_TTY_REF_MODE must be unref, ref, or replace",
);

const identity = new ReadStream(0);
assertEqual(identity.ref, ReadStream.prototype.ref, "ref method identity");
assertEqual(identity.unref, ReadStream.prototype.unref, "unref method identity");
assertEqual(identity.ref(), identity, "ref returns the stream");
assertEqual(identity.unref(), identity, "unref returns the stream");
assertEqual(identity.ref(), identity, "repeated ref returns the stream");
assertEqual(identity.unref(), identity, "unref before read records the next read state");
assertEqual(identity._njsReadId, 0, "ref/unref must not start I/O by themselves");

if (mode === "replace") {
    const first = new ReadStream(0);
    const second = new ReadStream(0);
    first.unref();
    second.unref();
    first.on("error", (error) => {
        process.stderr.write("tty first error: " + (error && error.stack || error) + "\n");
        process.exit(3);
    });
    second.on("error", (error) => {
        process.stderr.write("tty second error: " + (error && error.stack || error) + "\n");
        process.exit(3);
    });

    // Start two native reads synchronously. The second replaces the first
    // fd slot, so the first generation is stale before either task is polled.
    first._read();
    const firstId = first._njsReadId;
    second._read();
    const secondId = second._njsReadId;
    assert(firstId !== 0, "first read must have started");
    assert(secondId !== 0, "second read must have started");
    assert(firstId !== secondId, "replacement must use a new generation");
    assertEqual(
        globalThis.njs.tty._setReadRef(0, firstId, true),
        false,
        "stale generation must not touch the replacement read",
    );
    // Same guard through the public method. With only the second stream's
    // unref task left, the process must exit without waiting for input.
    first.ref();
    process.stdout.write("REF-REPLACE-READY\n");
} else {
    const stream = new ReadStream(0);
    stream.unref();
    stream.on("error", (error) => {
        process.stderr.write("tty ref stream error: " + (error && error.stack || error) + "\n");
        process.exit(3);
    });
    stream.on("data", (chunk) => {
        const text = Buffer.from(chunk).toString("utf8").trim();
        if (text !== "ref-input") {
            process.stderr.write("unexpected data: " + JSON.stringify(text) + "\n");
            process.exit(4);
        }
        process.stdout.write("GOT:" + text + "\n");
        process.exit(0);
    });

    // The data listener starts the read on the next tick. The read is unref'ed
    // because of the earlier unref(); the callback below observes the real
    // generation and either lets the process exit or flips that exact task.
    process.nextTick(() => {
        assert(stream._njsReadId !== 0, "a real read must be pending");
        if (mode === "ref") stream.ref();
        process.stdout.write(mode === "ref" ? "REF-REF-READY\n" : "REF-UNREF-READY\n");
    });
}
