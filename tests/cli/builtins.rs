use super::common::*;

#[cfg(feature = "async-io")]
#[test]
fn http_header_predicates_and_options() {
    let dir = TempDir::new("http-header-predicates");
    let entry = dir.write("entry.mjs", r#"
import assert from 'node:assert/strict';
import { isValidHeaderName, isValidHeaderValue } from 'node:http';
assert.equal(isValidHeaderName('a:b'), false);
assert.equal(isValidHeaderName('x-valid'), true);
assert.equal(isValidHeaderValue(Symbol()), false);
assert.equal(isValidHeaderValue('a\x01'), false);
assert.equal(isValidHeaderValue('a\x01', {httpValidation: 'relaxed'}), true);
assert.equal(isValidHeaderValue('a\n', {httpValidation: 'relaxed'}), false);
assert.throws(() => isValidHeaderValue('x', {httpValidation:'bad'}), {
    code: 'ERR_INVALID_ARG_VALUE',
    message: "The property 'options.httpValidation' must be one of: 'strict', 'relaxed'. Received 'bad'",
});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[test]
fn node_argument_diagnostics() {
    let dir = TempDir::new("node-argument-diagnostics");
    let entry = dir.write("entry.mjs", r#"
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { Buffer } from 'node:buffer';
const topic = channel('diagnostics');
for (const [value, description] of [
    [Symbol('x'), 'type symbol (Symbol(x))'],
    [1n, 'type bigint (1n)'],
    [-0, 'type number (-0)'],
    [Object.create(null), '[Object: null prototype] {}'],
    ["a'b", `type string ("a'b")`],
    ['x'.repeat(30), `type string ('${'x'.repeat(25)}...')`],
]) {
    assert.throws(() => topic.subscribe(value), {
        code: 'ERR_INVALID_ARG_TYPE',
        message: `The "subscription" argument must be of type function. Received ${description}`,
    });
}
assert.throws(() => Buffer.alloc(8).readUIntLE(0, 2 ** 36), {
    code: 'ERR_OUT_OF_RANGE',
    message: 'The value of "byteLength" is out of range. It must be >= 1 and <= 6. Received 68_719_476_736',
});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_module_introspection_omits_disabled_builtins() {
    let dir = TempDir::new("node-module-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, isBuiltin } from "node:module";
import fs, * as esmFs from "node:fs";
for (const name of Object.keys(esmFs)) {
    if (esmFs[name] === undefined) throw new Error("undefined fs export " + name);
}
for (const key of ["cp", "readv", "writev", "watchFile", "ReadStream", "openAsBlob"]) {
    if (key in esmFs || key in fs) throw new Error("disabled fs API " + key);
}
for (const name of ["fs/promises", "timers", "timers/promises"]) {
    if (builtinModules.includes(name)) throw new Error("listed disabled builtin: " + name);
    if (isBuiltin(name)) throw new Error("reported disabled builtin: " + name);
}
if (!builtinModules.includes("module") || !isBuiltin("module")) throw new Error("module missing");
if (!isBuiltin("fs") || !isBuiltin("node:path") || !isBuiltin("path/posix")) {
    throw new Error("enabled builtin missing");
}
process.stdout.write("module-node-only-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "module-node-only-ok");
}

#[cfg(all(feature = "winter-tc", feature = "node"))]
#[test]
fn unsupported_node_builtin_is_an_error() {
    let dir = TempDir::new("unsupported");
    let entry = dir.write(
        "entry.mjs",
        "try { await import('node:missing-builtin'); } catch (error) { console.log('blocked'); }\n",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "blocked");
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_https_is_unavailable_without_async_io() {
    let dir = TempDir::new("node-https-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
if (isBuiltin("https") || isBuiltin("node:https")) throw new Error("https reported as available");
if (builtinModules.includes("https") || builtinModules.includes("node:https")) throw new Error("https listed in builtinModules");
const require = createRequire(import.meta.url);
let cjsError;
try {
    require("node:https");
} catch (error) {
    cjsError = error;
}
if (!cjsError || cjsError.code !== "ERR_NANOJS_UNAVAILABLE") throw new Error("CJS https should fail with a feature error");
let esmError;
try {
    await import("node:https");
} catch (error) {
    esmError = error;
}
if (!esmError) throw new Error("ESM https import should fail without async-io");
process.stdout.write("https-disabled-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success(),
        "node-https-disabled stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "https-disabled-ok");
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_async_only_builtins_are_absent() {
    let dir = TempDir::new("node-async-only-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
const require = createRequire(import.meta.url);
const disabled = ["http", "https", "http2", "tls", "dns", "dns/promises", "net", "tty", "fs/promises", "child_process", "cluster", "timers", "dgram", "worker_threads"];
for (const name of disabled) {
    if (isBuiltin(name) || isBuiltin("node:" + name)) throw new Error(name + " reported available");
    if (builtinModules.includes(name) || builtinModules.includes("node:" + name)) throw new Error(name + " listed");
    let error;
    try { require("node:" + name); } catch (caught) { error = caught; }
    if (!error || error.code !== "ERR_NANOJS_UNAVAILABLE") throw new Error(name + " should fail with a feature error: " + (error && error.code));
}
for (const name of ["v8", "vm", "async_hooks", "zlib", "readline", "path/win32", "console", "constants", "diagnostics_channel", "perf_hooks", "querystring", "readline/promises", "string_decoder", "stream/consumers", "stream/web", "util/types"]) {
    if (!isBuiltin(name) || !builtinModules.includes(name)) throw new Error(name + " should be available");
    if (typeof require("node:" + name) !== "object") throw new Error(name + " should load");
}
for (const name of ["node:sqlite", "node:test"]) {
    const bare = name.slice("node:".length);
    if (isBuiltin(bare) || builtinModules.includes(bare)) throw new Error(bare + " must require node: prefix");
    if (!isBuiltin(name) || !builtinModules.includes(name)) throw new Error(name + " should be available");
}
if (typeof require("node:sqlite") !== "object") throw new Error("node:sqlite should load");
if (typeof require("node:test") !== "function") throw new Error("node:test should be callable");
process.stdout.write("node-async-only-disabled-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success(),
        "node-async-only-disabled stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-async-only-disabled-ok");
}

#[test]
fn node_builtin_alias_and_esm_identity() {
    let dir = TempDir::new("node-identity");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
const require = createRequire(import.meta.url);
const specs = [
    "assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console",
    "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises",
    "domain", "events", "fs", "fs/promises", "http", "http2", "https", "module", "net",
    "os", "path", "path/posix", "path/win32", "perf_hooks", "process",
    "querystring", "readline", "readline/promises", "stream",
    "stream/consumers", "stream/promises", "stream/web", "string_decoder",
    "timers",
    "timers/promises", "tty", "url", "util", "util/types", "v8", "vm",
    "worker_threads", "zlib",
];
const samples = {
    "node:domain": ["create", "createDomain", "Domain"],
    "node:cluster": ["Worker", "fork", "disconnect", "setupPrimary"],
    "node:http2": ["connect", "createServer"],
    "node:zlib": ["gzipSync", "createGzip"],
    "node:dns": ["lookup", "Resolver"],
    "node:dns/promises": ["resolve", "Resolver"],
    "node:readline": ["createInterface", "Interface"],
    "node:readline/promises": ["createInterface", "Readline"],
    "node:tty": ["isatty", "ReadStream"],
    "node:vm": ["createContext", "Script", "compileFunction", "constants"],
    "node:async_hooks": [
        "AsyncLocalStorage",
        "createHook",
        "executionAsyncResource",
        "asyncWrapProviders",
    ],
    "node:console": ["log", "Console"],
    "node:constants": ["O_RDONLY", "SIGTERM"],
    "node:diagnostics_channel": ["channel", "subscribe"],
    "node:perf_hooks": ["performance", "PerformanceObserver"],
    "node:querystring": ["parse", "stringify"],
    "node:dgram": ["createSocket", "Socket", "_createSocketHandle"],
    "node:worker_threads": ["Worker", "isMainThread", "BroadcastChannel", "postMessageToThread"],
    "node:string_decoder": ["StringDecoder"],
    "node:stream/consumers": ["text", "buffer"],
    "node:stream/web": ["ReadableStream", "WritableStream"],
    "node:sqlite": ["DatabaseSync", "StatementSync", "Session", "backup"],
    "node:test": ["test", "describe"],
    "node:util/types": ["isDate", "isPromise"],
    "node:v8": ["getHeapStatistics", "getHeapSnapshot", "serialize", "promiseHooks", "Serializer"],
    "node:module": ["Module", "syncBuiltinESMExports"],
    "node:buffer": ["SlowBuffer"],
    "node:path": ["join", "win32", "posix"],
};
for (const bare of specs) {
    const enabled = isBuiltin(bare);
    if (!enabled) continue;
    const spec = "node:" + bare;
    if (require(bare) !== require(spec)) throw new Error("CJS alias identity: " + bare);
    const namespace = await import(spec);
    if (spec === "node:test") {
        if (namespace.default !== require(spec).test) throw new Error("ESM default identity: " + spec);
    } else if (namespace.default !== require(spec)) {
        throw new Error("ESM default identity: " + spec);
    }
    for (const name of samples[spec] || []) {
        if (namespace[name] !== require(spec)[name]) throw new Error("named export identity: " + spec + "." + name);
    }
    if (!builtinModules.includes(bare)) throw new Error("builtinModules missing: " + bare);
}
for (const [bare, prefixed] of [["test", "node:test"], ["sqlite", "node:sqlite"]]) {
    if (isBuiltin(bare) || builtinModules.includes(bare)) throw new Error("bare alias should be absent: " + bare);
    if (typeof process.getBuiltinModule(bare) !== "undefined") throw new Error("getBuiltinModule accepted " + bare);
    if (!isBuiltin(prefixed) || !builtinModules.includes(prefixed)) throw new Error("missing prefix-only builtin: " + prefixed);
    if (typeof require(prefixed) !== (bare === "test" ? "function" : "object")) throw new Error("CJS prefix-only load: " + prefixed);
    let requireError;
    try { require(bare); } catch (error) { requireError = error; }
    if (!requireError) throw new Error("bare require unexpectedly loaded: " + bare);
    let importError;
    try { await import(bare); } catch (error) { importError = error; }
    if (!importError) throw new Error("bare import unexpectedly loaded: " + bare);
    await import(prefixed);
}
if (require("node:fs") !== require("fs") || !isBuiltin("fs")) throw new Error("ordinary fs alias changed");
const path = require("node:path");
if (require("node:path/posix") !== path) throw new Error("path/posix canonical identity");
if (path.posix !== path) throw new Error("path.posix identity");
if (path.win32 !== require("node:path/win32")) throw new Error("path.win32 identity");
if (path.win32.posix !== path || path.posix.win32 !== path.win32) throw new Error("path cross links");
if ((await import("node:path/posix")).default !== path) throw new Error("node:path/posix facade");
if (typeof path.win32.join !== "function" || path.win32.sep !== "\\") throw new Error("win32 behavior");
process.stdout.write("builtin-identity-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "builtin-identity-ok");
}

#[test]
fn native_builtin_facades_and_lazy_loading() {
    let dir = TempDir::new("builtin-records");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { createRequire, isBuiltin, builtinModules, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import * as posix from "path/posix";
const require = createRequire(import.meta.url);
function check(ok, message) { if (!ok) throw new Error(message); }
const proc = await import("node:process");
check(proc.default === process && process instanceof require("node:events"), "process emitter");
check(Object.prototype.toString.call(process) === "[object process]", "process tag");
check(!("on" in proc) && !Object.hasOwn(process, "on"), "inherited event methods");
for (const key of ["envSnapshot", "_memoryUsage", "__njs_platform_extended", "setExitCode"]) {
    check(!(key in process), "private process operation: " + key);
}
check(fs.default.F_OK === fs.constants.F_OK && !("F_OK" in fs), "legacy access flags");
check(require.resolve.paths("node:fs") === null, "builtin lookup paths");
check(Array.isArray(require.resolve.paths("./file")), "relative lookup paths");
function throws(fn, code) {
    let error;
    try { fn(); } catch (e) { error = e; }
    check(error?.code === code, code + " got " + error);
}
for (const id of [undefined, null, {}, 123, new String("fs")]) {
    throws(() => require(id), "ERR_INVALID_ARG_TYPE");
    throws(() => require.resolve(id), "ERR_INVALID_ARG_TYPE");
    throws(() => process.getBuiltinModule(id), "ERR_INVALID_ARG_TYPE");
}
throws(() => require(""), "ERR_INVALID_ARG_VALUE");
throws(() => require("node:unknown"), "ERR_UNKNOWN_BUILTIN_MODULE");
throws(() => require.resolve("node:unknown"), "MODULE_NOT_FOUND");
let unknown;
try { await import("node:unknown"); } catch (error) { unknown = error; }
check(unknown?.code === "ERR_UNKNOWN_BUILTIN_MODULE", "unknown ESM builtin");
check(Object.getPrototypeOf(fs) === null && !Object.isExtensible(fs), "namespace object");
check(Object.prototype.toString.call(fs) === "[object Module]", "module tag");
check(require("assert").name === "ok", "assert function name");
const types = require("util/types");
const stream = require("stream");
check(stream._isUint8Array === types.isUint8Array &&
    stream._isArrayBufferView === types.isArrayBufferView, "stream type helpers");
if (isBuiltin("https")) {
    const https = require("https");
    check(Object.keys(https).sort().join() === "Agent,Server,createServer,get,globalAgent,request",
        "HTTPS public surface");
    const net = require("net");
    check(net.connect === net.createConnection, "net.connect identity");
    const timers = require("timers");
    check(timers.clearTimeout !== timers.clearInterval, "timer identities");
}
check(Object.isFrozen(builtinModules), "mutable builtin list");
check(path !== posix && path.default === posix.default, "alias namespace");
check(fs === await import("fs"), "fs namespace");
check(fs.default === process.getBuiltinModule("fs"), "fs object");
for (const name of ["__njs_register_builtin", "__njs_get_builtin", "__njs_try_builtin",
                    "__njs_register_esm_exports", "__njs_finalize_builtins",
                    "__njs_codec", "__njs_url", "__njs_node_bridge", "__njs_util_internal",
                    "__njs_web_streams", "__njs_cjs_cache", "__njs_node_constants",
                    "__njs_is_crypto_key", "__njs_crypto_key_state", "__njs_crypto_key_from_handle"]) {
    check(!(name in globalThis), "leaked " + name);
}
for (const name of ["njs:internal/registry.js", "njs:internal/node/crypto.js"]) {
    let denied = false;
    try { await import(name); } catch { denied = true; }
    check(denied, "internal module exposed");
}
check(isBuiltin("node:sqlite") && builtinModules.includes("node:sqlite"), "missing sqlite");
check(!require("util/types").isKeyObject({}), "key object brand");
check(!process.moduleLoadList.includes("NativeModule crypto"), "brand check loaded crypto");
const loads = () => process.moduleLoadList.filter(s => s === "NativeModule sqlite").length;
check(require.resolve("node:sqlite") === "node:sqlite", "resolve sqlite");
check(loads() === 0, "introspection loaded sqlite");
let jobRan = false;
Promise.resolve().then(() => { jobRan = true; });
const sqlite = require("node:sqlite");
check(!jobRan, "require pumped the Promise queue");
const crypto = require("crypto");
check(crypto.getDiffieHellman === crypto.createDiffieHellmanGroup, "crypto factory identity");
check(sqlite === (await import("node:sqlite")).default && loads() === 1, "duplicate sqlite");
const test = require("node:test");
test.test = () => {};
const ns = await import("node:test");
check(ns.default === test && ns.test === test.test, "callable default");
const original = fs.readFileSync;
const obj = fs.default;
obj.readFileSync = () => 123;
obj.newKey = 1;
check(fs.readFileSync === original, "premature update");
syncBuiltinESMExports();
check(fs.readFileSync === obj.readFileSync && !("newKey" in fs), "sync");
const proto = Object.getPrototypeOf(obj);
Object.setPrototypeOf(obj, { readFileSync: original });
delete obj.readFileSync;
syncBuiltinESMExports();
check("readFileSync" in fs && fs.readFileSync === undefined, "inherited export");
Object.setPrototypeOf(obj, proto);
obj.readFileSync = original;
syncBuiltinESMExports();
check(fs.readFileSync === original, "restore");
const sentinel = new Error("get");
Object.defineProperty(obj, "readFileSync", { configurable: true, get() { throw sentinel; } });
let thrown;
try { syncBuiltinESMExports(); } catch (error) { thrown = error; }
check(thrown === sentinel, "sync swallowed getter exception");
Object.defineProperty(obj, "readFileSync", { configurable: true, value: original });
const { runInThisContext } = require("node:vm");
let rejected = false;
try {
    await runInThisContext('import("./registry.js")', { filename: "njs:internal/test.js" });
} catch { rejected = true; }
check(rejected, "vm filename exposed internal imports");
const cjs = new (require("node:module").Module)();
cjs._compile('module.exports = import("./registry.js")', "njs:internal/test.cjs");
rejected = false;
try { await cjs.exports; } catch { rejected = true; }
check(rejected, "CommonJS filename exposed internal imports");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn url_error_codes_and_legacy_constructors() {
    run_node_fixture(
        "url-errors",
        r#"
import assert from 'node:assert/strict';
import { URL, URLSearchParams, fileURLToPath, parse, domainToASCII } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { Deflate } from 'node:zlib';
for (const fn of [() => new URL(), () => URL.parse(), () => URL.canParse(), () => domainToASCII(),
    () => new URLSearchParams().append('x'), () => new URLSearchParams().get()]) {
    assert.throws(fn, {code:'ERR_MISSING_ARGS'});
}
assert.throws(() => URL.prototype.toJSON.call({href:'fake'}), TypeError);
assert.throws(() => Reflect.get(URL.prototype, 'searchParams', {}), TypeError);
const parsed = URL.parse('https://example.org/');
assert.throws(() => { parsed.hash = Symbol(); }, TypeError);
parsed.searchParams.set('k', 'v');
assert.equal(parsed.href, 'https://example.org/?k=v');
assert.throws(() => URLSearchParams.prototype.entries.call({}), {code:'ERR_INVALID_THIS'});
assert.throws(() => new URLSearchParams([['a']]), {code:'ERR_INVALID_TUPLE'});
assert.throws(() => parse(3), {code:'ERR_INVALID_ARG_TYPE'});
const input = new URL("file:///a%2Fb");
assert.throws(() => fileURLToPath(input), e => e.code === 'ERR_INVALID_FILE_URL_PATH' && e.input === input);
assert.equal(Buffer('abc').toString(), 'abc');
assert(Buffer(3) instanceof Buffer);
const obj = {};
StringDecoder.call(obj);
assert.equal(obj.encoding, 'utf8');
const zip = Deflate();
assert(zip instanceof Deflate);
zip.destroy();
"#,
    );
}
