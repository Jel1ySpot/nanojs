use super::common::*;

#[test]
fn immediate_batch_resumes_after_throw() {
    run_node_fixture(
        "resume-immediates",
        r#"
import assert from 'node:assert/strict';
const order = [];
process.on('uncaughtException', e => {
    order.push(e.message);
    clearImmediate(cancelled);
});
setImmediate(() => {
    process.nextTick(() => order.push('tick'));
    queueMicrotask(() => order.push('micro'));
    setImmediate(() => {
        assert.deepEqual(order, ['first','second','resumed','tick','micro','last']);
    });
    throw Error('first');
});
const cancelled = setImmediate(() => order.push('cancelled'));
setImmediate(() => { throw Error('second'); });
setImmediate(() => order.push('resumed'));
setImmediate(() => order.push('last'));
"#,
    );
}

#[test]
#[cfg(target_os = "linux")]
fn abstract_unix_http_round_trip() {
    run_node_fixture(
        "abstract",
        r#"
import http from 'node:http';import {once} from 'node:events';import assert from 'node:assert/strict';
const path='\0nanojs-http-'+process.pid;
const server=http.createServer((req,res)=>res.end('ok'));
assert.throws(()=>server.listen({path,writableAll:true}),{code:'ERR_INVALID_ARG_VALUE'});
server.listen(path);await once(server,'listening');assert.equal(server.address(),path);
const [response]=await once(http.get({socketPath:path}),'response');
assert.equal(response.statusCode,200);response.resume();await once(response,'end');server.close();
"#,
    );
}

#[test]
fn oversized_http2_response_resets_stream() {
    run_node_fixture(
        "h2-large",
        r#"
import h2 from 'node:http2';import {once} from 'node:events';import assert from 'node:assert/strict';
const server=h2.createServer((req,res)=>{res.setHeader('large','x'.repeat(65535));res.end()});
server.listen(0);await once(server,'listening');const client=h2.connect('http://localhost:'+server.address().port);
const req=client.request();req.end();const [error]=await once(req,'error');
assert.equal(error.code,'ERR_HTTP2_STREAM_ERROR');assert.equal(req.rstCode,h2.constants.NGHTTP2_FRAME_SIZE_ERROR);client.close();server.close();
"#,
    );
}

#[test]
fn listener_can_rebind_from_close_with_an_accept_pending() {
    run_node_fixture(
        "rebind",
        r#"
import {createServer} from 'node:net';
import {once} from 'node:events';
const server=createServer().listen(0,'127.0.0.1');
await once(server,'listening');
const port=server.address().port;
await new Promise(resolve=>setImmediate(resolve));
await new Promise((resolve,reject)=>server.close(()=>{
    const next=createServer().once('error',reject);
    next.listen(port,'127.0.0.1',()=>next.close(resolve));
}));
"#,
    );
}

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
fn datagram_lists_and_message_port_identity() {
    run_node_fixture(
        "datagram-list",
        r#"
import assert from 'node:assert/strict';
import { Socket } from 'node:dgram';
import { once } from 'node:events';
import * as workers from 'node:worker_threads';
assert.equal(MessageChannel, workers.MessageChannel);
assert.equal(MessagePort, workers.MessagePort);
assert.throws(() => MessageChannel(), {code:'ERR_CONSTRUCT_CALL_REQUIRED'});
assert.throws(() => MessagePort(), {code:'ERR_CONSTRUCT_CALL_INVALID'});
assert.throws(() => new MessagePort(), {code:'ERR_CONSTRUCT_CALL_INVALID'});
const { port1, port2 } = new MessageChannel();
assert.equal(port1.constructor, MessagePort);
assert.throws(() => port1.postMessage(null, [port1]), {name:'DataCloneError',code:25});
port1.postMessage('ok');
assert.equal(workers.receiveMessageOnPort(port2).message, 'ok');
port1.close();
port2.close();
const receiver = Socket('udp4');
const sender = new Socket('udp4');
assert(receiver instanceof Socket);
receiver.bind(0, '127.0.0.1');
await once(receiver, 'listening');
const port = receiver.address().port;
assert.throws(() => sender.send(['a', 1], port), {code:'ERR_INVALID_ARG_TYPE'});
assert.throws(() => sender.send(['a'], 0, 1, port), {code:'ERR_INVALID_ARG_TYPE'});
const data = new Uint8Array([0, 65, 0]);
for (const [msg, expected] of [[['é', Buffer.from('b'), new DataView(data.buffer,1,1)], 'ébA'], [[], '']]) {
    const result = once(receiver, 'message');
    const count = await new Promise((resolve, reject) => sender.send(msg, port, '127.0.0.1', (err,n) => err ? reject(err) : resolve(n)));
    assert.equal(count, Buffer.byteLength(expected));
    assert.equal((await result)[0].toString(), expected);
}
sender.close();
receiver.close();
"#,
    );
}

#[test]
#[cfg(windows)]
fn destroy_disconnected_worker_during_exit() {
    let dir = TempDir::new("worker-exit");
    let entry = dir.write(
        "case.cjs",
        r#"
const cluster = require('node:cluster');
const assert = require('node:assert/strict');
if (cluster.isPrimary) {
  let disconnected = 0, exited = 0;
  for (let i = 0; i < 8; i++) {
    const worker = cluster.fork();
    worker.once('disconnect', () => {
      assert.equal(worker.isConnected(), false);
      disconnected++;
      worker.destroy();
    });
    worker.once('exit', () => { exited++; });
  }
  process.on('exit', () => { assert.equal(disconnected, 8); assert.equal(exited, 8); });
} else {
  cluster.worker.disconnect();
}
"#,
    );
    let out = run(&entry);
    assert!(out.status.success(), "{} {}", stdout(&out), stderr(&out));
}

#[test]
fn http2_closed_transport_releases_session_listeners() {
    let dir = TempDir::new("http2-detach");
    let out = run(&dir.write(
        "detach.cjs",
        r#"
const http2 = require("node:http2");
const net = require("node:net");
const assert = require("node:assert/strict");
const server = http2.createServer();
server.on("session", session => session.destroy());
let transport;
function userDrain() {}
server.on("connection", socket => {
    transport = socket;
    socket.on("drain", userDrain);
});
server.listen(0, "127.0.0.1", () => {
    const client = net.connect(server.address().port, "127.0.0.1");
    client.on("error", e => { if (e.code !== "ECONNRESET") throw e; });
    client.resume();
    client.on("close", () => server.close(() => {
        assert.deepEqual(transport.listeners("drain"), [userDrain]);
        assert.equal(transport.listenerCount("data"), 0);
        console.log("detached");
    }));
});
"#,
    ));
    assert!(out.status.success(), "{}", stderr(&out));
    assert_eq!(stdout(&out).trim(), "detached");
}

#[test]
fn stolen_locks_reject_before_callback_completion_can_win() {
    run_node_fixture(
        "lock-steal",
        r#"
import assert from "node:assert/strict";
import {locks} from "node:worker_threads";
const original = locks.request("race", async () => 1);
const rejected = assert.rejects(original, {name: "AbortError"});
assert.equal(await locks.request("race", {steal:true}, () => 2), 2);
await rejected;
const holders = [0,1].map(() => assert.rejects(
    locks.request("shared", {mode:"shared"}, () => new Promise(()=>{})),
    {name:"AbortError"}
));
await locks.request("shared", {steal:true}, () => {});
await Promise.all(holders);
assert.equal((await locks.query()).held.length, 0);
console.log("node-ok");
"#,
    );
}
