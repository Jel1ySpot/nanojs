use super::common::*;
use std::{fs, io::Write, process::Command};

#[test]
fn process_output_survives_destroy() {
    let dir = TempDir::new("stdio-reuse");
    let entry=dir.write("entry.cjs","process.stdout.destroy();process.stderr.destroy();process.stdout.write('out');process.stderr.write('err');");
    let out = run(&entry);
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out), "out");
    assert_eq!(stderr(&out), "err");
}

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

#[test]
fn node_tty_pty_raw_mode_and_input() {
    let dir = TempDir::new("node-tty-pty");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-tty.mjs"));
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

#[test]
fn node_tty_read_stream_ref_and_unref_liveness() {
    let dir = TempDir::new("node-tty-ref");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-tty-ref.mjs"));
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
