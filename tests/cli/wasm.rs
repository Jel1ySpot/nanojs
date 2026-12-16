use super::common::*;

#[test]
fn wasm_profile() {
    let dir = TempDir::new("wasm");
    let entry = dir.write(
        "entry.mjs",
        if cfg!(feature = "wasm") {
            include_str!("../wasm.mjs")
        } else {
            "if ('WebAssembly' in globalThis) throw Error('wasm enabled');"
        },
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "wasm", feature = "node", feature = "async-io"))]
#[test]
fn shared_memory_survives_worker_exit_and_preserves_aliases() {
    let dir = TempDir::new("wasm-shared");
    let entry = dir.write("main.mjs", r#"
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const W = WebAssembly;
const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,5,4,1,3,1,1,7,9,2,1,97,2,0,1,98,2,0,11,7,1,0,65,0,11,1,42,0,3,1,120,9);
assert(W.validate(bytes));
assert(!W.validate(bytes.slice(0,-1)));
const mod = await W.compile(bytes);
assert.equal(new Uint8Array(W.Module.customSections(mod,'x')[0])[0],9);
const {a,b} = new W.Instance(mod).exports;
assert.equal(a,b);
assert(a.buffer instanceof SharedArrayBuffer);
assert.equal(new Uint8Array(a.buffer)[0],42);
assert.throws(() => a.grow(1),RangeError);
assert.throws(() => new W.Memory({initial:1,shared:true}),TypeError);
const initial = a.buffer;
assert.equal(a.grow(0),1);
assert.notEqual(a.buffer,initial);
const worker = new Worker(`const {workerData,parentPort}=require('worker_threads');
const {a,mod} = workerData;
Atomics.store(new Int32Array(a.buffer),1,123);
parentPort.postMessage(new WebAssembly.Instance(mod).exports.a);`, {eval:true,workerData:{a,mod}});
const [[other],[code]] = await Promise.all([once(worker,'message'),once(worker,'exit')]);
assert.equal(code,0);
assert.equal(Atomics.load(new Int32Array(initial),1),123);
assert.equal(new Uint8Array(other.buffer)[0],42);
if (typeof Response !== 'undefined') {
    const response = new Response(bytes,{headers:{'content-type':'application/wasm'}});
    const streamed = await W.instantiateStreaming(response);
    assert.equal(new Uint8Array(streamed.instance.exports.b.buffer)[0],42);
}
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn wasi_feature_gate() {
    let dir = TempDir::new("wasi");
    let source = if cfg!(feature = "wasm") {
        include_str!("../wasi.mjs")
    } else {
        r#"
        import { isBuiltin, builtinModules } from "node:module";
        if (isBuiltin("wasi") || isBuiltin("node:wasi") || builtinModules.includes("wasi")
            || process.getBuiltinModule("node:wasi") !== undefined) throw Error("wasi exposed");
        try {
            await import("node:wasi");
            throw Error("unexpected import");
        } catch (e) {
            if (e.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw e;
        }
        "#
    };
    let entry = dir.write("entry.mjs", source);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    #[cfg(feature = "wasm")]
    for flag in ["--turbo-fast-api-calls", "--no-turbo-fast-api-calls"] {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .arg(flag)
            .arg(&entry)
            .output()
            .unwrap();
        assert!(output.status.success(), "{flag}: {}", stderr(&output));
    }
}

#[cfg(all(feature = "wasm", feature = "node", feature = "async-io"))]
#[test]
fn shared_guest_operations_observe_worker_growth() {
    let dir = TempDir::new("wasm-atomic");
    let entry = dir.write("main.mjs", r#"
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const W = WebAssembly;
// Import and re-export env.mem, i32.atomic.rmw.add, i32.load and memory.grow.
const bytes = Buffer.from('AGFzbQEAAAABEANgAn9/AX9gAX8Bf2AAAX8CDQEDZW52A21lbQIDAQIDBAMAAQIHGwQDbWVtAgADYWRkAAAEbG9hZAABBGdyb3cAAgobAwoAIAAgAf4eAgALBwAgACgCAAsGAEEBQAAL','base64');
assert(W.validate(bytes));
const mod = new W.Module(bytes);
assert.deepEqual(W.Module.imports(mod),[{module:'env',name:'mem',kind:'memory'}]);
assert.deepEqual(W.Module.exports(mod).map(e=>e.name),['mem','add','load','grow']);
const mem = new W.Memory({initial:1,maximum:2,shared:true});
const old = mem.buffer;
const link = mem => new W.Instance(mod,{env:{mem}}).exports;
assert.throws(()=>link(new W.Memory({initial:1,maximum:2})),W.LinkError);
const e = link(mem);
assert.equal(e.mem,mem);
assert.throws(()=>e.add(1,1),W.RuntimeError);
assert.throws(()=>e.load(65536),W.RuntimeError);
assert.equal(e.add(0,7),0);
const w = new Worker(`const {workerData:{mem,mod},parentPort}=require('worker_threads');
require('assert').ok(process.execArgv.includes('--experimental-wasi-unstable-preview1'));
const e = new WebAssembly.Instance(mod,{env:{mem}}).exports;
parentPort.postMessage([e.grow(),e.add(0,5),e.add(65536,9)]);`,{eval:true,workerData:{mod,mem},execArgv:['--experimental-wasi-unstable-preview1']});
const [[values],[code]] = await Promise.all([once(w,'message'),once(w,'exit')]);
assert.equal(code,0);
assert.deepEqual(values,[1,7,0]);
assert.equal(old.byteLength,65536);
assert.equal(mem.buffer.byteLength,131072);
assert.equal(e.load(65536),9);
assert.equal(Atomics.load(new Int32Array(old),0),12);
assert.equal(e.grow(),-1);
assert.throws(()=>mem.grow(1),RangeError);
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(
    feature = "wasm",
    feature = "node",
    target_os = "linux",
    target_pointer_width = "64"
))]
#[test]
fn standalone_memory_obeys_address_space_limits() {
    use std::os::unix::process::CommandExt;
    for (gib, address, count) in [
        (1, "i32", 16),
        (3, "i32", 4),
        (3, "i64", 4),
        (20, "i32", 2),
        (20, "i64", 1),
    ] {
        let source = format!(
            r#"
const desc = '{address}' === 'i64' ? {{address:'i64',initial:1n,maximum:2n}} : {{initial:1,maximum:2}};
if ({gib} === 1) delete desc.maximum;
const live = Array.from({{length:{count}}},()=>new WebAssembly.Memory(desc));
if ({gib} > 3) {{
    let failure;
    try {{ new WebAssembly.Memory(desc); }} catch(e) {{failure=e;}}
    if (!(failure instanceof RangeError) || !/WebAssembly\.Memory/.test(failure.message)) throw Error('reservation');
}}
if (live.some(m=>m.buffer.byteLength!==65536)) throw Error('lost memory');
const first = new Uint8Array(live[0].buffer);
first[0] = 42;
live[0].grow(desc.initial);
if (first.byteLength || new Uint8Array(live[0].buffer)[0] !== 42) throw Error('lost contents');
"#
        );
        let mut cmd = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"));
        let limit = (gib as u64) << 30;
        // Only the child receives this address-space limit.
        unsafe {
            cmd.pre_exec(move || {
                let r = libc::rlimit {
                    rlim_cur: limit,
                    rlim_max: limit,
                };
                if libc::setrlimit(libc::RLIMIT_AS, &r) == 0 {
                    Ok(())
                } else {
                    Err(std::io::Error::last_os_error())
                }
            });
        }
        let out = cmd.args(["-e", &source]).output().unwrap();
        assert!(out.status.success(), "{gib} {address}: {}", stderr(&out));
    }
}

#[cfg(all(feature = "node", feature = "wasm"))]
#[test]
fn wasi_directory_cookies_resume_after_real_entries() {
    let dir = TempDir::new("wasi-directory");
    dir.write("data/one", "");
    dir.write("data/two", "");
    let entry = dir.write(
        "main.cjs",
        r#"
const assert=require('assert/strict'), {WASI}=require('wasi');
const wasi=new WASI({version:'preview1',preopens:{'/data':__dirname+'/data'}});
const memory=new WebAssembly.Memory({initial:1});
wasi.initialize({exports:{memory}});
const buf=Buffer.from(memory.buffer), calls=wasi.wasiImport;
const found=[];
for(let cookie=0n;cookie<2n;cookie++) {
    assert.equal(calls.fd_readdir(3,16,27,cookie,0),0);
    assert.equal(buf.readBigUInt64LE(16),cookie+1n);
    found.push(buf.toString('utf8',40,43));
}
assert.deepEqual(found.sort(),['one','two']);
assert.equal(calls.fd_readdir(3,16,27,2n,0),0);
assert.equal(buf.readUInt32LE(),0);
buf.write('../main.cjs',100);
assert.equal(calls.path_open(3,1,100,11,0,2n,0n,0,0),76);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}
