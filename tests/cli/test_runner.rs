use super::common::*;
#[cfg(all(feature = "node", feature = "async-io"))]
use std::process::Command;

#[cfg(feature = "async-io")]
#[test]
fn module_mocks_share_cached_values_and_restore_real_modules() {
    let dir = TempDir::new("module-mocks");
    dir.write("dep.cjs", "module.exports={real:true}");
    let file=dir.write("case.cjs",r#"
const {test}=require('node:test');const a=require('node:assert/strict');const original=require('./dep.cjs');
test('mock',async t=>{
 const handle=t.mock.module('./dep.cjs',{cache:true,exports:{answer:42}});
 const ns=await import('./dep.cjs');a.equal(ns.answer,42);a.equal(ns.default,require('./dep.cjs'));
 handle.restore();a.equal(require('./dep.cjs'),original);a.equal((await import('./dep.cjs')).default,original);
 t.mock.module('path',{exports:{answer:7}});a.equal(require('node:path').answer,7);a.notEqual(await import('path'),await import('node:path'));
});
test('restore',()=>a.equal(typeof require('path').join,'function'));
"#);
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--experimental-test-module-mocks", "--test"])
        .arg(&file)
        .output()
        .unwrap();
    assert!(
        out.status.success() && stdout(&out).contains("pass 2"),
        "{} {}",
        stdout(&out),
        stderr(&out)
    );
}

#[cfg(feature = "async-io")]
#[test]
fn rerun_distinguishes_same_site_siblings() {
    let dir = TempDir::new("rerun");
    let entry = dir.write(
        "case.cjs",
        r#"
const test=require('node:test');const fs=require('node:fs');
for(const id of [0,1,2,3])test('shared',t=>{
 fs.appendFileSync('runs',String(id));
 if(id===2 && t.attempt===0)throw Error('retry');
});
"#,
    );
    for code in [1, 0] {
        let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .current_dir(dir.path())
            .args(["--test", "--test-rerun-failures=history.json"])
            .arg(&entry)
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(code),
            "{} {}",
            stdout(&out),
            stderr(&out)
        );
    }
    assert_eq!(
        std::fs::read_to_string(dir.path().join("runs")).unwrap(),
        "01232"
    );
}

#[cfg(feature = "async-io")]
#[test]
fn late_errors_keep_their_test_and_hook_locations() {
    let dir = TempDir::new("late-test-errors");
    let file = dir.write(
        "late.mjs",
        r#"import test,{before} from 'node:test';
before(()=>{setTimeout(()=>{throw Error('late hook')},20)});
test('finished',()=>{setTimeout(()=>{throw Error('late body')},25)});"#,
    );
    for mode in ["process", "none"] {
        let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .args(["--test", "--test-isolation", mode])
            .arg(&file)
            .output()
            .unwrap();
        let text = stdout(&out);
        assert_eq!(out.status.code(), Some(1), "{text} {}", stderr(&out));
        assert!(
            text.contains("late.mjs:2:1 generated asynchronous activity")
                && text.contains("late.mjs:3:1 generated asynchronous activity"),
            "{text} {}",
            stderr(&out)
        );
    }
}

#[cfg(feature = "async-io")]
#[test]
fn timeout_covers_pending_assertion_plans() {
    let dir = TempDir::new("test-plan-timeout");
    let entry = dir.write(
        "case.cjs",
        r#"
const test=require('node:test');
test('plan',{timeout:10},t=>t.plan(1,{wait:true}));
"#,
    );
    let out = run(&entry);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        stdout(&out).contains("test timed out after 10ms"),
        "{} {}",
        stdout(&out),
        stderr(&out)
    );
}

