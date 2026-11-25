// Cross-checks the node:stream / node:events / node:util / node:assert
// compatibility additions. The file intentionally imports the default export
// so it runs unchanged under Node and nanojs (named facade exports are listed
// separately by the integration step).
import assert from "node:assert";
import events from "node:events";
import stream from "node:stream";
import util from "node:util";
import { createRequire } from "node:module";

const { EventEmitter, once, on } = events;
const { Readable, Writable, Duplex, Transform, PassThrough } = stream;

function fail(message) {
    throw new Error("node-js-extra: " + message);
}

function ok(value, message) {
    if (!value) fail(message || "expected a truthy value");
}

function eq(actual, expected, message) {
    if (!Object.is(actual, expected)) {
        fail((message || "equality") + ": " + String(actual) + " !== " + String(expected));
    }
}

function includes(haystack, needle, message) {
    if (String(haystack).indexOf(needle) === -1) {
        fail((message || "substring") + ": " + String(haystack) + " lacks " + needle);
    }
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function eventOnce(emitter, event) {
    return new Promise((resolve, reject) => {
        const onEvent = (...args) => {
            emitter.removeListener("error", onError);
            resolve(args);
        };
        const onError = (error) => {
            emitter.removeListener(event, onEvent);
            reject(error);
        };
        emitter.once(event, onEvent);
        emitter.once("error", onError);
    });
}

async function rejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    fail("expected a rejection");
}

let completed = false;
const watchdog = setTimeout(() => {
    if (completed) return;
    process.stderr.write("node-js-extra: watchdog timeout\n");
    process.exitCode = 1;
}, 10000);

// ---------------------------------------------------------------------------
// Export surface
// ---------------------------------------------------------------------------

function testExports() {
    ok(typeof stream.Readable.prototype.toArray === "function", "Readable#toArray export");
    ok(typeof stream.Readable.prototype.map === "function", "Readable#map export");
    ok(typeof stream.Readable.prototype.filter === "function", "Readable#filter export");
    ok(typeof stream.Readable.prototype.forEach === "function", "Readable#forEach export");
    ok(typeof stream.Readable.prototype.reduce === "function", "Readable#reduce export");
    ok(typeof stream.Readable.prototype.iterator === "function", "Readable#iterator export");
    ok(typeof EventEmitter.captureRejections === "boolean", "captureRejections default");
    ok(typeof EventEmitter.captureRejectionSymbol === "symbol", "captureRejectionSymbol");
    ok(events.captureRejectionSymbol === EventEmitter.captureRejectionSymbol, "capture symbol identity");
    ok(typeof util.deprecate === "function", "util.deprecate export");
    ok(typeof util.debuglog === "function", "util.debuglog export");
    ok(typeof util.getSystemErrorName === "function", "util.getSystemErrorName export");
    ok(typeof util.getSystemErrorMap === "function", "util.getSystemErrorMap export");
    ok(typeof assert.partialDeepStrictEqual === "function", "assert.partialDeepStrictEqual export");
    ok(assert.strict.partialDeepStrictEqual === assert.partialDeepStrictEqual,
        "strict partialDeepStrictEqual identity");

    const require = createRequire(import.meta.url);
    ok(require("node:stream") === stream, "CJS/ESM stream identity");
    ok(require("node:events") === events, "CJS/ESM events identity");
    ok(require("node:util") === util, "CJS/ESM util identity");
    ok(require("node:assert") === assert, "CJS/ESM assert identity");
}

// ---------------------------------------------------------------------------
// Readable async-iterable helpers
// ---------------------------------------------------------------------------

