use super::common::*;

#[cfg(feature = "winter-tc")]
#[test]
fn streaming_decoders_preserve_code_unit_boundaries() {
    let dir = TempDir::new("decoders");
    let entry = dir.write(
        "entry.mjs",
        r#"
const decoder=new TextDecoder('utf-16be',{fatal:true});
if(decoder.decode(Uint8Array.of(0xfe,0xff,0xd8),{stream:true})!=='')throw Error('early decode');
if(decoder.decode(Uint8Array.of(0x3d,0xde,0))!=='😀')throw Error('surrogate pair');
if(new TextDecoder('windows-1252').decode(Uint8Array.of(0x80))!=='€')throw Error('single byte');
let code;
try{decoder.decode(Uint8Array.of(0xd8));}catch(e){code=e.code;}
if(code!=='ERR_ENCODING_INVALID_ENCODED_DATA')throw Error('fatal decode');
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "winter-tc")]
#[test]
fn url_searchparams_eventtarget_and_codecs() {
    let dir = TempDir::new("web");
    let entry = dir.write(
        "entry.mjs",
        r##"
const url = new URL("https://example.com/a b?x=1#hash");
url.searchParams.append("y", "2 3");
if (url.searchParams.get("y") !== "2 3") throw new Error("params get");
if (!url.href.includes("y=2+3")) throw new Error("params serialize: " + url.href);
url.search = "?z=4";
if (url.searchParams.get("z") !== "4") throw new Error("search to params");
if (url.searchParams.has("x")) throw new Error("stale params");
url.hash = "new";
if (url.hash !== "#new") throw new Error("hash");
const relative = new URL("/x?y=1", "https://example.com/base");
if (relative.href !== "https://example.com/x?y=1") throw new Error("base URL");
url.port = "8080";
if (url.port !== "8080") throw new Error("port set");
url.host = "example.org";
if (url.port !== "8080" || url.hostname !== "example.org") throw new Error("host preserves port");

const target = new EventTarget();
let count = 0;
const listener = () => count += 1;
target.addEventListener("ping", listener, { once: true });
target.dispatchEvent(new Event("ping"));
target.dispatchEvent(new Event("ping"));
const controller = new AbortController();
target.addEventListener("ping", listener, { signal: controller.signal });
controller.abort();
target.dispatchEvent(new Event("ping"));
if (count !== 1) throw new Error("listener count " + count);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
if (decoder.decode(encoder.encode("héllo")) !== "héllo") throw new Error("codec");
let invalid = false;
try { decoder.decode(new Uint8Array([0xff])); } catch (_) { invalid = true; }
if (!invalid) throw new Error("fatal decoder");
const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
if (new TextDecoder().decode(bom) !== "a") throw new Error("bom strip");
if (new TextDecoder("utf-8", { ignoreBOM: true }).decode(bom) !== "\ufeffa") throw new Error("bom keep");
const headers=new Headers([['x-a','first'],['a','value'],['X-A','second'],['set-cookie','a=b'],['set-cookie','c=d']]);
if(JSON.stringify([...headers])!==JSON.stringify([['a','value'],['set-cookie','a=b'],['set-cookie','c=d'],['x-a','first, second']]))throw Error('header ordering');
const cause={};
if(new DOMException('failed',{name:'Error',cause}).cause!==cause)throw Error('cause');
try {atob('!!!!');throw Error('accepted invalid base64');} catch(e){if(!(e instanceof DOMException)||e.code!==5)throw e;}
const source=new AbortController(), derived=AbortSignal.any([source.signal]);
const events=[];
source.signal.onabort=()=>events.push(derived.aborted?'source':'pending');
derived.onabort=()=>events.push('derived');
source.abort('stop');
if(events.join(',')!=='source,derived'||derived.reason!=='stop')throw Error('abort order');
if (btoa("hello") !== "aGVsbG8=") throw new Error("btoa");
if (atob("aGVsbG8=") !== "hello") throw new Error("atob");
if (performance.now() < 0 || typeof performance.timeOrigin !== "number") throw new Error("performance");
console.log("web-ok");
"##,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "web-ok");
}

#[cfg(feature = "node")]
#[test]
fn node_only_sync_builtins_and_globals() {
    let dir = TempDir::new("node-sync");
    let target = dir.path().join("node-sync.txt");
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"
import fs from "node:fs";
import path from "node:path";
import processModule from "node:process";
import os from "node:os";
import {{ Buffer }} from "node:buffer";

if (global !== globalThis) throw new Error("global identity");
const globalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "global");
if (!globalDescriptor) throw new Error("global descriptor missing");
if (globalDescriptor.value !== globalThis) throw new Error("global descriptor value");
if (!globalDescriptor.writable || !globalDescriptor.enumerable || !globalDescriptor.configurable) {{
    throw new Error("global descriptor flags");
}}
const file = {};
fs.writeFileSync(file, Buffer.from("sync-node", "utf8"));
if (fs.readFileSync(file, "utf8") !== "sync-node") throw new Error("sync fs");
if (path.join("a", "..", "b") !== "b") throw new Error("path");
if (processModule.platform !== "{}") throw new Error("platform");
if (typeof os.EOL !== "string") throw new Error("os");
fs.rmSync(file, {{ force: true }});
process.stdout.write("node-sync-ok\n");
"#,
            js_path(&target),
            if cfg!(windows) {
                "win32"
            } else {
                std::env::consts::OS
            }
        ),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "node-sync-ok");

    let cjs = dir.write(
        "entry.cjs",
        r#"
if (global !== globalThis) throw new Error("cjs global identity");
const descriptor = Object.getOwnPropertyDescriptor(globalThis, "global");
if (!descriptor || descriptor.value !== globalThis) throw new Error("cjs global descriptor");
if (!descriptor.writable || !descriptor.enumerable || !descriptor.configurable) {
    throw new Error("cjs global descriptor flags");
}
process.stdout.write("node-global-cjs-ok\n");
"#,
    );
    let output = run(&cjs);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "node-global-cjs-ok");
}

