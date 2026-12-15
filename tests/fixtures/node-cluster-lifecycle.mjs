import cluster from "node:cluster";
import assert from "node:assert/strict";
import { once } from "node:events";
import dgram from "node:dgram";
import net from "node:net";
import http from "node:http";

const host = "127.0.0.1";
if (cluster.isPrimary) {
    const server = net.createServer().listen(0, host);
    await once(server, "listening");
    const busy = cluster.fork({ BUSY_PORT: server.address().port });
    const failed = once(busy, "exit");
    assert.deepEqual((await once(busy, "message"))[0], { code: "EADDRINUSE" });
    assert.deepEqual(await failed, [0, null]);
    assert(busy.exitedAfterDisconnect);
    server.close();

    const cancelled = cluster.fork({ CANCEL_LISTEN: 1 });
    const stopped = once(cancelled, "exit");
    cancelled.once("online", () => cancelled.disconnect());
    assert.deepEqual(await stopped, [0, null]);
    assert(cancelled.exitedAfterDisconnect);

    const killed = cluster.fork({ WAIT_FOR_SIGNAL: 1 });
    const exit = once(killed, "exit");
    await once(killed, "online");
    killed.kill("SIGKILL");
    assert.deepEqual(await exit, [null, "SIGKILL"]);
    assert.equal(killed.exitedAfterDisconnect, false);
    assert.equal(killed.isConnected(), false);
    assert(killed.isDead());

    const workers = [cluster.fork(), cluster.fork()];
    const exits = workers.map(w => once(w, "exit"));
    const [[a], [b]] = await Promise.all(workers.map(w => once(w, "listening")));
    assert.deepEqual(a, b);
    assert.equal(a.addressType, "udp4");
    const socket = dgram.createSocket("udp4");
    const received = once(cluster, "message");
    socket.send(Buffer.from("packet"), a.port, host);
    const [worker, message] = await received;
    assert(workers.includes(worker));
    assert.equal(message, "packet");
    socket.close();
    await new Promise(resolve => cluster.disconnect(resolve));
    for (const result of exits) assert.deepEqual(await result, [0, null]);
    assert.deepEqual(cluster.workers, {});
    process.stdout.write("cluster-lifecycle-ok\n");
} else if (process.env.BUSY_PORT) {
    const server = net.createServer();
    server.once("error", error => {
        cluster.worker.send({ code: error.code });
        cluster.worker.disconnect();
    });
    server.listen(Number(process.env.BUSY_PORT), host);
} else if (process.env.CANCEL_LISTEN) {
    http.createServer().listen(0, host);
} else if (!process.env.WAIT_FOR_SIGNAL) {
    const socket = dgram.createSocket("udp4");
    socket.on("message", data => cluster.worker.send(data.toString()));
    socket.bind(0, host);
}