async function testReadableHelpers() {
    eq(
        JSON.stringify(await Readable.from([1, 2, 3], { objectMode: true }).toArray()),
        "[1,2,3]",
        "toArray",
    );

    const mapped = Readable.from([1, 2, 3], { objectMode: true }).map(async (value, options) => {
        ok(options && "signal" in options, "map options signal");
        if (typeof AbortSignal === "function") {
            ok(options.signal instanceof AbortSignal, "map options AbortSignal");
        }
        await delay(1);
        return value * 2;
    });
    ok(mapped instanceof Readable, "map returns Readable");
    eq(mapped.readableObjectMode, true, "map objectMode");
    eq(JSON.stringify(await mapped.toArray()), "[2,4,6]", "map values");

    const filtered = Readable.from([1, 2, 3, 4], { objectMode: true }).filter(async (value, options) => {
        ok(options && "signal" in options, "filter options signal");
        await delay(1);
        return value % 2 === 0;
    });
    ok(filtered instanceof Readable, "filter returns Readable");
    eq(JSON.stringify(await filtered.toArray()), "[2,4]", "filter values");

    const seen = [];
    const forEachResult = await Readable.from([1, 2], { objectMode: true }).forEach((value, options) => {
        ok(options && "signal" in options, "forEach options signal");
        seen.push(value);
    });
    eq(forEachResult, undefined, "forEach returns undefined");
    eq(seen.join(","), "1,2", "forEach values");

    eq(
        await Readable.from([1, 2, 3], { objectMode: true }).reduce((total, value) => total + value),
        6,
        "reduce without initial",
    );
    eq(
        await Readable.from([1, 2, 3], { objectMode: true }).reduce(
            (total, value) => total + value,
            10,
        ),
        16,
        "reduce with initial",
    );
    const emptyError = await rejection(
        Readable.from([], { objectMode: true }).reduce((total, value) => total + value),
    );
    eq(emptyError.code, "ERR_MISSING_ARGS", "reduce empty code");

    const failing = new Readable({
        read() {
            this.destroy(new Error("read-failed"));
        },
    });
    const readError = await rejection(failing.toArray());
    eq(readError.message, "read-failed", "toArray source error");

    if (typeof AbortController === "function") {
        const hanging = new Readable({ read() {} });
        hanging.push("one");
        const controller = new AbortController();
        controller.abort();
        const abortedResult = await hanging.toArray({ signal: controller.signal }).then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        ok(abortedResult.error, "toArray abort rejects");
        eq(abortedResult.error.name, "AbortError", "toArray abort name");
        eq(abortedResult.error.code, "ABORT_ERR", "toArray abort code");
        ok(hanging.destroyed, "toArray abort destroys source");
    }

    const iterator = Readable.from(["a", "b"], { objectMode: true }).iterator({ destroyOnReturn: false });
    eq((await iterator.next()).value, "a", "iterator first");
    await iterator.return();
}

// ---------------------------------------------------------------------------
// Stream lifecycle ordering and cleanup
// ---------------------------------------------------------------------------

