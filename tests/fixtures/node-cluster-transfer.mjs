import assert from "node:assert/strict";
import cluster from "node:cluster";
import domain from "node:domain";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

if (cluster.isPrimary) {
    const socketPath = path.join(os.tmpdir(), "nanojs-cluster-" + process.pid + ".sock");
    cluster.setupPrimary({
        stdio: ["inherit", "inherit", "inherit", "ipc", "pipe"],
        serialization: "advanced",
    });
    const worker = cluster.fork({ TEST_SOCKET_PATH: socketPath });
    const exit = once(worker, "exit");
    const pipe = worker.process.stdio[4];
    const echoed = once(pipe, "data");
    pipe.write("extra");
    await once(worker, "listening");
    assert.equal((await echoed)[0].toString(), "extra");

    const reply = await new Promise((resolve, reject) => {
        http.get({ socketPath, path: "/", agent: false }, res => {
            let body = "";
            res.on("data", chunk => body += chunk);
            res.on("end", () => resolve(body));
        }).on("error", reject);
    });
    assert.equal(reply, "unix");

    const server = net.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const connected = once(server, "connection");
    const client = net.connect(server.address().port, "127.0.0.1");
    const received = once(client, "data");
    const [socket] = await connected;
    const message = { bytes: new Uint8Array([1, 2]), number: 42n };
    message.self = message;
    const returned = once(worker, "message");
    worker.send(message, socket);
    const [copy, handle] = await returned;
    assert.equal(copy.self, copy);
    assert.equal(copy.number, 42n);
    assert.equal(copy.bytes[1], 2);
    assert(handle instanceof net.Socket);
    handle.end("roundtrip");
    assert.equal((await received)[0].toString(), "roundtrip");
    client.destroy();
    server.close();
    worker.disconnect();
    assert.deepEqual(await exit, [0, null]);
    assert.equal(fs.existsSync(socketPath), false);
    process.stdout.write("cluster-transfer-ok\n");
} else {
    const d = domain.create();
    const emitter = d.run(() => {
        assert.equal(domain.active, d);
        assert.equal(process.domain, d);
        return new EventEmitter();
    });
    const problem = new Error("test");
    let caught;
    d.on("error", error => caught = error);
    emitter.emit("error", problem);
    assert.equal(caught, problem);
    const pipe = new net.Socket({ fd: 4 });
    pipe.unref();
    pipe.on("data", chunk => pipe.write(chunk));
    process.on("message", (data, socket) => {
        assert.equal(data.self, data);
        assert(socket instanceof net.Socket);
        process.send(data, socket);
    });
    http.createServer((req, res) => {
        assert.equal(req.socket.remoteAddress, undefined);
        res.end("unix");
    }).listen(process.env.TEST_SOCKET_PATH);
}
