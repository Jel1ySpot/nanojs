#![allow(dead_code)]

use std::fs;
use std::io::{Read, Write};
#[cfg(all(feature = "node", feature = "async-io"))]
use std::net::UdpSocket;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
#[cfg(all(feature = "node", feature = "async-io"))]
use std::process::Stdio;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

static NEXT_DIR: AtomicUsize = AtomicUsize::new(1);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nanojs-test-{}-{}-{}",
            std::process::id(),
            name,
            NEXT_DIR.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn write(&self, relative: &str, contents: &str) -> PathBuf {
        let path = self.0.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, contents).expect("write fixture");
        path
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(entry: &Path) -> Output {
    run_with(entry, &[])
}

fn run_with(entry: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(entry)
        .args(args)
        .output()
        .expect("run nanojs")
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn js_path(path: &Path) -> String {
    format!(
        "\"{}\"",
        path.to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
    )
}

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
    use std::io::{BufRead, BufReader};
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

#[cfg(all(feature = "node", unix))]
#[test]
fn fs_read_sync_reads_and_reports_eagain_for_raw_descriptors() {
    use std::io::Write as _;
    use std::process::Stdio;

    let dir = TempDir::new("fs-read-sync-fd");
    let entry = dir.write(
        "entry.mjs",
        r#"
import fs from "node:fs";
const buffer = Buffer.alloc(16);
const count = fs.readSync(0, buffer, 0, buffer.length, null);
process.stdout.write("read:" + buffer.subarray(0, count).toString("utf8") + "\n");
"#,
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn nanojs");
    child
        .stdin
        .take()
        .expect("child stdin")
        .write_all(b"hello")
        .expect("write stdin");
    let output = child.wait_with_output().expect("wait for nanojs");
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "read:hello");

    let fifo = dir.path().join("read-sync-fifo");
    {
        use std::ffi::CString;
        let path = CString::new(fifo.to_string_lossy().as_bytes()).expect("fifo path");
        let result = unsafe { libc::mkfifo(path.as_ptr(), 0o600) };
        assert_eq!(result, 0, "mkfifo: {}", std::io::Error::last_os_error());
    }
    let fifo_file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&fifo)
            .expect("open nonblocking fifo")
    };
    let eagain = dir.write(
        "eagain.mjs",
        r#"
import fs from "node:fs";
const buffer = Buffer.alloc(8);
try {
    fs.readSync(0, buffer, 0, buffer.length, null);
    throw new Error("read unexpectedly succeeded");
} catch (error) {
    if (error.code !== "EAGAIN") throw error;
    if (error.errno !== -11) throw new Error("errno: " + error.errno);
    if (Object.hasOwn(error, "path")) throw new Error("raw fd error carried a path");
    process.stdout.write("eagain-ok\n");
}
"#,
    );
    let output = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&eagain)
        .stdin(std::process::Stdio::from(
            fifo_file.try_clone().expect("clone fifo"),
        ))
        .output()
        .expect("run nanojs");
    drop(fifo_file);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "eagain-ok");
}

#[cfg(all(feature = "winter-tc", feature = "node"))]
#[test]
fn fetch_accepts_http10_close_delimited_and_gzip_responses() {
    use std::io::{BufRead, BufReader};

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind raw fetch server");
    let address = listener.local_addr().expect("address");
    let gzip = {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(b"gzip body").expect("gzip write");
        encoder.finish().expect("gzip finish")
    };
    let server = thread::spawn(move || {
        for _ in 0..3 {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
            let mut request_line = String::new();
            reader.read_line(&mut request_line).expect("request line");
            while !reader.fill_buf().expect("headers").starts_with(b"\r\n") {
                let mut line = String::new();
                reader.read_line(&mut line).expect("header line");
            }
            let path = request_line.split_whitespace().nth(1).unwrap_or("/");
            match path {
                "/http10" => {
                    let _ = stream.write_all(b"HTTP/1.0 200 OK\r\nContent-Length: 5\r\n\r\nhello");
                }
                "/close" => {
                    let _ =
                        stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nclose body");
                }
                _ => {
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
                        gzip.len()
                    );
                    let _ = stream.write_all(&gzip);
                }
            }
        }
    });
    let dir = TempDir::new("fetch-transport");
    let base = format!("http://{}", address);
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"
const base = {};
if (await (await fetch(base + "/http10")).text() !== "hello") throw new Error("HTTP/1.0");
if (await (await fetch(base + "/close")).text() !== "close body") throw new Error("close body");
if (await (await fetch(base + "/gzip")).text() !== "gzip body") throw new Error("gzip");
console.log("transport-ok");
"#,
            js_path(Path::new(&base))
        ),
    );
    let output = run(&entry);
    server.join().expect("server thread");
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "transport-ok");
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

#[cfg(feature = "std-api")]
#[test]
fn cjs_shebang_in_entry_and_required_module() {
    let dir = TempDir::new("cjs-shebang");
    dir.write("dep.cjs", "#!/usr/bin/node\r\nmodule.exports = 42;");
    dir.write("empty.cjs", "#!/usr/bin/env node");
    let entry = dir.write(
        "entry.cjs",
        "#!/usr/bin/env node\n'use strict';\nrequire('./empty.cjs');\nif (require('./dep.cjs') !== 42) throw Error('bad export');",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(feature = "std-api")]
#[test]
fn cjs_bare_names_do_not_resolve_to_entry_or_siblings() {
    let dir = TempDir::new("cjs-bare");
    dir.write("dep.js", "module.exports = 42;");
    let entry = dir.write(
        "esprima.cjs",
        r#"
for (const name of ["esprima", "dep"]) {
    for (const lookup of [require, require.resolve]) {
        try {
            lookup(name);
            throw new Error("unexpected local match: " + name);
        } catch (error) {
            if (error.code !== "MODULE_NOT_FOUND") throw error;
        }
    }
}
if (require("./dep") !== 42) throw new Error("relative lookup failed");
if (require(__filename) !== module.exports) throw new Error("entry cache missed");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(feature = "std-api")]
#[test]
fn cjs_wrapper_relative_require_and_filename() {
    let dir = TempDir::new("cjs");
    dir.write("dep.cjs", "exports.value = 41;\n");
    let entry = dir.write(
        "entry.cjs",
        r#"
const dep = require("./dep.cjs");
if (dep.value !== 41) throw new Error("require failed");
if (!__filename.endsWith("entry.cjs")) throw new Error("filename: " + __filename);
if (!__dirname.endsWith("cjs") && !__dirname.includes("cjs-")) throw new Error("dirname: " + __dirname);
const again = require("./dep.cjs");
if (again !== dep) throw new Error("cjs cache missed");
module.exports = { ok: true };
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));

    let unknown = dir.write("unknown.cjs", "require('definitely-missing');\n");
    let output = run(&unknown);
    assert!(!output.status.success());
    assert!(
        stderr(&output).contains("Cannot find module"),
        "stderr: {}",
        stderr(&output)
    );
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
        message.matches("intentional timer probe").count(),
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
            message.matches("intentional fs probe").count(),
            1,
            "stderr: {message}"
        );
        assert!(
            !message.contains("top-level await is still pending"),
            "stderr: {message}"
        );
    }
}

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

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fs_buffer_path_and_async_operations() {
    let dir = TempDir::new("node-fs");
    let target = dir.path().join("work");
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"
import fs from "node:fs";
import {{ readFile, writeFile, mkdir, readdir, rm, stat }} from "node:fs/promises";
import {{ Buffer }} from "node:buffer";
import path from "node:path";
import os from "node:os";

const root = {};
await rm(root, {{ recursive: true, force: true }});
await mkdir(root + "/nested", {{ recursive: true }});
fs.writeFileSync(path.join(root, "a.txt"), "héllo-node", "utf8");
const syncText = fs.readFileSync(path.join(root, "a.txt"), "utf8");
if (syncText !== "héllo-node") throw new Error("sync read: " + syncText);
await writeFile(path.join(root, "b.bin"), Buffer.from([1, 2, 3]));
const bytes = await readFile(path.join(root, "b.bin"));
if (!Buffer.isBuffer(bytes) || bytes.length !== 3) throw new Error("buffer read");
const entries = fs.readdirSync(root, {{ withFileTypes: true }});
if (!entries.some((entry) => entry.isFile() && entry.name === "a.txt")) throw new Error("dirent");
const stats = await stat(path.join(root, "a.txt"));
if (!stats.isFile() || stats.size <= 0) throw new Error("stat");
const names = (await readdir(root)).sort().join(",");
if (names !== "a.txt,b.bin,nested") throw new Error("readdir: " + names);
if (path.join("a", "..", "b") !== "b") throw new Error("path join");
if (path.extname("x.cjs") !== ".cjs") throw new Error("path ext");
if (os.platform() !== process.platform) throw new Error("os platform");
if (os.EOL !== "\n") throw new Error("os eol");
process.env.NANOJS_TEST = "yes";
if (process.env.NANOJS_TEST !== "yes") throw new Error("env set");
delete process.env.NANOJS_TEST;
if (process.env.NANOJS_TEST !== undefined) throw new Error("env delete");

const buffer = Buffer.from("hello");
const view = buffer.subarray(1, 4);
if (view.toString("utf8") !== "ell") throw new Error("buffer view");
const copied = Buffer.from(new Uint8Array([9, 8, 7]));
if (copied.length !== 3) throw new Error("buffer from view");
const shared = Buffer.from(new ArrayBuffer(4), 1, 2);
if (shared.length !== 2) throw new Error("buffer offset length");
if (Buffer.from("héllo", "utf8").toString("hex") !== "68c3a96c6c6f") throw new Error("utf8 hex");
if (Buffer.from("hello").toString("base64") !== "aGVsbG8=") throw new Error("buffer base64");
if (Buffer.alloc(4, "ab").toString() !== "abab") throw new Error("buffer fill");
await rm(root, {{ recursive: true, force: true }});
process.stdout.write("node-ok\n");
"#,
            js_path(&target)
        ),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "node-ok");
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
if (path.sep !== "/") throw new Error("path facade");
process.stdout.write("timers-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "timers-ok");
}