#[cfg(not(feature = "node"))]
#[test]
fn global_alias_is_absent_without_node() {
    let dir = TempDir::new("global-absent");
    let entry = dir.write(
        "entry.mjs",
        "if (typeof global !== 'undefined') throw new Error('global alias present without node');\n\
         if (Object.prototype.hasOwnProperty.call(globalThis, 'global')) throw new Error('global property present without node');\n",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "winter-tc"))]
#[test]
fn console_data_descriptor_survives_global_replacement() {
    let dir = TempDir::new("console-descriptor");
    let entry = dir.write(
        "main.cjs",
        r#"
const saved = Object.getOwnPropertyDescriptor(globalThis, 'console');
if (!saved.value || !saved.writable || saved.enumerable) throw Error('descriptor');
globalThis.console = {};
const log = saved.value.log;
if (process.moduleLoadList.includes("NativeModule console")) throw Error("eager console");
if (require('console') !== saved.value || require('console').log !== log) throw Error('identity');
log('saved');
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "saved\n");
}

#[cfg(all(feature = "node", feature = "winter-tc"))]
#[test]
fn global_console_formats_request_logs() {
    let dir = TempDir::new("console-format");
    let entry = dir.write(
        "log.mjs",
        r#"const log = console.log; log("[%s] %s %s %d", new Date(0), "GET", "/", 200);"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        stdout(&output).trim(),
        "[1970-01-01T00:00:00.000Z] GET / 200"
    );
}

