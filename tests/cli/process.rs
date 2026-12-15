use super::common::*;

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
process.on("SIGUSR2", () => {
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
