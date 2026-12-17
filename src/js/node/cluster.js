import { primaryServers, workerServers } from "./cluster_servers.js";
import EventEmitter from "./events.js";
import { getBuiltin } from "../registry.js";
import { codedError } from "./errors.js";
import { clusterIO, onControl, sendControl } from "./ipc.js";

function Worker(options) {
    if (!(this instanceof Worker)) return new Worker(options);
    EventEmitter.call(this);
    Object.defineProperty(this, "_captureRejections", { enumerable: false });
    this.exitedAfterDisconnect = undefined;
    this.state = options?.state || "none";
    this.id = options?.id | 0;
    if (options?.process) {
        this.process = options.process;
        this.process.on("error", (...args) => this.emit("error", ...args));
        this.process.on("message", (message, handle) => this.emit("message", message, handle));
    }
}

Object.setPrototypeOf(Worker, EventEmitter);
Object.setPrototypeOf(Worker.prototype, EventEmitter.prototype);
Worker.prototype.send = function (...args) {
    return this.process.send(...args);
};
Worker.prototype.kill = function (...args) {
    this.destroy(...args);
};
Worker.prototype.isDead = function () {
    return this.process.exitCode != null || this.process.signalCode != null;
};
Worker.prototype.isConnected = function () {
    return this.process.connected;
};

const cluster = new EventEmitter();
Object.defineProperty(cluster, "_captureRejections", { enumerable: false });
const isWorker = clusterIO.workerId !== undefined || Object.hasOwn(process.env, "NODE_UNIQUE_ID");
Object.assign(cluster, { isWorker, isPrimary: !isWorker, isMaster: !isWorker, Worker });

