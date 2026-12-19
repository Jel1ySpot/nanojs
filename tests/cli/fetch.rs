use super::common::*;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

#[cfg(all(feature = "winter-tc", feature = "node"))]
#[test]
fn event_source_reconnects_with_last_event_id() {
    let dir = TempDir::new("event-source");
    let script=dir.write("events.mjs",r#"
import http from 'node:http';import {once} from 'node:events';import assert from 'node:assert/strict';
let calls=0;
const server=http.createServer((req,res)=>{
 assert.equal(req.headers.accept,'text/event-stream');
 if(++calls===1){res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'});res.write('id: 7\r');res.end('\nretry: 10\nevent: item\ndata: x\ndata: y\n\n');}
 else{assert.equal(req.headers['last-event-id'],'7');res.writeHead(204);res.end();}
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const source=new EventSource(origin);const events=[];
source.addEventListener('item',e=>events.push([e.lastEventId,e.data,e.origin]));
const timeout=setTimeout(()=>{throw Error('EventSource did not close')},3000);
await new Promise(resolve=>{source.onerror=()=>{if(source.readyState===EventSource.CLOSED)resolve()}});
clearTimeout(timeout);assert.deepEqual(events,[['7','x\ny',origin]]);assert.equal(calls,2);source.close();server.close();
"#);
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_nanojs"))
        .arg("--experimental-eventsource")
        .arg(script)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", stderr(&out));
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
                    let _ = stream.write_all(b"HTTP/1.0 200 OK\r\nx-name: x-name: literal\r\nContent-Length: 5\r\n\r\nhello");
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
const response=await fetch(base+"/http10");
if(response.headers.has('content-type'))throw new Error('unexpected content type');
if (response.headers.get("x-name") !== "x-name: literal") throw new Error("header value");
if (await response.text() !== "hello") throw new Error("HTTP/1.0");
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

fn configure_connection(stream: &TcpStream) -> std::io::Result<()> {
    // Winsock propagates the listener's nonblocking mode to accepted sockets.
    // These handlers use blocking reads with a timeout, including the EOF probe.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))
}

fn handle_connection(mut stream: TcpStream) -> std::io::Result<()> {
    configure_connection(&stream)?;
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
    configure_connection(&stream)?;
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

#[test]
fn websocket_transport_and_headers() {
    use base64ct::{Base64, Encoding};
    let dir = TempDir::new("websocket-transport");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            socket.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
        }
        let request = String::from_utf8(request).unwrap();
        assert!(request.to_lowercase().contains("x-demo: yes"));
        let key = request
            .lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-key"))
            .unwrap()
            .1
            .trim();
        let sha = ring::digest::digest(
            &ring::digest::SHA1_FOR_LEGACY_USE_ONLY,
            format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes(),
        );
        let accept = Base64::encode_string(sha.as_ref());
        write!(socket,"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").unwrap();
        socket.write_all(b"\x81\x02ok").unwrap();
        let mut frame = [0; 8];
        socket.read_exact(&mut frame).unwrap();
        assert_eq!(frame[0], 129);
        assert_eq!(frame[6] ^ frame[2], b'h');
        socket.write_all(b"\x88\x02\x03\xe8").unwrap();
        socket.read_exact(&mut frame).unwrap();
        assert_eq!(frame[0], 136);
    });
    let file = dir.write(
        "entry.mjs",
        &format!(
            r#"
const ws=new WebSocket('ws://{addr}/',{{headers:{{'X-Demo':'yes'}},maxPayload:128}});
await new Promise((resolve,reject)=>{{
ws.onmessage=e=>{{if(e.data!=='ok')reject(Error('bad data'));ws.send('hi')}};
ws.onerror=()=>reject(Error('ws failed'));
ws.onclose=e=>e.code===1000?resolve():reject(Error('bad close'));
}});
"#
        ),
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    server.join().unwrap();
}

#[test]
fn websocket_rejects_oversize_after_split_handshake() {
    use base64ct::{Base64, Encoding};
    let dir = TempDir::new("ws-limit");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            socket.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
        }
        let request = String::from_utf8(request).unwrap();
        let key = request
            .lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case("sec-websocket-key"))
            .unwrap()
            .1
            .trim();
        let sha = ring::digest::digest(
            &ring::digest::SHA1_FOR_LEGACY_USE_ONLY,
            format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes(),
        );
        let accept = Base64::encode_string(sha.as_ref());
        let prefix=format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nX-Pad: ");
        // Split the terminator across the default 8192-byte BufReader boundary.
        let mut reply = prefix.into_bytes();
        reply.resize(8190, b'x');
        reply.extend_from_slice(b"\r\n\r\n\x82\x7e\x00\x81");
        reply.extend_from_slice(&[0; 129]);
        socket.write_all(&reply).unwrap();
        let _ = socket.read(&mut [0; 8]);
    });
    let file = dir.write(
        "entry.mjs",
        &format!(
            r#"
const ws=new WebSocket('ws://{addr}/',{{maxPayload:128}});
let events=[];
await new Promise((resolve,reject)=>{{
 ws.onopen=()=>events.push("open");
 ws.onmessage=()=>reject(Error("oversize message delivered"));
 ws.onerror=()=>events.push("error");
 ws.onclose=e=>e.code===1006 && events.join()==="open,error"?resolve():reject(Error(events));
}});
"#
        ),
    );
    let out = run(&file);
    assert!(out.status.success(), "{}", stderr(&out));
    server.join().unwrap();
}
