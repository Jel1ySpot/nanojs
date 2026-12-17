#![cfg(feature = "winter-tc")]

//! Regression coverage for aborting a fetch whose body read is parked on a
//! server that sent headers but no body bytes, and for aborting before the
//! response headers arrive. The origin records whether the connection is
//! closed without it ever sending a body, and the CLI must exit on its own
//! within a short watchdog instead of waiting for the socket.

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const SERVER_WAIT: Duration = Duration::from_secs(3);
const CLI_WATCHDOG: Duration = Duration::from_secs(2);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "nanojs-test-{}-{}-{}",
            std::process::id(),
            name,
            unique
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn write(&self, relative: &str, contents: &str) -> PathBuf {
        let path = self.0.join(relative);
        fs::write(&path, contents).expect("write fixture");
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Debug)]
enum ServerOutcome {
    Closed(&'static str, Instant),
    Timeout(&'static str),
    Error(&'static str, String),
}

struct StallServer {
    address: SocketAddr,
    outcomes: Receiver<ServerOutcome>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl StallServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stall server");
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        let address = listener.local_addr().expect("server address");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let (sender, outcomes) = mpsc::channel();
        let thread = thread::spawn(move || {
            let mut handled = 0;
            while handled < 2 && !stop_thread.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        handled += 1;
                        let label = if handled == 1 { "body" } else { "headers" };
                        if let Err(error) = serve(stream, label, &stop_thread, &sender) {
                            let _ = sender.send(ServerOutcome::Error(label, error));
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => {
                        let _ = sender.send(ServerOutcome::Error("accept", error.to_string()));
                        return;
                    }
                }
            }
        });
        Self {
            address,
            outcomes,
            stop,
            thread: Some(thread),
        }
    }

    fn url(&self) -> String {
        format!("http://{}", self.address)
    }
}

impl Drop for StallServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.address);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn serve(
    mut stream: TcpStream,
    label: &'static str,
    stop: &AtomicBool,
    sender: &Sender<ServerOutcome>,
) -> Result<(), String> {
    // Only the listener is nonblocking. Request and EOF reads use timeouts.
    stream
        .set_nonblocking(false)
        .map_err(|error| format!("set request blocking mode: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(1)))
        .map_err(|error| format!("set request timeout: {error}"))?;
    let request = read_request_head(&mut stream)?;
    if !request.starts_with(b"GET ") {
        return Err(format!(
            "unexpected request: {}",
            String::from_utf8_lossy(&request)
        ));
    }
    if label == "body" {
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\n\
                  Content-Type: application/octet-stream\r\n\
                  Content-Length: 1024\r\n\
                  Connection: close\r\n\r\n",
            )
            .map_err(|error| format!("write response head: {error}"))?;
        stream
            .flush()
            .map_err(|error| format!("flush response head: {error}"))?;
    }
    // Never send body bytes. A released fetch must close this connection
    // instead of leaving its read future parked on the socket.
    stream
        .set_read_timeout(Some(Duration::from_millis(50)))
        .map_err(|error| format!("set close timeout: {error}"))?;
    let deadline = Instant::now() + SERVER_WAIT;
    let mut buffer = [0u8; 64];
    loop {
        if stop.load(Ordering::SeqCst) {
            let _ = sender.send(ServerOutcome::Timeout(label));
            return Ok(());
        }
        match stream.read(&mut buffer) {
            Ok(0) => {
                let _ = sender.send(ServerOutcome::Closed(label, Instant::now()));
                return Ok(());
            }
            Ok(_) => {
                return Err(format!("client sent body bytes on {label} connection"));
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if Instant::now() >= deadline {
                    let _ = sender.send(ServerOutcome::Timeout(label));
                    return Ok(());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(format!("waiting for {label} close: {error}")),
        }
    }
}

fn read_request_head(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    let mut buffer = [0u8; 1024];
    loop {
        let count = match stream.read(&mut buffer) {
            Ok(count) => count,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                return Err("timed out reading request head".to_string());
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(format!("read request head: {error}")),
        };
        if count == 0 {
            return Err("connection closed before request head".to_string());
        }
        data.extend_from_slice(&buffer[..count]);
        if data.windows(4).any(|window| window == b"\r\n\r\n") || data.len() > 64 * 1024 {
            return Ok(data);
        }
    }
}

fn run_with_watchdog(mut child: Child, timeout: Duration) -> Output {
    let start = Instant::now();
    loop {
        match child.try_wait().expect("poll nanojs") {
            Some(_) => return child.wait_with_output().expect("collect nanojs output"),
            None if start.elapsed() >= timeout => {
                let _ = child.kill();
                let output = child
                    .wait_with_output()
                    .expect("collect killed nanojs output");
                panic!(
                    "nanojs did not exit within {:?} after abort; stderr: {}",
                    timeout,
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            None => thread::sleep(Duration::from_millis(5)),
        }
    }
}

#[test]
fn fetch_abort_closes_pending_body_and_pre_header_sockets() {
    let server = StallServer::start();
    let dir = TempDir::new("fetch-abort");
    let entry = dir.write(
        "entry.mjs",
        &format!(
            r#"
const base = "{}";
const controller = new AbortController();
const response = await fetch(base + "/stall-body", {{ signal: controller.signal }});
const reader = response.body.getReader();
const pending = reader.read();
setTimeout(() => controller.abort("expected abort"), 35);
let reason = null;
try {{ await pending; }} catch (error) {{ reason = error; }}
if (reason !== "expected abort") throw new Error("body abort reason: " + reason);

const early = new AbortController();
setTimeout(() => early.abort("early abort"), 35);
let earlyReason = null;
try {{ await fetch(base + "/stall-headers", {{ signal: early.signal }}); }} catch (error) {{ earlyReason = error; }}
if (earlyReason !== "early abort") throw new Error("pre-header abort reason: " + earlyReason);

// Keep the process alive briefly so the origin can observe each socket close
// while the runtime is still running, not merely when the process tears down.
await new Promise((resolve) => setTimeout(resolve, 250));
console.log("fetch-abort-ok");
"#,
            server.url()
        ),
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg(&entry)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn nanojs");
    let output = run_with_watchdog(child, CLI_WATCHDOG);
    let exited_at = Instant::now();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "fetch-abort-ok"
    );

    let first = server
        .outcomes
        .recv_timeout(SERVER_WAIT)
        .expect("origin did not observe the body socket close");
    let second = server
        .outcomes
        .recv_timeout(SERVER_WAIT)
        .expect("origin did not observe the pre-header socket close");
    let body_closed_at = match first {
        ServerOutcome::Closed("body", at) => at,
        other => panic!("unexpected body connection outcome: {other:?}"),
    };
    let headers_closed_at = match second {
        ServerOutcome::Closed("headers", at) => at,
        other => panic!("unexpected pre-header connection outcome: {other:?}"),
    };
    assert!(
        body_closed_at <= exited_at,
        "body socket closed only after the process exited"
    );
    assert!(
        headers_closed_at <= exited_at,
        "pre-header socket closed only after the process exited"
    );
}