#[cfg(feature = "node")]
#[test]
fn node_module_create_require_shared_cache_and_introspection() {
    let dir = TempDir::new("node-module");
    let special = dir.path().join("module #% ü");
    fs::create_dir_all(&special).expect("create special directory");
    let dep = dir.write(
        "module #% ü/dep.cjs",
        "module.exports = { value: 41, nested: require('./nested.cjs') };\n",
    );
    dir.write(
        "module #% ü/nested.cjs",
        "module.exports = { loaded: true };\n",
    );
    dir.write("module #% ü/data.json", "{\"answer\":42}\n");
    let dir_with_slash = format!("{}/", special.display());
    let source = r#"
import moduleDefault, { createRequire, builtinModules, isBuiltin } from "node:module";
import * as moduleNamespace from "node:module";

if (moduleNamespace.default !== moduleDefault) throw new Error("default export identity");
if (moduleNamespace.createRequire !== createRequire) throw new Error("named export identity");

const require = createRequire(import.meta.url);
const cjsModule = require("node:module");
if (cjsModule !== moduleDefault) throw new Error("CJS require identity");
if (require("module") !== moduleDefault) throw new Error("bare module identity");
if (createRequire !== moduleDefault.createRequire) throw new Error("module.createRequire identity");

const dep = require("./dep.cjs");
if (dep.value !== 41 || dep.nested.loaded !== true) throw new Error("relative CJS require");
if (require("./dep.cjs") !== dep) throw new Error("require cache identity");
const data = require("./data.json");
if (data.answer !== 42 || require("./data.json") !== data) throw new Error("JSON require");
const resolved = require.resolve("./dep.cjs");
if (!resolved.endsWith("/dep.cjs") || !require.cache[resolved]) throw new Error("require.resolve/cache");
if (require.resolve("node:path") !== "node:path") throw new Error("builtin resolve");
if (require("path/posix") !== require("node:path")) throw new Error("builtin alias");

const absoluteRequire = createRequire(__DEP__);
if (absoluteRequire("./dep.cjs") !== dep) throw new Error("absolute path base");
const directoryRequire = createRequire(__DIR_SLASH__);
if (directoryRequire("./dep.cjs") !== dep) throw new Error("trailing slash base");

function errorCode(callback) {
    try {
        callback();
    } catch (error) {
        if (error instanceof TypeError && typeof error.code === "string") return error.code;
    }
    return null;
}

const codes = [
    errorCode(() => createRequire("relative.cjs")),
    errorCode(() => createRequire("http://example.com/x")),
    errorCode(() => createRequire("file://example.com/tmp/x")),
    errorCode(() => createRequire("file:///tmp/a%2Fb.js")),
    errorCode(() => createRequire(42)),
    errorCode(() => createRequire(null)),
];
if (codes[0] !== "ERR_INVALID_ARG_VALUE") throw new Error("relative path code: " + codes[0]);
if (codes[1] !== "ERR_INVALID_ARG_TYPE") throw new Error("non-file URL code: " + codes[1]);
if (codes[2] !== "ERR_INVALID_FILE_URL_HOST") throw new Error("host code: " + codes[2]);
if (codes[3] !== "ERR_INVALID_FILE_URL_PATH") throw new Error("separator code: " + codes[3]);
if (codes[4] !== "ERR_INVALID_ARG_TYPE" || codes[5] !== "ERR_INVALID_ARG_TYPE") {
    throw new Error("type code: " + codes[4] + "," + codes[5]);
}

const fsPromises = builtinModules.includes("fs/promises");
if (isBuiltin("fs/promises") !== fsPromises) throw new Error("fs/promises introspection");
const timersEnabled = builtinModules.includes("timers");
if (isBuiltin("timers") !== timersEnabled) throw new Error("timers introspection");
if (!builtinModules.includes("module") || !builtinModules.includes("path/posix")) {
    throw new Error("builtinModules contents: " + builtinModules.join(","));
}
if (!isBuiltin("node:module") || !isBuiltin("path/posix") || !isBuiltin("node:path")) {
    throw new Error("isBuiltin aliases");
}
for (const bad of ["node:sea", "definitely-not-builtin", 123, null, undefined]) {
    if (isBuiltin(bad)) throw new Error("isBuiltin false positive: " + String(bad));
}
for (const name of builtinModules) {
    if (typeof name !== "string") throw new Error("bad name: " + name);
    if (name.startsWith("node:") && name !== "node:test" && name !== "node:sqlite") {
        throw new Error("unexpected prefix-only builtin: " + name);
    }
    const value = require(name);
    if (!value) throw new Error("unloadable builtin: " + name);
    const ns = await import(name);
    const id = name.startsWith("node:") ? name : "node:" + name;
    if (ns.default !== value || ns !== await import(id) || require(id) !== value) {
        throw new Error("inconsistent builtin identity: " + name);
    }
    if (!isBuiltin(name)) throw new Error("unregistered builtin: " + name);
}
for (const bare of ["test", "sqlite"]) {
    if (builtinModules.includes(bare) || isBuiltin(bare)) {
        throw new Error("prefix-only builtin exposed as bare name: " + bare);
    }
}
if (!builtinModules.includes("node:test") || !builtinModules.includes("node:sqlite")) {
    throw new Error("builtinModules missing prefix-only names");
}

process.stdout.write("module-ok\n");
"#
    .replace("__DEP__", &js_path(&dep))
    .replace("__DIR_SLASH__", &js_path(Path::new(&dir_with_slash)));
    let entry = dir.write("module #% ü/entry.mjs", &source);
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "module-ok");

    let cjs = dir.write(
        "module #% ü/entry.cjs",
        r#"
const moduleA = require("module");
const moduleB = require("node:module");
if (moduleA !== moduleB) throw new Error("CJS module identity");
const requireFromFile = moduleA.createRequire(__filename);
if (requireFromFile("./dep.cjs").value !== 41) throw new Error("CJS createRequire");
if (!moduleA.builtinModules.includes("module")) throw new Error("CJS builtinModules");
process.stdout.write("cjs-module-ok\n");
"#,
    );
    let output = run(&cjs);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "cjs-module-ok");
}

#[cfg(all(feature = "node", feature = "winter-tc"))]
#[test]
fn node_module_create_require_file_urls() {
    let dir = TempDir::new("node-module-url");
    dir.write("dep.cjs", "module.exports = { value: 41 };\n");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { createRequire } from "node:module";

const url = new URL("./dep.cjs", import.meta.url);
const fromUrl = createRequire(url);
const fromHref = createRequire(url.href);
const dep = fromUrl("./dep.cjs");
if (dep.value !== 41 || dep !== fromHref("./dep.cjs")) throw new Error("file URL require");
const directoryUrl = new URL("./", import.meta.url);
const fromDirectoryUrl = createRequire(directoryUrl);
if (fromDirectoryUrl("./dep.cjs") !== dep) throw new Error("directory file URL require");

function errorCode(callback) {
    try {
        callback();
    } catch (error) {
        if (error instanceof TypeError && typeof error.code === "string") return error.code;
    }
    return null;
}

const codes = [
    errorCode(() => createRequire("https://example.com/x")),
    errorCode(() => createRequire(new URL("https://example.com/x"))),
    errorCode(() => createRequire("file://example.com/tmp/x")),
    errorCode(() => createRequire("file:///tmp/a%2Fb.js")),
    errorCode(() => createRequire("file:///tmp/a%5Cb.js")),
    errorCode(() => createRequire("file:///tmp/a%00b.js")),
    errorCode(() => createRequire("./x")),
    errorCode(() => createRequire(42)),
];
if (codes[0] !== "ERR_INVALID_ARG_TYPE" || codes[1] !== "ERR_INVALID_ARG_TYPE") {
    throw new Error("non-file URL: " + codes[0] + "," + codes[1]);
}
if (codes[2] !== "ERR_INVALID_FILE_URL_HOST") throw new Error("host: " + codes[2]);
if (codes[3] !== "ERR_INVALID_FILE_URL_PATH" || codes[4] !== "ERR_INVALID_FILE_URL_PATH") {
    throw new Error("separators: " + codes[3] + "," + codes[4]);
}
if (codes[5] !== "ERR_INVALID_ARG_VALUE") throw new Error("NUL: " + codes[5]);
if (codes[6] !== "ERR_INVALID_ARG_VALUE") throw new Error("relative: " + codes[6]);
if (codes[7] !== "ERR_INVALID_ARG_TYPE") throw new Error("type: " + codes[7]);

process.stdout.write("module-url-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "module-url-ok");
}

#[cfg(all(feature = "node", feature = "winter-tc"))]
#[test]
fn import_meta_url_tracks_entry_nested_and_dynamic_modules() {
    let dir = TempDir::new("import-meta");
    let special = dir.path().join("meta #% ü");
    fs::create_dir_all(&special).expect("create special directory");
    let child = dir.write(
        "meta #% ü/nested/child.mjs",
        r#"
const decoded = decodeURIComponent(new URL(import.meta.url).pathname);
if (typeof import.meta.url !== "string" || !import.meta.url.startsWith("file://")) {
    throw new Error("child import.meta.url type");
}
if (decoded !== process.argv[2]) {
    throw new Error("child import.meta.url: " + decoded + " != " + process.argv[2]);
}
export const value = 7;
"#,
    );
    let dynamic = dir.write(
        "meta #% ü/dyn.mjs",
        r#"
const decoded = decodeURIComponent(new URL(import.meta.url).pathname);
if (decoded !== process.argv[3]) {
    throw new Error("dynamic import.meta.url: " + decoded + " != " + process.argv[3]);
}
export const value = 8;
"#,
    );
    let entry = dir.write(
        "meta #% ü/entry.mjs",
        r#"
import { value } from "./nested/child.mjs";

const decoded = decodeURIComponent(new URL(import.meta.url).pathname);
if (decoded !== process.argv[4]) {
    throw new Error("entry import.meta.url: " + decoded + " != " + process.argv[4]);
}
const module = await import("./dyn.mjs");
if (value !== 7 || module.value !== 8) throw new Error("module values");
process.stdout.write("meta-ok\n");
"#,
    );
    let child = fs::canonicalize(&child).expect("canonical child");
    let dynamic = fs::canonicalize(&dynamic).expect("canonical dynamic");
    let entry = fs::canonicalize(&entry).expect("canonical entry");
    let output = run_with(
        &entry,
        &[
            child.to_string_lossy().as_ref(),
            dynamic.to_string_lossy().as_ref(),
            entry.to_string_lossy().as_ref(),
        ],
    );
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "meta-ok");
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_module_introspection_omits_disabled_builtins() {
    let dir = TempDir::new("node-module-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, isBuiltin } from "node:module";
import fs, * as esmFs from "node:fs";
for (const name of Object.keys(esmFs)) {
    if (esmFs[name] === undefined) throw new Error("undefined fs export " + name);
}
for (const key of ["cp", "readv", "writev", "watchFile", "ReadStream", "openAsBlob"]) {
    if (key in esmFs || key in fs) throw new Error("disabled fs API " + key);
}
for (const name of ["fs/promises", "timers", "timers/promises"]) {
    if (builtinModules.includes(name)) throw new Error("listed disabled builtin: " + name);
    if (isBuiltin(name)) throw new Error("reported disabled builtin: " + name);
}
if (!builtinModules.includes("module") || !isBuiltin("module")) throw new Error("module missing");
if (!isBuiltin("fs") || !isBuiltin("node:path") || !isBuiltin("path/posix")) {
    throw new Error("enabled builtin missing");
}
process.stdout.write("module-node-only-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "module-node-only-ok");
}

#[cfg(all(feature = "winter-tc", feature = "node"))]
#[test]
fn unsupported_node_builtin_is_an_error() {
    let dir = TempDir::new("unsupported");
    let entry = dir.write(
        "entry.mjs",
        "try { await import('node:cluster'); } catch (error) { console.log('blocked'); }\n",
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "blocked");
}

struct HttpServer {
    address: SocketAddr,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl HttpServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind server");
        listener.set_nonblocking(true).expect("nonblocking");
        let address = listener.local_addr().expect("address");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let thread = thread::spawn(move || {
            while !stop_thread.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = handle_connection(stream);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            address,
            stop,
            thread: Some(thread),
        }
    }

    fn url(&self) -> String {
        format!("http://{}", self.address)
    }
}

impl Drop for HttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.address);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn handle_connection(mut stream: TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    let mut data = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..count]);
        if data.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
        if data.len() > 64 * 1024 {
            break;
        }
    }
    let head_end = data
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|index| index + 4)
        .unwrap_or(data.len());
    let head = String::from_utf8_lossy(&data[..head_end]).into_owned();
    let path = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/");
    let content_length = head
        .lines()
        .find_map(|line| {
            line.split_once(':').and_then(|(name, value)| {
                if name.eq_ignore_ascii_case("content-length") {
                    value.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
        })
        .unwrap_or(0);
    let mut body = data[head_end..].to_vec();
    while body.len() < content_length {
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        body.extend_from_slice(&buffer[..count]);
    }

    if path.starts_with("/hello") {
        let body = b"hello from loopback";
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )?;
        stream.write_all(body)?;
    } else if path == "/chunked" {
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"
        )?;
    } else if path == "/redirect" {
        write!(
            stream,
            "HTTP/1.1 302 Found\r\nLocation: /hello?redirected=1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )?;
    } else if path == "/echo" {
        let reply = format!("echo:{}", String::from_utf8_lossy(&body));
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            reply.len(),
            reply
        )?;
    } else if path == "/slow" {
        thread::sleep(Duration::from_millis(250));
        let body = b"late";
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(body);
    } else if path == "/bad" {
        return Ok(());
    } else {
        let body = b"not found";
        write!(
            stream,
            "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )?;
        stream.write_all(body)?;
    }
    Ok(())
}

#[cfg(feature = "winter-tc")]
#[test]
fn fetch_http_loopback_redirect_chunked_body_and_abort() {
    let server = HttpServer::start();
    let dir = TempDir::new("fetch");
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"
const base = {};
const response = await fetch(base + "/hello?x=1");
if (response.status !== 200 || !response.ok) throw new Error("status");
if (response.headers.get("content-type") !== "text/plain; charset=utf-8") throw new Error("headers");
if (await response.text() !== "hello from loopback") throw new Error("text");
let consumed = false;
try {{ await response.text(); }} catch (_) {{ consumed = true; }}
if (!consumed) throw new Error("body not one-shot");
const chunked = await fetch(base + "/chunked");
if (await chunked.text() !== "hello world") throw new Error("chunked");
const redirect = await fetch(base + "/redirect");
if (!redirect.redirected || await redirect.text() !== "hello from loopback") throw new Error("redirect");
const echo = await fetch(base + "/echo", {{ method: "POST", headers: {{ "content-type": "text/plain" }}, body: "héllo" }});
if (await echo.text() !== "echo:héllo") throw new Error("string body");
const bytes = await fetch(base + "/echo", {{ method: "POST", body: new Uint8Array([65, 66, 67]) }});
if (await bytes.text() !== "echo:ABC") throw new Error("byte body");
let network = false;
try {{ await fetch(base + "/bad"); }} catch (error) {{ network = error.name === "TypeError"; }}
if (!network) throw new Error("network error");
const controller = new AbortController();
setTimeout(() => controller.abort(), 50);
let aborted = false;
try {{ await fetch(base + "/slow", {{ signal: controller.signal }}); }} catch (error) {{ aborted = error.name === "AbortError"; }}
if (!aborted) throw new Error("abort");
console.log("fetch-ok");
"#,
            js_path(Path::new(&server.url()))
        ),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "fetch-ok");
}

