use super::common::*;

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
if (processModule.platform !== "linux") throw new Error("platform");
if (typeof os.EOL !== "string") throw new Error("os");
fs.rmSync(file, {{ force: true }});
process.stdout.write("node-sync-ok\n");
"#,
            js_path(&target)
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
            check(Object.keys(njs).sort().join() === 'fs,heap,os,process', 'unexpected njs API');
            for (const key of ['envSnapshot','setEnv','unsetEnv','setExitCode','stdoutWrite','stderrWrite'])
                check(!(key in njs.process), key);
            for (const api of Object.values(njs))
                check(!Object.getOwnPropertyNames(api).some(key => key.startsWith('_')), 'private primitive');
        } else check(!('njs' in globalThis), 'unexpected njs');
        const denied = async (p) => {
            try { await p; } catch { return; }
            throw Error('private module loaded');
        };
        for (const name of ['runtime','codec','commonjs','std','net','sqlite','vm'])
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
