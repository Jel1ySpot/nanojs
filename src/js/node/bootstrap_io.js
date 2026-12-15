import { lazyGlobal } from "../globals.js";
import { getBuiltin } from "../registry.js";
import runtime from "njs:native/runtime";
import "./timer_refs.js";
import "./process_ipc.js";

for (const name of ["MessageChannel", "MessagePort"]) {
    lazyGlobal(name, () => getBuiltin("node:worker_threads")[name]);
}
lazyGlobal("MessageEvent", () => runtime.load("messaging.js").MessageEvent);