struct StreamingHttpServer {
    address: SocketAddr,
    stop: Arc<AtomicBool>,
    body_closed: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl StreamingHttpServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind streaming server");
        listener.set_nonblocking(true).expect("nonblocking");
        let address = listener.local_addr().expect("address");
        let stop = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let body_closed = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let release_thread = release.clone();
        let closed_thread = body_closed.clone();
        let thread = thread::spawn(move || {
            while !stop_thread.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let release = release_thread.clone();
                        let closed = closed_thread.clone();
                        thread::spawn(move || {
                            let _ = handle_streaming_connection(stream, &release, &closed);
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            address,
            stop,
            body_closed,
            thread: Some(thread),
        }
    }

    fn url(&self) -> String {
        format!("http://{}", self.address)
    }
}

impl Drop for StreamingHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.address);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn handle_streaming_connection(
    mut stream: TcpStream,
    release: &AtomicBool,
    body_closed: &AtomicBool,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    let mut data = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let count = stream.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..count]);
        if data.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
        if data.len() > 64 * 1024 {
            break;
        }
    }
    let head = String::from_utf8_lossy(&data).into_owned();
    let path = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/");
    match path {
        "/stream" => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            )?;
            stream.write_all(b"5\r\nfirst\r\n")?;
            stream.flush()?;
            let deadline = std::time::Instant::now() + Duration::from_millis(1000);
            while !release.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            stream.write_all(b"6\r\nsecond\r\n0\r\n\r\n")?;
        }
        "/slowbody" => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            )?;
            stream.write_all(b"5\r\nfirst\r\n")?;
            stream.flush()?;
            thread::sleep(Duration::from_millis(1200));
            stream.write_all(b"5\r\nlater\r\n0\r\n\r\n")?;
        }

        "/neverbody" => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n"
            )?;
            stream.flush()?;
            let mut probe = [0u8; 1];
            while let Ok(count) = stream.read(&mut probe) {
                if count == 0 {
                    body_closed.store(true, Ordering::SeqCst);
                    break;
                }
            }
        }
        "/slowheaders" => {
            thread::sleep(Duration::from_millis(250));
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello"
            )?;
        }
        "/hello" => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello"
            )?;
        }
        "/json" => {
            let body = br#"{"ok":true}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )?;
            stream.write_all(body)?;
        }
        "/head" => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n"
            )?;
        }
        "/status204" => {
            write!(
                stream,
                "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
            )?;
        }
        "/status205" => {
            write!(
                stream,
                "HTTP/1.1 205 Reset Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )?;
        }
        "/status304" => {
            write!(
                stream,
                "HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n"
            )?;
        }
        "/release" => {
            release.store(true, Ordering::SeqCst);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )?;
        }
        "/too-large" => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 67108865\r\nConnection: close\r\n\r\n"
            )?;
        }
        _ => {
            write!(
                stream,
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )?;
        }
    }
    Ok(())
}

#[cfg(feature = "winter-tc")]
#[test]
fn fetch_streaming_body_abort_and_clone() {
    let server = StreamingHttpServer::start();
    let dir = TempDir::new("fetch-stream");
    let script = r#"
const base = __BASE__;
const decode = (value) => new TextDecoder("utf-8").decode(value);

const started = Date.now();
const streamed = await fetch(base + "/stream");
const headersAt = Date.now() - started;
if (!(streamed.body instanceof ReadableStream)) throw new Error("body is not a ReadableStream");
if (streamed.bodyUsed) throw new Error("fresh body is disturbed");
const reader = streamed.body.getReader();
const first = await reader.read();
const firstAt = Date.now() - started;
if (first.done || decode(first.value) !== "first") throw new Error("first chunk");
if (!streamed.bodyUsed) throw new Error("body is not disturbed after a read");
await (await fetch(base + "/release")).text();
const second = await reader.read();
if (second.done || decode(second.value) !== "second") throw new Error("second chunk");
const finished = await reader.read();
if (!finished.done) throw new Error("body did not end");
if (headersAt > 700 || firstAt > 700) {
    throw new Error("response head or first chunk was buffered: " + headersAt + "/" + firstAt);
}
let consumed = false;
try { await streamed.text(); } catch (error) { consumed = error instanceof TypeError; }
if (!consumed) throw new Error("consumed stream was readable");

const binarySignal = new AbortController().signal;
const binary = new Uint8Array(await (await fetch(base + "/hello", { signal: binarySignal })).arrayBuffer());
if (decode(binary) !== "hello") throw new Error("arrayBuffer");
if (binarySignal.__listeners.has("abort")) throw new Error("body EOF left an abort listener");
const payload = await (await fetch(base + "/json")).json();
if (payload.ok !== true) throw new Error("json");

const original = await fetch(base + "/hello");
const locked = original.body.getReader();
let lockedClone = false;
try { original.clone(); } catch (error) { lockedClone = error instanceof TypeError; }
if (!lockedClone) throw new Error("clone of a locked body succeeded");
let lockedText = false;
try { await original.text(); } catch (error) { lockedText = error instanceof TypeError; }
if (!lockedText) throw new Error("text of a locked body succeeded");
locked.releaseLock();
const clone = original.clone();
const [originalText, cloneText] = await Promise.all([original.text(), clone.text()]);
if (originalText !== "hello" || cloneText !== "hello") throw new Error("clone body");
if (!original.bodyUsed || !clone.bodyUsed) throw new Error("clone disturbance");
let reused = false;
try { await clone.text(); } catch (error) { reused = error instanceof TypeError; }
if (!reused) throw new Error("clone body was not one-shot");

const multi = await fetch(base + "/stream");
const multiClone = multi.clone();
const [multiText, multiCloneText] = await Promise.all([multi.text(), multiClone.text()]);
if (multiText !== "firstsecond" || multiCloneText !== "firstsecond") {
    throw new Error("multi-chunk clone body");
}
const split = await fetch(base + "/hello");
const splitClone = split.clone();
await split.body.cancel("drop-one");
if (await splitClone.text() !== "hello") throw new Error("clone after branch cancel");

const iterated = await fetch(base + "/stream");
let iteratedText = "";
for await (const chunk of iterated.body) iteratedText += decode(chunk);
if (iteratedText !== "firstsecond") throw new Error("async iteration");
const teed = await fetch(base + "/hello");
const [teeA, teeB] = teed.body.tee();
if (teed.bodyUsed) throw new Error("tee disturbed the source before a read");
const readBranch = async (stream) => {
    let text = "";
    for await (const chunk of stream) text += decode(chunk);
    return text;
};
const [teeAText, teeBText] = await Promise.all([readBranch(teeA), readBranch(teeB)]);
if (teeAText !== "hello" || teeBText !== "hello") throw new Error("body tee");
if (!teed.bodyUsed) throw new Error("tee read did not disturb the body");

const canceledSignal = new AbortController().signal;
const canceled = await fetch(base + "/hello", { signal: canceledSignal });
await canceled.body.cancel("discard");
if (!canceled.bodyUsed) throw new Error("direct body cancel did not disturb");
if (canceledSignal.__listeners.has("abort")) throw new Error("cancel left an abort listener");
let canceledReadable = false;
try { await canceled.text(); } catch (error) { canceledReadable = error instanceof TypeError; }
if (!canceledReadable) throw new Error("directly cancelled body was readable");

const constructedNull = new Response(null);
if (constructedNull.body !== null || constructedNull.bodyUsed) throw new Error("constructed null body");
if (await constructedNull.text() !== "" || constructedNull.bodyUsed) throw new Error("constructed null text");
if (constructedNull.clone().body !== null) throw new Error("constructed null clone");
const constructedEmpty = new Response("");
if (!(constructedEmpty.body instanceof ReadableStream)) throw new Error("constructed empty body");

const constructed = new Response("abc");
if (!(constructed.body instanceof ReadableStream)) throw new Error("constructed body");
let constructedText = "";
for await (const chunk of constructed.body) constructedText += decode(chunk);
if (constructedText !== "abc" || !constructed.bodyUsed) throw new Error("constructed stream");

const head = await fetch(base + "/head", { method: "HEAD" });
if (head.body !== null || await head.text() !== "") throw new Error("HEAD body");
if (head.bodyUsed) throw new Error("null body was disturbed");
if (head.clone().body !== null) throw new Error("HEAD clone body");
for (const path of ["/status204", "/status205", "/status304"]) {
    const response = await fetch(base + path);
    if (response.body !== null || await response.text() !== "") {
        throw new Error("null body for " + path);
    }
    if (response.clone().body !== null) throw new Error("null clone body for " + path);
}

const pre = new AbortController();
setTimeout(() => pre.abort("pre-stop"), 10);
let preReason = null;
try {
    await fetch(base + "/slowheaders", { signal: pre.signal });
} catch (error) {
    preReason = error;
}
if (preReason !== "pre-stop") throw new Error("pre-header abort reason: " + preReason);
if (pre.signal.__listeners.has("abort")) throw new Error("request abort listener leaked");

const pendingAbort = new AbortController();
const pendingResponse = await fetch(base + "/neverbody", { signal: pendingAbort.signal });
const pendingReader = pendingResponse.body.getReader();
const pendingRead = pendingReader.read();
setTimeout(() => pendingAbort.abort("pending-stop"), 35);
let pendingReason = null;
try {
    await pendingRead;
} catch (error) {
    pendingReason = error;
}
if (pendingReason !== "pending-stop") {
    throw new Error("pending body abort reason: " + pendingReason);
}
if (pendingAbort.signal.__listeners.has("abort")) {
    throw new Error("pending abort listener leaked");
}

const controller = new AbortController();
const slow = await fetch(base + "/slowbody", { signal: controller.signal });
const slowReader = slow.body.getReader();
const slowFirst = await slowReader.read();
if (decode(slowFirst.value) !== "first") throw new Error("slow first chunk");
const abortAt = Date.now();
controller.abort("stop-now");
let abortReason = null;
try {
    await slowReader.read();
} catch (error) {
    abortReason = error;
}
if (abortReason !== "stop-now") throw new Error("post-header abort reason: " + abortReason);
if (Date.now() - abortAt > 600) throw new Error("abort did not release the pending read");
if (controller.signal.__listeners.has("abort")) throw new Error("body abort listener leaked");

const cloneAbort = new AbortController();
const multiSource = await fetch(base + "/slowbody", { signal: cloneAbort.signal });
const multiSourceClone = multiSource.clone();
const sourceReader = multiSource.body.getReader();
const cloneReader = multiSourceClone.body.getReader();
const sourceFirst = await sourceReader.read();
if (decode(sourceFirst.value) !== "first") throw new Error("clone abort first chunk");
cloneAbort.abort("clone-stop");
let sourceReason = null;
let cloneReason = null;
try { await sourceReader.read(); } catch (error) { sourceReason = error; }
try { await cloneReader.read(); } catch (error) { cloneReason = error; }
if (sourceReason !== "clone-stop" || cloneReason !== "clone-stop") {
    throw new Error("cloned body abort reason: " + sourceReason + "/" + cloneReason);
}

const earlyAbort = new AbortController();
const earlyBody = await fetch(base + "/slowbody", { signal: earlyAbort.signal });
earlyAbort.abort("early-stop");
let earlyReason = null;
try { await earlyBody.text(); } catch (error) { earlyReason = error; }
if (earlyReason !== "early-stop") throw new Error("abort before body consumption: " + earlyReason);
if (earlyAbort.signal.__listeners.has("abort")) throw new Error("early abort listener leaked");

const cancelBody = await fetch(base + "/slowbody");
const cancelReader = cancelBody.body.getReader();
const cancelFirst = await cancelReader.read();
if (decode(cancelFirst.value) !== "first") throw new Error("cancel first chunk");
const pendingCancel = cancelReader.read();
const cancelAt = Date.now();
await cancelReader.cancel("cancel-now");
let cancelSettled = false;
try {
    const result = await pendingCancel;
    cancelSettled = result.done === true;
} catch (_) {
    cancelSettled = true;
}
if (!cancelSettled) throw new Error("cancel did not settle the pending read");
if (Date.now() - cancelAt > 600) throw new Error("cancel did not release the pending read");
if (!cancelBody.bodyUsed) throw new Error("cancel did not disturb the body");
let canceledText = false;
try { await cancelBody.text(); } catch (error) { canceledText = error instanceof TypeError; }
if (!canceledText) throw new Error("cancelled body was readable");

let tooLarge = false;
try {
    await fetch(base + "/too-large");
} catch (error) {
    tooLarge = error instanceof TypeError;
}
if (!tooLarge) throw new Error("oversized content-length was accepted");

// Leaving these bodies unread must not keep the event loop alive.
const abandoned = await fetch(base + "/slowbody");
abandoned.clone();
console.log("fetch-stream-ok");
"#;
    let entry = dir.write(
        "entry.mjs",
        &script.replace("__BASE__", &js_path(Path::new(&server.url()))),
    );
    let started = std::time::Instant::now();
    let output = run(&entry);
    let elapsed = started.elapsed();
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "fetch-stream-ok");
    assert!(
        elapsed < Duration::from_millis(1800),
        "pending body abort kept the process alive for {elapsed:?}"
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    while !server.body_closed.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert!(
        server.body_closed.load(Ordering::SeqCst),
        "server did not observe the aborted body socket close"
    );
}

