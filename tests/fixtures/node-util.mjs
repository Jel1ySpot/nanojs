import { features } from "nanojs:runtime-info";
import util from "node:util";
import crypto from "node:crypto";
import {
    format,
    inspect,
    promisify,
    callbackify,
    inherits,
    isDeepStrictEqual,
    parseArgs,
    stripVTControlCharacters,
    types,
    MIMEType,
    MIMEParams,
    styleText,
    diff,
    parseEnv,
    toUSVString,
    convertProcessSignalToExitCode,
    getSystemErrorMessage,
    getCallSites,
    markPromiseAsHandled,
    transferableAbortController,
    transferableAbortSignal,
    aborted,
    isArray,
    _extend,
    _errnoException,
    _exceptionWithHostPort,
} from "node:util";

if (util.format !== format || util.promisify !== promisify) {
    throw new Error("node:util named exports disagree");
}

if (format("%s %d %i %f %j %%", "x", "2", "3.9", "4.5", { a: 1 }) !==
    "x 2 3 4.5 {\"a\":1} %") {
    throw new Error("format placeholders: " + format("%s %d %i %f %j %%", "x", "2", "3.9", "4.5", { a: 1 }));
}
if (format("a", "b", { c: 1 }) !== "a b { c: 1 }") throw new Error("format append");

const circular = { name: "root" };
circular.self = circular;
const inspected = inspect(circular);
if (!inspected.includes("Circular") || !inspected.includes("root")) {
    throw new Error("inspect circular: " + inspected);
}
if (inspect([1, 2]) !== "[ 1, 2 ]") throw new Error("inspect array: " + inspect([1, 2]));
if (inspect({ a: 1 }) !== "{ a: 1 }") throw new Error("inspect object: " + inspect({ a: 1 }));

function double(value, callback) {
    callback(null, value * 2);
}
const doubleAsync = promisify(double);
if (await doubleAsync(21) !== 42) throw new Error("promisify");
const customSource = () => {};
customSource[util.promisify.custom] = () => Promise.resolve("custom");
if (await promisify(customSource)() !== "custom") throw new Error("promisify custom");

const callbackified = callbackify(async (value) => value + 1);
const callbackValue = await new Promise((resolve, reject) => {
    callbackified(4, (error, value) => error ? reject(error) : resolve(value));
});
if (callbackValue !== 5) throw new Error("callbackify");
const falsyCode = await new Promise((resolve) => {
    callbackify(async () => { throw null; })((error) => resolve(error.code));
});
if (falsyCode !== "ERR_FALSY_VALUE_REJECTION") throw new Error("callbackify falsy: " + falsyCode);

function Base(value) {
    this.value = value;
}
Base.prototype.read = function read() {
    return this.value;
};
function Derived(value) {
    Base.call(this, value);
}
inherits(Derived, Base);
const derived = new Derived(7);
if (!(derived instanceof Base) || derived.read() !== 7) throw new Error("inherits");

const left = { a: [1, { b: new Map([["k", new Set([1, 2])]]) }] };
const right = { a: [1, { b: new Map([["k", new Set([2, 1])]]) }] };
if (!isDeepStrictEqual(left, right)) throw new Error("deep equal map/set");
if (isDeepStrictEqual({ a: 1 }, { a: 2 })) throw new Error("deep unequal");
if (isDeepStrictEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))) {
    throw new Error("deep typed array");
}
if (!isDeepStrictEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))) {
    throw new Error("deep typed array equal");
}
if (isDeepStrictEqual(-0, 0)) throw new Error("deep -0");
if (!isDeepStrictEqual(NaN, NaN)) throw new Error("deep NaN");
const cycleA = {};
cycleA.self = cycleA;
const cycleB = {};
cycleB.self = cycleB;
if (!isDeepStrictEqual(cycleA, cycleB)) throw new Error("deep cycle");

const parsed = parseArgs({
    args: ["--name", "nano", "-v", "--port=8080", "--tag", "a", "--tag", "b", "--", "pos"],
    options: {
        name: { type: "string" },
        verbose: { type: "boolean", short: "v" },
        port: { type: "string" },
        tag: { type: "string", multiple: true },
    },
    allowPositionals: true,
    tokens: true,
});
if (parsed.values.name !== "nano" || parsed.values.verbose !== true || parsed.values.port !== "8080") {
    throw new Error("parseArgs values");
}
if (parsed.values.tag.join(",") !== "a,b") throw new Error("parseArgs multiple");
if (parsed.positionals[0] !== "pos") throw new Error("parseArgs positional");
if (!parsed.tokens.some((token) => token.kind === "option-terminator")) {
    throw new Error("parseArgs tokens");
}

if (!types.isPromise(Promise.resolve()) || types.isPromise({})) throw new Error("types promise");
if (!types.isDate(new Date()) || types.isDate("x")) throw new Error("types date");
if (!types.isTypedArray(new Uint8Array(1)) || types.isTypedArray(new DataView(new ArrayBuffer(1)))) {
    throw new Error("types typed array");
}
if (stripVTControlCharacters("\u001b[31mred\u001b[0m") !== "red") {
    throw new Error("stripVTControlCharacters");
}
if (typeof util.TextEncoder === "function") {
    if (new util.TextDecoder().decode(new util.TextEncoder().encode("ok")) !== "ok") {
        throw new Error("text codec exports");
    }
}