#[cfg(feature = "async-io")]
#[test]
fn paired_reporters_share_a_single_test_run() {
    let dir = TempDir::new("paired-reporters");
    let entry = dir.write(
        "case.cjs",
        r#"
const test=require('node:test');
require('fs').appendFileSync(__dirname+'/count','1');
test('parent',{concurrency:2},async t=>{
    const pending=t.test('child',()=>new Promise(resolve=>setImmediate(resolve)));
    await t.test('fast',()=>{});
    await pending;
});
"#,
    );
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .args([
            "--test",
            "--test-reporter=tap",
            "--test-reporter-destination=stdout",
            "--test-reporter=junit",
            "--test-reporter-destination=results.xml",
        ])
        .arg(entry)
        .output()
        .unwrap();
    assert!(out.status.success(), "{} {}", stdout(&out), stderr(&out));
    let tap = stdout(&out);
    assert!(tap.contains("# tests 3"), "{tap}");
    assert!(
        tap.find("ok 1 - child").unwrap() < tap.find("ok 2 - fast").unwrap(),
        "{tap}"
    );
    let xml = std::fs::read_to_string(dir.path().join("results.xml")).unwrap();
    assert!(
        xml.contains("classname=\"parent\"") && xml.contains("</testsuites>"),
        "{xml}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("count")).unwrap(),
        "1"
    );
}

#[cfg(feature = "async-io")]
#[test]
fn seeded_siblings_and_accessor_mocks() {
    let dir = TempDir::new("test-order");
    let entry = dir.write(
        "case.cjs",
        r#"
const test=require('node:test');
const a=require('node:assert/strict');
const obj={get value(){return 17;}};
test('parent', t=>{
    const spy=t.mock.method(obj,'value',{getter:true});
    a.equal(spy.mock.callCount(),0);
    a.equal(obj.value,17);
    a.equal(spy.mock.callCount(),1);
    for(const name of ['a','b','c']) t.test(name,()=>process.stdout.write(name));
});
"#,
    );
    for (seed, order) in [
        ("0", "abc"),
        ("1", "bac"),
        ("2", "cab"),
        ("4294967295", "cab"),
    ] {
        let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
            .args(["--test-random-seed", seed])
            .arg(&entry)
            .output()
            .unwrap();
        assert!(
            out.status.success() && stdout(&out).starts_with(order),
            "{} {}",
            stdout(&out),
            stderr(&out)
        );
    }
}

#[test]
fn node_fixture_test() {
    run_node_fixture("node-test", include_str!("../fixtures/node-test.mjs"));
}

#[test]
fn node_fixture_test_compat() {
    run_node_fixture(
        "node-test-compat",
        include_str!("../fixtures/node-test-compat.mjs"),
    );
}

