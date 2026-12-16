import readline, {
    Interface as CallbackInterface,
    promises as readlinePromisesExport,
} from "node:readline";
import readlinePromises, {
    Interface,
    Readline,
    createInterface,
} from "node:readline/promises";
import util from "node:util";
import utilTypes, {
    isAnyArrayBuffer,
    isArrayBuffer,
    isExternal,
    isMap,
    isMapIterator,
    isModuleNamespaceObject,
    isNativeError,
    isPromise,
    isTypedArray,
    isUint8Array,
} from "node:util/types";
import { Readable } from "node:stream";
import * as pathNamespace from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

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
function countingOutput() {
    return {
        data: "",
        callbacks: 0,
        write(chunk, callback) {
            this.data += String(chunk);
            if (typeof callback === "function") {
                this.callbacks += 1;
                callback();
            }
            return true;
        },
    };
}
async function rejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}

// Shared object identity across default, named, and CommonJS entry points.
const cjsReadlinePromises = require("node:readline/promises");
const cjsUtilTypes = require("node:util/types");
assertEqual(readlinePromises, cjsReadlinePromises, "readline/promises CJS identity");
assertEqual(readline.promises, readlinePromises, "readline.promises identity");
assertEqual(readlinePromisesExport, readlinePromises, "readline named promises identity");
assertEqual(utilTypes, cjsUtilTypes, "util/types CJS identity");
assertEqual(utilTypes, util.types, "util/types default identity");
assertEqual(isMap, utilTypes.isMap, "util/types named isMap");
assertEqual(isPromise, utilTypes.isPromise, "util/types named isPromise");
assertEqual(isExternal, utilTypes.isExternal, "util/types named isExternal");
assertEqual(Object.keys(readlinePromises).sort().join(","),
    "Interface,Readline,createInterface", "readline/promises exports");
assertEqual(Object.getPrototypeOf(Interface.prototype), CallbackInterface.prototype,
    "promise Interface extends callback Interface");
assertEqual(readline.Readline, undefined, "callback readline does not export Readline");

// Promise question, prompt output, and iterator inheritance.
{
    const input = makeInput();
    const output = outputBuffer();
    const iface = createInterface({ input, output, terminal: false });
    const answer = iface.question("Q? ");
    input.push("answer\n");
    assertEqual(await answer, "answer", "promise question answer");
    assertEqual(output.data, "Q? ", "promise question prompt");
    iface.close();
}
{
    const input = makeInput();
    const iface = createInterface({ input, terminal: false });
    input.push("x\ny\n");
    input.push(null);
    const seen = [];
    for await (const line of iface) seen.push(line);
    assertEqual(seen.join(","), "x,y", "promise Interface async iterator");
}

// Pre-aborted and mid-flight AbortSignal settlement.
{
    const input = makeInput();
    const output = outputBuffer();
    const iface = createInterface({ input, output, terminal: false });
    const controller = new AbortController();
    controller.abort(new Error("early"));
    const error = await rejection(iface.question("A? ", { signal: controller.signal }));
    assert(error && error.name === "AbortError" && error.code === "ABORT_ERR",
        "pre-aborted question");
    assertEqual(error.cause && error.cause.message, "early", "pre-aborted cause");
    assertEqual(output.data, "", "pre-aborted does not write a prompt");
    iface.close();
}
{
    const input = makeInput();
    const output = outputBuffer();
    const iface = createInterface({ input, output, terminal: false });
    const controller = new AbortController();
    const first = iface.question("A? ", { signal: controller.signal });
    const second = iface.question("B? ");
    controller.abort(new Error("stop"));
    const error = await rejection(first);
    assert(error && error.name === "AbortError" && error.code === "ABORT_ERR",
        "aborted question");
    assertEqual(error.cause && error.cause.message, "stop", "aborted cause");
    input.push("b\n");
    assertEqual(await second, "b", "abort keeps later questions alive");
    assertEqual(output.data, "A? \r\nB? ", "abort rewrites the next prompt");
    iface.close();
}

// Close, input end, after-close, and invalid-signal settlement.
{
    const input = makeInput();
    const output = outputBuffer();
    const iface = createInterface({ input, output, terminal: false });
    const pending = iface.question("C? ");
    iface.close();
    const error = await rejection(pending);
    assert(error && error.name === "AbortError" && error.code === "ABORT_ERR",
        "close rejects pending question");
    assertEqual(output.data, "C? ", "close keeps the written prompt");
}
{
    const input = makeInput();
    const iface = createInterface({ input, terminal: false });
    const pending = iface.question("D? ");
    input.push(null);
    const error = await rejection(pending);
    assert(error && error.name === "AbortError" && error.code === "ABORT_ERR",
        "input end rejects pending question");
}
{
    const iface = createInterface({ input: makeInput(), terminal: false });
    iface.close();
    const error = await rejection(iface.question("E? "));
    assert(error && error.code === "ERR_USE_AFTER_CLOSE", "question after close rejects");
}
{
    const iface = createInterface({ input: makeInput(), terminal: false });
    const error = await rejection(iface.question("F? ", { signal: {} }));
    assert(error && error.code === "ERR_INVALID_ARG_TYPE", "invalid signal rejects");
    iface.close();
}
{
    const iface = createInterface({
        input: makeInput(),
        output: { write() { throw new Error("output failed"); } },
        terminal: false,
    });
    const error = await rejection(iface.question("G? "));
    assert(error && error.message === "output failed", "output write error rejects");
    iface.close();
}

