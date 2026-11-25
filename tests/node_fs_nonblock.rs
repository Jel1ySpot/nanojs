#![cfg(all(feature = "node", feature = "async-io", unix))]

use std::ffi::CString;
use std::fs;
use std::io;
use std::os::fd::{FromRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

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

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn open_fifo_rdwr(path: &Path) -> OwnedFd {
    let c_path = CString::new(path.to_str().expect("fifo path is UTF-8")).expect("no null bytes");
    let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_RDWR | libc::O_NONBLOCK) };
    assert!(fd >= 0, "open writer end: {}", io::Error::last_os_error());
    unsafe { OwnedFd::from_raw_fd(fd) }
}

/// A nonblocking read on a FIFO with a writer but no data must fail with
/// EAGAIN instead of blocking; both `fs.openSync` and the async open/read path
/// must preserve the caller's numeric `O_NONBLOCK` bit.
#[test]
fn node_fs_numeric_open_preserves_o_nonblock() {
    let dir = TempDir::new("fs-nonblock");
    let fifo = dir.path().join("fifo");
    let c_fifo = CString::new(fifo.to_str().expect("fifo path is UTF-8")).expect("no null bytes");
    assert_eq!(
        unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) },
        0,
        "mkfifo: {}",
        io::Error::last_os_error()
    );
    // Keep the write end open so reads see "no data" rather than EOF.
    let writer = open_fifo_rdwr(&fifo);

    let entry = dir.path().join("entry.mjs");
    fs::write(&entry, include_str!("fixtures/node-fs-nonblock.mjs")).expect("write fixture");

    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .env("NJS_FIFO", &fifo)
        .env("NJS_O_NONBLOCK", libc::O_NONBLOCK.to_string())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run nanojs");

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if child.try_wait().expect("poll child").is_some() {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let output = child.wait_with_output().expect("collect timed-out child");
            drop(writer);
            panic!(
                "nanojs blocked on a nonblocking FIFO read; stderr: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        thread::sleep(Duration::from_millis(10));
    }

    let output = child.wait_with_output().expect("collect child output");
    drop(writer);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "stderr: {stderr}\nstdout: {stdout}"
    );
    assert_eq!(
        stdout.trim(),
        "eagain-ok",
        "stdout: {stdout}\nstderr: {stderr}"
    );
}