#[test]
fn node_test_failure_is_nonzero() {
    let dir = TempDir::new("node-test-fail");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-test-fail.mjs"));
    let output = run(&entry);
    assert!(
        !output.status.success(),
        "failing node:test fixture should exit nonzero; stdout: {}",
        stdout(&output)
    );
    let text = format!("{}{}", stdout(&output), stderr(&output));
    assert!(
        text.contains("first failure"),
        "failure report should name the failing test: {text}"
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn test_files_and_eval() {
    let dir = TempDir::new("runner");
    dir.write(
        "case.cjs",
        r#"
const test = require("node:test");
const assert = require("node:assert/strict");
assert.throws(() => test({ timeout: -1 }), { code: "ERR_OUT_OF_RANGE" });
assert.throws(() => test({ concurrency: "2" }), { code: "ERR_INVALID_ARG_TYPE" });
let cleaned = false;
test({ name: "sample", plan: 1 }, (t) => {
    t.assert.equal(t.fullName, "sample");
    t.after(() => {
        cleaned = true;
    });
});
test((t) => t.assert.ok(cleaned));
let callbackComplete=false;
test('callback', (t,done)=>setImmediate(()=>{callbackComplete=true;done()}));
test('after callback', t=>t.assert.ok(callbackComplete));
test('virtual time',async t=>{
  t.mock.timers.enable({now:17,apis:['Date','scheduler.wait']});
  const fn=t.mock.fn();const pending=require('node:timers/promises').scheduler.wait(50).then(()=>fn(3));
  t.mock.timers.tick(50);await pending;
  t.assert.equal(new Date().getTime(),67);t.assert.lastCalledWith(fn,3);
});
test("poll", async (t) => {
    t.assert.equal(await t.waitFor(() => 42), 42);
    await t.assert.rejects(t.waitFor(() => new Promise(() => {}), {timeout: 5}), /timed out/);
});
test("parent", async (t) => {
    const calls = [];
    t.beforeEach((child) => calls.push(child.name));
    t.afterEach((child) => calls.push(child.name));
    await t.test("inner", (child) => child.skip());
    t.assert.deepEqual(calls, ["inner", "inner"]);
});
"#,
    );
    dir.write("fail.js", "require('node:test')(t => t.plan(1));");
    let main = dir.write(
        "main.cjs",
        r#"
const { run } = require("node:test");
const r = run({ files: [__dirname + "/case.cjs", __dirname + "/fail.js"] });
const assert=require('assert/strict');
const starts=new Map();
r.on('test:start',data=>starts.set(data.testId,data.name));
r.on('test:pass',data=>{assert.equal(starts.get(data.testId),data.name);if(data.name==='sample')process.stdout.write('ok '+require('path').basename(data.file));});
r.on('test:fail',data=>{assert.equal(data.details.error.code,'ERR_TEST_FAILURE');process.stdout.write('failed '+require('path').basename(data.file));});
r.resume();
"#,
    );
    let local = dir.write("local.cjs",r#"
const {run}=require('node:test');
const assert=require('node:assert/strict');
const stream=run({files:[__dirname+'/case.cjs'],isolation:'none',testNamePatterns:['^sample$']});
const passed=[];
stream.on('test:pass',data=>{passed.push(data.name);assert.equal(data.entryFile,undefined)});
stream.on('test:summary',data=>{assert(data.success);assert.deepEqual(passed,['sample']);require('node:console').log('local ok')});
stream.resume();
"#);
    let out = run(&local);
    assert!(
        out.status.success() && stdout(&out) == "local ok\n",
        "{} {}",
        stdout(&out),
        stderr(&out)
    );
    let pending = dir.write(
        "pending.cjs",
        "require('node:test')('pending',()=>new Promise(()=>{}));",
    );
    let unfinished = run(&pending);
    assert_eq!(unfinished.status.code(), Some(1), "{}", stdout(&unfinished));
    let out = run(&main);
    assert!(
        out.status.success() && stdout(&out) == "ok case.cjsfailed fail.js",
        "{} {}",
        stdout(&out),
        stderr(&out)
    );
    let out = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args([
            "-e",
            "process.stdout.write(require('path').basename(process.argv[1]))",
            "/a/b",
        ])
        .output()
        .unwrap();
    assert_eq!(stdout(&out).trim(), "b");
}

#[cfg(feature = "async-io")]
#[test]
fn suite_completion_follows_children_and_teardown() {
    let dir = TempDir::new("suite-completion");
    let entry = dir.write(
        "test.cjs",
        r#"
const { describe, suite, after, it } = require('node:test');
const assert = require('node:assert/strict');
const events = [];
const done = describe('outer', async () => {
  await suite('inner', () => it('child', () => { events.push('child'); }));
  events.push('registered');
  after(async () => { await Promise.resolve(); events.push('after'); });
});
const skipped = suite.skip('skipped', () => assert.fail());
assert(done instanceof Promise && skipped instanceof Promise);
Promise.all([done, skipped]).then(values => {
  assert.deepEqual(values, [undefined, undefined]);
  assert.deepEqual(events, ['registered','child','after']);
  console.log('suites settled');
});
"#,
    );
    let out = run(&entry);
    assert!(
        out.status.success() && stdout(&out).contains("suites settled"),
        "{} {}",
        stdout(&out),
        stderr(&out)
    );
}