if (!inspect.defaultOptions || inspect.defaultOptions.depth !== 2 ||
    !inspect.colors || inspect.colors.red[0] !== 31 || !inspect.styles ||
    inspect.styles.string !== "green") {
    throw new Error("inspect metadata properties");
}

const mime = new MIMEType("Text/HTML; charset=utf-8; note=\"a b\"");
if (mime.type !== "text" || mime.subtype !== "html" || mime.essence !== "text/html" ||
    mime.params.get("charset") !== "utf-8" ||
    mime.toString() !== 'text/html;charset=utf-8;note="a b"') {
    throw new Error("MIMEType: " + mime.toString());
}
const mimeParams = new MIMEParams();
mimeParams.set("x", "y z");
if (mimeParams.get("x") !== "y z" || mimeParams.toString() !== 'x="y z"') {
    throw new Error("MIMEParams");
}

if (styleText("red", "x", { validateStream: false }) !== "\u001b[31mx\u001b[39m") {
    throw new Error("styleText");
}
if (JSON.stringify(diff("abc", "axc")) !== JSON.stringify([[0, "a"], [1, "b"], [-1, "x"], [0, "c"]])) {
    throw new Error("diff");
}
const env = parseEnv('A=1\n# c\nB="x\\ny"\nexport C=3\nD: 4');
if (env.A !== "1" || env.B !== "x\ny" || env.C !== "3" || "D" in env) {
    throw new Error("parseEnv");
}
const exported = parseEnv('export   WIDE=1\nexport\tTAB=2\nexport =literal\nexportNAME=3');
if (exported.WIDE !== "1" || exported["export\tTAB"] !== "2" || exported.export !== "literal" || exported.exportNAME !== "3") {
    throw new Error("parseEnv export prefix");
}
if (toUSVString("a\ud800b") !== "a\ufffdb") throw new Error("toUSVString");
if (convertProcessSignalToExitCode("SIGTERM") !== 143) {
    throw new Error("convertProcessSignalToExitCode");
}
const enoent = process.platform === "win32" ? -4058 : -2;
if (getSystemErrorMessage(enoent) !== "no such file or directory") {
    throw new Error("getSystemErrorMessage");
}
if (features().includes("debug")) {
    const callSites = getCallSites(1);
    if (!Array.isArray(callSites) || callSites.length !== 1 || callSites[0].lineNumber < 1) {
        throw new Error("getCallSites");
    }
} else {
    try {
        getCallSites(1);
        throw new Error("getCallSites without debug");
    } catch (error) {
        if (error.code !== "ERR_METHOD_NOT_IMPLEMENTED") throw error;
    }
}
if (!isArray([]) || isArray({ length: 0 })) throw new Error("isArray");
const extended = _extend({ a: 1 }, { b: 2 });
if (extended.a !== 1 || extended.b !== 2) throw new Error("_extend");
const errno = _errnoException(enoent, "open", "original");
if (errno.errno !== enoent || errno.code !== "ENOENT" || errno.syscall !== "open") {
    throw new Error("_errnoException");
}
const hostPort = _exceptionWithHostPort(enoent, "connect", "127.0.0.1", 80);
if (hostPort.address !== "127.0.0.1" || hostPort.port !== 80) {
    throw new Error("_exceptionWithHostPort");
}
markPromiseAsHandled(Promise.reject(new Error("handled")));

const controller = transferableAbortController();
if ((typeof AbortController === "function" && !(controller instanceof AbortController)) ||
    transferableAbortSignal(controller.signal) !== controller.signal) {
    throw new Error("transferable abort");
}
const abortedPromise = aborted(controller.signal, {});
controller.abort();
await abortedPromise;

const { debounce, throttle } = await import("node:util");
if (debounce !== util.debounce || throttle !== util.throttle) throw new Error("timer exports");
if (typeof setTimeout === "function") {
    const debounced = debounce((value) => value * 2, 5);
    if (await debounced(4) !== 8) throw new Error("debounce");
    const throttled = throttle((value) => value + 1, 1, 10);
    if (await throttled(1) !== 2 || await throttled(2) !== 3) throw new Error("throttle");
} else if (debounce || throttle) {
    throw new Error("timer helpers require async-io");
}

const proxy = new Proxy({}, {});
if (!types.isProxy(proxy) || types.isProxy({})) throw new Error("types.isProxy");
if (types.isCryptoKey({}) || types.isKeyObject({})) throw new Error("types key predicates");
const cryptoKey = await globalThis.crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    true,
    ["sign", "verify"],
);
if (!types.isCryptoKey(cryptoKey)) throw new Error("types.isCryptoKey");
try {
    const generated = crypto.generateKeyPairSync("ed25519");
    if (!types.isKeyObject(generated.publicKey)) {
        throw new Error("types.isKeyObject");
    }
} catch (error) {
    if (error && error.message === "types.isKeyObject") throw error;
}

process.stdout.write("node-util-ok\n");
