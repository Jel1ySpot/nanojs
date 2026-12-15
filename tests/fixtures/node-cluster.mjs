import assert from "node:assert/strict";
import cluster, { Worker, isPrimary, isMaster, isWorker } from "node:cluster";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

assert.equal(cluster, createRequire(import.meta.url)("cluster"));
assert.equal(cluster, process.getBuiltinModule("node:cluster"));
assert(cluster instanceof EventEmitter);
assert.equal(isPrimary, isMaster);
assert.equal(isWorker, !isPrimary);
assert.equal(process.env.NODE_UNIQUE_ID, undefined);

if (isPrimary) {
    assert.equal(cluster.setupPrimary, cluster.setupMaster);
    assert.equal(cluster.worker, undefined);
    assert.deepEqual(cluster.workers, {});
    assert.deepEqual(cluster.settings, {});
    assert.equal(cluster.SCHED_NONE, 1);
    assert.equal(cluster.SCHED_RR, 2);
    assert.equal(Worker().id, 0);
    const events = [];
    for (const name of ["setup", "fork", "online", "message", "disconnect", "exit"]) {
        cluster.on(name, (value) => {
            if (name === "setup") assert.equal(value.exec, process.argv[1]);
            else assert.equal(value, worker);
            events.push(name);
        });
    }
    cluster.setupMaster({ args: ["child"] });
    const settings = cluster.settings;
    const worker = cluster.fork({ TEST_CLUSTER: "ok" });
    assert.notEqual(cluster.settings, settings);
    assert.equal(cluster.settings.silent, false);
    assert.equal(worker, cluster.workers[1]);
    assert(worker instanceof Worker);
    assert(worker instanceof EventEmitter);
    assert.equal(worker.state, "none");
    assert.equal(worker.exitedAfterDisconnect, undefined);
    assert.equal(worker.isConnected(), true);
    assert.equal(worker.isDead(), false);
    assert.notEqual(worker.process.pid, process.pid);
    assert.deepEqual(events, []);
    let sent = false;
    const exited = new Promise((resolve, reject) => {
        worker.on("error", reject);
        worker.on("online", () => {
            assert.equal(worker.state, "online");
            assert(worker.send({ act: "disconnect", data: 42 }, (error) => {
                assert.ifError(error);
                sent = true;
            }));
        });
        worker.on("message", (msg) => {
            assert.deepEqual(msg, [42, 1, worker.process.pid]);
            assert.equal(worker.disconnect(), worker);
            assert.equal(worker.exitedAfterDisconnect, true);
            assert.deepEqual(cluster.workers, {});
        });
        worker.on("disconnect", () => assert.equal(worker.isConnected(), false));
        worker.on("exit", (code, signal) => {
            assert.equal(worker.state, "dead");
            assert(worker.isDead());
            assert.equal(worker.exitedAfterDisconnect, true);
            assert.equal(code, 0);
            assert.equal(signal, null);
            resolve();
        });
    });
    await exited;
    assert(sent);
    assert.deepEqual(events, ["setup", "setup", "fork", "online", "message", "disconnect", "exit"]);
    let sync = true;
    const empty = new Promise((resolve) => cluster.disconnect(() => {
        assert.equal(sync, false);
        resolve();
    }));
    sync = false;
    await empty;
    process.stdout.write("cluster-ok\n");
} else {
    const worker = cluster.worker;
    assert(worker instanceof Worker);
    assert.equal(worker.process, process);
    assert.equal(worker.state, "online");
    assert.equal(cluster.fork, undefined);
    assert.equal(cluster.workers, undefined);
    assert.equal(process.argv[2], "child");
    assert.equal(process.env.TEST_CLUSTER, "ok");
    worker.on("message", (msg) => worker.send([msg.data, worker.id, process.pid]));
    worker.on("disconnect", () => assert(worker.exitedAfterDisconnect));
}