function setupPrimaryProcess() {
    const policy = process.env.NODE_CLUSTER_SCHED_POLICY;
    const SCHED_NONE = 1;
    const SCHED_RR = 2;
    let servers;
    let nextId = 1;
    Object.assign(cluster, {
        workers: {},
        settings: {},
        SCHED_NONE,
        SCHED_RR,
        schedulingPolicy:
            policy === "none" || (policy !== "rr" && process.platform === "win32")
                ? SCHED_NONE
                : SCHED_RR,
    });

    cluster.setupMaster = cluster.setupPrimary = function (options) {
        const settings = {
            args: process.argv.slice(2),
            exec: process.argv[1],
            execArgv: process.execArgv,
            silent: false,
            ...cluster.settings,
            ...options,
        };
        if (!servers) {
            const value = cluster.schedulingPolicy;
            if (value !== SCHED_NONE && value !== SCHED_RR)
                throw codedError(
                    "ERR_INTERNAL_ASSERTION",
                    "Bad cluster.schedulingPolicy: " + value
                );
            servers = primaryServers(value === SCHED_RR);
        }
        cluster.settings = settings;
        process.nextTick(() => cluster.emit("setup", settings));
    };

    cluster.fork = function (env) {
        cluster.setupPrimary();
        const id = nextId++;
        const { exec, args, cwd, execArgv, silent, stdio, serialization, uid, gid, inspectPort } =
            cluster.settings;
        if (inspectPort === null)
            throw codedError("ERR_SOCKET_BAD_PORT", "Invalid inspectPort", RangeError);
        if (Array.isArray(stdio) && !stdio.includes("ipc"))
            throw codedError(
                "ERR_CHILD_PROCESS_IPC_REQUIRED",
                "Forked processes must have an IPC channel, missing value 'ipc' in options.stdio"
            );
        const child = getBuiltin("child_process").fork(exec, args, {
            env: { ...process.env, ...env, NODE_UNIQUE_ID: String(id) },
            cwd,
            execArgv,
            silent,
            stdio,
            serialization,
            uid,
            gid,
        });
        const worker = new Worker({ id, process: child });
        cluster.workers[id] = worker;
        const emit = (event, ...args) => {
            worker.emit(event, ...args);
            cluster.emit(event, worker, ...args);
        };
        worker.on("message", (message, handle) => cluster.emit("message", worker, message, handle));
        if (child.connected)
            onControl(child, (message) => {
                switch (message.act) {
                    case "online":
                        worker.state = "online";
                        emit("online");
                        break;
                    case "listen":
                        if (!worker.exitedAfterDisconnect)
                            servers
                                .listen(worker, message)
                                .catch((error) => worker.emit("error", error));
                        break;
                    case "ack":
                        servers.acknowledge(worker, message);
                        break;
                    case "close":
                        servers.remove(worker, message.request);
                        break;
                    case "listening": {
                        servers.listening(worker, message.request);
                        const { addressType, address, port, fd } = message;
                        worker.state = "listening";
                        emit("listening", { addressType, address, port, fd });
                        break;
                    }
                    case "exiting":
                        worker.exitedAfterDisconnect = true;
                        break;
                }
            });
        else child.once("error", () => delete cluster.workers[id]);

        // The OS wait can finish before the final IPC frame has been read.
        function exit(code, signal) {
            delete cluster.workers[id];
            worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect;
            worker.state = "dead";
            emit("exit", code, signal);
        }
        child.once("exit", (code, signal) => {
            if (child.connected) child.once("disconnect", () => exit(code, signal));
            else exit(code, signal);
        });
        child.once("disconnect", () => {
            servers.remove(worker);
            if (worker.isDead()) delete cluster.workers[id];
            worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect;
            worker.state = "disconnected";
            emit("disconnect");
        });
        process.nextTick(() => cluster.emit("fork", worker));
        return worker;
    };
    Worker.prototype.destroy = function (signal) {
        this.process.kill(signal || "SIGTERM");
    };
    Worker.prototype.disconnect = function () {
        if (!this.exitedAfterDisconnect && this.isConnected()) {
            this.exitedAfterDisconnect = true;
            sendControl(this.process, { act: "disconnect" });
        }
        servers?.remove(this);
        delete cluster.workers[this.id];
        return this;
    };
    cluster.disconnect = function (callback) {
        const active = Object.values(cluster.workers).filter((worker) => worker.isConnected());
        let pending = active.length;
        if (!pending && typeof callback === "function") process.nextTick(callback);
        for (const worker of active) {
            if (typeof callback === "function")
                worker.once("disconnect", () => {
                    if (--pending === 0) process.nextTick(callback);
                });
            worker.disconnect();
        }
    };
}

function setupWorkerProcess() {
    const id = clusterIO.workerId;
    if (id === undefined) {
        cluster.worker = null;
        return;
    }
    const worker = new Worker({ id, process, state: "online" });
    cluster.worker = worker;
    const servers = workerServers(worker, cluster);
    process.once("disconnect", () => {
        worker.emit("disconnect");
        if (!worker.exitedAfterDisconnect || worker.state === "destroying") process.exit(0);
    });
    function disconnect(destroy) {
        if (worker.state === "destroying") return;
        if (destroy && !process.connected) process.exit(0);
        if (worker.exitedAfterDisconnect && !destroy) return;
        worker.exitedAfterDisconnect = true;
        worker.state = destroy ? "destroying" : "disconnecting";
        const finish = () => {
            sendControl(process, { act: "exiting" });
            process.disconnect();
        };
        if (destroy) finish();
        else servers.closeAll(finish);
    }
    Worker.prototype.disconnect = function () {
        disconnect(false);
        return this;
    };
    Worker.prototype.destroy = function () {
        disconnect(true);
    };
    if (!process.connected) return;
    onControl(process, (message) => {
        if (message.act === "disconnect") disconnect(false);
        else if (message.act === "bound" || message.act === "connection") servers.receive(message);
    });
    sendControl(process, { act: "online" });
}

if (isWorker) setupWorkerProcess();
else setupPrimaryProcess();

export default cluster;