// Callback Interface also honors AbortSignal without invoking the callback.
{
    const input = makeInput();
    const output = outputBuffer();
    const iface = readline.createInterface({ input, output, terminal: false });
    const controller = new AbortController();
    let called = 0;
    iface.question("H? ", { signal: controller.signal }, () => { called += 1; });
    controller.abort();
    await delay(10);
    assertEqual(called, 0, "aborted callback question is not invoked");
    assertEqual(output.data, "H? \r\n", "aborted callback question writes newline");
    const lines = [];
    iface.once("line", (line) => lines.push(line));
    input.push("later\n");
    await delay(10);
    assertEqual(lines.join(","), "later", "aborted callback question leaves line events");
    iface.close();
}

// Readline action queue: batching, commit, rollback, and autoCommit.
{
    const stream = countingOutput();
    const writer = new Readline(stream);
    assertEqual(writer.cursorTo(2).moveCursor(-1, 2).clearLine(0).clearScreenDown(), writer,
        "Readline chain returns this");
    assertEqual(stream.data, "", "actions are queued before commit");
    await writer.commit();
    assertEqual(stream.data, "\x1b[3G\x1b[1D\x1b[2B\x1b[2K\x1b[0J", "commit writes ANSI actions");
    assertEqual(stream.callbacks, 1, "commit resolves through stream.write callback");

    writer.cursorTo(0, 0).clearScreenDown();
    assertEqual(writer.rollback(), writer, "rollback returns this");
    await writer.commit();
    assertEqual(stream.data, "\x1b[3G\x1b[1D\x1b[2B\x1b[2K\x1b[0J", "rollback discards actions");

    const autoStream = countingOutput();
    const auto = new Readline(autoStream, { autoCommit: true });
    auto.clearLine(1);
    assertEqual(autoStream.data, "", "autoCommit defers to nextTick");
    await delay(20);
    assertEqual(autoStream.data, "\x1b[0K", "autoCommit writes on nextTick");

    const writeError = await (async () => {
        const broken = new Readline({ write() { throw new Error("stream failed"); } });
        broken.clearLine(0);
        return rejection(broken.commit());
    })();
    assert(writeError && writeError.message === "stream failed", "commit rejects stream errors");
}

// Synchronous validation for the Readline class and cursor methods.
{
    let error = null;
    try { new Readline({}); } catch (caught) { error = caught; }
    assert(error && error.code === "ERR_INVALID_ARG_TYPE", "Readline stream validation");

    const stream = countingOutput();
    error = null;
    try { new Readline(stream, { autoCommit: "yes" }); } catch (caught) { error = caught; }
    assert(error && error.code === "ERR_INVALID_ARG_TYPE", "Readline autoCommit validation");

    const writer = new Readline(stream);
    error = null;
    try { writer.cursorTo(1.5); } catch (caught) { error = caught; }
    assert(error && error.code === "ERR_OUT_OF_RANGE", "cursorTo integer validation");

    error = null;
    try { writer.clearLine(2); } catch (caught) { error = caught; }
    assert(error && error.code === "ERR_OUT_OF_RANGE", "clearLine range validation");

    const input = makeInput();
    const iface = readline.createInterface({ input, terminal: false });
    iface.close();
    error = null;
    try { iface.question("late? ", () => {}); } catch (caught) { error = caught; }
    assert(error && error.code === "ERR_USE_AFTER_CLOSE", "callback question throws synchronously");
}

