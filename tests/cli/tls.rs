use super::common::*;
use std::process::Command;

#[test]
fn node_fixture_https() {
    let dir = TempDir::new("node-https");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-https.mjs"));
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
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

#[test]
fn node_fixture_tls() {
    let dir = TempDir::new("node-tls");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-tls.mjs"));
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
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
    let entry = dir.write(
        "entry.mjs",
        include_str!("../fixtures/node-tls-interop.mjs"),
    );
    let _server = dir.write(
        "node-tls-interop-server.mjs",
        include_str!("../fixtures/node-tls-interop-server.mjs"),
    );
    let _client = dir.write(
        "node-tls-interop-client.mjs",
        include_str!("../fixtures/node-tls-interop-client.mjs"),
    );
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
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

#[test]
fn node_fixture_http2_tls() {
    let dir = TempDir::new("node-http2-tls");
    let entry = dir.write("entry.mjs", include_str!("../fixtures/node-http2-tls.mjs"));
    let ca = dir.write("ca.pem", include_str!("../fixtures/tls/ca.pem"));
    let cert = dir.write(
        "localhost.pem",
        include_str!("../fixtures/tls/localhost.pem"),
    );
    let key = dir.write(
        "localhost.key",
        include_str!("../fixtures/tls/localhost.key"),
    );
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
