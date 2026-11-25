#![cfg(all(feature = "node", feature = "async-io"))]

use std::fs;
use std::process::Command;

#[test]
fn node_platform_extra_fixture() {
    let directory = std::env::temp_dir().join(format!(
        "nanojs-platform-extra-{}-{}",
        std::process::id(),
        std::thread::current().name().unwrap_or("main")
    ));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir_all(&directory).expect("create test directory");
    let entry = directory.join("entry.mjs");
    fs::write(&entry, include_str!("fixtures/node-platform-extra.mjs")).expect("write fixture");

    let output = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .output()
        .expect("run nanojs");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "stderr: {stderr}");
    assert_eq!(
        stdout.trim(),
        "node-platform-extra ok\nexit-event:0",
        "stdout: {stdout}\nstderr: {stderr}"
    );
    let _ = fs::remove_dir_all(&directory);
}
