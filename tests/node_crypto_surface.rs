#![cfg(all(feature = "node", feature = "async-io"))]

use std::fs;
use std::path::Path;
use std::process::Command;

#[test]
fn node_crypto_surface_fixture() {
    let directory = std::env::temp_dir().join(format!(
        "nanojs-crypto-surface-{}-{}",
        std::process::id(),
        std::thread::current().name().unwrap_or("main")
    ));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir_all(&directory).expect("create test directory");
    let entry = directory.join("entry.mjs");
    fs::write(&entry, include_str!("fixtures/node-crypto-surface.mjs")).expect("write fixture");

    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tls");
    let output = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .arg(fixtures.join("localhost.pem"))
        .arg(fixtures.join("localhost.key"))
        .output()
        .expect("run nanojs");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "stderr: {stderr}");
    assert!(
        stdout.contains("node-crypto-surface ok"),
        "stdout: {stdout}\nstderr: {stderr}"
    );
    let _ = fs::remove_dir_all(&directory);
}