// util.types true cases.
const truthy = [
    [isAnyArrayBuffer, new ArrayBuffer(2)],
    [isAnyArrayBuffer, new SharedArrayBuffer(2)],
    [isArrayBuffer, new ArrayBuffer(2)],
    [utilTypes.isArrayBufferView, new Uint8Array(1)],
    [utilTypes.isArrayBufferView, new DataView(new ArrayBuffer(1))],
    [utilTypes.isSharedArrayBuffer, new SharedArrayBuffer(2)],
    [utilTypes.isDataView, new DataView(new ArrayBuffer(1))],
    [isTypedArray, new Uint16Array(1)],
    [utilTypes.isInt8Array, new Int8Array(1)],
    [isUint8Array, new Uint8Array(1)],
    [utilTypes.isUint8ClampedArray, new Uint8ClampedArray(1)],
    [utilTypes.isInt16Array, new Int16Array(1)],
    [utilTypes.isUint16Array, new Uint16Array(1)],
    [utilTypes.isInt32Array, new Int32Array(1)],
    [utilTypes.isUint32Array, new Uint32Array(1)],
    [utilTypes.isFloat16Array, new Float16Array(1)],
    [utilTypes.isFloat32Array, new Float32Array(1)],
    [utilTypes.isFloat64Array, new Float64Array(1)],
    [utilTypes.isBigInt64Array, new BigInt64Array(1)],
    [utilTypes.isBigUint64Array, new BigUint64Array(1)],
    [isMap, new Map()],
    [isMapIterator, new Map().entries()],
    [utilTypes.isSet, new Set()],
    [utilTypes.isSetIterator, new Set().values()],
    [utilTypes.isWeakMap, new WeakMap()],
    [utilTypes.isWeakSet, new WeakSet()],
    [utilTypes.isDate, new Date()],
    [utilTypes.isRegExp, /re/],
    [isPromise, Promise.resolve()],
    [isNativeError, new Error("boom")],
    [isNativeError, new TypeError("boom")],
    [isNativeError, new AggregateError([])],
    [utilTypes.isBooleanObject, new Boolean(false)],
    [utilTypes.isNumberObject, new Number(0)],
    [utilTypes.isStringObject, new String("")],
    [utilTypes.isSymbolObject, Object(Symbol("s"))],
    [utilTypes.isBigIntObject, Object(1n)],
    [utilTypes.isBoxedPrimitive, new Number(0)],
    [utilTypes.isAsyncFunction, async function () {}],
    [utilTypes.isAsyncFunction, ({ async method() {} }).method],
    [utilTypes.isGeneratorFunction, function* () {}],
    [utilTypes.isGeneratorFunction, async function* () {}],
    [utilTypes.isAsyncFunction, async function* () {}],
    [utilTypes.isGeneratorFunction, ({ *method() {} }).method],
    [utilTypes.isGeneratorObject, (function* () {})()],
    [utilTypes.isArgumentsObject, (function () { return arguments; })(1)],
    [isModuleNamespaceObject, pathNamespace],
];
for (const [predicate, value] of truthy) {
    assert(predicate(value), "expected true: " + predicate.name);
}

// util.types false cases, including tag and prototype spoofing.
const falsy = [
    [isAnyArrayBuffer, []],
    [isArrayBuffer, new SharedArrayBuffer(1)],
    [utilTypes.isArrayBufferView, new ArrayBuffer(1)],
    [utilTypes.isDataView, new Uint8Array(1)],
    [isTypedArray, new DataView(new ArrayBuffer(1))],
    [utilTypes.isInt8Array, new Uint8Array(1)],
    [isUint8Array, new Uint8ClampedArray(1)],
    [utilTypes.isFloat32Array, new Uint32Array(1)],
    [isMap, new Set()],
    [isMap, Object.create(Map.prototype)],
    [utilTypes.isSet, new Map()],
    [isMapIterator, new Set().values()],
    [utilTypes.isDate, Object.create(Date.prototype)],
    [utilTypes.isRegExp, Object.create(RegExp.prototype)],
    [isPromise, {}],
    [isPromise, { then() {} }],
    [isNativeError, { [Symbol.toStringTag]: "Error" }],
    [utilTypes.isBooleanObject, false],
    [utilTypes.isNumberObject, 0],
    [utilTypes.isStringObject, ""],
    [utilTypes.isSymbolObject, Symbol("s")],
    [utilTypes.isBigIntObject, 1n],
    [utilTypes.isAsyncFunction, function () {}],
    [utilTypes.isAsyncFunction, function* () {}],
    [utilTypes.isGeneratorFunction, async function () {}],
    [utilTypes.isGeneratorObject, { [Symbol.toStringTag]: "Generator" }],
    [utilTypes.isArgumentsObject, { [Symbol.toStringTag]: "Arguments", length: 2 }],
    [isModuleNamespaceObject, { [Symbol.toStringTag]: "Module" }],
    [isModuleNamespaceObject, {}],
    [isExternal, {}],
];
for (const [predicate, value] of falsy) {
    assert(!predicate(value), "expected false: " + predicate.name);
}

// Function detection uses the engine source, so prototype spoofing fails.
{
    const fakeAsync = function () {};
    Object.setPrototypeOf(fakeAsync, Object.getPrototypeOf(async function () {}));
    assert(!utilTypes.isAsyncFunction(fakeAsync), "async prototype spoof");

    const fakeGenerator = function () {};
    Object.setPrototypeOf(fakeGenerator, Object.getPrototypeOf(function* () {}));
    assert(!utilTypes.isGeneratorFunction(fakeGenerator), "generator prototype spoof");
}

// The proxy predicate comes from the engine's JS_IsProxy primitive, and the
// key predicates consult the private brands installed by the WebCrypto and
// crypto bootstraps instead of guessing from structure.
const proxyTarget = {};
const proxy = new Proxy(proxyTarget, {});
assertEqual(utilTypes.isProxy(proxy), true, "isProxy identifies a Proxy");
assertEqual(utilTypes.isProxy(proxyTarget), false, "isProxy rejects the target");
assertEqual(utilTypes.isProxy({}), false, "isProxy rejects plain objects");
assertEqual(utilTypes.isCryptoKey({}), false, "isCryptoKey rejects plain objects");
assertEqual(utilTypes.isKeyObject({}), false, "isKeyObject rejects plain objects");

process.stdout.write("readline-util-gap-ok\n");