#[cfg(all(feature = "node", feature = "winter-tc"))]
#[test]
fn wintertc_and_node_url_share_constructors() {
    let dir = TempDir::new("url-identity");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { URL as NodeURL, URLSearchParams as NodeURLSearchParams } from "node:url";
import { createRequire } from "node:module";
if (globalThis.URL !== NodeURL) throw new Error("URL identity");
if (globalThis.URLSearchParams !== NodeURLSearchParams) throw new Error("URLSearchParams identity");
const require = createRequire(import.meta.url);
if (require("url").URL !== NodeURL) throw new Error("CJS URL identity");
if (require("node:url").URLSearchParams !== NodeURLSearchParams) throw new Error("CJS params identity");
process.stdout.write("url-identity-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "url-identity-ok");
}

#[cfg(feature = "node")]
#[test]
fn node_uses_shared_constructors_with_or_without_wintertc() {
    let dir = TempDir::new("node-private-web");
    let entry = dir.write(
        "entry.mjs",
        include_str!("../fixtures/node-private-web.mjs"),
    );
    let mode = if cfg!(feature = "winter-tc") {
        "global"
    } else {
        "private"
    };
    let output = run_with(&entry, &[mode]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "node-private-web ok");
}

#[cfg(feature = "std-api")]
#[test]
fn nanojs_builtin_shares_the_standard_api() {
    let dir = TempDir::new("nanojs-builtin");
    let esm = dir.write("entry.mjs", r#"
        import api, { compile, compileFile, fs, heap, os, process as proc } from "nanojs";
        import * as ns from "nanojs";
        import { features } from "nanojs:runtime-info";
        if (api !== globalThis.njs || ns.default !== api || ns !== await import("nanojs:std"))
            throw Error("module identity");
        for (const [key, value] of Object.entries({compile, compileFile, fs, heap, os, process: proc}))
            if (api[key] !== value) throw Error(key);
        if (!(compile("export default 42") instanceof Uint8Array)) throw Error("compile");
        if (features().includes("node")) {
            const { isBuiltin, builtinModules, createRequire, syncBuiltinESMExports } = await import("node:module");
            const require = createRequire(import.meta.url);
            if (!isBuiltin("nanojs") || !builtinModules.includes("nanojs") || isBuiltin("node:nanojs"))
                throw Error("catalog");
            if (require("nanojs") !== api || process.getBuiltinModule("nanojs") !== api ||
                import.meta.resolve("nanojs") !== "nanojs:std") throw Error("lookup");
            api.compile = () => 42;
            syncBuiltinESMExports();
            if (compile !== api.compile) throw Error("sync");
        }
    "#);
    let cjs = dir.write(
        "entry.cjs",
        r#"
        const api = require("nanojs");
        if (api !== globalThis.njs || require.resolve("nanojs") !== "nanojs" ||
            require("nanojs:std") !== api) throw Error("require");
        if (!(api.compileFile(__filename) instanceof Uint8Array)) throw Error("compileFile");
    "#,
    );
    for entry in [esm, cjs] {
        let output = run(&entry);
        assert!(output.status.success(), "{}", stderr(&output));
    }
}

#[test]
fn native_modules_are_private_in_every_build() {
    let dir = TempDir::new("private-native");
    let entry=dir.write("entry.mjs",r#"
        import {features} from 'nanojs:runtime-info';
        const enabled = features();
        const check = (ok, message) => { if(!ok) throw Error(message); };
        const clean = () => check(!Object.getOwnPropertyNames(globalThis).some(key => key.startsWith('__njs_')), 'private global');
        clean();
        if (enabled.includes('std-api')) {
            check(Object.keys(njs).sort().join() === 'compile,compileFile,fs,heap,os,process', 'unexpected njs API');
            for (const key of ['envSnapshot','setEnv','unsetEnv','setExitCode','stdoutWrite','stderrWrite'])
                check(!(key in njs.process), key);
            for (const api of Object.values(njs))
                check(!Object.getOwnPropertyNames(api).some(key => key.startsWith('_')), 'private primitive');
        } else check(!('njs' in globalThis), 'unexpected njs');
        const denied = async (p) => {
            try { await p; } catch { return; }
            throw Error('private module loaded');
        };
        if (!enabled.includes('std-api')) {
            await denied(import('nanojs'));
            await denied(import('nanojs:std'));
        }
        for (const name of ['runtime','codec','commonjs','std','registry','net','sqlite','vm','stack'])
            await denied(import('njs:native/'+name));
        if (enabled.includes('node')) {
            const vm = await import('node:vm');
            const source = "import('njs:native/runtime')";
            for(const filename of ['njs:internal/core.js','njs:native/runtime','njs:builtin:fs']) {
                await denied(vm.runInThisContext(source,{filename}));
                await denied(vm.runInNewContext(source,{},{filename}));
            }
            for(const name of ['buffer','fs','crypto','sqlite','v8','util','zlib','os']) process.getBuiltinModule('node:'+name);
        }
        for (const key of ['Intl','URL','TextEncoder','Blob','ReadableStream','FormData','AbortController','Crypto','WebAssembly','Buffer','process','console']) {
            const descriptor = Object.getOwnPropertyDescriptor(globalThis,key);
            if (descriptor) check(!descriptor.enumerable && descriptor.configurable, key);
        }
        if(enabled.includes('winter-tc')) {
            const d=Object.getOwnPropertyDescriptor(globalThis,'ReadableStream');
            check(typeof d.get==='function','stream eagerly initialized');
            check(ReadableStream === ReadableStream,'lazy global identity');
        }
        clean();
    "#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn structured_clone_graph_and_transfer() {
    run_node_fixture(
        "clone",
        r#"
const buffer = new ArrayBuffer(8);
const bytes = new Uint8Array(buffer, 2, 3);
bytes[0] = 42;
const root = { bytes, buffer, map: new Map(), big: 3n, date: new Date(42), re: /x/gi, err: new DOMException('x', 'DataCloneError') };
root.map.set(root, new Set([bytes]));
root.self = root;
for (const bad of [Symbol(), () => {}, Promise.resolve(), new WeakMap(), new Proxy({}, {})]) {
    try { structuredClone({bad}, {transfer:[buffer]}); throw Error("accepted"); }
    catch(e) { if (!(e instanceof DOMException) || e.code !== 25 || buffer.byteLength !== 8) throw e; }
}
const c = structuredClone(root, {transfer: [buffer]});
if (buffer.byteLength || c === root || c.self !== c || !c.map.get(c).has(c.bytes) ||
    c.bytes.buffer !== c.buffer || c.bytes[0] !== 42 || c.big !== 3n || +c.date !== 42 ||
    c.re.flags !== 'gi' || !(c.err instanceof DOMException) || c.err.code !== 25) throw Error('clone');
"#,
    );
}

#[cfg(any(feature = "winter-tc", all(feature = "node", feature = "async-io")))]
#[test]
fn channel_globals_clone_before_delivery() {
    run_node_fixture(
        "channel",
        r#"
const {port1,port2} = new MessageChannel();
if (!(port1 instanceof MessagePort)) throw Error('port');
const message = { value: 42 };
port1.postMessage(message, {transfer: []});
message.value = 0;
const event = await new Promise(resolve => port2.onmessage = resolve);
if (event.type !== 'message' || event.target !== port2 || event.data.value !== 42) throw Error('event');
port2.onmessage = null;
const moved = structuredClone(port1, {transfer:[port1]});
const buffer = new Uint8Array([7,8]);
const next = new Promise(resolve => port2.addEventListener("message",resolve,{once:true}));
port2.start();
const sent = {buffer};
sent.self = sent;
moved.postMessage(sent, [buffer.buffer]);
const received = await next;
if (!(received instanceof MessageEvent) || received.data.self !== received.data ||
    received.data.buffer[1] !== 8 || buffer.byteLength) throw Error("port transfer");
moved.onmessage = () => { throw Error("message delivered to previous owner"); };
port2.postMessage("queued");
const receiver = structuredClone(moved, {transfer:[moved]});
const pending = new Promise(resolve => receiver.onmessage = resolve);
port2.postMessage("after");
if ((await pending).data !== "queued") throw Error("lost queued message on transfer");
receiver.close();
port2.close();
"#,
    );
}

#[cfg(feature = "winter-tc")]
#[test]
fn structured_clone_web_streams_and_files() {
    run_node_fixture(
        "web-clone",
        r#"
const file = structuredClone(new File(['abc'],'test.txt',{lastModified:123}));
if (file.name !== 'test.txt' || file.lastModified !== 123 || await file.text() !== 'abc') throw Error("File");
const body = new Response("payload");
if (body.bodyUsed || !(body.body instanceof ReadableStream)) throw Error("fresh body");
await body.body.getReader().read();
if (!body.bodyUsed) throw Error("disturbed body");
if (typeof process !== "undefined" && process.getBuiltinModule("stream/web").ReadableStream !== ReadableStream)
    throw Error("constructor mismatch");
const input = new ReadableStream({start(controller){ controller.enqueue("ok"); controller.close(); }});
const output = structuredClone(input,{transfer: [input]});
if (!input.locked || (await output.getReader().read()).value !== "ok") throw Error("ReadableStream");
"#,
    );
}

#[cfg(feature = "winter-tc")]
#[test]
fn shared_web_crypto_derivation() {
    run_node_fixture(
        "web-kdf",
        r#"
const bytes = s => new TextEncoder().encode(s);
const key = await crypto.subtle.importKey("raw", bytes("password"), "PBKDF2", false, ["deriveBits"]);
const bits = await crypto.subtle.deriveBits({name:"PBKDF2", hash:"SHA-256", iterations:1, salt:bytes("salt")}, key, 128);
const hex = Array.from(new Uint8Array(bits), b => b.toString(16).padStart(2,"0")).join("");
if (hex !== "120fb6cffcf8b32c43e7225256c4f837") throw Error(hex);
"#,
    );
}

#[cfg(all(feature = "winter-tc", not(feature = "node")))]
#[test]
fn standalone_webcrypto_provider() {
    run_node_fixture(
        "standalone-webcrypto",
        r#"
const {subtle} = crypto;
for (const name of ["Ed448", "ECDH", "RSA-OAEP"]) {
    if (SubtleCrypto.supports("generateKey", {name, namedCurve:"P-256"})) throw Error(name);
}
if (SubtleCrypto.supports("encrypt", "RSA-OAEP")) throw Error("RSA");
const key = await subtle.generateKey("Ed25519",false,["sign","verify"]);
const data = Uint8Array.of(1,2,3);
const signature = await subtle.sign("Ed25519",key.privateKey,data);
if (!await subtle.verify("Ed25519",key.publicKey,signature,data)) throw Error("Ed25519");
const material = await subtle.importKey("raw", data,"PBKDF2",false,["deriveKey"]);
const aes = await subtle.deriveKey({name:"PBKDF2",hash:"SHA-256",salt:data,iterations:5},
    material,{name:"AES-GCM",length:128},false,["encrypt","decrypt"]);
const algorithm = {name:"AES-GCM",iv:new Uint8Array(12)};
const ciphertext = await subtle.encrypt(algorithm,aes,data);
if (String(new Uint8Array(await subtle.decrypt(algorithm,aes,ciphertext))) !== String(data))
    throw Error("AES-GCM");
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn abort_signals_preserve_identity_and_reason() {
    let dir = TempDir::new("abort-signals");
    let output = run(&dir.write(
        "abort.cjs",
        r#"
const assert = require("node:assert/strict");
const { inspect, transferableAbortController } = require("node:util");
const c = transferableAbortController();
const AbortController = c.constructor;
const AbortSignal = c.signal.constructor;
const signal = AbortSignal.any([AbortSignal.any([c.signal])]);
assert.throws(() => new AbortSignal(), {code:"ERR_ILLEGAL_CONSTRUCTOR"});
assert.throws(() => AbortController.prototype.abort.call({}), TypeError);
assert.throws(() => AbortSignal.prototype.throwIfAborted.call({}), TypeError);
assert.equal(String(c), "[object AbortController]");
assert.equal(String(signal), "[object AbortSignal]");
assert.equal(inspect(c,{depth:1}), "AbortController { signal: [AbortSignal] }");
assert.equal(inspect(c,{depth:null}), "AbortController { signal: AbortSignal { aborted: false } }");
const reason = {};
const events = [];
function record(e) {
    assert.equal(new e.constructor("abort").isTrusted, false);
    events.push([e.isTrusted,signal.aborted,this === c.signal]);
}
c.signal.onabort = record;
c.signal.addEventListener("abort",record);
c.abort(reason);
c.abort();
assert.deepEqual(events,[[true,true,true],[true,true,true]]);
assert.equal(signal.reason,reason);
assert.throws(() => signal.throwIfAborted(), e=>e===reason);
assert.throws(() => AbortSignal.timeout(-1), {code:"ERR_OUT_OF_RANGE"});
"#,
    ));
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn abort_timeout_accepts_custom_numeric_timers() {
    let dir = TempDir::new("abort-custom-timer");
    let output = run(&dir.write(
        "main.cjs",
        r#"
const assert = require("node:assert/strict");
const AbortSignal = require("node:util").transferableAbortController().signal.constructor;
let expire;
globalThis.setTimeout = (callback, delay, ...args) => {
    assert.equal(delay, 10);
    expire = () => callback(...args);
    return 1;
};
const signal = AbortSignal.timeout(10);
let calls = 0;
signal.onabort = () => calls++;
assert.equal(signal.aborted, false);
expire();
assert.equal(calls, 1);
assert.equal(signal.reason.name, "TimeoutError");
"#,
    ));
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "winter-tc", feature = "node"))]
#[test]
fn abort_timeout_tracks_listener_liveness() {
    let dir = TempDir::new("abort-ref");
    let file = dir.write(
        "main.mjs",
        r#"
import assert from "node:assert/strict";
const count = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;
const baseline = count();
const signal = AbortSignal.timeout(10);
const listener = () => console.log("abort");
assert.equal(count(), baseline);
signal.addEventListener("abort", listener);
signal.onabort = () => {};
assert.equal(count(), baseline + 1);
signal.removeEventListener("abort", listener);
assert.equal(count(), baseline + 1);
signal.onabort = null;
assert.equal(count(), baseline);
signal.addEventListener("abort", listener, { once: true });
"#,
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "abort\n");
}

#[cfg(all(feature = "winter-tc", feature = "node"))]
#[test]
fn abort_composite_keeps_observed_timeouts_alive() {
    let dir = TempDir::new("abort-timeout");
    let file = dir.write(
        "main.mjs",
        r#"
import assert from "node:assert/strict";
import { once } from "node:events";
const other = new AbortController();
const composite = AbortSignal.any([other.signal, AbortSignal.any([AbortSignal.timeout(5)])]);
const stop = new AbortController();
const unused = AbortSignal.timeout(5000);
const cancelled = AbortSignal.any([stop.signal, unused]);
cancelled.onabort = () => {};
const event = once(composite, "abort");
gc();
assert.equal(process.getActiveResourcesInfo().filter(x=>x==="Timeout").length, 2);
stop.abort();
assert.equal(process.getActiveResourcesInfo().filter(x=>x==="Timeout").length, 1);
await event;
const reason = composite.reason;
assert.equal(reason.name, "TimeoutError");
assert.equal(reason.code, 23);
other.abort("later");
assert.equal(composite.reason, reason);
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--expose-gc")
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}
