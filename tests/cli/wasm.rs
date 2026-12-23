use super::common::*;

#[cfg(feature = "wasm")]
#[test]
fn failed_instantiations_reuse_store_capacity() {
    let dir = TempDir::new("wasm-failed-capacity");
    let entry = dir.write(
        "main.mjs",
        r#"
const W = WebAssembly;
const section = (id,...data) => [id,data.length,...data];
const moduleOf = (...parts) => new W.Module(Uint8Array.of(0,97,115,109,1,0,0,0,...parts.flat()));
const table = new W.Table({element:"anyfunc", initial:1});
const shared = section(2,1,1,106,1,116,1,112,0,1);
const imports = {j:{t:table}};
const good = moduleOf(shared,section(7,1,1,116,1,0));
const failing = moduleOf(
    section(1,1,96,0,0),shared,section(3,1,0),
    section(4,1,111,0,1),section(5,1,0,0),
    section(7,2,1,109,2,0,1,102,0,0),section(8,0),
    section(10,1,3,0,0,11)
);
const overflow = moduleOf(shared,section(5,1,0,0),section(11,1,0,65,0,11,1,7));
const mismatch = moduleOf(section(2,1,1,106,1,116,1,112,0,2));
function trap(module, error) {
    try { new W.Instance(module,imports); }
    catch (e) { if (e instanceof error) return; throw e; }
    throw Error("expected failed instantiation");
}
// Active elements can publish a guest before a later segment traps. Keep
// its private global reachable only via a JS wrapper throughout slot reuse.
const partial = moduleOf(
    section(1,1,96,0,1,127),shared,section(3,1,0),section(5,1,0,0),
    section(6,1,127,0,65,42,11),section(9,1,0,65,0,11,1,0),
    section(10,1,4,0,35,0,11),section(11,1,0,65,0,11,1,7)
);
trap(partial,W.RuntimeError);
const saved = table.get(0);
table.set(0,null);
// Use the same store beyond wasmi's default limit for each failure phase.
for (const [module,error] of [[failing,W.RuntimeError],[overflow,W.RuntimeError],[mismatch,W.LinkError]]) {
    for (let i=0;i<10001;i++) trap(module,error);
    if (new W.Instance(good,imports).exports.t !== table) throw Error("lost shared table");
    if (saved() !== 42) throw Error("lost published function");
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "wasm")]
#[test]
fn wasm_externref() {
    let dir = TempDir::new("wasm-externref");
    let entry = dir.write("entry.mjs", include_str!("../wasm_externref.mjs"));
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "wasm", feature = "node", feature = "async-io"))]
#[test]
fn externref_lifetime() {
    let dir = TempDir::new("externref-lifetime");
    let file = dir.write(
        "main.mjs",
        r#"
import assert from "node:assert/strict";
const W = WebAssembly;
// Export a table, a mutable global and an identity function in the same store.
const module = new W.Module(Uint8Array.of(
    0,97,115,109,1,0,0,0,1,6,1,96,1,111,1,111,3,2,1,0,4,4,1,111,0,1,
    6,6,1,111,1,208,111,11,7,13,3,1,116,1,0,1,103,3,0,1,102,0,0,
    10,6,1,4,0,32,0,11
));
const {t,g,f} = new W.Instance(module).exports;
function store() {
    const value = { t, g };
    t.set(0,value);
    g.value = value;
    return new WeakRef(value);
}
function transient() {
    return new WeakRef(f({}));
}
async function collect() {
    await new Promise(resolve => process.nextTick(resolve));
    gc();
}
const live = store(), gone = transient();
await collect();
assert.equal(gone.deref(), undefined);
assert.equal(live.deref().g, g);
g.value = null;
await collect();
assert.equal(live.deref().t, t);
t.set(0,null);
await collect();
assert.equal(live.deref(), undefined);
const callback = new W.Module(Uint8Array.of(
    0,97,115,109,1,0,0,0,1,6,1,96,1,111,1,111,2,7,1,1,106,1,99,0,0,
    3,2,1,0,7,5,1,1,102,0,1,10,8,1,6,0,32,0,16,0,11
));
const error = new Error("import failed");
const sync = new W.Instance(callback,{j:{c(){throw error}}}).exports.f;
const asyncFn = new W.Instance(callback,{j:{c:new W.Suspending(async()=>{throw error})}}).exports.f;
let value = {};
const aborted = new WeakRef(value);
assert.throws(() => sync(value), e => e === error);
await assert.rejects(W.promising(asyncFn)(value), e => e === error);
value = null;
await collect();
assert.equal(aborted.deref(), undefined);
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--expose-gc")
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "wasm", feature = "node", feature = "async-io"))]
#[test]
fn failed_start_releases_private_roots() {
    let dir = TempDir::new("wasm-start-gc");
    let file = dir.write(
        "main.mjs",
        r#"
import assert from "node:assert/strict";
const W = WebAssembly;
const ref = 0x6f;
const section = (id, ...data) => [id, data.length, ...data];
const moduleOf = (...parts) => new W.Module(Uint8Array.of(0,97,115,109,1,0,0,0, ...parts.flat()));
const body = (...ops) => section(10, 1, ops.length+2, 0, ...ops, 11);
const table = new W.Table({element:"externref",initial:128});
const funcs = new W.Table({element:"anyfunc",initial:1});
const shared = [1,106,1,116,1,ref,0,1];
const globalSection = section(6,1,ref,1,208,ref,11);
const privateTable = section(4,1,ref,0,1);
// A start import reenters the store and successfully creates this instance.
const nested = moduleOf(
    section(1,1,96,0,1,ref),section(2,2,...shared,1,106,1,99,0,0),
    section(3,1,0),globalSection,section(7,2,1,103,3,0,1,102,0,1),
    body(16,0)
);
const failing = moduleOf(
    section(1,2,96,0,1,ref,96,0,0),
    section(2,4,...shared,1,106,1,102,1,112,0,1,1,106,1,99,0,0,1,106,1,118,3,ref,0),
    section(3,1,1),privateTable,globalSection,section(8,1),
    body(16,0,36,1,             // private global
         65,0,16,0,38,2,       // private table
         65,0,16,0,38,0,       // observable write to imported table
         16,0,26,0,            // throw in JS or trap in Wasm
         65,0,208,112,38,1)    // an unreachable write to the function table
);
const sentinel = new Error("start failed");
async function collect() {
    await new Promise(resolve => setImmediate(resolve));
    gc();
}
function answer() { return 42; }
function attempt(hostThrows) {
    let count=0, surviving;
    const dead=[];
    const v={};
    dead.push(new WeakRef(v));
    function c() {
        if (++count === 3) {
            surviving = new W.Instance(nested,{j:{t:table,c:answer}}).exports;
            surviving.g.value={nested:true};
            return {visible:true};
        }
        if (count === 4 && hostThrows) throw sentinel;
        const value={count};
        dead.push(new WeakRef(value));
        return value;
    }
    dead.push(new WeakRef(c));
    assert.throws(()=>new W.Instance(failing,{j:{t:table,f:funcs,c,v}}),
        e=>hostThrows ? e===sentinel : e instanceof W.RuntimeError);
    return {dead,surviving};
}
for (const hostThrows of [false,true]) {
    const {dead,surviving}=attempt(hostThrows);
    await collect();
    assert.equal(table.get(0).visible,true);
    assert.equal(surviving.g.value.nested,true);
    assert.equal(surviving.f(),42);
    for (const ref of dead) assert.equal(ref.deref(),undefined);
}
// Active elements can publish a callable function even if start traps.
const escaping = index => moduleOf(
    section(1,2,96,0,1,ref,96,0,0),
    section(2,2,1,106,1,116,1,112,0,1,1,106,1,99,0,0),
    section(3,2,1,0),globalSection,section(8,1),
    section(9,1,0,65,0,11,1,index),
    section(10,2,7,0,16,0,36,0,0,11,7,0,16,0,26,35,0,11)
);
const escapes = escaping(2);
function publish(t, duringStart, module = escapes) {
    let calls=0;
    const dead=[];
    function c() {
        if (++calls===1) duringStart?.();
        const value={n:calls};
        dead.push(new WeakRef(value));
        return value;
    }
    dead.push(new WeakRef(c));
    assert.throws(()=>new W.Instance(module,{j:{t,c}}),W.RuntimeError);
    return dead;
}
const cleared=publish(funcs,()=>funcs.set(0,null));
const overwritten=publish(funcs);
const live=publish(funcs);
await collect();
for (const ref of [...cleared,...overwritten]) assert.equal(ref.deref(),undefined);
assert.equal(funcs.get(0)().n,1);
assert.equal(live.length,3);
funcs.set(0,null);
await collect();
await collect();
for (const ref of live) assert.equal(ref.deref(),undefined);

// A wrapper saved by a start import survives the removal of its table entry.
let saved;
const held=publish(funcs,()=>{
    saved=funcs.get(0);
    assert.equal(funcs.get(0),saved);
    funcs.set(0,null);
});
await collect();
assert.equal(saved().n,1);
saved=null;
await collect();
await collect();
for (const ref of held) assert.equal(ref.deref(),undefined);

// A directly published host function needs no guest globals.
const host=publish(funcs,undefined,escaping(0));
await collect();
assert.equal(host[1].deref(),undefined);
assert.equal(funcs.get(0)().n,2);
funcs.set(0,null);
await collect();
await collect();
for (const ref of host) assert.equal(ref.deref(),undefined);

// Another instance moves the function into a private table during start.
const code = (...ops) => [ops.length+2,0,...ops,11];
const keeper = new W.Instance(moduleOf(
    section(1,2,96,0,1,ref,96,0,0),
    section(2,1,1,106,1,116,1,112,0,1),section(3,3,1,0,1),
    section(4,1,112,0,1),section(7,3,1,109,0,0,1,102,0,1,1,100,0,2),
    section(10,3,
        ...code(65,0,65,0,37,0,38,1,65,0,208,112,38,0),
        ...code(65,0,17,0,1),
        ...code(65,0,208,112,38,1))
),{j:{t:funcs}}).exports;
const dynamic=moduleOf(
    section(1,2,96,0,1,ref,96,0,0),
    section(2,2,1,106,1,116,1,112,0,1,1,106,1,99,0,0),
    section(3,2,1,0),globalSection,section(8,1),
    section(9,1,3,0,1,2), // declare ref.func 2
    section(10,2,...code(65,0,210,2,38,0,16,0,36,0,0),...code(16,0,26,35,0))
);
const moved=publish(funcs,keeper.m,dynamic);
await collect();
assert.equal(funcs.get(0),null);
assert.equal(keeper.f().n,1);
keeper.d();
await collect();
for (const ref of moved) assert.equal(ref.deref(),undefined);

// The first element segment publishes a host callback before the second traps.
const partial=moduleOf(
    section(1,1,96,0,1,ref),
    section(2,2,1,106,1,116,1,112,0,1,1,106,1,99,0,0),
    section(9,2,0,65,0,11,1,0,0,65,1,11,1,0)
);
const published=publish(funcs,undefined,partial);
await collect();
assert.equal(funcs.get(0)().n,1);
funcs.set(0,null);
await collect();
await collect();
for (const ref of published) assert.equal(ref.deref(),undefined);
"#,
    );
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--expose-gc")
        .arg(file)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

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
const e = new WebAssembly.Instance(mod,{env:{mem}}).exports;
parentPort.postMessage([e.grow(),e.add(0,5),e.add(65536,9)]);`,{eval:true,workerData:{mod,mem}});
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
