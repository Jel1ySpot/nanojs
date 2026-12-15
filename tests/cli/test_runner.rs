use super::common::*;
#[cfg(all(feature = "node", feature = "async-io"))]
use std::process::Command;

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
r.on("test:pass", (e) => process.stdout.write("ok " + require("path").basename(e.file)));
r.on("test:fail", (e) => process.stdout.write("failed " + require("path").basename(e.file)));
r.resume();
"#,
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
