import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";

// Capture the pre-existing global before loading node:console. A node-only
// build has no global console; a WinterTC build keeps the one it created.
const hadGlobalConsole = Object.prototype.hasOwnProperty.call(globalThis, "console");
const previousGlobalConsole = globalThis.console;

const namespace = await import("node:console");
const consoleDefault = namespace.default;
const Console = namespace.Console;

const require = createRequire(import.meta.url);
const cjs = require("node:console");
const bareCjs = require("console");

function fail(message) {
    throw new Error(message);
}
function assert(condition, message) {
    if (!condition) fail(message);
}
function eq(actual, expected, label) {
    if (!Object.is(actual, expected)) {
        fail(label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
    }
}
function matches(value, pattern, label) {
    if (!pattern.test(value)) {
        fail(label + ": " + JSON.stringify(value) + " does not match " + pattern);
    }
}
const out = (...parts) => process.stdout.write(parts.join(" ") + "\n");

assert(cjs === consoleDefault, "require and ESM default share the object");
assert(bareCjs === consoleDefault, "bare require shares the module object");
assert(consoleDefault.Console === Console, "Console identity");
assert(consoleDefault instanceof Console, "module object instance");
eq(Object.prototype.toString.call(consoleDefault), "[object console]", "toStringTag");
assert(typeof consoleDefault._stdout.write === "function", "module stdout");
assert(typeof consoleDefault._stderr.write === "function", "module stderr");
assert(typeof consoleDefault._times.get === "function", "module timers map");
eq(consoleDefault._ignoreErrors, true, "module ignoreErrors");
assert(typeof consoleDefault._stdoutErrorHandler === "function", "stdout error handler");
assert(typeof consoleDefault._stderrErrorHandler === "function", "stderr error handler");

for (const name of [
    "log", "info", "debug", "warn", "error", "dir", "time", "timeEnd",
    "timeLog", "trace", "assert", "clear", "count", "countReset", "group",
    "groupEnd", "table", "dirxml", "groupCollapsed", "context", "createTask",
    "profile", "profileEnd", "timeStamp",
]) {
    eq(typeof consoleDefault[name], "function", "export " + name);
    eq(namespace[name], consoleDefault[name], "named export " + name);
}

assert(
    Object.prototype.hasOwnProperty.call(globalThis, "console") === hadGlobalConsole,
    "module load does not add or remove a global console",
);
if (hadGlobalConsole) {
    eq(globalThis.console, previousGlobalConsole, "existing global console preserved");
}

const makeStream = (isTTY, throwOnWrite) => {
    const stream = {
        isTTY: Boolean(isTTY),
        chunks: [],
        write(text, callback) {
            if (throwOnWrite) throw new Error("write failed");
            stream.chunks.push(String(text));
            if (typeof callback === "function") callback(null);
            return true;
        },
        listenerCount() { return 1; },
        once() {},
        removeListener() {},
    };
    return stream;
};
const take = (stream) => {
    const value = stream.chunks.join("");
    stream.chunks.length = 0;
    return value;
};
const expectWrite = (stream, expected, label) => {
    eq(take(stream), expected, label);
};

const stdout = makeStream(false);
const stderr = makeStream(false);
const capture = new Console({ stdout, stderr, ignoreErrors: false });
assert(capture instanceof Console, "custom instance");
eq(capture._stdout, stdout, "custom stdout");
eq(capture._stderr, stderr, "custom stderr");
eq(capture._ignoreErrors, false, "custom ignoreErrors");
eq(Object.prototype.toString.call(capture), "[object console]", "custom tag");

// log/info/debug write to stdout; warn/error write to stderr.
capture.log();
expectWrite(stdout, "\n", "log empty");
capture.log("a");
expectWrite(stdout, "a\n", "log string");
capture.log("a\n");
expectWrite(stdout, "a\n\n", "log trailing newline");
capture.info("i");
expectWrite(stdout, "i\n", "info");
capture.debug("d");
expectWrite(stdout, "d\n", "debug");
capture.log("%s %d", "x", 3);
expectWrite(stdout, "x 3\n", "placeholders");
capture.log({ a: 1 }, [1, 2]);
expectWrite(stdout, "{ a: 1 } [ 1, 2 ]\n", "objects");
capture.warn("w");
expectWrite(stderr, "w\n", "warn stderr");
capture.error("e");
expectWrite(stderr, "e\n", "error stderr");
expectWrite(stdout, "", "warn does not touch stdout");

// Methods are bound to their Console.
const detached = capture.log;
detached("detached");
expectWrite(stdout, "detached\n", "detached method");

// dir and inspectOptions.
capture.dir({ a: { b: 1 } });
expectWrite(stdout, "{ a: { b: 1 } }\n", "dir default");
capture.dir({ a: { b: 1 } }, { depth: 0 });
expectWrite(stdout, "{ a: [Object] }\n", "dir depth");
const shallow = new Console({
    stdout,
    ignoreErrors: false,
    inspectOptions: { depth: 0 },
});
shallow.log({ a: { b: { c: 1 } } });
expectWrite(stdout, "{ a: [Object] }\n", "inspectOptions depth");

const mapped = new Console({
    stdout,
    stderr,
    ignoreErrors: false,
    inspectOptions: new Map([
        [stdout, { depth: 0 }],
        [stderr, { depth: 2 }],
    ]),
});
mapped.log({ a: { b: 1 } });
expectWrite(stdout, "{ a: [Object] }\n", "per-stream stdout options");
mapped.error({ a: { b: 1 } });
expectWrite(stderr, "{ a: { b: 1 } }\n", "per-stream stderr options");

// assert.
capture.assert(true, "hidden");
expectWrite(stderr, "", "assert true");
capture.assert(false);
expectWrite(stderr, "Assertion failed\n", "assert false");
capture.assert(false, "x %s", "y");
expectWrite(stderr, "Assertion failed: x y\n", "assert message");
capture.assert(false, { a: 1 });
expectWrite(stderr, "Assertion failed { a: 1 }\n", "assert value");

// count/countReset.
capture.count();
expectWrite(stdout, "default: 1\n", "count 1");
capture.count();
expectWrite(stdout, "default: 2\n", "count 2");
capture.count("x");
expectWrite(stdout, "x: 1\n", "count label");
capture.countReset();
capture.count();
expectWrite(stdout, "default: 1\n", "count after reset");
capture.countReset("missing");

// time/timeLog/timeEnd.
capture.time("t");
capture.timeLog("t", "extra", 2);
matches(take(stdout), /^t: [0-9.]+(?:ms|s) extra 2\n$/, "timeLog");
capture.timeEnd("t");
matches(take(stdout), /^t: [0-9.]+(?:ms|s)\n$/, "timeEnd");
eq(capture._times.has("t"), false, "timeEnd removes label");
capture.time("dup");
capture.time("dup");
capture.timeEnd("dup");
matches(take(stdout), /^dup: [0-9.]+(?:ms|s)\n$/, "duplicate time keeps first start");
capture.timeEnd("missing");

// group/groupEnd/groupCollapsed and dirxml.
capture.group("G", 1);
capture.log("in");
capture.group();
capture.log("deep\nlines");
capture.groupEnd();
capture.groupEnd();
capture.groupEnd();
capture.log("out");
expectWrite(
    stdout,
    "G 1\n  in\n    deep\n    lines\nout\n",
    "group indentation",
);
const wide = new Console({ stdout, ignoreErrors: false, groupIndentation: 4 });
wide.group();
wide.log("four");
wide.groupEnd();
expectWrite(stdout, "    four\n", "groupIndentation option");
capture.groupCollapsed("collapsed");
capture.log("inside");
capture.groupEnd();
expectWrite(stdout, "collapsed\n  inside\n", "groupCollapsed");
capture.group("wg");
capture.warn("warn-in");
capture.groupEnd();
expectWrite(stdout, "wg\n", "group header on stdout");
expectWrite(stderr, "  warn-in\n", "group indentation on stderr");
capture.dirxml("dirxml");
expectWrite(stdout, "dirxml\n", "dirxml");

// trace.
capture.trace("hello %s", "world");
let traceOutput = take(stderr);
assert(traceOutput.indexOf("Trace: hello world\n") === 0, "trace header: " + JSON.stringify(traceOutput));
assert(/\n\s+at\s/.test(traceOutput), "trace frames: " + JSON.stringify(traceOutput));
assert(traceOutput.indexOf("Error:") === -1, "trace has no Error header");
capture.trace();
traceOutput = take(stderr);
assert(traceOutput.indexOf("Trace\n") === 0, "empty trace header: " + JSON.stringify(traceOutput));

// table: objects, primitives, Map, Set, record maps, iterators, options.
capture.table([{ a: 1, b: "x" }, { a: 2, c: true }]);
eq(
    take(stdout),
    "┌─────────┬───┬─────┬──────┐\n" +
    "│ (index) │ a │ b   │ c    │\n" +
    "├─────────┼───┼─────┼──────┤\n" +
    "│ 0       │ 1 │ 'x' │      │\n" +
    "│ 1       │ 2 │     │ true │\n" +
    "└─────────┴───┴─────┴──────┘\n",
    "table objects",
);
capture.table(["a", "b"]);
eq(
    take(stdout),
    "┌─────────┬────────┐\n" +
    "│ (index) │ Values │\n" +
    "├─────────┼────────┤\n" +
    "│ 0       │ 'a'    │\n" +
    "│ 1       │ 'b'    │\n" +
    "└─────────┴────────┘\n",
    "table primitives",
);
capture.table(new Map([["k1", "v1"], ["k2", "v2"]]));
eq(
    take(stdout),
    "┌───────────────────┬──────┬────────┐\n" +
    "│ (iteration index) │ Key  │ Values │\n" +
    "├───────────────────┼──────┼────────┤\n" +
    "│ 0                 │ 'k1' │ 'v1'   │\n" +
    "│ 1                 │ 'k2' │ 'v2'   │\n" +
    "└───────────────────┴──────┴────────┘\n",
    "table map",
);
capture.table(new Set(["s1", "s2"]));
eq(
    take(stdout),
    "┌───────────────────┬────────┐\n" +
    "│ (iteration index) │ Values │\n" +
    "├───────────────────┼────────┤\n" +
    "│ 0                 │ 's1'   │\n" +
    "│ 1                 │ 's2'   │\n" +
    "└───────────────────┴────────┘\n",
    "table set",
);
capture.table(new Map([["k1", "v1"]]).entries());
eq(
    take(stdout),
    "┌───────────────────┬──────┬────────┐\n" +
    "│ (iteration index) │ Key  │ Values │\n" +
    "├───────────────────┼──────┼────────┤\n" +
    "│ 0                 │ 'k1' │ 'v1'   │\n" +
    "└───────────────────┴──────┴────────┘\n",
    "table map iterator",
);
capture.table(new Set(["s1"]).values());
eq(
    take(stdout),
    "┌───────────────────┬────────┐\n" +
    "│ (iteration index) │ Values │\n" +
    "├───────────────────┼────────┤\n" +
    "│ 0                 │ 's1'   │\n" +
    "└───────────────────┴────────┘\n",
    "table set iterator",
);
capture.table({ r1: { x: 1, y: 2 }, r2: { x: 3, y: 4 } });
eq(
    take(stdout),
    "┌─────────┬───┬───┐\n" +
    "│ (index) │ x │ y │\n" +
    "├─────────┼───┼───┤\n" +
    "│ r1      │ 1 │ 2 │\n" +
    "│ r2      │ 3 │ 4 │\n" +
    "└─────────┴───┴───┘\n",
    "table record map",
);
capture.table([{ a: { b: 1, c: 2, d: 3 } }]);
eq(
    take(stdout),
    "┌─────────┬──────────┐\n" +
    "│ (index) │ a        │\n" +
    "├─────────┼──────────┤\n" +
    "│ 0       │ [Object] │\n" +
    "└─────────┴──────────┘\n",
    "table depth",
);
capture.table([{ a: 1, b: 2 }, { a: 3, b: 4 }], ["b"]);
eq(
    take(stdout),
    "┌─────────┬───┐\n" +
    "│ (index) │ b │\n" +
    "├─────────┼───┤\n" +
    "│ 0       │ 2 │\n" +
    "│ 1       │ 4 │\n" +
    "└─────────┴───┘\n",
    "table properties",
);
capture.table([{ a: "中" }]);
eq(
    take(stdout),
    "┌─────────┬──────┐\n" +
    "│ (index) │ a    │\n" +
    "├─────────┼──────┤\n" +
    "│ 0       │ '中' │\n" +
    "└─────────┴──────┘\n",
    "table wide cell",
);
capture.table("value");
expectWrite(stdout, "value\n", "table primitive passthrough");

// clear only writes on a TTY and respects TERM=dumb.
const tty = makeStream(true);
const ttyConsole = new Console({ stdout: tty, ignoreErrors: false });
const previousTerm = process.env.TERM;
process.env.TERM = "xterm-256color";
try {
    ttyConsole.clear();
} finally {
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
}
eq(take(tty), "\x1b[1;1H\x1b[0J", "clear escapes");
process.env.TERM = "dumb";
try {
    ttyConsole.clear();
} finally {
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
}
eq(take(tty), "", "clear honors TERM=dumb");

// Legacy constructor form and call without new.
const legacy = new Console(stdout, stderr, false);
assert(legacy instanceof Console, "legacy constructor");
legacy.log("legacy");
expectWrite(stdout, "legacy\n", "legacy log");
const called = Console(stdout);
assert(called instanceof Console, "call without new");

// Validation.
const errorCode = (callback, expected, label) => {
    try {
        callback();
    } catch (error) {
        eq(error.code, expected, label + " code");
        return;
    }
    fail(label + " did not throw");
};
errorCode(() => new Console({}), "ERR_CONSOLE_WRITABLE_STREAM", "missing stdout");
errorCode(() => new Console({ stdout, stderr: {} }), "ERR_CONSOLE_WRITABLE_STREAM", "bad stderr");
errorCode(() => new Console({ stdout, colorMode: "x" }), "ERR_INVALID_ARG_VALUE", "colorMode");
errorCode(() => new Console({ stdout, groupIndentation: 1.5 }), "ERR_OUT_OF_RANGE", "indent integer");
errorCode(() => new Console({ stdout, groupIndentation: 1001 }), "ERR_OUT_OF_RANGE", "indent maximum");
errorCode(() => new Console({ stdout, inspectOptions: "x" }), "ERR_INVALID_ARG_TYPE", "inspectOptions");
errorCode(
    () => new Console({ stdout, inspectOptions: { colors: true }, colorMode: "auto" }),
    "ERR_INCOMPATIBLE_OPTION_PAIR",
    "colors/colorMode pair",
);
errorCode(() => capture.table([], "x"), "ERR_INVALID_ARG_TYPE", "table properties");

// ignoreErrors policy.
const throwing = makeStream(false, true);
const swallowed = new Console({ stdout: throwing });
swallowed.log("ignored");
const strict = new Console({ stdout: throwing, ignoreErrors: false });
let propagated = false;
try {
    strict.log("propagated");
} catch (error) {
    propagated = error.message === "write failed";
}
assert(propagated, "ignoreErrors:false propagates write errors");

// Inspector-style module methods exist on the module object only, matching
// Node's split between V8's console helpers and the Console class.
for (const name of ["context", "createTask", "profile", "profileEnd", "timeStamp"]) {
    eq(typeof Console.prototype[name], "undefined", "Console.prototype has no " + name);
}

// profile/profileEnd/timeStamp accept an optional label and are inert without
// an inspector backend (Node behaves the same with no inspector attached).
eq(consoleDefault.profile(), undefined, "profile");
eq(consoleDefault.profile("p"), undefined, "profile label");
eq(consoleDefault.profileEnd(), undefined, "profileEnd");
eq(consoleDefault.profileEnd("p"), undefined, "profileEnd label");
eq(consoleDefault.timeStamp(), undefined, "timeStamp");
eq(consoleDefault.timeStamp("s"), undefined, "timeStamp label");
for (const method of ["profile", "profileEnd", "timeStamp"]) {
    let labelError = null;
    try {
        consoleDefault[method](Symbol("label"));
    } catch (error) {
        labelError = error;
    }
    assert(labelError instanceof TypeError, method + " rejects a Symbol label");
}

// context() returns a separate Console that reuses the parent's streams and
// settings; the name is coerced like Node's inspector console.
const contextStdout = makeStream(false);
const contextStderr = makeStream(false);
consoleDefault._stdout = contextStdout;
consoleDefault._stderr = contextStderr;
try {
    const child = consoleDefault.context("named");
    assert(child instanceof Console, "context returns a Console");
    assert(child !== consoleDefault, "context returns a new console");
    eq(child._ignoreErrors, consoleDefault._ignoreErrors, "context inherits ignoreErrors");
    eq(typeof child.profile, "function", "context profile");
    eq(typeof child.profileEnd, "function", "context profileEnd");
    eq(typeof child.timeStamp, "function", "context timeStamp");
    eq(child.context, undefined, "context does not expose context");
    eq(child.createTask, undefined, "context does not expose createTask");
    child.log("ctx %s", "log");
    expectWrite(contextStdout, "ctx log\n", "context writes to the parent stdout");
    child.error("ctx err");
    expectWrite(contextStderr, "ctx err\n", "context writes to the parent stderr");
    child.group("g");
    child.log("in");
    child.groupEnd();
    child.log("out");
    expectWrite(contextStdout, "g\n  in\nout\n", "context has independent group state");
    consoleDefault.log("parent");
    expectWrite(contextStdout, "parent\n", "parent is unaffected by context grouping");

    let nameError = null;
    try {
        consoleDefault.context(Symbol("name"));
    } catch (error) {
        nameError = error;
    }
    assert(nameError instanceof TypeError, "context rejects a Symbol name");
    const anonymous = consoleDefault.context();
    assert(anonymous instanceof Console, "context accepts a missing name");
    const detachedContext = consoleDefault.context;
    const detachedChild = detachedContext("detached");
    detachedChild.log("detached");
    expectWrite(contextStdout, "detached\n", "detached context keeps its receiver");
} finally {
    consoleDefault._stdout = undefined;
    consoleDefault._stderr = undefined;
}

// createTask() validates its name, returns run(), and preserves the async
// context that was active when the task was created.
for (const value of [undefined, "", null, 1, false, {}, Symbol("name")]) {
    let nameError = null;
    try {
        consoleDefault.createTask(value);
    } catch (error) {
        nameError = error;
    }
    assert(
        nameError instanceof Error &&
        nameError.message === "First argument must be a non-empty string.",
        "createTask rejects an invalid name",
    );
}
const task = consoleDefault.createTask("task");
eq(typeof task.run, "function", "task.run");
eq(task.run(() => 21 * 2), 42, "task.run return value");
eq(task.run((a, b) => a + b), NaN, "task.run ignores extra arguments");
let taskError = null;
try {
    task.run();
} catch (error) {
    taskError = error;
}
assert(
    taskError instanceof Error &&
    taskError.message === "First argument must be a function.",
    "task.run rejects a non-function",
);
const storage = new AsyncLocalStorage();
const captured = storage.run("store", () => consoleDefault.createTask("captured"));
eq(captured.run(() => storage.getStore()), "store", "task restores the captured store");
eq(
    storage.run("other", () => captured.run(() => storage.getStore())),
    "store",
    "task overrides the caller store",
);
eq(storage.getStore(), undefined, "task leaves the caller context intact");
const asyncCaptured = storage.run("async-store", () =>
    consoleDefault.createTask("async"),
);
eq(
    await asyncCaptured.run(async () => {
        await Promise.resolve();
        return storage.getStore();
    }),
    "async-store",
    "task preserves context across await",
);
let thrown = null;
try {
    captured.run(() => {
        throw new Error("boom");
    });
} catch (error) {
    thrown = error;
}
assert(thrown && thrown.message === "boom", "task.run propagates errors");

out("node-console-ok");
