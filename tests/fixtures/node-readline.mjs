import readline, {
    Interface,
    createInterface,
    cursorTo,
    moveCursor,
    clearLine,
    clearScreenDown,
    emitKeypressEvents,
} from "node:readline";
import { Readable } from "node:stream";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cjsReadline = require("node:readline");

const hasTimers = typeof setTimeout === "function";

function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + JSON.stringify(expected) + ", received " + JSON.stringify(actual));
    }
}

function assertDeep(actual, expected, message) {
    assertEqual(JSON.stringify(actual), JSON.stringify(expected), message);
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeInput() {
    return new Readable({ read() {} });
}

function outputBuffer() {
    return {
        data: "",
        write(chunk) {
            this.data += String(chunk);
            return true;
        },
    };
}

function closeEvent(stream) {
    return new Promise((resolve) => stream.once("close", resolve));
}

assertEqual(readline, cjsReadline, "CJS and ESM default identity");
assertEqual(readline.createInterface, createInterface, "createInterface export");
assertEqual(typeof Interface, "function", "Interface export");
assertEqual(emitKeypressEvents, cjsReadline.emitKeypressEvents, "emitKeypressEvents export");

// The underscore-named editor surface stays on Interface.prototype.
{
    const names = Object.getOwnPropertyNames(Interface.prototype);
    const expected = [
        "_decoder", "_line_buffer", "_oldPrompt", "_previousKey", "_prompt",
        "_questionCallback", "_sawKeyPress", "_sawReturnAt", "_setRawMode",
        "_onLine", "_writeToOutput", "_addHistory", "_refreshLine",
        "_normalWrite", "_insertString", "_tabComplete", "_wordLeft",
        "_wordRight", "_deleteLeft", "_deleteRight", "_deleteWordLeft",
        "_deleteWordRight", "_deleteLineLeft", "_deleteLineRight", "_line",
        "_historyNext", "_historyPrev", "_getDisplayPos", "_getCursorPos",
        "_moveCursor", "_ttyWrite",
    ];
    for (const name of expected) {
        assert(names.includes(name), "Interface.prototype." + name);
    }
}

// Keypress parsing is shared with node:readline's emitKeypressEvents.
if (hasTimers) {
    const input = makeInput();
    const seen = [];
    input.on("keypress", (sequence, key) => {
        seen.push([sequence, key.name, key.ctrl, key.meta, key.shift]);
    });
    emitKeypressEvents(input);
    input.push("a");
    input.push("\x1b[A");
    input.push("\x03");
    await delay(10);
    assertDeep(seen, [
        ["a", "a", false, false, false],
        [null, "up", false, false, false],
        ["\x03", "c", true, false, false],
    ], "keypress events");
    input.destroy();
}

// Terminal editing: insertion, cursor movement, history, and line delivery.
// TERM=dumb disables line editing, so the left-arrow escape is not applied.
{
    const originalTERM = process.env.TERM;
    try {
        for (const [term, expectedLine, editing] of [
            ["xterm-256color", "abXc", true],
            ["dumb", "abcX", false],
        ]) {
            process.env.TERM = term;
            const input = makeInput();
            const output = {
                data: "",
                columns: 80,
                on() {},
                removeListener() {},
                write(chunk) {
                    this.data += String(chunk);
                    return true;
                },
            };
            const lines = [];
            const rl = createInterface({ input, output, terminal: true, prompt: "> " });
            rl.on("line", (line) => lines.push(line));
            input.push("abc");
            input.push("\x1b[D");
            input.push("X");
            input.push("\r");
            await delay(10);
            const label = `TERM=${term}`;
            assertDeep(lines, [expectedLine], "terminal line editing " + label);
            assertDeep(rl.history, [expectedLine], "terminal history " + label);
            assertEqual(
                output.data.includes(expectedLine),
                true,
                "terminal refresh output " + label,
            );
            if (editing) {
                assertEqual(
                    output.data.includes("> " + expectedLine),
                    true,
                    "terminal prompt refresh " + label,
                );
                assertEqual(
                    output.data.includes("\x1b[1D"),
                    true,
                    "terminal cursor-left escape " + label,
                );
                assertEqual(
                    output.data.includes("\x1b[1C"),
                    true,
                    "terminal cursor restore escape " + label,
                );
            } else {
                assertEqual(output.data, expectedLine + "\r\n", "dumb terminal output " + label);
                assertEqual(output.data.includes("\x1b["), false, "dumb terminal has no cursor escapes");
            }
            rl.close();
            input.destroy();
        }
    } finally {
        if (originalTERM === undefined) delete process.env.TERM;
        else process.env.TERM = originalTERM;
    }
}

// CRLF split across chunks, tail line, and explicit close.
{
    const input = makeInput();
    const lines = [];
    const rl = createInterface({ input, terminal: false });
    rl.on("line", (line) => lines.push(line));
    const closed = closeEvent(rl);
    input.push("one\r");
    input.push("\ntwo\rthree\n");
    input.push(Buffer.from([0xe4, 0xbd]));
    input.push(Buffer.from([0xa0, 0x0a]));
    input.push("tail");
    input.push(null);
    await closed;
    assertDeep(lines, ["one", "two", "three", "你", "tail"], "CRLF, UTF-8, and tail lines");
    assertEqual(rl.closed, true, "closed after end");
}

// A lone CR uses the crlfDelay timer; a late LF produces an empty line.
// Without async-io timers a lone CR is held until the next chunk or end.
if (hasTimers) {
    const input = makeInput();
    const lines = [];
    const rl = createInterface({ input, terminal: false });
    rl.on("line", (line) => lines.push(line));
    input.push("solo\r");
    await delay(160);
    assertDeep(lines, ["solo"], "lone CR after crlfDelay");
    input.push("\n");
    await delay(20);
    assertDeep(lines, ["solo", ""], "late LF after timed CR");
    rl.close();
    assertDeep(lines, ["solo", ""], "explicit close discards partial line");
}

// question() consumes the next line and writes its prompt.
{
    const input = makeInput();
    const output = outputBuffer();
    const rl = createInterface({ input, output, terminal: false });
    const lines = [];
    rl.on("line", (line) => lines.push(line));
    const answered = new Promise((resolve) => rl.question("q1? ", resolve));
    input.push("answer\n");
    assertEqual(await answered, "answer", "question callback");
    assertEqual(output.data, "q1? ", "question prompt written");
    assertDeep(lines, [], "question line is not emitted");

    const promise = rl.question("q2? ");
    input.push("promise\n");
    assertEqual(await promise, "promise", "question promise");
    assertEqual(output.data, "q1? q2? ", "second prompt written");
    rl.close();
}

// Async iteration yields lines up to close.
{
    const input = makeInput();
    const rl = createInterface({ input, terminal: false });
    const iterator = rl[Symbol.asyncIterator]();
    input.push("x\ny\n");
    input.push(null);
    const seen = [];
    for await (const line of iterator) seen.push(line);
    assertDeep(seen, ["x", "y"], "async iterator lines");
}

// pause() stops delivery until resume(); delivery is asynchronous.
if (hasTimers) {
    const input = makeInput();
    const lines = [];
    const rl = createInterface({ input, terminal: false });
    rl.on("line", (line) => lines.push(line));
    rl.pause();
    input.push("paused\n");
    await delay(40);
    assertDeep(lines, [], "paused input is not delivered");
    rl.resume();
    await delay(40);
    assertDeep(lines, ["paused"], "resume delivers buffered line");
    rl.close();
}

// Uses after close fail deterministically.
{
    const input = makeInput();
    const rl = createInterface({ input, terminal: false });
    rl.close();
    let error = null;
    try {
        rl.question("late? ", () => {});
    } catch (caught) {
        error = caught;
    }
    assert(error && error.code === "ERR_USE_AFTER_CLOSE", "question after close");
    let promptError = null;
    try {
        rl.prompt();
    } catch (caught) {
        promptError = caught;
    }
    assert(promptError && promptError.code === "ERR_USE_AFTER_CLOSE", "prompt after close");
}

// Cursor helpers write the documented ANSI sequences.
{
    const output = outputBuffer();
    clearLine(output, 0);
    cursorTo(output, 2, 3);
    moveCursor(output, -1, 2);
    clearScreenDown(output);
    assertEqual(output.data, "\x1b[2K\x1b[4;3H\x1b[1D\x1b[2B\x1b[0J", "ANSI cursor helpers");
}

process.stdout.write("readline-ok\n");
