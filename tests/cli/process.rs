use super::common::*;

#[cfg(feature = "node")]
#[test]
fn dependency_versions_follow_linked_libraries() {
    let dir = TempDir::new("dependency-versions");
    let file = dir.write(
        "versions.mjs",
        r#"
import assert from 'node:assert/strict';
import {features,version} from 'nanojs:runtime-info';
import {constants} from 'node:crypto';
const v = process.versions;
assert.equal(v.nanojs,version());
assert.equal(Object.keys(v)[0],'node');
assert.equal(Object.keys(v).includes('nanojs'),true);
assert.deepEqual(Object.keys(v).slice(1),Object.keys(v).slice(1).sort());
for (const name of Object.keys(v)) {
    const d=Object.getOwnPropertyDescriptor(v,name);
    assert.equal(d.writable,false,name);
    assert.equal(d.configurable,true,name);
}
const code = constants.OPENSSL_VERSION_NUMBER;
assert.equal(v.openssl,[code>>>28,(code>>>20)&255,(code>>>4)&255].join('.'));
assert.match(v.brotli,/^\d+\.\d+\.\d+$/);
assert.match(v.zstd,/^\d+\.\d+\.\d+$/);
assert.equal('nghttp2' in v,features().includes('async-io'));
if ('nghttp2' in v) assert.match(v.nghttp2,/^\d+\.\d+\.\d+$/);
assert.equal('icu' in v,!features().includes('icu4x'));
if ('icu' in v) {
    assert.equal(process.config.variables.icu_ver_major,v.icu.split('.')[0]);
    for (const key of ['icu','cldr','unicode']) assert.match(v[key],/^\d+\.\d+/);
    assert.match(v.tz,/^\d{4}[a-z]+$/);
}
process.stdout.write(v.zstd);
"#,
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), zstd::zstd_safe::version_string());
}

