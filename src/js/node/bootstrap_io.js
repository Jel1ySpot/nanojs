import { lazyGlobal } from "../globals.js";
import { getBuiltin } from "../registry.js";
import runtime from "njs:native/runtime";
import "./timer_refs.js";
import "./process_ipc.js";
import { clusterIO } from "./ipc.js";
import { cjsHooks, path } from "../core.js";
if (process.env.WATCH_REPORT_DEPENDENCIES === "1" && (runtime.workerEnv || process.connected)) {
    const seen = new Set();
    const report = (filename) => {
        if (!path.isAbsolute(filename) || seen.has(filename)) return;
        seen.add(filename);
        if (runtime.workerEnv) runtime.reportDependency(filename);
        else if (process.connected) process.send({ "watch:require": [filename] });
    };
    cjsHooks.reportDependency = report;
    runtime.setHook("reportDependency", report);
    if (process.argv[1]) report(runtime.entry);
}

// Cluster must announce the worker even when its entry never imports cluster.
const workerId = process.env.NODE_UNIQUE_ID;
if (process.argv[1] && workerId !== undefined) {
    clusterIO.workerId = Number(workerId);
    delete process.env.NODE_UNIQUE_ID;
    getBuiltin("cluster");
}

for (const name of ["MessageChannel", "MessagePort", "BroadcastChannel"]) {
    lazyGlobal(name, () => getBuiltin("node:worker_threads")[name]);
}
lazyGlobal("MessageEvent", () => runtime.load("messaging.js").MessageEvent);