async function testStreamLifecycle() {
    const order = [];
    const writable = new Writable({
        highWaterMark: 1,
        write(chunk, encoding, callback) {
            order.push("write:" + chunk);
            setTimeout(() => {
                order.push("callback:" + chunk);
                callback();
            }, 1);
        },
    });
    writable.on("finish", () => order.push("finish"));
    writable.on("close", () => order.push("close"));
    eq(writable.write("a"), false, "backpressure return");
    await eventOnce(writable, "drain");
    writable.end("b");
    await eventOnce(writable, "close");
    ok(order.indexOf("write:a") < order.indexOf("callback:a"), "write before callback");
    ok(order.indexOf("callback:a") < order.indexOf("write:b"), "second write after first callback");
    eq(order[order.length - 2], "finish", "finish before close");
    eq(order[order.length - 1], "close", "close last");

    const errorOrder = [];
    const failing = new Writable({
        write(chunk, encoding, callback) {
            callback();
        },
    });
    failing.on("error", () => errorOrder.push("error"));
    failing.on("close", () => errorOrder.push("close"));
    const failingClosed = new Promise((resolve) => failing.once("close", resolve));
    failing.destroy(new Error("destroy-order"));
    await failingClosed;
    eq(errorOrder.join(","), "error,close", "error before close");

    const duplex = new Duplex({
        read() {},
        write(chunk, encoding, callback) {
            callback();
        },
    });
    const duplexOrder = [];
    duplex.on("end", () => duplexOrder.push("end"));
    duplex.on("finish", () => duplexOrder.push("finish"));
    duplex.on("close", () => duplexOrder.push("close"));
    const duplexFinished = new Promise((resolve) => {
        stream.finished(duplex, (error) => resolve(error || null));
    });
    const duplexClosed = eventOnce(duplex, "close");
    duplex.resume();
    duplex.end("x");
    duplex.push(null);
    eq(await duplexFinished, null, "duplex finished");
    await duplexClosed;
    ok(duplex.readableEnded && duplex.writableFinished, "duplex both sides ended");
    eq(duplexOrder.filter((entry) => entry === "end").length, 1, "duplex one end");
    eq(duplexOrder.filter((entry) => entry === "finish").length, 1, "duplex one finish");
    eq(duplexOrder[duplexOrder.length - 1], "close", "duplex close last");

    let cleanupCalls = 0;
    const cleaned = new PassThrough();
    cleaned.resume();
    const cleanup = stream.finished(cleaned, () => {
        cleanupCalls += 1;
    });
    eq(typeof cleanup, "function", "finished cleanup function");
    cleanup();
    cleaned.end();
    await delay(10);
    eq(cleanupCalls, 0, "finished cleanup suppresses callback");

    const premature = new PassThrough();
    premature.resume();
    const prematureResult = new Promise((resolve) => {
        stream.finished(premature, (error) => resolve(error || null));
    });
    premature.destroy();
    const prematureError = await prematureResult;
    ok(prematureError, "premature close error");
    eq(prematureError.code, "ERR_STREAM_PREMATURE_CLOSE", "premature close code");

    const middle = new Transform({
        transform(chunk, encoding, callback) {
            callback(new Error("pipeline-middle"));
        },
    });
    const sink = new PassThrough();
    sink.resume();
    const pipelineError = await new Promise((resolve) => {
        stream.pipeline(Readable.from(["x"]), middle, sink, (error) => resolve(error || null));
    });
    eq(pipelineError && pipelineError.message, "pipeline-middle", "pipeline error");
    await delay(20);
    ok(middle.destroyed && sink.destroyed, "pipeline destroys failed chain");
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

async function testEvents() {
    const captureErrors = [];
    const capturing = new EventEmitter({ captureRejections: true });
    capturing.on("error", (error) => captureErrors.push(error));
    capturing.on("job", async (value) => {
        await delay(1);
        throw new Error("job-" + value);
    });
    ok(capturing.emit("job", 4), "capture emit");
    await delay(10);
    eq(captureErrors.length, 1, "capture rejection count");
    eq(captureErrors[0].message, "job-4", "capture rejection value");

    const onceErrors = [];
    const onceEmitter = new EventEmitter({ captureRejections: true });
    onceEmitter.on("error", (error) => onceErrors.push(error));
    onceEmitter.once("job", async () => {
        throw new Error("once-job");
    });
    onceEmitter.emit("job");
    onceEmitter.emit("job");
    await delay(10);
    eq(onceErrors.length, 1, "once rejection captured once");
    eq(onceErrors[0].message, "once-job", "once rejection value");

    const monitorOrder = [];
    const monitored = new EventEmitter({ captureRejections: true });
    monitored.on(EventEmitter.errorMonitor, (error) => monitorOrder.push("monitor:" + error.message));
    monitored.on("error", (error) => monitorOrder.push("error:" + error.message));
    monitored.on("work", async () => {
        throw new Error("zap");
    });
    monitored.emit("work");
    await delay(10);
    eq(monitorOrder.join(","), "monitor:zap,error:zap", "errorMonitor order");

    const monitorFailure = new EventEmitter();
    let handled = 0;
    monitorFailure.on(EventEmitter.errorMonitor, () => {
        throw new Error("monitor-failure");
    });
    monitorFailure.on("error", () => {
        handled += 1;
    });
    let monitorThrown = null;
    try {
        monitorFailure.emit("error", new Error("original"));
    } catch (error) {
        monitorThrown = error;
    }
    eq(monitorThrown && monitorThrown.message, "monitor-failure", "monitor throw propagates");
    eq(handled, 0, "monitor throw skips error listeners");

    const customCalls = [];
    const custom = new EventEmitter({ captureRejections: true });
    custom[events.captureRejectionSymbol] = (error, type, ...args) => {
        customCalls.push({ error, type, args });
    };
    custom.on("explode", async (value) => {
        throw new Error("symbol-" + value);
    });
    custom.emit("explode", 9);
    await delay(10);
    eq(customCalls.length, 1, "captureRejectionSymbol count");
    eq(customCalls[0].error.message, "symbol-9", "captureRejectionSymbol error");
    eq(customCalls[0].type, "explode", "captureRejectionSymbol type");
    eq(customCalls[0].args[0], 9, "captureRejectionSymbol args");

    const previousCapture = EventEmitter.captureRejections;
    EventEmitter.captureRejections = true;
    const staticErrors = [];
    const staticEmitter = new EventEmitter();
    staticEmitter.on("error", (error) => staticErrors.push(error));
    staticEmitter.on("work", async () => {
        throw new Error("static-job");
    });
    staticEmitter.emit("work");
    await delay(10);
    EventEmitter.captureRejections = previousCapture;
    eq(staticErrors.length, 1, "static captureRejections");
    eq(staticErrors[0].message, "static-job", "static capture value");

    const closeEmitter = new EventEmitter();
    const closeIterator = on(closeEmitter, "data", { close: ["end"] });
    closeEmitter.emit("data", 1);
    closeEmitter.emit("end");
    const first = await closeIterator.next();
    const second = await closeIterator.next();
    eq(JSON.stringify(first), '{"value":[1],"done":false}', "events.on queued value");
    eq(second.done, true, "events.on close done");
    eq(closeEmitter.listenerCount("data"), 0, "events.on close data cleanup");
    eq(closeEmitter.listenerCount("end"), 0, "events.on close end cleanup");

    const earlyClose = new EventEmitter();
    const earlyIterator = on(earlyClose, "data", { close: ["end"] });
    earlyClose.emit("end");
    eq((await earlyIterator.next()).done, true, "events.on early close");

    if (typeof AbortController === "function") {
        const abortController = new AbortController();
        const abortEmitter = new EventEmitter();
        const abortIterator = on(abortEmitter, "data", { signal: abortController.signal });
        const pendingNext = abortIterator.next().then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        abortController.abort();
        const abortResult = await pendingNext;
        eq(abortResult.error && abortResult.error.name, "AbortError", "events.on abort name");
        eq(abortResult.error && abortResult.error.code, "ABORT_ERR", "events.on abort code");
        eq(abortEmitter.listenerCount("data"), 0, "events.on abort cleanup");

        const onceController = new AbortController();
        const onceAbort = once(new EventEmitter(), "ready", { signal: onceController.signal }).then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        onceController.abort();
        const onceResult = await onceAbort;
        eq(onceResult.error && onceResult.error.name, "AbortError", "events.once abort name");
        eq(onceResult.error && onceResult.error.code, "ABORT_ERR", "events.once abort code");
    }

    const errorEmitter = new EventEmitter();
    const errorPromise = once(errorEmitter, "ready").then(
        (value) => ({ value }),
        (error) => ({ error }),
    );
    errorEmitter.emit("error", new Error("events-once-error"));
    const onceError = await errorPromise;
    eq(onceError.error && onceError.error.message, "events-once-error", "events.once error");
}

// ---------------------------------------------------------------------------
// util
// ---------------------------------------------------------------------------

async function testUtil() {
    let deprecatedCalls = 0;
    const warnings = [];
    const originalEmitWarning = process.emitWarning;
    let warningPatched = false;
    try {
        process.emitWarning = (...args) => warnings.push(args);
        warningPatched = process.emitWarning !== originalEmitWarning;
    } catch (_) {
        warningPatched = false;
    }
    const method = util.deprecate(
        function deprecatedMethod(value) {
            deprecatedCalls += 1;
            return this.base + value;
        },
        "old api",
        "DEP9999",
    );
    eq(method.call({ base: 10 }, 5), 15, "deprecate receiver");
    eq(method.call({ base: 10 }, 6), 16, "deprecate second call");
    eq(deprecatedCalls, 2, "deprecate invokes target");
    if (warningPatched) {
        eq(warnings.length, 1, "deprecate warns once");
        eq(warnings[0][0], "old api", "deprecate message");
        eq(warnings[0][1], "DeprecationWarning", "deprecate warning type");
        eq(warnings[0][2], "DEP9999", "deprecate code");
        eq(typeof warnings[0][3], "function", "deprecate constructor option");
    }

    class Legacy {
        constructor(value) {
            this.value = value;
        }
    }
    const DeprecatedLegacy = util.deprecate(Legacy, "legacy class");
    const legacy = new DeprecatedLegacy(7);
    ok(legacy instanceof Legacy && legacy instanceof DeprecatedLegacy, "deprecate constructor");
    eq(legacy.value, 7, "deprecate constructor value");
    eq(DeprecatedLegacy.prototype, Legacy.prototype, "deprecate prototype identity");
    if (warningPatched) process.emitWarning = originalEmitWarning;

    const initialDebug = process.env.NODE_DEBUG || "";
    let callbackArgument = null;
    const debugWithCallback = util.debuglog("NJS_EXTRA", (debugFn) => {
        callbackArgument = debugFn;
    });
    debugWithCallback("not enabled");
    eq(typeof callbackArgument, "function", "debuglog callback argument");
    if (initialDebug === "") {
        eq(callbackArgument.enabled, false, "debuglog callback enabled state");
        eq(debugWithCallback.enabled, false, "debuglog disabled");
    }

    const debug = util.debuglog("NJS_EXTRA");
    if (initialDebug === "") {
        eq(debug.enabled, false, "debuglog enabled getter");
        const writes = [];
        const originalWrite = process.stderr.write;
        let writePatched = false;
        try {
            process.stderr.write = (chunk) => {
                writes.push(String(chunk));
                return true;
            };
            writePatched = process.stderr.write !== originalWrite;
        } catch (_) {
            writePatched = false;
        }
        debug("hidden %d", 1);
        if (writePatched) process.stderr.write = originalWrite;
        if (writePatched) eq(writes.length, 0, "debuglog disabled output");
    }

    eq(util.getSystemErrorName(-2), "ENOENT", "getSystemErrorName ENOENT");
    eq(util.getSystemErrorName(-13), "EACCES", "getSystemErrorName EACCES");
    eq(util.getSystemErrorName(-4095), "EOF", "getSystemErrorName EOF");
    eq(util.getSystemErrorName(-9999), "Unknown system error -9999", "getSystemErrorName unknown");
    const errorMap = util.getSystemErrorMap();
    ok(errorMap instanceof Map, "getSystemErrorMap Map");
    const enoent = errorMap.get(-2);
    ok(Array.isArray(enoent) && enoent.length === 2, "getSystemErrorMap entry");
    eq(enoent[0], "ENOENT", "getSystemErrorMap name");
    eq(typeof enoent[1], "string", "getSystemErrorMap message");
    ok(!errorMap.has(2), "getSystemErrorMap rejects positive keys");
    ok(util.getSystemErrorMap() !== errorMap, "getSystemErrorMap returns fresh Map");

    for (const code of [0, 1, 1.5]) {
        const error = (() => {
            try {
                util.getSystemErrorName(code);
            } catch (caught) {
                return caught;
            }
            return null;
        })();
        eq(error && error.name, "RangeError", "getSystemErrorName range " + code);
        eq(error && error.code, "ERR_OUT_OF_RANGE", "getSystemErrorName range code " + code);
    }
    for (const code of ["2", null, undefined]) {
        const error = (() => {
            try {
                util.getSystemErrorName(code);
            } catch (caught) {
                return caught;
            }
            return null;
        })();
        eq(error && error.name, "TypeError", "getSystemErrorName type " + String(code));
        eq(error && error.code, "ERR_INVALID_ARG_TYPE", "getSystemErrorName type code");
    }

    const receiver = {
        factor: 3,
        multiply(value, callback) {
            callback(null, value * this.factor);
        },
    };
    const promisified = util.promisify(receiver.multiply);
    eq(await promisified.call(receiver, 4), 12, "promisify receiver");

    const asyncReceiver = {
        base: 7,
        async add(value) {
            return this.base + value;
        },
    };
    const callbackified = util.callbackify(asyncReceiver.add);
    const callbackValue = await new Promise((resolve, reject) => {
        callbackified.call(asyncReceiver, 5, (error, value) => {
            if (error) reject(error);
            else resolve(value);
        });
    });
    eq(callbackValue, 12, "callbackify receiver");

    ok(util.types.isNativeError(new TypeError("x")), "types native error");
    ok(!util.types.isNativeError(Object.create(Error.prototype)), "types non-native error");
    ok(!util.types.isNativeError({ name: "Error", message: "x" }), "types plain error");
    ok(util.types.isTypedArray(new Uint8Array(1)), "types typed array");
    ok(!util.types.isTypedArray(new DataView(new ArrayBuffer(1))), "types data view");
    ok(util.types.isArrayBufferView(new DataView(new ArrayBuffer(1))), "types array buffer view");
    ok(util.types.isBoxedPrimitive(new Number(1)), "types boxed primitive");
    ok(!util.types.isBoxedPrimitive(1), "types unboxed primitive");
    ok(util.types.isPromise(Promise.resolve(1)), "types promise");
    ok(!util.types.isPromise({ then() {} }), "types thenable");
    ok(util.types.isAnyArrayBuffer(new ArrayBuffer(1)), "types array buffer");
    ok(util.types.isDate(new Date()) && !util.types.isDate(null), "types date");
    ok(util.types.isMap(new Map()) && !util.types.isMap(new Set()), "types map");

    const custom = {};
    Object.defineProperty(custom, util.inspect.custom, {
        value() {
            return "CUSTOM";
        },
    });
    eq(util.inspect(custom), "CUSTOM", "inspect custom");
    ok(util.inspect(custom, { customInspect: false }) !== "CUSTOM", "inspect custom disabled");
    const nested = { a: { b: { c: { d: 1 } } } };
    includes(util.inspect(nested, { depth: null }), "d: 1", "inspect depth null");
    includes(util.inspect([1, 2, 3], { maxArrayLength: 2 }), "more item", "inspect maxArrayLength");
    includes(util.formatWithOptions({ depth: null }, "%O", nested), "d: 1", "formatWithOptions depth");
    eq(util.inspect(1), "1", "inspect primitive");
}

// ---------------------------------------------------------------------------
// assert
// ---------------------------------------------------------------------------

async function testAssert() {
    const partial = assert.partialDeepStrictEqual;

    partial({ a: 1, b: 2 }, { a: 1 });
    partial({ nested: { a: 1, b: 2 } }, { nested: { a: 1 } });
    partial([1, 2, 3], [1, 3]);
    partial([1, 2, 3], [2]);
    partial([1, 2, 1], [1, 1]);
    partial(new Uint8Array([1, 2, 3]), new Uint8Array([1, 3]));
    partial(new Map([["a", { x: 1, y: 2 }], ["b", 3]]), new Map([["a", { x: 1 }]]));
    partial(new Set([{ a: 1, b: 2 }]), new Set([{ a: 1 }]));
    partial(new TypeError("x", { cause: { a: 1, b: 2 } }), new TypeError("x", { cause: { a: 1 } }));
    partial({ a: undefined }, {});
    partial({ a: 1, [Symbol.for("node-js-extra")]: 1 }, { [Symbol.for("node-js-extra")]: 1 });

    class PlainCompared {
        constructor() {
            this.a = 1;
        }
    }
    partial(new PlainCompared(), { a: 1 });
    partial({ a: 1 }, new PlainCompared());

    function cyclic(value) {
        const object = { value };
        object.self = object;
        return object;
    }
    partial(cyclic(1), cyclic(1));

    const failures = [
        () => partial([1, 2, 3], [3, 1]),
        () => partial([1, 2], [1, 1]),
        () => partial(new Uint8Array([1, 2, 3]), new Uint8Array([3, 1])),
        () => partial(new Map([["a", 1]]), new Map([["b", 1]])),
        () => partial(new Set([1]), new Set([1, 2])),
        () => partial(new TypeError("x"), new Error("x")),
        () => partial(cyclic(1), cyclic(2)),
        () => partial({ a: 1 }, { a: 2 }),
        () => partial({}, { a: 1 }),
    ];
    for (const run of failures) {
        let failure = null;
        try {
            run();
        } catch (error) {
            failure = error;
        }
        ok(failure, "partial failure throws");
        ok(failure instanceof assert.AssertionError, "partial failure AssertionError");
        eq(failure.code, "ERR_ASSERTION", "partial failure code");
        eq(failure.operator, "partialDeepStrictEqual", "partial failure operator");
        eq(failure.generatedMessage, true, "partial failure generatedMessage");
    }

    let deepFailure = null;
    try {
        assert.deepStrictEqual({ a: 1 }, { a: 2 });
    } catch (error) {
        deepFailure = error;
    }
    ok(deepFailure instanceof assert.AssertionError, "deepStrictEqual metadata type");
    eq(deepFailure.code, "ERR_ASSERTION", "deepStrictEqual metadata code");
    eq(deepFailure.operator, "deepStrictEqual", "deepStrictEqual metadata operator");
    eq(deepFailure.generatedMessage, true, "deepStrictEqual generatedMessage");

    const shared = { v: 1 };
    ok(
        !util.isDeepStrictEqual(
            { a: shared, b: shared },
            { a: { v: 2 }, b: { v: 2 } },
        ),
        "deep shared reference mismatch",
    );
    ok(!util.isDeepStrictEqual([, 1], [undefined, 1]), "deep array hole");
    ok(util.isDeepStrictEqual([, 1], [, 1]), "deep array holes equal");
    ok(
        util.isDeepStrictEqual(
            new Error("x", { cause: { a: 1 } }),
            new Error("x", { cause: { a: 1 } }),
        ),
        "deep error cause equal",
    );
    ok(
        !util.isDeepStrictEqual(
            new Error("x", { cause: { a: 1 } }),
            new Error("x", { cause: { a: 2 } }),
        ),
        "deep error cause mismatch",
    );
    ok(
        util.isDeepStrictEqual(
            new Map([[{ k: 1 }, "a"], [{ k: 1 }, "b"]]),
            new Map([[{ k: 1 }, "b"], [{ k: 1 }, "a"]]),
        ),
        "deep map ambiguous",
    );
    const mapCycle = new Map();
    mapCycle.set("self", mapCycle);
    const mapCycleOther = new Map();
    mapCycleOther.set("self", mapCycleOther);
    ok(util.isDeepStrictEqual(mapCycle, mapCycleOther), "deep map cycle");
    const setCycle = new Set();
    setCycle.add(setCycle);
    const setCycleOther = new Set();
    setCycleOther.add(setCycleOther);
    ok(util.isDeepStrictEqual(setCycle, setCycleOther), "deep set cycle");
    ok(util.isDeepStrictEqual(new Set([{ a: 1 }]), new Set([{ a: 1 }])), "deep set object");
    ok(util.isDeepStrictEqual(new Float32Array([NaN, 1]), new Float32Array([NaN, 1])), "deep NaN typed");
    ok(util.isDeepStrictEqual(new BigInt64Array([1n]), new BigInt64Array([1n])), "deep bigint typed");
    ok(
        !util.isDeepStrictEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3])),
        "deep typed mismatch",
    );
    ok(
        util.isDeepStrictEqual(
            new DataView(new Uint8Array([1, 2]).buffer),
            new DataView(new Uint8Array([1, 2]).buffer),
        ),
        "deep data view equal",
    );
    class DifferentPrototype {
        constructor() {
            this.a = 1;
        }
    }
    ok(!util.isDeepStrictEqual(new DifferentPrototype(), { a: 1 }), "deep prototype mismatch");

    let strictFailure = null;
    try {
        assert.strict.deepStrictEqual(new DifferentPrototype(), { a: 1 });
    } catch (error) {
        strictFailure = error;
    }
    ok(strictFailure && strictFailure.code === "ERR_ASSERTION", "strict deep metadata");
}

(async () => {
    const tests = [
        testExports,
        testReadableHelpers,
        testStreamLifecycle,
        testEvents,
        testUtil,
        testAssert,
    ];
    for (const test of tests) await test();
    completed = true;
    clearTimeout(watchdog);
    process.stdout.write("node-js-extra-ok\n");
    setTimeout(() => {}, 20);
})().catch((error) => {
    completed = true;
    clearTimeout(watchdog);
    process.stderr.write(String(error && error.stack ? error.stack : error) + "\n");
    process.exitCode = 1;
});