#[cfg(all(feature = "node", feature = "async-io", target_os = "linux"))]
#[test]
fn missing_current_directory_allows_inline_children() {
    let dir = TempDir::new("removed-cwd");
    let entry=dir.write("entry.cjs",r#"
const assert=require('node:assert/strict');const fs=require('node:fs');
const path=fs.mkdtempSync(__dirname+'/child-');process.chdir(path);fs.rmdirSync(path);
assert.throws(()=>process.cwd(),{code:'ENOENT',syscall:'uv_cwd'});
const result=require('node:child_process').spawnSync(process.execPath,['-p',"require('path').basename('/a/b')"],{encoding:'utf8'});
assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'b\n');
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn errors_keep_resource_stores_until_dispatch() {
    let dir = TempDir::new("fatal-context");
    let entry = dir.write("context.cjs", r#"
const {AsyncLocalStorage} = require('async_hooks');
const store = new AsyncLocalStorage();
const events = [];
process.on('uncaughtException', e => events.push([e.message, store.getStore()]));
process.on('unhandledRejection', e => events.push([e.message, store.getStore()]));
for (const schedule of [process.nextTick, queueMicrotask, setTimeout, setImmediate]) {
    store.run(schedule.name, () => schedule(() => { throw Error(schedule.name) }));
}
store.run('await', async () => {await null; throw Error('await')});
process.on('exit', () => {
    process.stdout.write(JSON.stringify([events.sort(), store.getStore()]));
    throw Error('during exit');
});
process.on('uncaughtExceptionMonitor', e => {if (e.message === 'during exit') process.stdout.write(' exit');});
"#);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(
        stdout(&output),
        r#"[[["await","await"],["nextTick","nextTick"],["queueMicrotask","queueMicrotask"],["setImmediate","setImmediate"],["setTimeout","setTimeout"]],null] exit"#
    );
}

#[cfg(feature = "node")]
#[test]
fn rejected_executor_shows_creation_site() {
    let dir = TempDir::new("promise-site");
    let file = dir.write(
        "main.cjs",
        "new Promise(() => {\n  throw new Error('failed');\n});\n",
    );
    let output = run(&file);
    assert_eq!(output.status.code(), Some(1));
    let log = stderr(&output);
    assert!(
        log.contains("main.cjs:2\n  throw new Error('failed');\n        ^")
            && log.contains("at new Promise (native)"),
        "{log}"
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn timer_stack_names_anonymous_callback_without_getters() {
    let dir = TempDir::new("timer-stack");
    let file = dir.write(
        "timer.cjs",
        r#"const handle=setTimeout(function(){throw Error('timer')},1);
Object.defineProperty(handle,'unrelated',{get(){throw Error('unexpected accessor')}});"#,
    );
    let log = stderr(&run(&file));
    assert!(
        log.contains("timer.cjs:1:42")
            && log.contains("Error: timer")
            && !log.contains("unexpected accessor"),
        "{log}"
    );
}

#[cfg(feature = "node")]
#[test]
fn suspended_await_frames_and_stack_exhaustion() {
    let dir = TempDir::new("await-stack");
    let entry = dir.write(
        "await.cjs",
        r#"
const assert = require('node:assert/strict');
async function fail() { await 0; throw Error('boom'); }
async function outer() { await Promise.all([0, fail()]); }
async function recurse() { await recurse(); }
(async () => {
    try { await outer() } catch (e) {
        assert.equal(e.stack.split('at async outer').length, 2);
        assert.match(e.stack, /at async Promise\.all \(index 1\)\n    at async outer/);
    }
    try { await recurse(); } catch (e) {
        assert.equal(e.name, 'RangeError');
        process.stdout.write('recovered');
    }
})();
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "recovered");
}

#[cfg(feature = "node")]
#[test]
fn async_await_keeps_the_tick_checkpoint() {
    let dir = TempDir::new("tick-checkpoint");
    let file = dir.write(
        "main.cjs",
        r#"
const events=[];
process.nextTick(async () => {
    process.nextTick(()=>events.push('nested'));
    await 0;
    events.push('resumed');
    const stack = new Error().stack;
    if (!stack.includes('processTicksAndRejections')) throw Error(stack);
    process.stdout.write(events.join(','));
});
"#,
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "nested,resumed");
}

#[cfg(feature = "node")]
#[test]
fn repeated_settlement_preserves_promise_identity_and_order() {
    let dir = TempDir::new("settlements");
    let entry=dir.write("settle.cjs",r#"
const assert=require('assert/strict');const events=[];
process.on('multipleResolves',(type,value,reason)=>{assert.equal(value,p);events.push([type,reason])});
const p=new Promise((resolve,reject)=>{resolve(1);reject(2);resolve(3)});
process.nextTick(()=>assert.deepEqual(events,[['reject',2],['resolve',3]]));
"#);
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(feature = "node")]
#[test]
fn variadic_next_tick_preserves_arguments_and_caller_frame() {
    let dir = TempDir::new("variadic-tick");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
process.nextTick(function listener(...args) {
    assert.equal(this, undefined);
    assert.deepEqual(args, [1, 2, 3, 4]);
    const frames = new Error().stack.split('\n').filter(line => line.trim().startsWith('at '));
    assert.match(frames[1], /at process\.processTicksAndRejections/);
    process.stdout.write('called');
}, 1, 2, 3, 4);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "called");
}

#[cfg(feature = "node")]
#[test]
fn late_rejections_preserve_identity_and_cancel_pending_events() {
    let dir = TempDir::new("late-rejections");
    let entry = dir.write(
        "entry.cjs",
        r#"
const a = require('node:assert/strict');
const first = Promise.reject('first');
const second = Promise.reject('second');
Promise.resolve().then(() => second.catch(() => {}));
const events = [];
process.on('unhandledRejection', (reason, promise) => {
    a.equal(promise, first);
    events.push(reason);

    first.catch(() => events.push('caught'));
});
process.on('rejectionHandled', promise => {
    a.equal(promise, first);
    events.push('late');
});
process.on('exit', () => a.deepEqual(events, ['first', 'caught', 'late']));
"#,
    );
    let result = run(&entry);
    assert!(result.status.success(), "{}", stderr(&result));
    assert_eq!(stderr(&result), "");
}

#[cfg(feature = "node")]
#[test]
fn node_process_validation_and_ref_symbols() {
    let dir = TempDir::new("process-validation");
    let entry=dir.write("entry.cjs",r#"
const a=require('assert/strict');
a.throws(()=>process.cpuUsage({user:-1}),{code:'ERR_INVALID_ARG_VALUE'});
a.throws(()=>process.emitWarning(1),{code:'ERR_INVALID_ARG_TYPE'});
a.throws(()=>Object.defineProperty(process.env,'INVALID',{get(){return 'value'}}),{code:'ERR_INVALID_OBJECT_DEFINE_PROPERTY'});
let referenced=false;process.ref({[Symbol.for('nodejs.ref')](){referenced=true;}});a(referenced);
process.once('beforeExit',()=>process.exit(9));
"#);
    let result = run(&entry);
    assert_eq!(result.status.code(), Some(9), "{}", stderr(&result));
}

#[cfg(feature = "node")]
#[test]
fn rejection_listener_errors_reach_uncaught_exception() {
    let dir = TempDir::new("rejection-listeners");
    let entry = dir.write(
        "entry.cjs",
        r#"
const received=[];
process.on('uncaughtException',error=>received.push(error.message));
process.on('unhandledRejection',(_,promise)=>{promise.catch(()=>{});throw Error('first')});
process.on('rejectionHandled',()=>{throw Error('second')});
process.on('exit',()=>require('node:assert/strict').deepEqual(received,['first','second']));
Promise.reject('reason');
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn exit_from_uncaught_exception_listener() {
    let dir = TempDir::new("uncaught-exit");
    let entry=dir.write("entry.cjs", "process.on('uncaughtException',()=>process.exit(17));process.nextTick(()=>{throw new Error('boom')});");
    let output = run(&entry);
    assert_eq!(output.status.code(), Some(17), "{}", stderr(&output));
    assert_eq!(stderr(&output), "");
}

#[cfg(feature = "node")]
#[test]
fn process_lifecycle_next_tick_order_and_unhandled_rejection_listener() {
    let dir = TempDir::new("lifecycle");
    let entry = dir.write(
        "entry.mjs",
        r#"
const order = [];
Promise.resolve().then(() => order.push("promise"));
process.nextTick(() => order.push("tick"));
process.nextTick(() => {
    order.push("tick2");
    Promise.resolve().then(() => order.push("promise2"));
});
if (typeof setImmediate === "function") {
    setImmediate(() => order.push("immediate"));
    setTimeout(() => order.push("timer"), 0);
}
let rejection = null;
process.on("unhandledRejection", (reason, promise) => {
    rejection = { reason, promise };
});
Promise.reject(new Error("lifecycle rejection"));
process.on("beforeExit", (code) => {
    if (code !== 0) throw new Error("beforeExit code: " + code);
    process.exitCode = 3;
});
process.on("exit", (code) => {
    const expected = "promise,tick,tick2,promise2" +
        (typeof setImmediate === "function" ? ",immediate,timer" : "");
    if (order.join(",") !== expected) throw new Error("order: " + order.join(","));
    if (!rejection || rejection.reason.message !== "lifecycle rejection") {
        throw new Error("unhandledRejection listener did not run");
    }
    if (!(rejection.promise instanceof Promise)) throw new Error("rejection promise argument");
    if (code !== 3) throw new Error("exit code: " + code);
    process.stdout.write("lifecycle-ok\n");
});
"#,
    );
    let output = run(&entry);
    assert_eq!(output.status.code(), Some(3), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "lifecycle-ok");
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn process_sigusr2_listener_receives_the_signal() {
    use std::io::{BufRead, BufReader, Read};
    use std::process::Command;
    use std::process::Stdio;

    let dir = TempDir::new("sigusr2");
    let entry = dir.write(
        "entry.mjs",
        r#"
process.on("SIGUSR2", (name, number) => {
    if (name !== "SIGUSR2" || number !== process.getBuiltinModule("os").constants.signals.SIGUSR2) throw new Error("signal arguments");
    process.stdout.write("signal-ok\n");
    process.exit(0);
});
process.stdout.write("ready\n");
setInterval(() => {}, 1000);
"#,
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn nanojs");
    let stdout = child.stdout.take().expect("child stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).expect("read ready line");
    assert_eq!(line.trim(), "ready");
    let status = Command::new("kill")
        .arg("-USR2")
        .arg(child.id().to_string())
        .status()
        .expect("send SIGUSR2");
    assert!(status.success());
    let output = child.wait_with_output().expect("wait for nanojs");
    let mut rest = String::new();
    reader
        .read_to_string(&mut rest)
        .expect("read signal output");
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert!(rest.contains("signal-ok"), "stdout: {rest}");
}

#[cfg(feature = "node")]
#[test]
fn process_exit_sets_status() {
    let dir = TempDir::new("exit");
    let entry = dir.write(
        "entry.mjs",
        "process.exit(7);\nthrow new Error('unreachable');\n",
    );
    let output = run(&entry);
    assert_eq!(output.status.code(), Some(7), "stderr: {}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn process_exit_skips_catch_finally_and_later_callbacks() {
    let dir = TempDir::new("exit-uncatchable");
    let cases: &[(&str, &str, i32)] = &[
        (
            "sync.mjs",
            r#"
let reached = [];
try {
    process.exit(7);
} catch (error) {
    reached.push("catch");
} finally {
    reached.push("finally");
}
reached.push("after");
process.stdout.write(reached.join(",") + "\n");
"#,
            7,
        ),
        (
            "sync.cjs",
            r#"
try {
    process.exit(13);
} catch (error) {
    process.stdout.write("catch\n");
} finally {
    process.stdout.write("finally\n");
}
process.stdout.write("after\n");
"#,
            13,
        ),
        (
            "promise.mjs",
            r#"
Promise.resolve().then(() => {
    try {
        process.exit(9);
    } catch (error) {
        process.stdout.write("catch\n");
    } finally {
        process.stdout.write("finally\n");
    }
    process.stdout.write("after\n");
});
if (typeof setTimeout === "function") setTimeout(() => process.stdout.write("later\n"), 0);
else queueMicrotask(() => process.stdout.write("later\n"));
"#,
            9,
        ),
        #[cfg(feature = "async-io")]
        (
            "timer.mjs",
            r#"
setTimeout(() => {
    try {
        process.exit(11);
    } catch (error) {
        process.stdout.write("catch\n");
    } finally {
        process.stdout.write("finally\n");
    }
    process.stdout.write("after\n");
}, 0);
setTimeout(() => process.stdout.write("later\n"), 0);
"#,
            11,
        ),
        (
            "async.mjs",
            r#"
async function run() {
    try {
        process.exit(15);
    } finally {
        process.stdout.write("finally\n");
    }
}
run().catch(() => process.stdout.write("rejected\n"));
if (typeof setTimeout === "function") setTimeout(() => process.stdout.write("later\n"), 0);
else queueMicrotask(() => process.stdout.write("later\n"));
"#,
            15,
        ),
    ];

    for (name, source, code) in cases {
        let entry = dir.write(name, source);
        let output = run(&entry);
        assert_eq!(
            output.status.code(),
            Some(*code),
            "{name} status; stdout: {} stderr: {}",
            stdout(&output),
            stderr(&output)
        );
        assert!(
            stdout(&output).is_empty(),
            "{name} stdout: {}",
            stdout(&output)
        );
        assert!(
            stderr(&output).is_empty(),
            "{name} stderr: {}",
            stderr(&output)
        );
    }
}

#[cfg(feature = "node")]
#[test]
fn ordinary_exceptions_remain_catchable() {
    let dir = TempDir::new("ordinary-catch");
    let entry = dir.write(
        "entry.mjs",
        r#"
try {
    throw new Error("boom");
} catch (error) {
    process.stdout.write("caught:" + error.message + "\n");
}
process.stdout.write("done\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output), "caught:boom\ndone\n");
    assert!(stderr(&output).is_empty(), "stderr: {}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_process_argv_and_exit_code() {
    let dir = TempDir::new("argv");
    let entry = dir.write(
        "entry.mjs",
        "if (process.argv[2] !== 'alpha' || process.argv[3] !== 'beta') throw new Error(process.argv.join(','));\n\
         process.exitCode = 3;\n",
    );
    let output = run_with(&entry, &["alpha", "beta"]);
    assert_eq!(output.status.code(), Some(3), "stderr: {}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_process_exit_code_matches_node_unset_semantics() {
    let dir = TempDir::new("process-exit-code");
    let entry = dir.write(
        "entry.mjs",
        include_str!("../fixtures/node-process-exit-code.mjs"),
    );

    let output = run_with(&entry, &["inspect"]);
    assert!(
        output.status.success(),
        "inspect stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "process-exit-code-inspect-ok");

    let cases: &[(&str, &[&str], i32)] = &[
        ("natural zero", &["natural", "0"], 0),
        ("natural 300", &["natural", "300"], 44),
        ("natural -1", &["natural", "-1"], 255),
        ("natural 256", &["natural", "256"], 0),
        ("exit no arg", &["exit-no-arg"], 5),
        ("exit undefined", &["exit-undefined"], 0),
        ("reallyExit default", &["really-exit-default"], 0),
        ("reallyExit 300", &["really-exit", "300"], 44),
        ("reallyExit 3.7", &["really-exit", "3.7"], 3),
    ];
    for (label, args, expected) in cases {
        let output = run_with(&entry, args);
        assert_eq!(
            output.status.code(),
            Some(*expected),
            "{label} stderr: {}",
            stderr(&output)
        );
    }

    let output = run_with(&entry, &["exit-listener"]);
    assert_eq!(output.status.code(), Some(7), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "exit:7");

    let output = run_with(&entry, &["exit-listener-mutate"]);
    assert_eq!(output.status.code(), Some(9), "stderr: {}", stderr(&output));
}

#[test]
fn std_process_exit_code_matches_unset_defaults() {
    let dir = TempDir::new("std-process-exit-code");
    let entry = dir.write(
        "entry.mjs",
        include_str!("../fixtures/std-process-exit-code.mjs"),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "std-process-exit-code-ok");
}

#[cfg(feature = "node")]
#[test]
fn process_compat_finalization_and_raw_debug() {
    let dir = TempDir::new("finalization");
    let file = dir.write(
        "main.cjs",
        r#"
const assert = require("node:assert/strict");
const console = require("node:console");
const f = process.finalization;
const ref = globalThis.resource = {};
assert.throws(() => f.register(undefined), {code:"ERR_INVALID_ARG_TYPE"});
const cancel = f.register(ref, () => console.log("cancelled"));
cancel();
cancel();
const other = {};
f.register(other, () => console.log("removed"));
f.registerBeforeExit(other, () => console.log("removed"));
f.unregister(other);
function report(object, event) {
    assert.equal(object, ref);
    console.log(event);
}
for (const [method, event] of [["register", "exit"], ["registerBeforeExit", "beforeExit"]]) {
    process.on(event, () => console.log("removed"));
    f[method](ref, report);
    assert.equal(process.listenerCount(event), 1);
    process.removeAllListeners(event);
    f[method](ref, report);
    assert.equal(process.listenerCount(event), 0);
}
const tick = process.nextTick, write = process.stderr.write;
process.nextTick = process.stderr.write = () => { throw Error("intercepted"); };
process._rawDebug("hello %s", "world");
process.nextTick = tick;
process.stderr.write = write;
delete Array.prototype[Symbol.iterator];
"#,
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stderr(&out), "hello world\n");
    assert_eq!(stdout(&out), "beforeExit\nbeforeExit\nexit\nexit\n");

    let file = dir.write(
        "snapshot.cjs",
        r#"
globalThis.resource = {};
process.finalization.registerBeforeExit(resource, () => {
    process.removeAllListeners("beforeExit");
    process.once("beforeExit", () => console.log("later"));
    console.log("finalizer");
});
process.once("beforeExit", () => console.log("original"));
"#,
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "finalizer\noriginal\n");

    for end in ["process.exit(1)", "throw Error('uncaught')"] {
        let file = dir.write(
            "exit.cjs",
            &format!(
                r#"
globalThis.resource = {{}};
process.finalization.register(resource, (_, event) => console.log(event));
process.removeAllListeners("exit");
{end}
"#
            ),
        );
        let out = run(&file);
        assert_eq!(out.status.code(), Some(1), "{}", stderr(&out));
        assert_eq!(stdout(&out), "exit\n");
    }
}

#[cfg(feature = "node")]
#[test]
fn process_compat_permission_and_option_values() {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .env("NODE_OPTIONS", "--title=--permission")
        .args([
            "-e",
            "if(process.permission) throw Error('title became a flag')",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args([
            "--permission",
            "-e",
            r#"require("assert").throws(() => process._linkedBinding("missing"),
            {code:"ERR_ACCESS_DENIED",permission:"Addon",resource:"missing"})"#,
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn process_compat_worker_argv_terminator() {
    let dir = TempDir::new("worker-argv");
    let out = run(&dir.write(
        "main.cjs",
        r#"
const { Worker } = require("node:worker_threads");
new Worker("require('node:console').log(JSON.stringify(process.execArgv))", {
    eval:true, execArgv:["--pending-deprecation","--","--ignored"]
});
"#,
    ));
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "[\"--pending-deprecation\"]\n");
}
