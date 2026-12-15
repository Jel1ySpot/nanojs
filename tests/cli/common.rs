use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT_DIR: AtomicUsize = AtomicUsize::new(1);

pub(super) struct TempDir(PathBuf);

impl TempDir {
    pub(super) fn new(name: &str) -> Self {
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

    pub(super) fn write(&self, relative: &str, contents: &str) -> PathBuf {
        let path = self.0.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, contents).expect("write fixture");
        path
    }

    pub(super) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) fn run(entry: &Path) -> Output {
    run_with(entry, &[])
}

pub(super) fn run_with(entry: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(entry)
        .args(args)
        .output()
        .expect("run nanojs")
}

pub(super) fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

pub(super) fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[cfg(any(feature = "winter-tc", feature = "node"))]
pub(super) fn js_path(path: &Path) -> String {
    format!(
        "\"{}\"",
        path.to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
    )
}

#[cfg(any(feature = "node", feature = "std-api", feature = "winter-tc"))]
pub(super) fn run_node_fixture(name: &str, source: &str) {
    let dir = TempDir::new(name);
    let entry = dir.write("entry.mjs", source);
    let output = run(&entry);
    assert!(
        output.status.success(),
        "{name} stderr: {}",
        stderr(&output)
    );
}