#[cfg(any(feature = "node", feature = "std-api", feature = "winter-tc"))]
fn run_node_fixture(name: &str, source: &str) {
    let dir = TempDir::new(name);
    let entry = dir.write("entry.mjs", source);
    let output = run(&entry);
    assert!(
        output.status.success(),
        "{name} stderr: {}",
        stderr(&output)
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_url() {
    run_node_fixture("node-url", include_str!("fixtures/node-url.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_util() {
    run_node_fixture("node-util", include_str!("fixtures/node-util.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_events() {
    run_node_fixture("node-events", include_str!("fixtures/node-events.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_sqlite() {
    run_node_fixture("node-sqlite", include_str!("fixtures/node-sqlite.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_test() {
    run_node_fixture("node-test", include_str!("fixtures/node-test.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_test_compat() {
    run_node_fixture(
        "node-test-compat",
        include_str!("fixtures/node-test-compat.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_test_failure_is_nonzero() {
    let dir = TempDir::new("node-test-fail");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-test-fail.mjs"));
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

#[cfg(feature = "node")]
#[test]
fn node_fixture_assert() {
    run_node_fixture("node-assert", include_str!("fixtures/node-assert.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_querystring() {
    run_node_fixture(
        "node-querystring",
        include_str!("fixtures/node-querystring.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_perf_hooks() {
    run_node_fixture(
        "node-perf-hooks",
        include_str!("fixtures/node-perf-hooks.mjs"),
    );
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

#[cfg(feature = "node")]
#[test]
fn node_fixture_console() {
    run_node_fixture("node-console", include_str!("fixtures/node-console.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_constants() {
    run_node_fixture(
        "node-constants",
        include_str!("fixtures/node-constants.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_diagnostics_channel() {
    run_node_fixture(
        "node-diagnostics-channel",
        include_str!("fixtures/node-diagnostics-channel.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto() {
    run_node_fixture("node-crypto", include_str!("fixtures/node-crypto.mjs"));
}

#[cfg(feature = "std-api")]
#[test]
fn std_heap_native_primitive() {
    run_node_fixture("std-heap", include_str!("fixtures/std-heap.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_v8() {
    run_node_fixture("node-v8", include_str!("fixtures/node-v8.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream() {
    run_node_fixture("node-stream", include_str!("fixtures/node-stream.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_gap() {
    run_node_fixture(
        "node-stream-gap",
        include_str!("fixtures/node-stream-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_compat() {
    run_node_fixture(
        "node-stream-compat",
        include_str!("fixtures/node-stream-compat.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", feature = "winter-tc"))]
#[test]
fn node_fixture_readline_util_gap() {
    run_node_fixture(
        "node-readline-util-gap",
        include_str!("fixtures/node-readline-util-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", target_os = "linux"))]
#[test]
fn node_fixture_fs_watch() {
    run_node_fixture("node-fs-watch", include_str!("fixtures/node-fs-watch.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_fs_extra() {
    run_node_fixture("node-fs-extra", include_str!("fixtures/node-fs-extra.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_checkpoint_and_unref_immediate() {
    let dir = TempDir::new("node-checkpoint");
    let entry = dir.write(
        "entry.cjs",
        r#"
if (njs.process.platform() !== process.platform || njs.process.pid() !== process.pid)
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
        include_str!("fixtures/node-timer-refs.mjs"),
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

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_dgram() {
    run_node_fixture("node-dgram", include_str!("fixtures/node-dgram.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_worker_threads() {
    run_node_fixture(
        "node-worker-threads",
        include_str!("fixtures/node-worker-threads.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_ipc() {
    run_node_fixture(
        "node-child-ipc",
        include_str!("fixtures/node-child-ipc.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm_modules() {
    run_node_fixture(
        "node-vm-modules",
        include_str!("fixtures/node-vm-modules.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_zlib_incremental() {
    run_node_fixture(
        "node-zlib-incremental",
        include_str!("fixtures/node-zlib-incremental.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto_sign_web() {
    run_node_fixture(
        "node-crypto-sign-web",
        include_str!("fixtures/node-crypto-sign-web.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net() {
    run_node_fixture("node-net", include_str!("fixtures/node-net.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http() {
    run_node_fixture("node-http", include_str!("fixtures/node-http.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_https() {
    let dir = TempDir::new("node-https");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-https.mjs"));
    let ca = dir.write("ca.pem", include_str!("fixtures/tls/ca.pem"));
    let cert = dir.write("localhost.pem", include_str!("fixtures/tls/localhost.pem"));
    let key = dir.write("localhost.key", include_str!("fixtures/tls/localhost.key"));
    let ca_arg = ca.to_string_lossy().into_owned();
    let cert_arg = cert.to_string_lossy().into_owned();
    let key_arg = key.to_string_lossy().into_owned();
    let output = run_with(&entry, &[&ca_arg, &cert_arg, &key_arg]);
    assert!(
        output.status.success(),
        "node-https stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-https ok");
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_https_is_unavailable_without_async_io() {
    let dir = TempDir::new("node-https-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
if (isBuiltin("https") || isBuiltin("node:https")) throw new Error("https reported as available");
if (builtinModules.includes("https") || builtinModules.includes("node:https")) throw new Error("https listed in builtinModules");
const require = createRequire(import.meta.url);
let cjsError;
try {
    require("node:https");
} catch (error) {
    cjsError = error;
}
if (!cjsError || cjsError.code !== "ERR_NANOJS_UNAVAILABLE") throw new Error("CJS https should fail with a feature error");
let esmError;
try {
    await import("node:https");
} catch (error) {
    esmError = error;
}
if (!esmError) throw new Error("ESM https import should fail without async-io");
process.stdout.write("https-disabled-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success(),
        "node-https-disabled stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "https-disabled-ok");
}

#[cfg(all(feature = "node", not(feature = "async-io")))]
#[test]
fn node_async_only_builtins_are_absent() {
    let dir = TempDir::new("node-async-only-disabled");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
const require = createRequire(import.meta.url);
const disabled = ["http", "https", "http2", "tls", "dns", "dns/promises", "net", "tty", "fs/promises", "child_process", "timers", "dgram", "worker_threads"];
for (const name of disabled) {
    if (isBuiltin(name) || isBuiltin("node:" + name)) throw new Error(name + " reported available");
    if (builtinModules.includes(name) || builtinModules.includes("node:" + name)) throw new Error(name + " listed");
    let error;
    try { require("node:" + name); } catch (caught) { error = caught; }
    if (!error || error.code !== "ERR_NANOJS_UNAVAILABLE") throw new Error(name + " should fail with a feature error: " + (error && error.code));
}
for (const name of ["v8", "vm", "async_hooks", "zlib", "readline", "path/win32", "console", "constants", "diagnostics_channel", "perf_hooks", "querystring", "readline/promises", "string_decoder", "stream/consumers", "stream/web", "util/types"]) {
    if (!isBuiltin(name) || !builtinModules.includes(name)) throw new Error(name + " should be available");
    if (typeof require("node:" + name) !== "object") throw new Error(name + " should load");
}
for (const name of ["node:sqlite", "node:test"]) {
    const bare = name.slice("node:".length);
    if (isBuiltin(bare) || builtinModules.includes(bare)) throw new Error(bare + " must require node: prefix");
    if (!isBuiltin(name) || !builtinModules.includes(name)) throw new Error(name + " should be available");
}
if (typeof require("node:sqlite") !== "object") throw new Error("node:sqlite should load");
if (typeof require("node:test") !== "function") throw new Error("node:test should be callable");
process.stdout.write("node-async-only-disabled-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success(),
        "node-async-only-disabled stderr: {}",
        stderr(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-async-only-disabled-ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process() {
    run_node_fixture(
        "node-child-process",
        include_str!("fixtures/node-child_process.mjs"),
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
fn node_builtin_alias_and_esm_identity() {
    let dir = TempDir::new("node-identity");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { builtinModules, createRequire, isBuiltin } from "node:module";
const require = createRequire(import.meta.url);
const specs = [
    "assert", "assert/strict", "async_hooks", "buffer", "child_process", "console",
    "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises",
    "events", "fs", "fs/promises", "http", "http2", "https", "module", "net",
    "os", "path", "path/posix", "path/win32", "perf_hooks", "process",
    "querystring", "readline", "readline/promises", "stream",
    "stream/consumers", "stream/promises", "stream/web", "string_decoder",
    "timers",
    "timers/promises", "tty", "url", "util", "util/types", "v8", "vm",
    "worker_threads", "zlib",
];
const samples = {
    "node:http2": ["connect", "createServer"],
    "node:zlib": ["gzipSync", "createGzip"],
    "node:dns": ["lookup", "Resolver"],
    "node:dns/promises": ["resolve", "Resolver"],
    "node:readline": ["createInterface", "Interface"],
    "node:readline/promises": ["createInterface", "Readline"],
    "node:tty": ["isatty", "ReadStream"],
    "node:vm": ["createContext", "Script", "compileFunction", "constants"],
    "node:async_hooks": [
        "AsyncLocalStorage",
        "createHook",
        "executionAsyncResource",
        "asyncWrapProviders",
    ],
    "node:console": ["log", "Console"],
    "node:constants": ["O_RDONLY", "SIGTERM"],
    "node:diagnostics_channel": ["channel", "subscribe"],
    "node:perf_hooks": ["performance", "PerformanceObserver"],
    "node:querystring": ["parse", "stringify"],
    "node:dgram": ["createSocket", "Socket", "_createSocketHandle"],
    "node:worker_threads": ["Worker", "isMainThread", "BroadcastChannel", "postMessageToThread"],
    "node:string_decoder": ["StringDecoder"],
    "node:stream/consumers": ["text", "buffer"],
    "node:stream/web": ["ReadableStream", "WritableStream"],
    "node:sqlite": ["DatabaseSync", "StatementSync", "Session", "backup"],
    "node:test": ["test", "describe"],
    "node:util/types": ["isDate", "isPromise"],
    "node:v8": ["getHeapStatistics", "getHeapSnapshot", "serialize", "promiseHooks", "Serializer"],
    "node:module": ["Module", "syncBuiltinESMExports"],
    "node:buffer": ["SlowBuffer"],
    "node:path": ["join", "win32", "posix"],
};
for (const bare of specs) {
    const enabled = isBuiltin(bare);
    if (!enabled) continue;
    const spec = "node:" + bare;
    if (require(bare) !== require(spec)) throw new Error("CJS alias identity: " + bare);
    const namespace = await import(spec);
    if (spec === "node:test") {
        if (namespace.default !== require(spec).test) throw new Error("ESM default identity: " + spec);
    } else if (namespace.default !== require(spec)) {
        throw new Error("ESM default identity: " + spec);
    }
    for (const name of samples[spec] || []) {
        if (namespace[name] !== require(spec)[name]) throw new Error("named export identity: " + spec + "." + name);
    }
    if (!builtinModules.includes(bare)) throw new Error("builtinModules missing: " + bare);
}
for (const [bare, prefixed] of [["test", "node:test"], ["sqlite", "node:sqlite"]]) {
    if (isBuiltin(bare) || builtinModules.includes(bare)) throw new Error("bare alias should be absent: " + bare);
    if (typeof process.getBuiltinModule(bare) !== "undefined") throw new Error("getBuiltinModule accepted " + bare);
    if (!isBuiltin(prefixed) || !builtinModules.includes(prefixed)) throw new Error("missing prefix-only builtin: " + prefixed);
    if (typeof require(prefixed) !== (bare === "test" ? "function" : "object")) throw new Error("CJS prefix-only load: " + prefixed);
    let requireError;
    try { require(bare); } catch (error) { requireError = error; }
    if (!requireError) throw new Error("bare require unexpectedly loaded: " + bare);
    let importError;
    try { await import(bare); } catch (error) { importError = error; }
    if (!importError) throw new Error("bare import unexpectedly loaded: " + bare);
    await import(prefixed);
}
if (require("node:fs") !== require("fs") || !isBuiltin("fs")) throw new Error("ordinary fs alias changed");
const path = require("node:path");
if (require("node:path/posix") !== path) throw new Error("path/posix canonical identity");
if (path.posix !== path) throw new Error("path.posix identity");
if (path.win32 !== require("node:path/win32")) throw new Error("path.win32 identity");
if (path.win32.posix !== path || path.posix.win32 !== path.win32) throw new Error("path cross links");
if ((await import("node:path/posix")).default !== path) throw new Error("node:path/posix facade");
if (typeof path.win32.join !== "function" || path.win32.sep !== "\\") throw new Error("win32 behavior");
process.stdout.write("builtin-identity-ok\n");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "builtin-identity-ok");
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_data_extra() {
    run_node_fixture(
        "node-data-extra",
        include_str!("fixtures/node-data-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_buffer_extra() {
    run_node_fixture(
        "node-buffer-extra",
        include_str!("fixtures/node-buffer-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm() {
    run_node_fixture("node-vm", include_str!("fixtures/node-vm.mjs"));
}

#[test]
fn intl_feature_and_api_selection() {
    let dir = TempDir::new("intl-features");
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"import {{ features }} from "nanojs:runtime-info";
if (features().includes("icu4x") !== {}) throw new Error("wrong ICU4X feature flag");
if ((typeof Intl === "object") !== {}) throw new Error("wrong Intl exposure");"#,
            cfg!(feature = "icu4x"),
            cfg!(any(feature = "node", feature = "winter-tc")),
        ),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
fn run_intl_fixture(name: &str, source: &str) {
    // Select the expectations from the build, independently of the observed output.
    let icu4x = cfg!(feature = "icu4x");
    run_node_fixture(name, &format!("globalThis.testICU4X = {icu4x};\n{source}"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_core_fixture() {
    run_intl_fixture("intl-core", include_str!("fixtures/intl-core.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_number_fixture() {
    run_intl_fixture("intl-number", include_str!("fixtures/intl-number.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_date_fixture() {
    run_intl_fixture("intl-date", include_str!("fixtures/intl-date.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_text_fixture() {
    run_intl_fixture("intl-text", include_str!("fixtures/intl-text.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_names_fixture() {
    run_intl_fixture("intl-names", include_str!("fixtures/intl-names.mjs"));
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[test]
fn intl_duration_fixture() {
    run_intl_fixture("intl-duration", include_str!("fixtures/intl-duration.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_vm_realm_installs_intl() {
    let dir = TempDir::new("intl-vm");
    let entry = dir.write(
        "entry.mjs",
        r#"
import vm from "node:vm";
const sandbox = {};
const context = vm.createContext(sandbox);
const result = vm.runInContext(
  "[Intl.getCanonicalLocales('sh')[0], new Intl.Locale('sr-Latn-RS').region, new Intl.Locale('th').getCalendars()[0], 'İ'.toLocaleLowerCase('tr')]",
  context,
);
const expected = ["sr-Latn", "RS", "buddhist", "i"];
if (JSON.stringify(result) !== JSON.stringify(expected)) {
  throw new Error("vm Intl mismatch: " + JSON.stringify(result));
}
if (typeof sandbox.Intl !== "undefined") {
  throw new Error("Intl leaked into the sandbox object");
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_async_hooks() {
    run_node_fixture(
        "node-async-hooks",
        include_str!("fixtures/node-async_hooks.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_js_extra() {
    run_node_fixture("node-js-extra", include_str!("fixtures/node-js-extra.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_platform_extra() {
    run_node_fixture(
        "node-platform-extra",
        include_str!("fixtures/node-platform-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_zlib() {
    run_node_fixture("node-zlib", include_str!("fixtures/node-zlib.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_crypto_extra() {
    run_node_fixture(
        "node-crypto-extra",
        include_str!("fixtures/node-crypto-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_extra() {
    run_node_fixture(
        "node-http-extra",
        include_str!("fixtures/node-http-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_agent_upgrade() {
    run_node_fixture(
        "node-http-agent-upgrade",
        include_str!("fixtures/node-http-agent-upgrade.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net_extra() {
    run_node_fixture(
        "node-net-extra",
        include_str!("fixtures/node-net-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_surface_gaps() {
    run_node_fixture(
        "node-surface-gaps",
        include_str!("fixtures/node-surface-gaps.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process_extra() {
    run_node_fixture(
        "node-child-extra",
        include_str!("fixtures/node-child-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2() {
    run_node_fixture("node-http2", include_str!("fixtures/node-http2.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_tls() {
    let dir = TempDir::new("node-tls");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-tls.mjs"));
    let ca = dir.write("ca.pem", include_str!("fixtures/tls/ca.pem"));
    let cert = dir.write("localhost.pem", include_str!("fixtures/tls/localhost.pem"));
    let key = dir.write("localhost.key", include_str!("fixtures/tls/localhost.key"));
    let output = run_with(
        &entry,
        &[
            &ca.to_string_lossy(),
            &cert.to_string_lossy(),
            &key.to_string_lossy(),
        ],
    );
    assert!(
        output.status.success(),
        "node-tls stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-tls ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_tls_node_interop() {
    let node_available = Command::new("node")
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);
    if !node_available {
        return;
    }
    let dir = TempDir::new("node-tls-interop");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-tls-interop.mjs"));
    let _server = dir.write(
        "node-tls-interop-server.mjs",
        include_str!("fixtures/node-tls-interop-server.mjs"),
    );
    let _client = dir.write(
        "node-tls-interop-client.mjs",
        include_str!("fixtures/node-tls-interop-client.mjs"),
    );
    let ca = dir.write("ca.pem", include_str!("fixtures/tls/ca.pem"));
    let cert = dir.write("localhost.pem", include_str!("fixtures/tls/localhost.pem"));
    let key = dir.write("localhost.key", include_str!("fixtures/tls/localhost.key"));
    let output = Command::new("node")
        .arg(entry)
        .arg(env!("CARGO_BIN_EXE_nanojs"))
        .arg(ca)
        .arg(cert)
        .arg(key)
        .output()
        .expect("run node TLS interop");
    assert!(
        output.status.success(),
        "node-tls interop stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-tls-interop ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2_tls() {
    let dir = TempDir::new("node-http2-tls");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-http2-tls.mjs"));
    let ca = dir.write("ca.pem", include_str!("fixtures/tls/ca.pem"));
    let cert = dir.write("localhost.pem", include_str!("fixtures/tls/localhost.pem"));
    let key = dir.write("localhost.key", include_str!("fixtures/tls/localhost.key"));
    let output = run_with(
        &entry,
        &[
            &ca.to_string_lossy(),
            &cert.to_string_lossy(),
            &key.to_string_lossy(),
        ],
    );
    assert!(
        output.status.success(),
        "node-http2-tls stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "node-http2-tls-ok");
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_readline() {
    run_node_fixture("node-readline", include_str!("fixtures/node-readline.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_tty() {
    run_node_fixture("node-tty", include_str!("fixtures/node-tty.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_tty_stdin_dev_null_reads_eof() {
    let dir = TempDir::new("node-tty-stdin-null");
    let entry = dir.write(
        "entry.mjs",
        r#"
import tty from "node:tty";
import console from "node:console";

const stream = new tty.ReadStream(0);
const chunks = [];
stream.on("data", (chunk) => chunks.push(chunk));
stream.on("end", () => {
    if (chunks.length !== 0) {
        console.error("unexpected stdin bytes");
        process.exit(1);
    }
    console.log("stdin-null-eof");
});
stream.on("error", (error) => {
    console.error(error);
    process.exit(1);
});
"#,
    );
    let output = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("run nanojs with /dev/null stdin");
    assert!(
        output.status.success(),
        "stdin /dev/null stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "stdin-null-eof");
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_tty_stdin_pipe_reads_bytes() {
    let dir = TempDir::new("node-tty-stdin-pipe");
    let entry = dir.write(
        "entry.mjs",
        r#"
import tty from "node:tty";

const stream = new tty.ReadStream(0);
let text = "";
stream.on("data", (chunk) => {
    text += Buffer.from(chunk).toString("utf8");
});
stream.on("end", () => {
    process.stdout.write(text);
});
stream.on("error", (error) => {
    console.error(error);
    process.exit(1);
});
"#,
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn nanojs with pipe stdin");
    child
        .stdin
        .as_mut()
        .expect("pipe stdin")
        .write_all(b"pipe-bytes\n")
        .expect("write stdin pipe");
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("wait for nanojs");
    assert!(
        output.status.success(),
        "stdin pipe stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output), "pipe-bytes\n");
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_tty_stdin_regular_file_reads_bytes() {
    let dir = TempDir::new("node-tty-stdin-file");
    // Larger than the 64 KiB read request so the stream performs a second
    // fallback read from the same descriptor after the first chunk.
    let contents = "0123456789".repeat(7000) + "\n";
    let data = dir.write("stdin.txt", &contents);
    let entry = dir.write(
        "entry.mjs",
        r#"
import tty from "node:tty";

const stream = new tty.ReadStream(0);
let text = "";
stream.on("data", (chunk) => {
    text += Buffer.from(chunk).toString("utf8");
});
stream.on("end", () => {
    process.stdout.write(text);
});
stream.on("error", (error) => {
    console.error(error);
    process.exit(1);
});
"#,
    );
    let input = fs::File::open(&data).expect("open stdin fixture");
    let output = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .stdin(input)
        .output()
        .expect("run nanojs with regular file stdin");
    assert!(
        output.status.success(),
        "stdin file stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output), contents);
}

#[cfg(all(feature = "node", feature = "async-io"))]
fn run_with_env(entry: &Path, envs: &[(&str, String)]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_nanojs"));
    command.arg(entry);
    for (key, value) in envs {
        command.env(key, value);
    }
    command.output().expect("run nanojs")
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_dns_local_udp_tcp() {
    let server = DnsFixtureServer::start();
    let blackhole = start_dns_blackhole();
    let dir = TempDir::new("node-dns");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-dns.mjs"));
    let output = run_with_env(
        &entry,
        &[
            ("NJS_DNS_PORT", server.port.to_string()),
            ("NJS_DNS_BLACKHOLE_PORT", blackhole.to_string()),
        ],
    );
    assert!(
        output.status.success(),
        "node-dns stderr: {}\nstdout: {}",
        stderr(&output),
        stdout(&output)
    );
    assert_eq!(stdout(&output).trim(), "dns-ok");
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_tty_pty_raw_mode_and_input() {
    let dir = TempDir::new("node-tty-pty");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-tty.mjs"));
    let script = dir.write("pty_run.py", PYTHON_PTY_RUNNER);
    let output = Command::new("python3")
        .arg(&script)
        .arg(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .output()
        .expect("run python pty harness");
    assert!(
        output.status.success(),
        "pty stderr: {}\npty stdout: {}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("GOT:hello"),
        "pty stdout: {}",
        String::from_utf8_lossy(&output.stdout)
    );
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
const PYTHON_PTY_RUNNER: &str = r#"
import os
import pty
import select
import subprocess
import sys
import time
import fcntl
import signal
import struct
import termios

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
environment = dict(os.environ)
environment["NJS_TTY_EXPECT_TTY"] = "1"
environment["TERM"] = "xterm"
process = subprocess.Popen(
    [sys.argv[1], sys.argv[2]],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=environment,
    close_fds=True,
)
os.close(slave)
output = b""
sent = False
deadline = time.time() + 10
while time.time() < deadline:
    readable, _, _ = select.select([master], [], [], 0.1)
    if readable:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        output += chunk
        if not sent and b"READY" in output:
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
            os.kill(process.pid, signal.SIGWINCH)
            os.write(master, b"hello\n")
            sent = True
        if b"GOT:hello" in output:
            break
    if process.poll() is not None:
        break
try:
    process.wait(timeout=2)
except subprocess.TimeoutExpired:
    process.kill()
    process.wait()
sys.stdout.buffer.write(output)
sys.exit(0 if b"GOT:hello" in output and b"RESIZE" in output else 2)
"#;

#[cfg(all(feature = "node", feature = "async-io"))]
struct DnsFixtureServer {
    port: u16,
}

#[cfg(all(feature = "node", feature = "async-io"))]
impl DnsFixtureServer {
    fn start() -> Self {
        let udp = UdpSocket::bind("127.0.0.1:0").expect("bind UDP DNS fixture");
        let port = udp.local_addr().expect("UDP address").port();
        let tcp = TcpListener::bind(("127.0.0.1", port)).expect("bind TCP DNS fixture");
        thread::spawn(move || serve_dns_udp(udp));
        thread::spawn(move || serve_dns_tcp(tcp));
        Self { port }
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
fn start_dns_blackhole() -> u16 {
    let socket = UdpSocket::bind("127.0.0.1:0").expect("bind blackhole DNS fixture");
    let port = socket.local_addr().expect("blackhole address").port();
    thread::spawn(move || {
        let mut buffer = [0u8; 2048];
        loop {
            match socket.recv_from(&mut buffer) {
                Ok(_) => thread::sleep(Duration::from_secs(30)),
                Err(_) => break,
            }
        }
    });
    port
}

#[cfg(all(feature = "node", feature = "async-io"))]
fn serve_dns_udp(socket: UdpSocket) {
    let mut buffer = [0u8; 2048];
    while let Ok((length, peer)) = socket.recv_from(&mut buffer) {
        if let Some(response) = build_dns_response(&buffer[..length], true) {
            let _ = socket.send_to(&response, peer);
        }
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
fn serve_dns_tcp(listener: TcpListener) {
    for incoming in listener.incoming() {
        let Ok(mut stream) = incoming else { continue };
        thread::spawn(move || {
            let mut length = [0u8; 2];
            if stream.read_exact(&mut length).is_err() {
                return;
            }
            let mut query = vec![0u8; u16::from_be_bytes(length) as usize];
            if stream.read_exact(&mut query).is_err() {
                return;
            }
            if let Some(response) = build_dns_response(&query, false) {
                if response.len() <= u16::MAX as usize {
                    let _ = stream.write_all(&(response.len() as u16).to_be_bytes());
                    let _ = stream.write_all(&response);
                }
            }
        });
    }
}

#[cfg(all(feature = "node", feature = "async-io"))]
fn build_dns_response(query: &[u8], udp: bool) -> Option<Vec<u8>> {
    if query.len() < 16 {
        return None;
    }
    let id = [query[0], query[1]];
    let mut offset = 12usize;
    let mut labels = Vec::new();
    loop {
        let length = *query.get(offset)? as usize;
        offset += 1;
        if length == 0 {
            break;
        }
        if length & 0xc0 != 0 || offset + length > query.len() {
            return None;
        }
        labels.push(String::from_utf8_lossy(&query[offset..offset + length]).to_ascii_lowercase());
        offset += length;
    }
    if offset + 4 > query.len() {
        return None;
    }
    let qtype = u16::from_be_bytes([query[offset], query[offset + 1]]);
    offset += 4;
    let question = &query[12..offset];
    let name = labels.join(".");

    if name == "missing.test" {
        return Some(dns_header(id, 0x8183, 1, 0, question));
    }
    if name == "truncated.test" && qtype == 1 && udp {
        return Some(dns_header(id, 0x8380, 1, 0, question));
    }

    let data = match (name.as_str(), qtype) {
        ("example.test", 1) => Some((1u16, vec![127, 0, 0, 2])),
        ("truncated.test", 1) => Some((1u16, vec![127, 0, 0, 3])),
        ("example.test", 28) => {
            let mut bytes = vec![0u8; 15];
            bytes.push(1);
            Some((28u16, bytes))
        }
        ("example.test", 16) => {
            let mut bytes = Vec::new();
            bytes.push(5);
            bytes.extend_from_slice(b"hello");
            bytes.push(5);
            bytes.extend_from_slice(b"world");
            Some((16u16, bytes))
        }
        ("example.test", 15) => {
            let mut bytes = 10u16.to_be_bytes().to_vec();
            bytes.extend_from_slice(&encode_dns_name("mail.example.test"));
            Some((15u16, bytes))
        }
        ("example.test", 6) => {
            let mut bytes = encode_dns_name("ns.example.test");
            bytes.extend_from_slice(&encode_dns_name("hostmaster.example.test"));
            bytes.extend_from_slice(&7u32.to_be_bytes());
            bytes.extend_from_slice(&1u32.to_be_bytes());
            bytes.extend_from_slice(&2u32.to_be_bytes());
            bytes.extend_from_slice(&3u32.to_be_bytes());
            bytes.extend_from_slice(&4u32.to_be_bytes());
            Some((6u16, bytes))
        }
        ("naptr.example.test", 35) => {
            let mut bytes = 100u16.to_be_bytes().to_vec();
            bytes.extend_from_slice(&10u16.to_be_bytes());
            for value in ["U", "E2U+sip", "!^.*$!sip:info@example.test!"] {
                bytes.push(value.len() as u8);
                bytes.extend_from_slice(value.as_bytes());
            }
            bytes.extend_from_slice(&encode_dns_name("replacement.example.test"));
            Some((35u16, bytes))
        }
        ("alias.example.test", 5) => Some((5u16, encode_dns_name("example.test"))),
        ("2.0.0.127.in-addr.arpa", 12) => Some((12u16, encode_dns_name("ptr.example.test"))),
        _ => None,
    };

    let mut response = Vec::new();
    response.extend_from_slice(&id);
    response.extend_from_slice(&0x8180u16.to_be_bytes());
    response.extend_from_slice(&1u16.to_be_bytes());
    response.extend_from_slice(&(if data.is_some() { 1u16 } else { 0u16 }).to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(question);
    if let Some((rtype, rdata)) = data {
        response.extend_from_slice(&[0xc0, 0x0c]);
        response.extend_from_slice(&rtype.to_be_bytes());
        response.extend_from_slice(&1u16.to_be_bytes());
        response.extend_from_slice(&60u32.to_be_bytes());
        response.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
        response.extend_from_slice(&rdata);
    }
    Some(response)
}

#[cfg(all(feature = "node", feature = "async-io"))]
fn dns_header(id: [u8; 2], flags: u16, questions: u16, answers: u16, question: &[u8]) -> Vec<u8> {
    let mut response = Vec::new();
    response.extend_from_slice(&id);
    response.extend_from_slice(&flags.to_be_bytes());
    response.extend_from_slice(&questions.to_be_bytes());
    response.extend_from_slice(&answers.to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(&0u16.to_be_bytes());
    response.extend_from_slice(question);
    response
}

#[cfg(all(feature = "node", feature = "async-io"))]
fn encode_dns_name(name: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    for label in name.split('.') {
        if label.is_empty() {
            continue;
        }
        bytes.push(label.len() as u8);
        bytes.extend_from_slice(label.as_bytes());
    }
    bytes.push(0);
    bytes
}

#[cfg(feature = "node")]
#[test]
fn node_process_exit_code_matches_node_unset_semantics() {
    let dir = TempDir::new("process-exit-code");
    let entry = dir.write(
        "entry.mjs",
        include_str!("fixtures/node-process-exit-code.mjs"),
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

#[cfg(feature = "std-api")]
#[test]
fn std_process_exit_code_matches_unset_defaults() {
    let dir = TempDir::new("std-process-exit-code");
    let entry = dir.write(
        "entry.mjs",
        include_str!("fixtures/std-process-exit-code.mjs"),
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
    assert_eq!(stdout(&output).trim(), "std-process-exit-code-ok");
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
#[test]
fn node_tty_read_stream_ref_and_unref_liveness() {
    let dir = TempDir::new("node-tty-ref");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-tty-ref.mjs"));
    let script = dir.write("pty_ref_run.py", PYTHON_TTY_REF_RUNNER);
    for mode in ["unref", "ref", "replace"] {
        let output = Command::new("python3")
            .arg(&script)
            .arg(env!("CARGO_BIN_EXE_nanojs"))
            .arg(&entry)
            .arg(mode)
            .output()
            .expect("run python tty ref harness");
        let captured = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "tty {mode} stderr: {}\nstdout: {captured}",
            String::from_utf8_lossy(&output.stderr)
        );
        let marker = match mode {
            "unref" => "REF-UNREF-READY",
            "replace" => "REF-REPLACE-READY",
            _ => "GOT:ref-input",
        };
        assert!(captured.contains(marker), "tty {mode} stdout: {captured}");
    }
}

#[cfg(all(feature = "node", feature = "async-io", unix))]
const PYTHON_TTY_REF_RUNNER: &str = r#"
import os
import pty
import select
import subprocess
import sys
import time
import fcntl
import signal
import struct
import termios

mode = sys.argv[3]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
environment = dict(os.environ)
environment["NJS_TTY_REF_MODE"] = mode
environment["TERM"] = "xterm"
process = subprocess.Popen(
    [sys.argv[1], sys.argv[2]],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=environment,
    close_fds=True,
)
os.close(slave)
output = b""
sent = False

def drain():
    global output
    while True:
        readable, _, _ = select.select([master], [], [], 0)
        if not readable:
            return
        try:
            chunk = os.read(master, 4096)
        except OSError:
            return
        if not chunk:
            return
        output += chunk

if mode in ("unref", "replace"):
    try:
        code = process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        code = 124
    drain()
    sys.stdout.buffer.write(output)
    marker = b"REF-REPLACE-READY" if mode == "replace" else b"REF-UNREF-READY"
    sys.exit(0 if code == 0 and marker in output else 2)

deadline = time.time() + 8
while time.time() < deadline:
    readable, _, _ = select.select([master], [], [], 0.1)
    if readable:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        output += chunk
        if not sent and b"REF-REF-READY" in output:
            os.write(master, b"ref-input\n")
            sent = True
        if b"GOT:ref-input" in output:
            break
    if process.poll() is not None:
        break
try:
    process.wait(timeout=2)
except subprocess.TimeoutExpired:
    process.kill()
    process.wait()
drain()
sys.stdout.buffer.write(output)
sys.exit(0 if process.returncode == 0 and sent and b"GOT:ref-input" in output else 2)
"#;

#[cfg(feature = "node")]
#[test]
fn node_uses_shared_constructors_with_or_without_wintertc() {
    let dir = TempDir::new("node-private-web");
    let entry = dir.write("entry.mjs", include_str!("fixtures/node-private-web.mjs"));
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

#[cfg(all(feature = "node", unix))]
#[test]
fn cjs_symlink_and_import_share_one_module() {
    let dir = TempDir::new("symlink-cache");
    dir.write("target.cjs", "module.exports = {};");
    std::os::unix::fs::symlink("target.cjs", dir.path().join("alias.cjs")).unwrap();
    let entry = dir.write(
        "entry.mjs",
        r#"
import value from "./alias.cjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
if (value !== require("./alias.cjs") || value !== require("./target.cjs")) throw new Error("cache");
if (require.resolve("./alias.cjs") !== require.resolve("./target.cjs")) throw new Error("resolve");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(all(feature = "node", unix))]
#[test]
fn copy_file_preserves_aliases_and_honors_exclusive_creation() {
    let dir = TempDir::new("copy-alias");
    let src = dir.write("src", "original");
    let dest = dir.write("dest", "preserve");
    fs::hard_link(&src, dir.path().join("hard")).unwrap();
    std::os::unix::fs::symlink("src", dir.path().join("sym")).unwrap();
    let entry = dir.write(
        "entry.mjs",
        r#"
import fs from "node:fs";
import { URL } from "node:url";
const file = name => new URL(name, import.meta.url);
const copies = [fs.copyFileSync];
if (fs.promises) {
    copies.push(fs.promises.copyFile, (src, dst, mode) => new Promise((ok, fail) =>
        fs.copyFile(src, dst, mode, e => e ? fail(e) : ok())));
}
for (const copy of copies) {
    for (const alias of ["src", "hard", "sym"]) {
        await copy(file("src"), file(alias), 0);
        if (fs.readFileSync(file("src"), "utf8") !== "original") throw new Error(alias);
    }
    const excl = fs.constants.COPYFILE_EXCL;
    for (const name of ["dest", "sym"]) {
        let code;
        try { await copy(file("src"), file(name), excl); } catch (e) { code = e.code; }
        if (code !== "EEXIST") throw new Error("exclusive " + name + ": " + code);
    }
    await copy(file("src"), file("fresh"), excl);
    if (fs.readFileSync(file("fresh"), "utf8") !== "original") throw new Error("new file");
    fs.unlinkSync(file("fresh"));
}
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
    assert_eq!(fs::read_to_string(src).unwrap(), "original");
    assert_eq!(fs::read_to_string(dest).unwrap(), "preserve");
}

#[cfg(feature = "winter-tc")]
#[test]
fn request_transfer_and_abort_during_upload() {
    run_node_fixture(
        "request-transfer",
        r#"
const url = "http://127.0.0.1/";
const original = new Request(url, {method: "POST", body: "data"});
const clone = original.clone();
const reader = original.body.getReader();
let locked = false;
try { new Request(original); } catch (e) { locked = e instanceof TypeError; }
if (!locked || original.bodyUsed) throw new Error("locked input");
reader.releaseLock();
const request = new Request(original, {method: "put"});
if (request.method !== "PUT" || !original.bodyUsed || await request.text() !== "data" ||
    await clone.text() !== "data") throw new Error("request transfer");
if (!await fetch("://").then(() => false, e => e instanceof TypeError)) throw new Error("invalid URL");
const ac = new AbortController();
const reason = new Error("stop");
let canceled;
const body = new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel(value) { canceled = value; return new Promise(() => {}); },
});
const uploading = fetch(url, {method: "POST", body, signal: ac.signal, duplex: "half"});
queueMicrotask(() => ac.abort(reason));
const error = await uploading.catch(e => e);
if (error !== reason || canceled !== reason || body.locked || ac.signal.__listeners.has("abort")) {
    throw new Error("upload cancellation");
}
"#,
    );
}

#[cfg(feature = "node")]
#[test]
fn native_builtin_facades_and_lazy_loading() {
    let dir = TempDir::new("builtin-records");
    let entry = dir.write(
        "entry.mjs",
        r#"
import { createRequire, isBuiltin, builtinModules, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import * as posix from "path/posix";
const require = createRequire(import.meta.url);
function check(ok, message) { if (!ok) throw new Error(message); }
const proc = await import("node:process");
check(proc.default === process && process instanceof require("node:events"), "process emitter");
check(Object.prototype.toString.call(process) === "[object process]", "process tag");
check(!("on" in proc) && !Object.hasOwn(process, "on"), "inherited event methods");
for (const key of ["envSnapshot", "_memoryUsage", "__njs_platform_extended", "setExitCode"]) {
    check(!(key in process), "private process operation: " + key);
}
check(fs.default.F_OK === fs.constants.F_OK && !("F_OK" in fs), "legacy access flags");
check(require.resolve.paths("node:fs") === null, "builtin lookup paths");
check(Array.isArray(require.resolve.paths("./file")), "relative lookup paths");
function throws(fn, code) {
    let error;
    try { fn(); } catch (e) { error = e; }
    check(error?.code === code, code + " got " + error);
}
for (const id of [undefined, null, {}, 123, new String("fs")]) {
    throws(() => require(id), "ERR_INVALID_ARG_TYPE");
    throws(() => require.resolve(id), "ERR_INVALID_ARG_TYPE");
    throws(() => process.getBuiltinModule(id), "ERR_INVALID_ARG_TYPE");
}
throws(() => require(""), "ERR_INVALID_ARG_VALUE");
throws(() => require("node:unknown"), "ERR_UNKNOWN_BUILTIN_MODULE");
throws(() => require.resolve("node:unknown"), "MODULE_NOT_FOUND");
let unknown;
try { await import("node:unknown"); } catch (error) { unknown = error; }
check(unknown?.code === "ERR_UNKNOWN_BUILTIN_MODULE", "unknown ESM builtin");
check(Object.getPrototypeOf(fs) === null && !Object.isExtensible(fs), "namespace object");
check(Object.prototype.toString.call(fs) === "[object Module]", "module tag");
check(require("assert").name === "ok", "assert function name");
const types = require("util/types");
const stream = require("stream");
check(stream._isUint8Array === types.isUint8Array &&
    stream._isArrayBufferView === types.isArrayBufferView, "stream type helpers");
if (isBuiltin("https")) {
    const https = require("https");
    check(Object.keys(https).sort().join() === "Agent,Server,createServer,get,globalAgent,request",
        "HTTPS public surface");
    const net = require("net");
    check(net.connect === net.createConnection, "net.connect identity");
    const timers = require("timers");
    check(timers.clearTimeout !== timers.clearInterval, "timer identities");
}
check(Object.isFrozen(builtinModules), "mutable builtin list");
check(path !== posix && path.default === posix.default, "alias namespace");
check(fs === await import("fs"), "fs namespace");
check(fs.default === process.getBuiltinModule("fs"), "fs object");
for (const name of ["__njs_register_builtin", "__njs_get_builtin", "__njs_try_builtin",
                    "__njs_register_esm_exports", "__njs_finalize_builtins",
                    "__njs_codec", "__njs_url", "__njs_node_bridge", "__njs_util_internal",
                    "__njs_web_streams", "__njs_cjs_cache", "__njs_node_constants",
                    "__njs_is_crypto_key", "__njs_crypto_key_state", "__njs_crypto_key_from_handle"]) {
    check(!(name in globalThis), "leaked " + name);
}
for (const name of ["njs:internal/registry.js", "njs:internal/node/crypto.js"]) {
    let denied = false;
    try { await import(name); } catch { denied = true; }
    check(denied, "internal module exposed");
}
check(isBuiltin("node:sqlite") && builtinModules.includes("node:sqlite"), "missing sqlite");
check(!require("util/types").isKeyObject({}), "key object brand");
check(!process.moduleLoadList.includes("NativeModule crypto"), "brand check loaded crypto");
const loads = () => process.moduleLoadList.filter(s => s === "NativeModule sqlite").length;
check(require.resolve("node:sqlite") === "node:sqlite", "resolve sqlite");
check(loads() === 0, "introspection loaded sqlite");
let jobRan = false;
Promise.resolve().then(() => { jobRan = true; });
const sqlite = require("node:sqlite");
check(!jobRan, "require pumped the Promise queue");
const crypto = require("crypto");
check(crypto.getDiffieHellman === crypto.createDiffieHellmanGroup, "crypto factory identity");
check(sqlite === (await import("node:sqlite")).default && loads() === 1, "duplicate sqlite");
const test = require("node:test");
test.test = () => {};
const ns = await import("node:test");
check(ns.default === test && ns.test === test.test, "callable default");
const original = fs.readFileSync;
const obj = fs.default;
obj.readFileSync = () => 123;
obj.newKey = 1;
check(fs.readFileSync === original, "premature update");
syncBuiltinESMExports();
check(fs.readFileSync === obj.readFileSync && !("newKey" in fs), "sync");
const proto = Object.getPrototypeOf(obj);
Object.setPrototypeOf(obj, { readFileSync: original });
delete obj.readFileSync;
syncBuiltinESMExports();
check("readFileSync" in fs && fs.readFileSync === undefined, "inherited export");
Object.setPrototypeOf(obj, proto);
obj.readFileSync = original;
syncBuiltinESMExports();
check(fs.readFileSync === original, "restore");
const sentinel = new Error("get");
Object.defineProperty(obj, "readFileSync", { configurable: true, get() { throw sentinel; } });
let thrown;
try { syncBuiltinESMExports(); } catch (error) { thrown = error; }
check(thrown === sentinel, "sync swallowed getter exception");
Object.defineProperty(obj, "readFileSync", { configurable: true, value: original });
const { runInThisContext } = require("node:vm");
let rejected = false;
try {
    await runInThisContext('import("./registry.js")', { filename: "njs:internal/test.js" });
} catch { rejected = true; }
check(rejected, "vm filename exposed internal imports");
const cjs = new (require("node:module").Module)();
cjs._compile('module.exports = import("./registry.js")', "njs:internal/test.cjs");
rejected = false;
try { await cjs.exports; } catch { rejected = true; }
check(rejected, "CommonJS filename exposed internal imports");
"#,
    );
    let output = run(&entry);
    assert!(output.status.success(), "stderr: {}", stderr(&output));
}

fn njc_command(dir: &TempDir, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .current_dir(dir.path())
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn njc_roundtrip_and_validation() {
    let dir = TempDir::new("njc");
    let source = dir.write("main.mjs", "import { engine } from 'nanojs:runtime-info'; if (engine() !== 'quickjs') throw Error('engine');");
    let compiled = njc_command(&dir, &["compile", "main.mjs"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    assert!(compiled.stdout.is_empty());
    fs::remove_file(source).unwrap();
    let path = dir.path().join("main.njc");
    let bytes = fs::read(&path).unwrap();
    assert_eq!(&bytes[..8], b"NJSQBC\0\0");
    for args in [&["run", "main.njc"][..], &["main.njc"]] {
        let output = njc_command(&dir, args);
        assert!(output.status.success(), "{}", stderr(&output));
    }
    for (offset, message) in [
        (0, "magic"),
        (8, "version"),
        (10, "format mismatch"),
        (12, "size"),
        (16, "length"),
        (24, "fingerprint"),
        (32, "checksum"),
        (64, "checksum"),
    ] {
        let mut bad = bytes.clone();
        if offset == 16 {
            bad[16..24].fill(255);
        } else {
            bad[offset] ^= 1;
        }
        fs::write(&path, bad).unwrap();
        let output = run(&path);
        assert!(!output.status.success() && stdout(&output).is_empty());
        assert!(stderr(&output).contains(message), "{}", stderr(&output));
    }
    assert!(!njc_command(&dir, &["build", "main.njc"]).status.success());
    assert!(!dir.path().join("main").exists());
}

#[test]
fn njc_compile_errors_and_arguments() {
    let dir = TempDir::new("njc-errors");
    dir.write("bad.js", "export const = ;");
    assert!(!njc_command(&dir, &["compile", "bad.js"]).status.success());
    assert!(!dir.path().join("bad.njc").exists());
    dir.write("main.js", "throw Error('hello')");
    dir.write("main.njc", "existing");
    assert!(!njc_command(&dir, &["compile", "main.js"]).status.success());
    assert_eq!(fs::read(dir.path().join("main.njc")).unwrap(), b"existing");
    let output = njc_command(&dir, &["run", "main.js"]);
    assert!(!output.status.success() && stderr(&output).contains("hello"));
    let compiled = njc_command(&dir, &["compile", "main.js", "-o", "throws.njc"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    let output = njc_command(&dir, &["throws.njc"]);
    assert!(!output.status.success() && stderr(&output).contains("hello"));
    assert!(!njc_command(&dir, &["--standalone", "main.js"])
        .status
        .success());
}

#[cfg(feature = "node")]
#[test]
fn njc_relocatable_esm() {
    let dir = TempDir::new("njc-esm");
    let source = dir.write(
        "main.mjs",
        r#"
        import {basename} from 'node:path';
        import {value} from './dep.mjs';
        const other = await import('./other.mjs');
        process.stdout.write([basename(import.meta.url), value, other.default, process.argv[2]].join(' '));
    "#,
    );
    dir.write("bin/dep.mjs", "export const value = 42");
    dir.write("bin/other.mjs", "export default 7");
    let compiled = njc_command(&dir, &["compile", "main.mjs", "-o", "app.njc"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    fs::remove_file(source).unwrap();
    // A syntactically valid, opaque signature is accepted on load.
    let mut bytes = fs::read(dir.path().join("app.njc")).unwrap();
    bytes.extend(0x102u16.to_le_bytes());
    bytes.extend(0u16.to_le_bytes());
    bytes.extend(3u32.to_le_bytes());
    bytes.extend([42; 32]);
    bytes.extend(b"sigNJSSIG\0\0");
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(1u16.to_le_bytes());
    bytes.extend(43u32.to_le_bytes());
    fs::write(dir.path().join("bin/app.njc"), &bytes).unwrap();
    let output = njc_command(&dir, &["run", "bin/app.njc", "--help"]);
    assert_eq!(
        stdout(&output).trim(),
        "app.njc 42 7 --help",
        "{}",
        stderr(&output)
    );
}

#[test]
fn cjs_callsite_origins() {
    let dir = TempDir::new("cjs-callsite");
    let source = dir.write("main.cjs", include_str!("fixtures/cjs-callsite.cjs"));
    let output = run(&source);
    assert!(output.status.success(), "{}", stderr(&output));
    let compiled = njc_command(&dir, &["compile", "main.cjs"]);
    assert!(compiled.status.success(), "{}", stderr(&compiled));
    let output = run(&dir.path().join("main.njc"));
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn njc_commonjs_matches_source() {
    let dir = TempDir::new("njc-cjs");
    dir.write("dep.cjs", "module.exports = 42");
    let source = dir.write("main.cjs", r#"#!/usr/bin/env node
        process.stdout.write([require.main === module, this === exports, __filename === process.argv[1], require('./dep.cjs')].join(' '));
        Promise.resolve().then(() => process.stdout.write('promise'));
        process.nextTick(() => process.stdout.write('tick'));
    "#);
    let expected = run(&source);
    assert!(expected.status.success(), "{}", stderr(&expected));
    let out = njc_command(&dir, &["compile", "main.cjs", "-o", "main.njc"]);
    assert!(out.status.success(), "{}", stderr(&out));
    fs::remove_file(source).unwrap();
    let bytecode = run(&dir.path().join("main.njc"));
    assert!(bytecode.status.success(), "{}", stderr(&bytecode));
    assert_eq!(stdout(&bytecode), stdout(&expected));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_runtime_interop_and_lifecycle() {
    let dir = TempDir::new("interop");
    dir.write("helper.js", "const answer=42; module.exports = {answer};");
    let entry = dir.write(
        "main.mjs",
        r#"
import a from "node:assert/strict";
import { createRequire } from "node:module";
import helper, { answer } from "./helper.js";
import { Worker } from "node:worker_threads";
import net from "node:net";
import http from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { brotliCompressSync, createBrotliDecompress } from "node:zlib";
a.equal(answer, 42);
a.equal(helper, createRequire(import.meta.url)("./helper.js"));
for (const m of [net, http]) {
    const s = m.Server();
    a.ok(s instanceof m.Server);
    a.throws(() => s.listen(-1), { code: "ERR_SOCKET_BAD_PORT" });
    await new Promise((resolve, reject) => {
        s.on("error", reject);
        s.listen(function () {
            a.equal(this, s);
            a.ok(this.address().port);
            s.close(resolve);
        });
    });
}
const w = new Worker("require('node:worker_threads').parentPort.postMessage(42)", { eval: true });
const exit = once(w, "exit");
a.equal((await once(w, "message"))[0], 42);
a.equal((await exit)[0], 0);
let finish;
const r = new Readable({
    read() {},
    destroy(err, cb) {
        finish = cb;
    },
});
const closed = once(r, "close");
r.destroy();
a.ok(r.destroyed);
a.equal(r.closed, false);
finish();
await closed;
a.equal(r.closed, true);
const d = createBrotliDecompress({ chunkSize: 1024, highWaterMark: 2048 });
d.end(brotliCompressSync(Buffer.alloc(256 * 1024, 65)));
await new Promise((resolve) => setImmediate(resolve));
a.equal(d.readableLength, 2048);
let n = 0;
d.on("data", (chunk) => (n += chunk.length));
await once(d, "end");
a.equal(n, 256 * 1024);
const limited = createBrotliDecompress({ chunkSize: 1024, maxOutputLength: 2048 });
const failure = once(limited, "error");
limited.resume();
limited.end(brotliCompressSync(Buffer.alloc(8192)));
a.equal((await failure)[0].code, "ERR_BUFFER_TOO_LARGE");
process.stdout.write("complete");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success() && stdout(&output).contains("complete"),
        "{} {}",
        stdout(&output),
        stderr(&output)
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

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn worker_once_and_socket_fin_release_handles() {
    let dir = TempDir::new("idle-handles");
    let entry = dir.write(
        "idle.mjs",
        r#"
import assert from "node:assert/strict";
import { Worker, MessageChannel } from "node:worker_threads";
import { createServer, connect } from "node:net";
import { once } from "node:events";
const guard = setTimeout(() => process.exit(2), 3000);
const { port1, port2 } = new MessageChannel();
const listener = () => {};
assert.equal(port1.hasRef(), false);
port1.on("message", listener);
assert.equal(port1.hasRef(), true);
port1.off("message", listener);
assert.equal(port1.hasRef(), false);
port1.close();
port2.close();
const w = new Worker(`
    const { parentPort } = require("node:worker_threads");
    parentPort.once("message", m => parentPort.postMessage(m));
`, { eval: true });
const reply = once(w, "message");
const exit = once(w, "exit");
w.postMessage(42);
assert.equal((await reply)[0], 42);
assert.equal((await exit)[0], 0);
const server = createServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const client = connect(server.address().port, "127.0.0.1");
const closed = once(client, "close");
client.end();
await closed;
await new Promise(resolve => server.close(resolve));
clearTimeout(guard);
process.stdout.write("done");
"#,
    );
    let output = run(&entry);
    assert!(
        output.status.success() && stdout(&output) == "done",
        "{} {}",
        stdout(&output),
        stderr(&output)
    );
}

#[test]
fn wasm_profile() {
    let dir = TempDir::new("wasm");
    let entry = dir.write(
        "entry.mjs",
        if cfg!(feature = "wasm") {
            include_str!("wasm.mjs")
        } else {
            "if ('WebAssembly' in globalThis) throw Error('wasm enabled');"
        },
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn wasi_feature_gate() {
    let dir = TempDir::new("wasi");
    let source = if cfg!(feature = "wasm") {
        include_str!("wasi.mjs")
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
}
