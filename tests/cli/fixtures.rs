use super::common::*;

#[cfg(feature = "node")]
#[test]
fn url_record_keys_and_legacy_paths() {
    let dir = TempDir::new("url-record");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {URL,URLSearchParams,parse,resolve,pathToFileURL} from 'node:url';
import {inspect} from 'node:util';
const params=new URLSearchParams({'\ufffd':'a','\ud800':'b'});
assert.deepEqual([...params],[['\ufffd','b']]);
assert.deepEqual(Object.keys(params),[]);
assert.equal(params.entries,params[Symbol.iterator]);
assert.equal(inspect(new URLSearchParams('a=1')),"URLSearchParams { 'a' => '1' }");
assert.equal(new URL('https://host/\ud800').pathname,'/%EF%BF%BD');
assert.equal(Object.getPrototypeOf(parse('/x',true).query),null);
assert.equal(parse('x://0.0,1.1/').hostname,'0.0,1.1');
assert.equal(parse('http://host:80/?').search,'?');
assert.equal(resolve('a/b','../../../x'),'../../x');
assert.equal(pathToFileURL('/x#%').href,'file:///x%23%25');
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_url() {
    run_node_fixture("node-url", include_str!("../fixtures/node-url.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_util() {
    run_node_fixture("node-util", include_str!("../fixtures/node-util.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_listener_identity_and_cleanup() {
    let dir = TempDir::new("listeners");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import EventEmitter, {once, addAbortListener} from 'node:events';
import {getCallSites} from 'node:util';
const emitter = new EventEmitter();
let calls=0;
function received(){calls++;}
emitter.once('__proto__',received);
const wrapper=emitter.rawListeners('__proto__')[0];
assert.equal(emitter.listenerCount('__proto__',received),1);
assert.equal(wrapper.listener,received);
wrapper();wrapper();
assert.equal(calls,1);
assert.deepEqual(emitter.eventNames(),[]);
const prepare=Error.prepareStackTrace;
try {
    Error.prepareStackTrace=()=>{throw Error('custom stack');};
    const [site]=getCallSites(1);
    if(!site.scriptName.endsWith('entry.mjs'))throw Error('wrong caller');
} finally { Error.prepareStackTrace=prepare; }
if(typeof AbortController==='function') {
    const controller=new AbortController();
    controller.signal.addEventListener('abort',e=>e.stopImmediatePropagation());
    addAbortListener(controller.signal,received);
    const result=once(emitter,'never',{signal:controller.signal});
    controller.abort('done');
    await assert.rejects(result,{code:'ABORT_ERR',cause:'done'});
    assert.equal(calls,2);
    assert.deepEqual(emitter.eventNames(),[]);
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_events() {
    run_node_fixture("node-events", include_str!("../fixtures/node-events.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_sqlite() {
    run_node_fixture("node-sqlite", include_str!("../fixtures/node-sqlite.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn assertion_options_subsets_and_exceptions() {
    let dir = TempDir::new("assertion-options");
    let entry=dir.write("check.mjs",r#"
import assert, { Assert } from 'node:assert';
const full = new Assert({diff:'full',skipPrototype:true});
class Left { x=1; }
class Right { x=1; }
full.deepStrictEqual({value:new Left()}, {value:new Right()});
const {deepStrictEqual}=full;
assert.throws(()=>deepStrictEqual(new Left(),new Right()),{diff:'simple'});
assert.throws(()=>full.strictEqual(1,2), {diff:'full', message:'Expected values to be strictly equal:\n\n1 !== 2\n'});
const large=new Array(150_000_000), small=new Array(100_000_000);
large[120_000_000]=4; small[900]=4;
assert.partialDeepStrictEqual(large,small);
assert.throws(()=>assert.partialDeepStrictEqual({}, {a:undefined}), {code:'ERR_ASSERTION'});
const cause = new TypeError('bad');
assert.throws(()=>assert.ifError(cause), {actual:cause,expected:null,operator:'ifError',message:'ifError got unwanted exception: bad'});
await assert.rejects(assert.rejects(()=>{throw cause;}), err=>err===cause);
await assert.rejects(assert.rejects(()=>1),{code:'ERR_INVALID_RETURN_VALUE'});
await assert.rejects(assert.rejects({then(){}}),{code:'ERR_INVALID_ARG_TYPE'});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_assert() {
    run_node_fixture("node-assert", include_str!("../fixtures/node-assert.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_querystring() {
    run_node_fixture(
        "node-querystring",
        include_str!("../fixtures/node-querystring.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_perf_hooks() {
    run_node_fixture(
        "node-perf-hooks",
        include_str!("../fixtures/node-perf-hooks.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_console() {
    run_node_fixture("node-console", include_str!("../fixtures/node-console.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_constants() {
    run_node_fixture(
        "node-constants",
        include_str!("../fixtures/node-constants.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_diagnostics_channel() {
    run_node_fixture(
        "node-diagnostics-channel",
        include_str!("../fixtures/node-diagnostics-channel.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto() {
    run_node_fixture("node-crypto", include_str!("../fixtures/node-crypto.mjs"));
}

#[test]
fn std_heap_native_primitive() {
    run_node_fixture("std-heap", include_str!("../fixtures/std-heap.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_v8() {
    run_node_fixture("node-v8", include_str!("../fixtures/node-v8.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream() {
    run_node_fixture("node-stream", include_str!("../fixtures/node-stream.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_gap() {
    run_node_fixture(
        "node-stream-gap",
        include_str!("../fixtures/node-stream-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_compat() {
    run_node_fixture(
        "node-stream-compat",
        include_str!("../fixtures/node-stream-compat.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", feature = "winter-tc"))]
#[test]
fn node_fixture_readline_util_gap() {
    run_node_fixture(
        "node-readline-util-gap",
        include_str!("../fixtures/node-readline-util-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_dgram() {
    run_node_fixture("node-dgram", include_str!("../fixtures/node-dgram.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_worker_threads() {
    run_node_fixture(
        "node-worker-threads",
        include_str!("../fixtures/node-worker-threads.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_ipc() {
    run_node_fixture(
        "node-child-ipc",
        include_str!("../fixtures/node-child-ipc.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm_modules() {
    run_node_fixture(
        "node-vm-modules",
        include_str!("../fixtures/node-vm-modules.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_zlib_incremental() {
    run_node_fixture(
        "node-zlib-incremental",
        include_str!("../fixtures/node-zlib-incremental.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto_sign_web() {
    run_node_fixture(
        "node-crypto-sign-web",
        include_str!("../fixtures/node-crypto-sign-web.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net() {
    run_node_fixture("node-net", include_str!("../fixtures/node-net.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http() {
    run_node_fixture("node-http", include_str!("../fixtures/node-http.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process() {
    run_node_fixture(
        "node-child-process",
        include_str!("../fixtures/node-child_process.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster() {
    run_node_fixture("node-cluster", include_str!("../fixtures/node-cluster.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster_transfer() {
    run_node_fixture(
        "node-cluster-transfer",
        include_str!("../fixtures/node-cluster-transfer.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster_lifecycle() {
    run_node_fixture(
        "node-cluster-lifecycle",
        include_str!("../fixtures/node-cluster-lifecycle.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_data_extra() {
    run_node_fixture(
        "node-data-extra",
        include_str!("../fixtures/node-data-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn buffer_ranges_and_incremental_decoding() {
    let dir = TempDir::new("buffer-ranges");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {StringDecoder} from 'node:string_decoder';
const b=Buffer.from([1,2,3]);
assert.equal(b.compare(Buffer.from([2,3]),0,2,1),0);
assert.equal(b.indexOf(3,0,2),-1);
assert.equal(Buffer.from('aazzbb','hex').toString('hex'),'aa');
assert.equal(Buffer.stringLength(Buffer.from('A😀')) ,3);
assert.equal(Buffer.alloc(2).write('€'),0);
assert.throws(()=>b.readInt32BE(),{code:'ERR_BUFFER_OUT_OF_BOUNDS'});
assert.throws(()=>b.writeInt8(128),{code:'ERR_OUT_OF_RANGE'});
const decoder=new StringDecoder('utf16le');
assert.equal(decoder.write(Buffer.from([0x3d,0xd8])),'');
assert.equal(decoder.lastNeed,2);
assert.equal(decoder.end(Buffer.from([0x00,0xde])),'😀');
const pool=Buffer.from('shared').buffer;
assert.throws(()=>pool.transfer(),TypeError);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_buffer_extra() {
    run_node_fixture(
        "node-buffer-extra",
        include_str!("../fixtures/node-buffer-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm() {
    run_node_fixture("node-vm", include_str!("../fixtures/node-vm.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_async_hooks() {
    run_node_fixture(
        "node-async-hooks",
        include_str!("../fixtures/node-async_hooks.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_js_extra() {
    run_node_fixture(
        "node-js-extra",
        include_str!("../fixtures/node-js-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_platform_extra() {
    run_node_fixture(
        "node-platform-extra",
        include_str!("../fixtures/node-platform-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_zlib() {
    run_node_fixture("node-zlib", include_str!("../fixtures/node-zlib.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_crypto_extra() {
    run_node_fixture(
        "node-crypto-extra",
        include_str!("../fixtures/node-crypto-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_extra() {
    run_node_fixture(
        "node-http-extra",
        include_str!("../fixtures/node-http-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_agent_upgrade() {
    run_node_fixture(
        "node-http-agent-upgrade",
        include_str!("../fixtures/node-http-agent-upgrade.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net_extra() {
    run_node_fixture(
        "node-net-extra",
        include_str!("../fixtures/node-net-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_surface_gaps() {
    run_node_fixture(
        "node-surface-gaps",
        include_str!("../fixtures/node-surface-gaps.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process_extra() {
    run_node_fixture(
        "node-child-extra",
        include_str!("../fixtures/node-child-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_messages() {
    run_node_fixture(
        "node-http-messages",
        include_str!("../fixtures/node-http-messages.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2_controls() {
    run_node_fixture(
        "node-http2-controls",
        include_str!("../fixtures/node-http2-controls.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2() {
    run_node_fixture("node-http2", include_str!("../fixtures/node-http2.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_readline() {
    run_node_fixture(
        "node-readline",
        include_str!("../fixtures/node-readline.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_tty() {
    run_node_fixture("node-tty", include_str!("../fixtures/node-tty.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_fixture_cluster_listen() {
    let dir = TempDir::new("cluster-listen");
    let entry = dir.write(
        "entry.mjs",
        include_str!("../fixtures/node-cluster-listen.mjs"),
    );
    for policy in ["rr", "none"] {
        let output = run_with(&entry, &[policy]);
        assert!(output.status.success(), "{policy}: {}", stderr(&output));
        assert_eq!(stdout(&output).trim(), "cluster-listen-ok");
    }
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn cluster_bootstraps_custom_entry_and_drains_ipc() {
    let dir = TempDir::new("cluster-entry");
    dir.write(
        "worker.cjs",
        r#"
if (process.env.NODE_UNIQUE_ID !== undefined) throw new Error("worker ID leaked");
process.send(process.argv[2]);
process.send({act: "online"});
process.disconnect();
"#,
    );
    let entry = dir.write(
        "primary.mjs",
        r#"
import cluster from "node:cluster";
import { once } from "node:events";
import assert from "node:assert/strict";
cluster.setupPrimary({exec: "./worker.cjs", cwd: process.argv[2], args: ["custom"], silent: true});
const worker = cluster.fork();
const messages = [];
worker.on("online", () => messages.push("ready"));
worker.on("message", message => messages.push(message));
assert.deepEqual(await once(worker, "exit"), [0, null]);
assert.deepEqual(messages, ["ready", "custom", {act:"online"}]);
assert.equal(worker.exitedAfterDisconnect, false);
process.stdout.write("ok");
"#,
    );
    let output = run_with(&entry, &[dir.path().to_str().unwrap()]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn cluster_role_from_environment() {
    let dir = TempDir::new("cluster-env");
    let entry = dir.write(
        "entry.cjs",
        r#"
const cluster = require('cluster');
const assert = require('node:assert/strict');
assert.equal(cluster.isWorker, true);
assert.equal(cluster.worker.id, 77);
assert.equal(process.env.NODE_UNIQUE_ID, undefined);
assert.equal(cluster.worker.process, process);
"#,
    );
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env("NODE_UNIQUE_ID", "77")
        .arg(entry)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn cluster_ignores_inherited_id_and_nested_fork_can_exit() {
    let dir = TempDir::new("cluster-nested");
    let entry = dir.write(
        "entry.cjs",
        r#"
const assert = require('node:assert/strict');
Object.setPrototypeOf(process.env, { NODE_UNIQUE_ID: 7 });
assert(require('node:cluster').isPrimary);
const child = require('node:child_process').fork(process.argv[2], [42]);
child.on('message', value => process.stdout.write(value));
child.on('exit', code => assert.equal(code, 0));
"#,
    );
    let child = dir.write("nested.cjs", "process.send(process.argv[2]);");
    let output = run_with(&entry, &[child.to_str().unwrap()]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "42");
}
