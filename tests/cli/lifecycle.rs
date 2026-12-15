use super::common::*;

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
