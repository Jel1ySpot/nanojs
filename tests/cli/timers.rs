use super::common::*;
#[cfg(all(feature = "node", feature = "async-io"))]
use std::{
    process::{Command, Stdio},
    thread,
    time::Duration,
};

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn timer_callback_and_cancellation_boundaries() {
    let dir = TempDir::new("timer-handles");
    let entry = dir.write(
        "entry.mjs",
        r#"
import assert from 'node:assert/strict';
import {scheduler} from 'node:timers/promises';
assert.throws(()=>new scheduler.constructor(),{code:'ERR_ILLEGAL_CONSTRUCTOR'});
assert.throws(()=>scheduler.wait.call({},1),{code:'ERR_INVALID_THIS'});
assert.throws(()=>setTimeout(1),{code:'ERR_INVALID_ARG_TYPE'});
clearImmediate({});clearInterval({});
let count=0;
function callback(){count++;}
callback.apply=null;
const handle=setTimeout(callback,1);
clearImmediate(handle);
await scheduler.wait(20);
assert.equal(count,1);
assert.equal(handle._destroyed,true);
import {transferableAbortController} from 'node:util';
const controller=transferableAbortController();
const waiting=scheduler.wait(60000,{signal:controller.signal});
controller.abort('stop');
await assert.rejects(waiting,{code:'ABORT_ERR',cause:'stop'});
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "winter-tc")]
#[test]
fn timers_microtasks_and_clear_interop() {
    let dir = TempDir::new("timers");
    let entry = dir.write(
        "entry.mjs",
        r#"
const events = [];
queueMicrotask(() => events.push("microtask"));
Promise.resolve().then(() => events.push("promise"));
setTimeout(() => events.push("cleared-timeout"), 100);
const cleared = setInterval(() => events.push("bad-interval"), 100);
clearTimeout(cleared);
const interval = setInterval(() => {
  events.push("interval");
  clearTimeout(interval);
}, 5);
setTimeout(() => {
  clearInterval(1000000);
  events.push("cleared");
  console.log(events.join(","));
}, 25);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "microtask,promise,interval,cleared");
}

#[cfg(all(feature = "winter-tc", not(feature = "node")))]
#[test]
fn wintertc_only_timer_globals_stay_numeric() {
    let dir = TempDir::new("winter-timer-ids");
    let entry = dir.write(
        "entry.mjs",
        r#"
const timeout = setTimeout(() => {}, 5);
const interval = setInterval(() => {}, 5);
if (typeof timeout !== "number") throw new Error("timeout id: " + typeof timeout);
if (typeof interval !== "number") throw new Error("interval id: " + typeof interval);
clearTimeout(timeout);
clearInterval(interval);
console.log("numeric");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "numeric");
}

#[cfg(feature = "winter-tc")]
#[test]
fn timer_cancellation_is_checked_before_same_round_dispatch() {
    let dir = TempDir::new("timer-cancel");
    let entry = dir.write(
        "entry.mjs",
        r#"
const until = performance.now() + 20;
const fired = [];
setTimeout(() => {
  clearTimeout(second);
  queueMicrotask(() => clearTimeout(third));
  fired.push("first");
}, 1);
const second = setTimeout(() => fired.push("second"), 1);
const third = setTimeout(() => fired.push("third"), 1);
const interval = setInterval(() => {
  clearInterval(interval);
  fired.push("interval");
}, 1);
while (performance.now() < until) {}
setTimeout(() => {
  const expected = "first,interval";
  if (fired.join(",") !== expected) throw new Error(fired.join(","));
  console.log(expected);
}, 30);
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "first,interval");
}

