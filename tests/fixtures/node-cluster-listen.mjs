import cluster from "node:cluster";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";

const host = "127.0.0.1";
const policy = process.argv[2];
const useHttp = policy === "rr";
if (cluster.isPrimary) {
    cluster.schedulingPolicy = useHttp ? cluster.SCHED_RR : cluster.SCHED_NONE;
    const workers = [cluster.fork(), cluster.fork()];
    const exits = workers.map(worker => once(worker, "exit"));
    const [[a], [b]] = await Promise.all(workers.map(worker => once(worker, "listening")));
    assert.equal(a.address, host);
    assert.equal(a.addressType, 4);
    assert(a.port > 0);
    assert.deepEqual(a, b);
    const ids = [];
    for (let i = 0; i < 4; i++) {
        const text = await new Promise((resolve, reject) => {
            function collect(stream) {
                let result = "";
                stream.on("data", chunk => result += chunk);
                stream.on("end", () => resolve(result));
                stream.on("error", reject);
            }
            if (useHttp) {
                http.get({ host, port: a.port, agent: false }, collect).on("error", reject);
            } else {
                collect(net.connect(a.port, host));
            }
        });
        assert(cluster.workers[text]);
        ids.push(text);
    }
    if (useHttp) {
        assert.notEqual(ids[0], ids[1]);
        assert.deepEqual(ids.slice(0, 2), ids.slice(2));
    }
    await new Promise(resolve => cluster.disconnect(resolve));
    assert.deepEqual(cluster.workers, {});
    for (const exit of exits) assert.deepEqual(await exit, [0, null]);
    const probe = net.createServer().listen(a.port, host);
    await once(probe, "listening");
    probe.close();
    process.stdout.write("cluster-listen-ok\n");
} else {
    const id = String(cluster.worker.id);
    const server = useHttp
        ? http.createServer((req, res) => res.end(id))
        : net.createServer(socket => socket.end(id));
    let closed = false;
    server.on("close", () => closed = true);
    cluster.worker.on("disconnect", () => assert(closed));
    server.listen(0, host);
}
