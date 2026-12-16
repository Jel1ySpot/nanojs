import runtime from "njs:native/runtime";
import { getBuiltin } from "../../../registry.js";
import { codedError } from "../../errors.js";
import { enableCompileCache } from "../../module/compile_cache.js";

export function prepareExecution() {
    runtime.debugEnv = process.env.NODE_DEBUG || "";
    if (runtime.collectCycles) {
        Object.defineProperty(globalThis, "gc", {
            enumerable: true,
            writable: true,
            value: function gc(options) {
                if (options?.execution === "async")
                    return Promise.resolve().then(runtime.collectCycles);
                runtime.collectCycles();
            },
        });
    }
    const signal = runtime.heapSnapshotSignal;
    if (signal !== undefined && !runtime.workerEnv && !runtime.internalLoader) {
        if (
            !Object.hasOwn(getBuiltin("os").constants.signals, signal) ||
            signal === "SIGKILL" ||
            signal === "SIGSTOP"
        )
            throw codedError("ERR_UNKNOWN_SIGNAL", "Unknown signal: " + signal, TypeError);
        process.on(signal, () => getBuiltin("v8").writeHeapSnapshot());
    }
    if (process.env.NODE_V8_COVERAGE)
        process.emitWarning("The inspector is disabled, coverage could not be collected");
    const cache = process.env.NODE_COMPILE_CACHE;
    if (cache) enableCompileCache(cache);
    if (!runtime.workerEnv && process.env.NODE_CHANNEL_FD !== undefined) {
        process.emitWarning(
            "Node IPC framing is unavailable; use nanojs child_process.fork() for IPC"
        );
        delete process.env.NODE_CHANNEL_FD;
    }
}
