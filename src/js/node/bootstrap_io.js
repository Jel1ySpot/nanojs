import { lazyGlobal } from "../globals.js";
import { getBuiltin } from "../registry.js";
import runtime from "njs:native/runtime";
import "./timer_refs.js";
import "./process_ipc.js";
import { clusterIO } from "./ipc.js";

// Cluster must announce the worker even when its entry never imports cluster.
if (process.argv[1] && Object.hasOwn(process.env, "NODE_UNIQUE_ID")) {
    clusterIO.workerId = Number(process.env.NODE_UNIQUE_ID);
    delete process.env.NODE_UNIQUE_ID;
    getBuiltin("cluster");
}

for (const name of ["MessageChannel", "MessagePort"]) {
    lazyGlobal(name, () => getBuiltin("node:worker_threads")[name]);
}
lazyGlobal("MessageEvent", () => runtime.load("messaging.js").MessageEvent);
