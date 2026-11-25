import tty, { ReadStream, WriteStream, isatty } from "node:tty";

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

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

assertEqual(typeof tty.isatty, "function", "isatty export");
assertEqual(tty.ReadStream, ReadStream, "ReadStream export");
assertEqual(tty.WriteStream, WriteStream, "WriteStream export");
assertEqual(isatty(-1), false, "negative fd");
assertEqual(isatty(1.5), false, "fractional fd");
assertEqual(isatty("1"), false, "string fd");
assertEqual(isatty(999999), false, "closed fd");

const input = new ReadStream(0);
assertEqual(input.fd, 0, "ReadStream fd");
assertEqual(input.isTTY, isatty(0), "ReadStream isTTY");
assertEqual(typeof input.on, "function", "ReadStream is a stream");
assertEqual(typeof input.isRaw, "boolean", "isRaw starts false");
assertEqual(input.isRaw, false, "isRaw initial value");

const output = new WriteStream(1);
assertEqual(output.fd, 1, "WriteStream fd");
assertEqual(output.isTTY, isatty(1), "WriteStream isTTY");
assertEqual(typeof output.write, "function", "WriteStream is writable");
assertEqual(output.getColorDepth({ TERM: "dumb" }), 1, "color depth dumb");
assertEqual(output.getColorDepth({ TERM: "xterm-256color" }), 8, "color depth 256");
assertEqual(output.getColorDepth({ COLORTERM: "truecolor" }), 24, "color depth truecolor");
assertEqual(output.getColorDepth({ NO_COLOR: "1", COLORTERM: "truecolor" }), 1, "color depth NO_COLOR");
assertEqual(output.hasColors(24, { COLORTERM: "truecolor" }), true, "hasColors truecolor");
assertEqual(output.hasColors(24, { TERM: "dumb" }), false, "hasColors dumb");
assert(Object.hasOwn(WriteStream.prototype, "isTTY"), "prototype isTTY");
assertEqual(typeof WriteStream.prototype.isTTY, "boolean", "prototype isTTY type");
assert(Object.hasOwn(WriteStream.prototype, "_refreshSize"), "prototype _refreshSize");
assertEqual(typeof WriteStream.prototype._refreshSize, "function", "_refreshSize type");

assert(process.stdin instanceof ReadStream, "process.stdin is a ReadStream");
assert(process.stdout instanceof WriteStream, "process.stdout is a WriteStream");
assert(process.stderr instanceof WriteStream, "process.stderr is a WriteStream");
assertEqual(process.stdout.isTTY, isatty(1), "process.stdout.isTTY");

await new Promise((resolve, reject) => {
    output.write("tty-write-ok\n", (error) => error ? reject(error) : resolve());
});

if (!isatty(0)) {
    let rawError = null;
    try {
        input.setRawMode(true);
    } catch (caught) {
        rawError = caught;
    }
    assert(rawError && rawError.code === "ERR_TTY_INVALID_FD", "raw mode on non-TTY");
    assertEqual(input.columns, undefined, "non-TTY columns");
    assertEqual(input.rows, undefined, "non-TTY rows");
    const size = output.getWindowSize();
    assert(Array.isArray(size) && size.length === 2, "getWindowSize shape");

    const invalid = new ReadStream(999999);
    const readError = new Promise((resolve) => {
        invalid.once("error", resolve);
        invalid.resume();
    });
    const error = await readError;
    assert(error && error.code === "EBADF", "invalid fd read error: " + (error && error.code));
    invalid.destroy();

    if (!isatty(1)) {
        const refreshError = await new Promise((resolve) => {
            const failed = new WriteStream(1);
            failed.once("error", resolve);
            failed._refreshSize();
        });
        assertEqual(refreshError.code, "ENOTTY", "refresh size error code");
        assertEqual(refreshError.syscall, "getWindowSize", "refresh size error syscall");
    }
}

if (process.env.NJS_TTY_EXPECT_TTY === "1") {
    assertEqual(isatty(0), true, "stdin is a TTY");
    assertEqual(isatty(1), true, "stdout is a TTY");
    assert(process.stdin.columns > 0 || process.stdout.columns > 0, "window columns");
    assert(process.stdin.rows > 0 || process.stdout.rows > 0, "window rows");

    const originalColumns = process.stdout.columns;
    assert(originalColumns === undefined || typeof originalColumns === "number", "columns type");

    process.stdin.setRawMode(true);
    assertEqual(process.stdin.isRaw, true, "raw mode enabled");
    process.stdin.setRawMode(false);
    assertEqual(process.stdin.isRaw, false, "raw mode disabled");

    let resizeSeen = false;
    let inputText = null;
    const finish = () => {
        if (!resizeSeen || inputText === null) return;
        process.stdin.setRawMode(false);
        assertEqual(process.stdout.columns, 120, "PTY resize columns");
        assertEqual(process.stdout.rows, 40, "PTY resize rows");
        process.stdout.write("GOT:" + inputText + "\n");
        process.exit(0);
    };
    process.stdout.on("resize", () => {
        resizeSeen = true;
        process.stdout.write("RESIZE\n");
        finish();
    });

    process.stdin.setRawMode(true);
    process.stdout.write("READY\n");
    process.stdin.once("data", (chunk) => {
        inputText = Buffer.from(chunk).toString("utf8").trim();
        assertEqual(inputText, "hello", "PTY stdin data");
        finish();
    });
    setTimeout(() => {
        if (!resizeSeen) {
            process.stdout.write("NO_RESIZE\n");
            process.exit(3);
        }
    }, 3000);
} else {
    process.stdout.write("tty-ok\n");
}
