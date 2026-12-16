import {
    Worker,
    MessageChannel,
    MessagePort,
    BroadcastChannel,
    SHARE_ENV,
    getEnvironmentData,
    setEnvironmentData,
    isMainThread,
    isInternalThread,
    isMarkedAsUntransferable,
    locks,
    markAsUncloneable,
    markAsUntransferable,
    moveMessagePortToContext,
    parentPort,
    postMessageToThread,
    receiveMessageOnPort,
    resourceLimits,
    threadId,
    workerData,
} from "node:worker_threads";
import { mkdtempSync, rmSync, writeFileSync, openSync, closeSync, fsyncSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const isNanojs = typeof process.versions.nanojs === "string";

function fail(message) {
    throw new Error(message);
}

function assert(condition, message) {
    if (!condition) fail(message);
}

function equal(actual, expected, message) {
    if (actual !== expected) {
        fail(message + ": expected " + String(expected) + ", got " + String(actual));
    }
}

function deepEqual(actual, expected, message) {
    const left = JSON.stringify(actual);
    const right = JSON.stringify(expected);
    if (left !== right) {
        fail(message + ": expected " + right + ", got " + left);
    }
}

function once(emitter, event) {
    return new Promise((resolve) => emitter.once(event, (...args) => resolve(args)));
}

function messageQueue(worker) {
    const queue = [];
    const waiters = [];
    worker.on("message", (value) => {
        if (waiters.length) waiters.shift()(value);
        else queue.push(value);
    });
    return function nextMessage() {
        if (queue.length) return Promise.resolve(queue.shift());
        return new Promise((resolve) => waiters.push(resolve));
    };
}

function assertThrows(action, label) {
    let threw = false;
    try {
        action();
    } catch (error) {
        threw = true;
        return error;
    }
    if (!threw) fail(label + ": expected an error");
    return null;
}

const watchdog = setTimeout(() => {
    process.stderr.write("worker-threads fixture watchdog expired\n");
    process.exit(90);
}, 20000);

const directory = mkdtempSync(join(tmpdir(), "nanojs-worker-fixture-"));
function child(name, source) {
    const path = join(directory, name);
    writeFileSync(path, source);
    return path;
}

const basicChild = child("basic.mjs", `
import { parentPort, workerData, isMainThread, threadId, threadName } from "node:worker_threads";
if (isMainThread) throw new Error("worker child saw isMainThread");
if (new Intl.NumberFormat("de", { style: "unit", unit: "day", unitDisplay: "long" }).format(2) !== "2 Tage") {
    throw new Error("worker Intl data unavailable");
}
const argv = process.argv.slice(2);
const ready = { kind: "ready", threadId, threadName, argv };
if (workerData !== undefined) ready.workerData = workerData;
parentPort.postMessage(ready);
const sequence = [];
parentPort.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    if (message.kind === "echo") {
        parentPort.postMessage({ kind: "echo", value: message.value });
    } else if (message.kind === "seq") {
        sequence.push(message.value);
        if (sequence.length === 2) {
            parentPort.postMessage({ kind: "seq", values: sequence.slice() });
        }
    } else if (message.kind === "close") {
        parentPort.close();
    }
});
`);

const exitChild = child("exit.mjs", `
import { parentPort } from "node:worker_threads";
parentPort.postMessage({ kind: "bye", code: 7 });
process.exit(7);
`);

const throwChild = child("throw.mjs", `
import { parentPort } from "node:worker_threads";
parentPort.postMessage({ kind: "before-error" });
throw new Error("worker-boom");
`);

const spinChild = child("spin.mjs", "while (true) {}\n");

const waitChild = child("wait.mjs", `
import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {});
`);

const portChild = child("port.mjs", `
import { parentPort, threadId } from "node:worker_threads";
parentPort.postMessage({ kind: "port-child-ready" });
parentPort.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    if (message.kind === "use-port") {
        const port = message.port;
        port.on("message", (value) => {
            port.postMessage({ kind: "pong", value, threadId });
        });
    } else if (message.kind === "close") {
        parentPort.close();
    }
});
`);

const reversePortChild = child("reverse-port.mjs", `
import { parentPort, MessageChannel } from "node:worker_threads";
const channel = new MessageChannel();
channel.port1.on("message", (value) => {
    channel.port1.postMessage({ kind: "reverse", value });
    channel.port1.close();
    parentPort.close();
});
parentPort.postMessage({ kind: "port", port: channel.port2 }, [channel.port2]);
`);

try {
    // ------------------------------------------------------------------
    // Main-thread exports and argument validation
    // ------------------------------------------------------------------
    equal(isMainThread, true, "isMainThread");
    equal(threadId, 0, "main threadId");
    equal(parentPort, null, "main parentPort");
    equal(workerData, null, "main workerData");
    equal(typeof Worker, "function", "Worker export");
    equal(typeof MessageChannel, "function", "MessageChannel export");
    equal(typeof MessagePort, "function", "MessagePort export");

    assertThrows(() => new Worker(42), "numeric worker filename");
    assertThrows(() => new Worker(basicChild, { name: 1 }), "non-string worker name");
    if (isNanojs) {
        assertThrows(() => new Worker(new URL("file:///worker.js"), { eval: true }), "eval worker");
    }

    // ------------------------------------------------------------------
    // Basic lifecycle, workerData, argv, online ordering, ordering of messages
    // ------------------------------------------------------------------
    const basic = new Worker(basicChild, {
        workerData: {
            number: 7,
            nested: { ok: true },
            list: [1, 2, 3],
            text: "héllo",
        },
        name: "alpha",
        argv: ["a", "b"],
    });
    const events = [];
    basic.on("online", () => events.push("online"));
    basic.on("error", (error) => events.push("error:" + error.message));
    basic.on("exit", (code) => events.push("exit:" + code));
    const nextBasic = messageQueue(basic);
    const basicExit = once(basic, "exit");

    const ready = await nextBasic();
    equal(events[0], "online", "online before first message");
    equal(ready.kind, "ready", "ready message");
    deepEqual(
        ready.workerData,
        {
            number: 7,
            nested: { ok: true },
            list: [1, 2, 3],
            text: "héllo",
        },
        "workerData round trip",
    );
    equal(ready.threadId, basic.threadId, "worker threadId");
    assert(ready.threadId > 0, "worker threadId is positive");
    equal(ready.threadName, "alpha", "worker threadName");
    deepEqual(ready.argv, ["a", "b"], "worker argv option");
    equal(basic.threadName, "alpha", "Worker.threadName");

    basic.postMessage({ kind: "echo", value: { deep: [1, true, null, "x"] } });
    const echo = await nextBasic();
    equal(echo.kind, "echo", "echo reply kind");
    deepEqual(echo.value, { deep: [1, true, null, "x"] }, "echo payload");

    basic.postMessage({ kind: "seq", value: 1 });
    basic.postMessage({ kind: "seq", value: 2 });
    const sequence = await nextBasic();
    equal(sequence.kind, "seq", "sequence reply");
    deepEqual(sequence.values, [1, 2], "message order");

    if (isNanojs) {
        assertThrows(() => basic.postMessage(() => {}), "function payload");
        const graph = { value: undefined, missing: NaN, date: new Date(0), bytes: new Uint8Array([1, 2]) };
        graph.self = graph;
        basic.postMessage({ kind: "echo", value: graph });
        const { value } = await nextBasic();
        assert(value.self === value && Object.hasOwn(value, "value") && value.value === undefined, "cyclic worker graph");
        assert(Number.isNaN(value.missing) && value.date.getTime() === 0, "worker scalar values");
        assert(value.bytes instanceof Uint8Array && value.bytes[1] === 2, "worker typed array");
        assertThrows(() => basic.postMessage({}, "not-a-list"), "invalid transferList");
        basic.postMessage({ kind: "echo", value: "still-alive" });
        const alive = await nextBasic();
        deepEqual(alive.value, "still-alive", "serialization failure keeps worker usable");
    }

    basic.postMessage({ kind: "close" });
    const basicCode = await basicExit;
    equal(basicCode[0], 0, "basic worker exit code");
    if (isNanojs) equal(basic.exitCode, 0, "Worker.exitCode after normal exit");
    assert(events.length >= 2 && events[events.length - 1] === "exit:0", "exit event last");

    // ------------------------------------------------------------------
    // file: URL worker and default workerData
    // ------------------------------------------------------------------
    const urlWorker = new Worker(pathToFileURL(basicChild), { argv: [] });
    const nextUrl = messageQueue(urlWorker);
    const urlExit = once(urlWorker, "exit");
    const urlReady = await nextUrl();
    equal(urlReady.workerData, undefined, "default workerData is undefined");
    deepEqual(urlReady.argv, [], "default argv is empty");
    urlWorker.postMessage({ kind: "close" });
    const urlCode = await urlExit;
    equal(urlCode[0], 0, "file URL worker exit code");

    // ------------------------------------------------------------------
    // Missing worker script: async error + exit, like Node
    // ------------------------------------------------------------------
    const missing = new Worker(join(directory, "missing.mjs"));
    let missingOnline = false;
    missing.on("online", () => {
        missingOnline = true;
    });
    const missingError = once(missing, "error");
    const missingExit = once(missing, "exit");
    const missingErrorArgs = await missingError;
    const missingExitArgs = await missingExit;
    equal(missingOnline, true, "missing worker reports online before the error");
    equal(missingExitArgs[0], 1, "missing worker exit code");
    assert(
        missingErrorArgs[0] instanceof Error &&
            missingErrorArgs[0].message.indexOf("missing.mjs") !== -1,
        "missing worker error names the script",
    );

    // ------------------------------------------------------------------
    // Several isolated workers with unique thread ids
    // ------------------------------------------------------------------
    const isolateChild = child("isolate.mjs", `
import { parentPort, workerData, isMainThread, threadId } from "node:worker_threads";
if (isMainThread) throw new Error("isolate child on main thread");
parentPort.postMessage({ id: workerData.id, threadId, value: workerData.id * 10 });
parentPort.close();
`);
    const isolated = [];
    for (let index = 1; index <= 3; index += 1) {
        const worker = new Worker(isolateChild, { workerData: { id: index } });
        isolated.push({ worker, nextMessage: messageQueue(worker), exit: once(worker, "exit") });
    }
    const seenIds = new Set();
    const seenThreads = new Set();
    for (const item of isolated) {
        const message = await item.nextMessage();
        equal(message.value, message.id * 10, "isolated worker result");
        seenIds.add(message.id);
        seenThreads.add(message.threadId);
        const code = await item.exit;
        equal(code[0], 0, "isolated worker exit code");
    }
    equal(seenIds.size, 3, "three isolated workers replied");
    equal(seenThreads.size, 3, "worker thread ids are unique");

    // ------------------------------------------------------------------
    // Worker error and process.exit
    // ------------------------------------------------------------------
    const descriptorChild = child("fd.mjs", `
import { parentPort, workerData } from "node:worker_threads";
import { openSync, promises } from "node:fs";
const fd = openSync(workerData.path, "r");
const file = await promises.open(workerData.path, "r");
parentPort.postMessage([fd, file.fd]);
if (workerData.action === "fail") throw new Error("fd worker failed");
if (workerData.action === "terminate") setInterval(() => {}, 1000);
`);
    const parentFd = openSync(descriptorChild, "r");
    try {
        for (const action of ["finish", "fail", "terminate"]) {
            const worker = new Worker(pathToFileURL(descriptorChild), {
                workerData: { action, path: descriptorChild },
            });
            const exited = once(worker, "exit");
            const message = once(worker, "message");
            let failure;
            worker.on("error", error => { failure = error; });
            const [fds] = await message;
            if (action === "terminate") await worker.terminate();
            const [status] = await exited;
            equal(status, action === "finish" ? 0 : 1, "fd worker status");
            equal(Boolean(failure), action === "fail", "fd worker error");
            for (const fd of fds) {
                let code;
                try { fsyncSync(fd); } catch (e) { code = e.code; }
                equal(code, "EBADF", "worker descriptor survived " + action);
            }
            fsyncSync(parentFd);
        }
    } finally {
        closeSync(parentFd);
    }

    const throwing = new Worker(throwChild);
    const throwEvents = [];
    throwing.on("message", (value) => throwEvents.push("message:" + value.kind));
    throwing.on("error", (error) => throwEvents.push("error:" + error.message));
    const throwingExit = once(throwing, "exit");
    const throwCode = await throwingExit;
    equal(throwCode[0], 1, "throwing worker exit code");
    assert(
        throwEvents.some((entry) => entry.indexOf("worker-boom") !== -1),
        "worker error contains the thrown message",
    );

    const exiting = new Worker(exitChild);
    const exitingExit = once(exiting, "exit");
    const exitingQueue = messageQueue(exiting);
    const bye = await exitingQueue();
    equal(bye.code, 7, "process.exit message");
    const exitingCode = await exitingExit;
    equal(exitingCode[0], 7, "process.exit worker code");

    // ------------------------------------------------------------------
    // terminate: CPU-bound and idle workers
    // ------------------------------------------------------------------
    const spinning = new Worker(spinChild);
    await once(spinning, "online");
    const spinningExit = once(spinning, "exit");
    const spinningCode = await spinning.terminate();
    equal(spinningCode, 1, "terminate resolves with code 1");
    const spinningExitArgs = await spinningExit;
    equal(spinningExitArgs[0], 1, "terminated CPU-bound worker exit code");
    if (isNanojs) equal(spinning.exitCode, 1, "terminated worker exitCode");

    const waiting = new Worker(waitChild);
    await once(waiting, "online");
    const waitingExit = once(waiting, "exit");
    const waitingCode = await waiting.terminate();
    equal(waitingCode, 1, "terminate idle worker resolves with code 1");
    const waitingExitArgs = await waitingExit;
    equal(waitingExitArgs[0], 1, "terminated idle worker exit code");
    const again = await waiting.terminate();
    equal(again, undefined, "terminate after exit resolves without a code");

    // ------------------------------------------------------------------
    // MessageChannel inside the main thread
    // ------------------------------------------------------------------
    const channel = new MessageChannel();
    assert(channel.port1 instanceof MessagePort, "port1 is a MessagePort");
    assert(channel.port2 instanceof MessagePort, "port2 is a MessagePort");
    const portMessage = once(channel.port1, "message");
    channel.port2.postMessage({ hello: "port", n: 5 });
    const [portValue] = await portMessage;
    deepEqual(portValue, { hello: "port", n: 5 }, "main-thread port message");
    channel.port2.start();
    const portClosed = once(channel.port2, "close");
    channel.port1.close();
    if (isNanojs) await portClosed;
    else channel.port2.close();
    channel.port1.close();

    // ------------------------------------------------------------------
    // Port transfer to a worker and back
    // ------------------------------------------------------------------
    const portWorker = new Worker(portChild);
    const nextPortWorker = messageQueue(portWorker);
    const portWorkerExit = once(portWorker, "exit");
    await nextPortWorker(); // port-child-ready
    const toWorker = new MessageChannel();
    const pong = once(toWorker.port1, "message");
    portWorker.postMessage(
        { kind: "use-port", port: toWorker.port2 },
        [toWorker.port2],
    );
    // Node silently ignores sends through a detached port.
    toWorker.port2.postMessage("detached");
    toWorker.port1.postMessage({ ping: 1 });
    const [pongValue] = await pong;
    equal(pongValue.kind, "pong", "transferred port reply kind");
    deepEqual(pongValue.value, { ping: 1 }, "transferred port reply value");
    assert(pongValue.threadId > 0, "reply came from a worker thread");
    const mainPortClosed = once(toWorker.port1, "close");
    const portWorkerCode = await portWorker.terminate();
    equal(portWorkerCode, 1, "port worker terminates");
    await portWorkerExit;
    if (isNanojs) await mainPortClosed;

    // ------------------------------------------------------------------
    // Port transfer from a worker to the main thread
    // ------------------------------------------------------------------
    const reverseWorker = new Worker(reversePortChild);
    const reverseQueue = messageQueue(reverseWorker);
    const reverseExit = once(reverseWorker, "exit");
    const reverseMessage = await reverseQueue();
    equal(reverseMessage.kind, "port", "reverse port message kind");
    assert(reverseMessage.port instanceof MessagePort, "transferred port is a MessagePort");
    const reverseReply = once(reverseMessage.port, "message");
    const reverseClosed = once(reverseMessage.port, "close");
    reverseMessage.port.postMessage("hello-from-main");
    const [reverseValue] = await reverseReply;
    equal(reverseValue.kind, "reverse", "reverse reply kind");
    equal(reverseValue.value, "hello-from-main", "worker received main-thread port message");
    const reverseCode = await reverseExit;
    equal(reverseCode[0], 0, "reverse port worker exit code");
    if (isNanojs) await reverseClosed;

    // ------------------------------------------------------------------
    // Extended worker_threads surface
    // ------------------------------------------------------------------
    equal(SHARE_ENV, SHARE_ENV, "SHARE_ENV identity");
    equal(isInternalThread, false, "isInternalThread");
    equal(typeof resourceLimits, "object", "resourceLimits export");
    for (const name of [
        "cpuUsage", "getHeapSnapshot", "getHeapStatistics", "resourceLimits",
        "startCpuProfile", "startHeapProfile", "stderr", "stdin", "stdout",
        "threadId", "threadName",
    ]) {
        assert(
            Object.getOwnPropertyNames(Worker.prototype).includes(name),
            "Worker.prototype." + name,
        );
    }
    for (const name of ["hasRef", "onmessageerror"]) {
        assert(
            Object.getOwnPropertyNames(MessagePort.prototype).includes(name),
            "MessagePort.prototype." + name,
        );
    }

    setEnvironmentData("fixture-env", { shared: true });
    deepEqual(getEnvironmentData("fixture-env"), { shared: true }, "environment data");
    setEnvironmentData("fixture-env", undefined);
    equal(getEnvironmentData("fixture-env"), undefined, "environment data removal");

    const syncChannel = new MessageChannel();
    syncChannel.port1.postMessage({ sync: 1 });
    deepEqual(receiveMessageOnPort(syncChannel.port2), { message: { sync: 1 } },
        "receiveMessageOnPort");
    equal(receiveMessageOnPort(syncChannel.port2), undefined,
        "receiveMessageOnPort empty");
    syncChannel.port1.close();
    syncChannel.port2.close();

    const uncloneable = {};
    markAsUncloneable(uncloneable);
    const cloneProbe = new MessageChannel();
    assertThrows(() => cloneProbe.port1.postMessage(uncloneable), "uncloneable value");
    cloneProbe.port1.close();
    cloneProbe.port2.close();
    const untransferable = new MessageChannel();
    markAsUntransferable(untransferable.port1);
    equal(isMarkedAsUntransferable(untransferable.port1), true, "untransferable mark");
    assertThrows(
        () => untransferable.port2.postMessage({}, [untransferable.port1]),
        "untransferable port",
    );
    untransferable.port1.close();
    untransferable.port2.close();

    let lockValue;
    const lockName = "fixture-" + Math.random();
    const lockResult = await locks.request(lockName, (lock) => {
        lockValue = lock.name + ":" + lock.mode;
        return 17;
    });
    equal(lockResult, 17, "locks.request resolves callback result");
    equal(lockValue, lockName + ":exclusive", "locks.request lock identity");
    const lockQuery = await locks.query();
    deepEqual(lockQuery.held, [], "locks.query after release");

    const localChannel = new BroadcastChannel("fixture-local");
    const localPeer = new BroadcastChannel("fixture-local");
    const localMessage = new Promise((resolve) => {
        localPeer.onmessage = (event) => resolve(event);
    });
    localChannel.postMessage({ local: true });
    const localEvent = await localMessage;
    deepEqual(localEvent.data, { local: true }, "BroadcastChannel local delivery");
    localChannel.close();
    localPeer.close();

    const channelChild = child("channel.mjs", `
import { parentPort, BroadcastChannel, getEnvironmentData, postMessageToThread, threadId } from "node:worker_threads";
import process from "node:process";
const channel = new BroadcastChannel("fixture-broadcast");
channel.onmessage = (event) => parentPort.postMessage({
    kind: "broadcast",
    data: event.data,
    env: getEnvironmentData("fixture-env-child"),
});
process.on("workerMessage", async (value, source) => {
    if (value && value.kind === "ping") {
        parentPort.postMessage({
            kind: "pong",
            value: value.value,
            threadId,
            env: getEnvironmentData("fixture-env-child"),
        });
        await postMessageToThread(source, { kind: "ack", from: threadId });
    }
});
parentPort.postMessage({ kind: "ready", env: getEnvironmentData("fixture-env-child") });
`);

    setEnvironmentData("fixture-env-child", { nested: [1, 2] });
    const channelWorker = new Worker(channelChild);
    const nextChannelMessage = messageQueue(channelWorker);
    const channelWorkerExit = once(channelWorker, "exit");
    const channelReady = await nextChannelMessage();
    equal(channelReady.kind, "ready", "channel worker ready");
    deepEqual(channelReady.env, { nested: [1, 2] }, "environment data crosses workers");

    const mainBroadcast = new BroadcastChannel("fixture-broadcast");
    const broadcastInWorker = nextChannelMessage();
    mainBroadcast.postMessage({ cross: true });
    const broadcastResult = await broadcastInWorker;
    equal(broadcastResult.kind, "broadcast", "cross-thread broadcast kind");
    deepEqual(broadcastResult.data, { cross: true }, "cross-thread broadcast data");
    deepEqual(broadcastResult.env, { nested: [1, 2] }, "cross-thread environment data");

    const workerPong = nextChannelMessage();
    const workerAck = new Promise((resolve) => process.once("workerMessage", resolve));
    await postMessageToThread(channelWorker.threadId, { kind: "ping", value: 5 });
    const pongMessage = await workerPong;
    equal(pongMessage.kind, "pong", "postMessageToThread reply kind");
    equal(pongMessage.value, 5, "postMessageToThread payload");
    equal(pongMessage.threadId, channelWorker.threadId, "postMessageToThread reply thread");
    deepEqual(pongMessage.env, { nested: [1, 2] }, "postMessageToThread environment data");
    const ackMessage = await workerAck;
    equal(ackMessage.kind, "ack", "postMessageToThread acknowledgment");

    await channelWorker.terminate();
    await channelWorkerExit;
    mainBroadcast.close();

    if (isNanojs) {
        assertThrows(
            () => moveMessagePortToContext(new MessageChannel().port1, {}),
            "moveMessagePortToContext",
        );
    }

    process.stdout.write("worker-threads-ok\n");
} finally {
    clearTimeout(watchdog);
    rmSync(directory, { recursive: true, force: true });
}
