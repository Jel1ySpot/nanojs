use super::common::*;
use std::process::Command;

#[test]
fn esm_relative_dynamic_import_and_top_level_await() {
    let dir = TempDir::new("esm");
    dir.write(
        "dep.mjs",
        "globalThis.__nanojs_dep_count = (globalThis.__nanojs_dep_count || 0) + 1;\n\
         export const value = 41;\n\
         export function bump(value) { return value + 1; }\n",
    );
    let entry = dir.write(
        "entry.mjs",
        "import { value, bump } from './dep.mjs';\n\
         const dynamic = await import('./dep.mjs');\n\
         await Promise.resolve();\n\
         if (bump(value) !== 42) throw new Error('bad static import');\n\
         if (dynamic.value !== 41) throw new Error('bad dynamic import');\n\
         if (globalThis.__nanojs_dep_count !== 1) throw new Error('module cache missed');\n",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn runtime_info_native_module_is_importable() {
    let dir = TempDir::new("info");
    let entry = dir.write(
        "entry.mjs",
        "import { version, engine, features } from 'nanojs:runtime-info';\n\
         if (typeof version() !== 'string' || version().length === 0) throw new Error('version');\n\
         if (engine() !== 'quickjs') throw new Error('engine');\n\
         if (!Array.isArray(features())) throw new Error('features');\n",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn pending_top_level_await_is_a_deterministic_error() {
    let dir = TempDir::new("pending");
    let entry = dir.write(
        "entry.mjs",
        "await new Promise(() => {});\nthrow new Error('unreachable');\n",
    );
    let output = run(&entry);
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains("top-level await is still pending"),
        "stderr: {}",
        stderr(&output)
    );
}

#[test]
fn unhandled_promise_rejection_fails_the_process() {
    let dir = TempDir::new("unhandled");
    let entry = dir.write(
        "entry.mjs",
        "Promise.reject(new Error('rejected on purpose'));\n",
    );
    let output = run(&entry);
    assert!(!output.status.success());
    let message = stderr(&output);
    assert!(
        message.contains("Unhandled promise rejection") && message.contains("rejected on purpose"),
        "stderr: {message}"
    );
}

#[test]
fn handled_promise_rejection_does_not_fail_the_process() {
    let dir = TempDir::new("handled");
    let entry = dir.write(
        "entry.mjs",
        "await Promise.reject(new Error('handled')).catch(() => 1);\n",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn syntax_and_missing_module_errors_include_context() {
    let dir = TempDir::new("errors");
    let missing = dir.write("missing.mjs", "import './nope.mjs';\n");
    let output = run(&missing);
    assert!(!output.status.success());
    let message = stderr(&output);
    assert!(
        message.contains("nope.mjs") || message.contains("Error resolving module"),
        "stderr: {message}"
    );

    let syntax = dir.write("syntax.mjs", "export const = 1;\n");
    let output = run(&syntax);
    assert!(!output.status.success());
    assert!(
        stderr(&output).to_lowercase().contains("syntax"),
        "stderr: {}",
        stderr(&output)
    );
}

#[test]
fn explicit_format_override_runs_cjs_js_entry() {
    let dir = TempDir::new("format");
    let entry = dir.write(
        "entry.js",
        "const value = 40 + 2; if (value !== 42) throw new Error('bad'); module.exports = value;\n",
    );
    let output = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--format")
        .arg("cjs")
        .arg(&entry)
        .output()
        .expect("run nanojs");
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[test]
fn identical_rejections_are_distinct_and_fatal_before_later_callbacks() {
    let dir = TempDir::new("rejection-identity");
    let entry = dir.write(
        "entry.mjs",
        r#"
const handled = Promise.reject("same");
Promise.reject("same");
queueMicrotask(() => handled.catch(() => {}));
if (typeof setTimeout === "function") {
    setTimeout(() => { throw new Error("unexpected later callback"); }, 10);
}
"#,
    );
    let output = run(&entry);
    assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
    assert!(
        stderr(&output).contains("Unhandled promise rejection: same"),
        "{}",
        stderr(&output)
    );
}

#[cfg(feature = "node")]
#[test]
fn cjs_ticks_precede_promises_and_rejection_listeners_receive_each_promise() {
    let dir = TempDir::new("cjs-jobs");
    let entry = dir.write(
        "entry.cjs",
        r#"
const reason = new Error("shared");
const pending = [Promise.reject(reason), Promise.reject(reason)];
const order = [];
Promise.resolve().then(() => order.push("promise"));
process.nextTick(() => order.push("tick"));
process.on("unhandledRejection", (err, promise) => {
    if (err !== reason || promise !== pending.shift()) throw new Error("wrong rejection");
    process.nextTick(() => order.push("handled"));
});
process.on("beforeExit", () => order.push("before"));
process.on("exit", () => process.stdout.write(order.join(",")));
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(stdout(&output), "tick,promise,handled,handled,before");
}

#[cfg(feature = "node")]
#[test]
fn js_entry_detects_commonjs_and_preserves_esm_overrides() {
    let dir = TempDir::new("js-format");
    let entry = dir.write(
        "entry.js",
        r#"
        const assert = require("node:assert");
        assert.equal(__filename, process.argv[1]);
        assert.equal(require.main, module);
        if (module.exports === exports) return;
        throw Error("wrong exports");
    "#,
    );
    for path in [&entry, &dir.write("return.js", "return; throw Error('unreachable')"),
        &dir.write("module.js", "import assert from 'node:assert'; const require = () => 1; assert.equal(require(), 1); await 0;"),
        &dir.write("plain.js", "/* require('x') */ function f(){return 'require()'} await f()")] {
        let output = run(path);
        assert!(output.status.success(), "{}", stderr(&output));
    }
    let forced = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .args(["--format", "esm"])
        .arg(entry)
        .output()
        .unwrap();
    assert!(!forced.status.success());
}
