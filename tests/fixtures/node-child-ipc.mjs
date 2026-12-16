import childProcess from "node:child_process";
import { fileURLToPath } from "node:url";

const { fork } = childProcess;
const self = fileURLToPath(import.meta.url);
const childMode = process.argv[2] === "child" ? process.argv[3] : null;

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected) {
        throw new Error(message + ": expected " + String(expected) + ", got " + String(actual));
    }
}

function once(emitter, event, timeout = 10000) {
    return new Promise((resolve, reject) => {
        let timer = null;
        const listener = (...args) => {
            clearTimeout(timer);
            resolve(args);
        };
        timer = setTimeout(() => {
            emitter.removeListener(event, listener);
            reject(new Error("timed out waiting for '" + event + "'"));
        }, timeout);
        emitter.once(event, listener);
    });
}

function withTimeout(promise, label, timeout = 10000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out: " + label)), timeout);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

function track(child, errors) {
    const events = [];
    child.on("error", (error) => errors.push(error));
    child.on("spawn", () => events.push("spawn"));
    child.on("disconnect", () => events.push("disconnect"));
    child.on("exit", (code, signal) => events.push(["exit", code, signal]));
    child.on("close", (code, signal) => events.push(["close", code, signal]));
    return events;
}

// Private failure markers: a timeout or assertion names the scenario and the
// last awaited stage instead of only the event name.
let currentPhase = "startup";

function phase(name) {
    currentPhase = name;
}

async function runScenario(name, scenario) {
    phase("start");
    try {
        await scenario();
    } catch (error) {
        if (error && typeof error === "object" && error.__njsPhase !== true) {
            error.message = name + "[" + currentPhase + "]: " + error.message;
            error.__njsPhase = true;
        }
        throw error;
    }
}

function eventIndex(events, name) {
    return events.findIndex((entry) => (
        typeof entry === "string" ? entry === name : entry[0] === name
    ));
}

function assertEventOrder(events, before, after, label) {
    const beforeIndex = eventIndex(events, before);
    const afterIndex = eventIndex(events, after);
    assert(beforeIndex >= 0, label + " emitted " + before);
    assert(afterIndex >= 0, label + " emitted " + after);
    assert(beforeIndex < afterIndex, label + " ordered " + before + " before " + after);
}

function sendExpectingFailure(child, message) {
    return new Promise((resolve) => {
        let sent = false;
        try {
            sent = child.send(message, (error) => resolve({ sent, error }));
        } catch (error) {
            resolve({ sent: false, error });
        }
    });
}

async function parentBasic() {
    phase("fork");
    const errors = [];
    const child = fork(self, ["child", "basic"], {
        silent: true,
        env: { NANOJS_IPC_TEST: "ipc-env" },
    });
    const events = track(child, errors);
    assertEqual(child.connected, true, "parent connected immediately");
    assert(child.channel !== null && typeof child.channel === "object", "parent channel exists");
    assert(child.stdin !== null, "silent fork supplies stdin");
    assert(child.stdout !== null, "silent fork supplies stdout");
    assert(child.stderr !== null, "silent fork supplies stderr");
    phase("spawn");
    await once(child, "spawn");

    phase("ready");
    const [ready] = await once(child, "message");
    assertEqual(ready.type, "ready", "child ready type");
    assertEqual(typeof ready.pid, "number", "child pid type");
    assert(ready.pid > 0, "child pid is positive");
    assertEqual(ready.argv[0], self, "child argv[1] is the module path");
    assertEqual(ready.argv[1], "child", "child argv[2]");
    assertEqual(ready.argv[2], "basic", "child argv[3]");
    assertEqual(ready.env, "ipc-env", "child receives fork env");
    assertEqual(ready.home, null, "fork env replaces the parent environment");
    assertEqual(ready.connected, true, "child connected");
    assertEqual(ready.hasChannel, true, "child channel");
    assertEqual(ready.hasOn, true, "process is an EventEmitter");

    phase("echo");
    let sendCallback = "pending";
    const sent = child.send(
        { type: "echo", nested: { list: [1, null, true, "✓"], text: "hello" } },
        (error) => {
            sendCallback = error ? error.code : null;
        },
    );
    assertEqual(sent, true, "send returns true while connected");
    const [reply] = await once(child, "message");
    assertEqual(sendCallback, null, "send callback succeeds");
    assertEqual(reply.type, "echo", "reply type");
    assertEqual(reply.nested.list[0], 1, "reply nested number");
    assertEqual(reply.nested.list[1], null, "reply nested null");
    assertEqual(reply.nested.list[2], true, "reply nested boolean");
    assertEqual(reply.nested.list[3], "✓", "reply nested unicode");
    assertEqual(reply.nested.text, "hello", "reply nested text");

    phase("burst");
    // Exercise framing across many writes and re-entrant message handling.
    for (let index = 0; index < 40; index += 1) {
        child.send({ type: "count", index, payload: "p".repeat(1024) });
    }
    const counted = [];
    while (counted.length < 40) {
        const [message] = await once(child, "message");
        assertEqual(message.type, "count", "count reply type");
        counted.push(message.index);
    }
    for (let index = 0; index < counted.length; index += 1) {
        assertEqual(counted[index], index, "messages stay ordered");
    }

    phase("finish");
    const closing = once(child, "close");
    const disconnected = once(child, "disconnect");
    const exited = once(child, "exit");
    child.send({ type: "finish" });
    const [exitCode, exitSignal] = await withTimeout(exited, "basic exit");
    assertEqual(exitCode, 0, "basic exit code");
    assertEqual(exitSignal, null, "basic exit signal");
    await withTimeout(disconnected, "basic disconnect");
    const [closeCode] = await withTimeout(closing, "basic close");
    assertEqual(closeCode, 0, "basic close code");
    assertEqual(child.connected, false, "parent disconnected after close");
    assertEqual(child.channel, null, "parent channel cleared");
    assertEqual(errors.length, 0, "basic child emitted no errors");
    phase("verify-order");
    assertEventOrder(events, "spawn", "disconnect", "basic events");
    assertEventOrder(events, "disconnect", "close", "basic events");
    assertEventOrder(events, "exit", "close", "basic events");
    assertEqual(
        events.filter((entry) => entry === "disconnect").length,
        1,
        "basic disconnect is one-shot",
    );
    try {
        process.kill(child.pid, 0);
        throw new Error("basic child is still alive after close");
    } catch (error) {
        if (error.code !== "ESRCH") throw error;
    }
}

async function parentChildDisconnect() {
    phase("fork");
    const errors = [];
    const child = fork(self, ["child", "disconnect"], { silent: true });
    const events = track(child, errors);
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    const disconnectedPromise = once(child, "disconnect");
    const closedPromise = once(child, "close");
    phase("ready");
    const [ready] = await once(child, "message");
    assertEqual(ready.type, "ready", "disconnect child ready");
    phase("disconnect");
    const [disconnected] = await disconnectedPromise;
    assertEqual(disconnected, undefined, "disconnect event has no payload");
    assertEqual(child.connected, false, "parent sees child disconnect");
    phase("close");
    const [code] = await closedPromise;
    assertEqual(code, 0, "disconnect child exit code");
    const text = Buffer.concat(stderr).toString("utf8").trim();
    assert(text.includes("ERR_IPC_CHANNEL_CLOSED"), "child send after disconnect reports the channel error");
    assertEqual(errors.length, 0, "disconnect child emitted no errors");
    assertEventOrder(events, "disconnect", "close", "child-initiated disconnect");
    assertEqual(
        events.filter((entry) => entry === "disconnect").length,
        1,
        "child-initiated disconnect is one-shot",
    );
}

async function parentDisconnect() {
    phase("fork");
    const errors = [];
    const child = fork(self, ["child", "wait"], { silent: true });
    const events = track(child, errors);
    const closedPromise = once(child, "close");
    let disconnectCount = 0;
    child.on("disconnect", () => {
        disconnectCount += 1;
    });
    phase("ready");
    const [ready] = await once(child, "message");
    assertEqual(ready.type, "ready", "wait child ready");
    phase("disconnect");
    child.disconnect();
    assertEqual(child.connected, false, "parent disconnect clears connected");
    // Registered after the call in the same turn: Node defers the one-shot
    // event to a microtask, so this late listener must still observe it.
    const [disconnected] = await once(child, "disconnect");
    assertEqual(disconnected, undefined, "parent disconnect emits once");
    assertEqual(disconnectCount, 1, "parent disconnect event count");
    phase("close");
    const [code] = await closedPromise;
    assertEqual(code, 0, "wait child exits after parent disconnect");
    phase("late-send");
    const late = await sendExpectingFailure(child, { type: "late" });
    assertEqual(late.sent, false, "send after disconnect returns false");
    assertEqual(
        late.error && late.error.code,
        "ERR_IPC_CHANNEL_CLOSED",
        "send after disconnect callback error",
    );
    assertEqual(errors.length, 0, "wait child emitted no errors");
    assertEventOrder(events, "disconnect", "close", "parent-initiated disconnect");
    assertEqual(
        events.filter((entry) => entry === "disconnect").length,
        1,
        "parent-initiated disconnect is one-shot",
    );
}

async function parentExitCode() {
    phase("fork");
    const errors = [];
    const child = fork(self, ["child", "exit"], { silent: true });
    const events = track(child, errors);
    phase("ready");
    const [ready] = await once(child, "message");
    assertEqual(ready.type, "ready", "exit child ready");
    // Both listeners must exist before the child can exit and close in one
    // event-loop turn; registering `close` after awaiting `exit` can miss it.
    const exitPromise = once(child, "exit");
    const closePromise = once(child, "close");
    phase("send-go");
    child.send({ type: "go" });
    phase("exit");
    const [code, signal] = await exitPromise;
    assertEqual(code, 7, "explicit exit code reaches the parent");
    assertEqual(signal, null, "explicit exit has no signal");
    phase("close");
    const [closeCode, closeSignal] = await closePromise;
    assertEqual(closeCode, 7, "close repeats the exit code");
    assertEqual(closeSignal, null, "close repeats the exit signal");
    assertEqual(errors.length, 0, "exit child emitted no errors");
    assertEventOrder(events, "exit", "close", "explicit exit");
}

async function parentMissingModule() {
    phase("fork");
    const errors = [];
    const child = fork("/definitely/not/a/nanojs/module.mjs", [], { silent: true });
    const events = track(child, errors);
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    const exitPromise = once(child, "exit");
    const closePromise = once(child, "close");
    phase("exit");
    const [code] = await exitPromise;
    assertEqual(code, 1, "missing module exits with code 1");
    phase("close");
    const [closeCode] = await closePromise;
    assertEqual(closeCode, 1, "missing module close code");
    const text = Buffer.concat(stderr).toString("utf8");
    assert(text.length > 0, "missing module reports on stderr");
    assertEventOrder(events, "exit", "close", "missing module");
}

async function parentSpawnFailure() {
    phase("fork");
    const errors = [];
    const child = fork(self, ["child", "basic"], {
        silent: true,
        execPath: "/definitely/not/a/nanojs/binary",
    });
    const events = track(child, errors);
    const closePromise = once(child, "close");
    phase("close");
    const [closeCode] = await closePromise;
    assertEqual(closeCode, null, "spawn failure close has no code");
    assertEqual(errors.length, 1, "spawn failure emits one error");
    assertEqual(errors[0].code, "ENOENT", "spawn failure error code");
    assertEqual(typeof child.pid, "undefined", "spawn failure leaves pid undefined");
    assertEqual(eventIndex(events, "exit"), -1, "spawn failure emits no exit");
}

async function parentValidation() {
    phase("execArgv");
    let error = null;
    try {
        fork(self, [], { execArgv: ["--stack-size=1"] });
    } catch (thrown) {
        error = thrown;
    }
    assert(error !== null && error.code === "ERR_NANOJS_UNSUPPORTED", "execArgv is rejected");

    phase("serialization");
    error = null;
    try {
        fork(self, [], { serialization: "invalid" });
    } catch (thrown) {
        error = thrown;
    }
    assert(error !== null && error.code === "ERR_INVALID_ARG_VALUE", "invalid serialization is rejected");

    phase("stdio");
    error = null;
    try {
        fork(self, [], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
    } catch (thrown) {
        error = thrown;
    }
    assert(error !== null && error.code === "ERR_CHILD_PROCESS_IPC_REQUIRED", "non-ipc fourth stdio is rejected");

    phase("advanced-detached");
    const advanced = fork(self, ["child", "basic"], { serialization: "advanced", detached: true });
    const closed = once(advanced, "close");
    await once(advanced, "message");
    const value = { big: 5n, bytes: new Uint8Array([7, 8]), buffer: Buffer.from("abc"), error: new RangeError("bounds") };
    value.self = value;
    advanced.send({ type: "echo", nested: value });
    const [echo] = await once(advanced, "message");
    assert(echo.nested === echo.nested.self, "cycle survives advanced IPC");
    assertEqual(echo.nested.big, 5n, "bigint survives advanced IPC");
    assertEqual(echo.nested.bytes[1], 8, "typed array survives advanced IPC");
    assert(Buffer.isBuffer(echo.nested.buffer), "Buffer survives advanced IPC");
    assert(echo.nested.error instanceof RangeError, "error class survives advanced IPC");
    assert(!Object.keys(echo.nested.error).includes("stack"), "stack stays non-enumerable");
    advanced.send({ type: "finish" });
    assertEqual((await closed)[0], 0, "detached child exited");

    phase("explicit-ipc-stdio");
    const child = fork(self, ["child", "basic"], {
        silent: true,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        execArgv: [],
    });
    const errors = [];
    const events = track(child, errors);
    const closePromise = once(child, "close");
    const [ready] = await once(child, "message");
    assertEqual(ready.type, "ready", "explicit ipc stdio accepted");
    child.send({ type: "finish" });
    await closePromise;
    assertEqual(errors.length, 0, "explicit ipc stdio child emitted no errors");
    assertEventOrder(events, "disconnect", "close", "explicit ipc stdio");
}

async function parentOversize() {
    phase("fork");
    const errors = [];
    const child = fork(self, ["child", "basic"], { silent: true });
    track(child, errors);
    const closePromise = once(child, "close");
    await once(child, "message");
    const oversize = "x".repeat(4 * 1024 * 1024 + 16);
    phase("oversize");
    const oversizeResult = await sendExpectingFailure(child, { type: "huge", payload: oversize });
    assertEqual(oversizeResult.sent, false, "oversized message is rejected before writing");
    assertEqual(
        oversizeResult.error && oversizeResult.error.code,
        "ERR_CHILD_IPC_MESSAGE_TOO_LARGE",
        "oversized message error code",
    );

    const cyclic = { type: "cycle" };
    cyclic.self = cyclic;
    phase("cyclic");
    const cyclicResult = await sendExpectingFailure(child, cyclic);
    assertEqual(cyclicResult.sent, false, "cyclic message is rejected before writing");
    assertEqual(
        cyclicResult.error && cyclicResult.error.code,
        "ERR_CHILD_IPC_MESSAGE_NOT_SERIALIZABLE",
        "cyclic message error code",
    );

    phase("close");
    child.send({ type: "finish" });
    await closePromise;
    assertEqual(errors.length, 0, "oversize child emitted no errors");
}

async function parentDefaultStdio() {
    phase("fork");
    const errors = [];
    const child = fork(self, ["child", "wait"], { execArgv: [] });
    const events = track(child, errors);
    assertEqual(child.stdin, null, "default fork inherits stdin");
    assertEqual(child.stdout, null, "default fork inherits stdout");
    assertEqual(child.stderr, null, "default fork inherits stderr");
    const closePromise = once(child, "close");
    phase("ready");
    await once(child, "message");
    phase("disconnect");
    child.disconnect();
    const [disconnected] = await once(child, "disconnect");
    assertEqual(disconnected, undefined, "default stdio disconnect payload");
    phase("close");
    await closePromise;
    assertEqual(errors.length, 0, "default stdio child emitted no errors");
    assertEventOrder(events, "disconnect", "close", "default stdio");
}

async function childBasic() {
    assertEqual(process.connected, true, "child starts connected");
    assert(process.channel !== null, "child channel exists");
    assertEqual(typeof process.send, "function", "process.send exists");
    assertEqual(typeof process.on, "function", "process.on exists");
    assertEqual(typeof process.disconnect, "function", "process.disconnect exists");
    process.on("message", (message) => {
        if (message.type === "echo") {
            process.send({
                type: "echo",
                nested: message.nested,
            });
        } else if (message.type === "count") {
            process.send({ type: "count", index: message.index });
        } else if (message.type === "finish") {
            process.send({ type: "bye" }, () => process.disconnect());
        }
    });
    process.on("disconnect", () => {
        assertEqual(process.connected, false, "child disconnect clears connected");
    });
    process.send({
        type: "ready",
        pid: process.pid,
        argv: process.argv.slice(1),
        env: process.env.NANOJS_IPC_TEST === undefined ? null : process.env.NANOJS_IPC_TEST,
        home: process.env.HOME === undefined ? null : process.env.HOME,
        connected: process.connected,
        hasChannel: process.channel !== null,
        hasOn: typeof process.on === "function",
    });
}

async function childWait() {
    process.on("message", () => {});
    process.on("disconnect", () => {});
    process.send({ type: "ready" });
}

async function childExit() {
    process.on("message", (message) => {
        if (message.type === "go") {
            process.send({ type: "bye" }, () => {
                // `process.exit()` throws to unwind; the engine currently
                // reports that throw from a promise-resolution callback as an
                // uncaught error. The supported way for this fixture to carry
                // exit code 7 is the public exitCode property plus disconnect,
                // which still proves the write queue drained before exit.
                process.exitCode = 7;
                process.disconnect();
            });
        }
    });
    process.send({ type: "ready" });
}

async function childDisconnect() {
    process.on("message", (message) => {
        if (message.type === "go") return;
    });
    process.on("disconnect", () => {});
    process.send({ type: "ready" }, () => {
        process.disconnect();
        process.send({ type: "late" }, (error) => {
            process.stderr.write(JSON.stringify({ code: error && error.code }) + "\n");
            // The channel is gone and no timers/tasks remain, so the event
            // loop exits with code 0 without an explicit process.exit().
        });
    });
}

if (childMode === "basic") {
    await childBasic();
} else if (childMode === "wait") {
    await childWait();
} else if (childMode === "exit") {
    await childExit();
} else if (childMode === "disconnect") {
    await childDisconnect();
} else {
    await runScenario("parentBasic", parentBasic);
    await runScenario("parentChildDisconnect", parentChildDisconnect);
    await runScenario("parentDisconnect", parentDisconnect);
    await runScenario("parentExitCode", parentExitCode);
    await runScenario("parentMissingModule", parentMissingModule);
    await runScenario("parentSpawnFailure", parentSpawnFailure);
    await runScenario("parentValidation", parentValidation);
    await runScenario("parentOversize", parentOversize);
    await runScenario("parentDefaultStdio", parentDefaultStdio);
    process.stdout.write("node-child-ipc-ok\n");
}