#[cfg(feature = "winter-tc")]
#[test]
fn entry_rejection_after_last_callback_is_fatal() {
    let dir = TempDir::new("late-reject");
    let timer = dir.write(
        "timer.mjs",
        "await new Promise((resolve) => setTimeout(resolve, 1));\n\
         throw new Error('intentional timer probe');\n",
    );
    let output = run(&timer);
    assert!(!output.status.success(), "stderr: {}", stderr(&output));
    let message = stderr(&output);
    assert!(
        message.contains("intentional timer probe"),
        "stderr: {message}"
    );
    assert!(message.contains("    at "), "stderr: {message}");
    assert_eq!(
        message.matches("Error: intentional timer probe").count(),
        1,
        "stderr: {message}"
    );

    #[cfg(all(feature = "node", feature = "async-io"))]
    {
        let target = dir.path().join("async.txt");
        let entry = dir.write(
            "fs.mjs",
            &format!(
                "import {{ writeFile, rm }} from 'node:fs/promises';\n\
                 await writeFile({}, 'payload');\n\
                 await rm({});\n\
                 throw new Error('intentional fs probe');\n",
                js_path(&target),
                js_path(&target)
            ),
        );
        let output = run(&entry);
        assert!(!output.status.success(), "stderr: {}", stderr(&output));
        let message = stderr(&output);
        assert!(
            message.contains("intentional fs probe"),
            "stderr: {message}"
        );
        assert!(message.contains("    at "), "stderr: {message}");
        assert_eq!(
            message.matches("Error: intentional fs probe").count(),
            1,
            "stderr: {message}"
        );
        assert!(
            !message.contains("top-level await is still pending"),
            "stderr: {message}"
        );
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_timer_promises_and_builtin_facades() {
    let dir = TempDir::new("node-timers");
    let entry = dir.write(
        "entry.mjs",
        r#"
import * as timers from "node:timers";
import timersPromises, { setTimeout as delay, setInterval as interval } from "node:timers/promises";
import fs, { readFileSync } from "node:fs";
import path from "node:path";

const order = [];
const handle = timers.setTimeout(() => order.push("timer"), 5);
timers.clearTimeout(handle);
await delay(5, "value").then((value) => order.push(value));
const iterator = interval(5, "tick", {});
for await (const value of iterator) {
  order.push(value);
  break;
}
if (order.join(",") !== "value,tick") throw new Error("timers: " + order.join(","));
if (timersPromises.setTimeout !== undefined && typeof timersPromises.setTimeout !== "function") throw new Error("default");
if (typeof fs.readFileSync !== "function" || typeof readFileSync !== "function") throw new Error("fs facade");
if (path.sep !== (process.platform === "win32" ? "\\" : "/")) throw new Error("path facade");
process.stdout.write("timers-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "timers-ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_checkpoint_and_unref_immediate() {
    let dir = TempDir::new("node-checkpoint");
    let entry = dir.write(
        "entry.cjs",
        r#"
const host = njs.process.platform();
if ((host === "windows" ? "win32" : host) !== process.platform || njs.process.pid() !== process.pid)
    throw new Error("njs.process primitive changed");
Promise.resolve().then(() => process.nextTick(() => process.stdout.write("tick\n")));
Promise.resolve().then(() => process.stdout.write("promise\n"));
setImmediate(() => process.stdout.write("unreferenced\n")).unref();
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "promise\ntick");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_timer_refs() {
    run_node_fixture(
        "node-timer-refs",
        include_str!("../fixtures/node-timer-refs.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn unconsumed_timer_promise_interval_does_not_keep_process_alive() {
    let dir = TempDir::new("timer-promises-unconsumed-interval");
    let entry = dir.write(
        "entry.mjs",
        "import { setInterval } from 'node:timers/promises';\n\
         setInterval(1);\n\
         process.stdout.write('done');\n",
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(entry)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run nanojs with an unconsumed interval iterator");
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        if let Some(status) = child.try_wait().expect("wait for nanojs") {
            let output = child.wait_with_output().expect("collect nanojs output");
            assert!(status.success(), "stderr: {}", stderr(&output));
            assert_eq!(stdout(&output).trim(), "done");
            break;
        }
        if std::time::Instant::now() >= deadline {
            child.kill().expect("stop nanojs after the timeout");
            let output = child.wait_with_output().expect("collect timed out output");
            panic!(
                "unconsumed timer promise interval kept the process alive\nstderr: {}",
                stderr(&output)
            );
        }
        thread::sleep(Duration::from_millis(10));
    }
}
