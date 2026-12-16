import native from "njs:native/worker_threads";
import { getBuiltin } from "../../registry.js";
import { codedError } from "../errors.js";
import { validateObject, validateNumber } from "../validators.js";
import { Buffer } from "../buffer.js";
import runtime from "njs:native/runtime";

export function workerPerformance(id) {
    return {
        eventLoopUtilization: (first, second) =>
            runtime
                .load("node/perf_hooks/timing.js")
                .utilization(native.workerStats(id), first, second),
    };
}
export function cpuUsage(id, previous) {
    if (previous) {
        validateObject(previous, "prevValue");
        for (const name of ["user", "system"]) {
            validateNumber(previous[name], "prevValue." + name);
            if (!(previous[name] >= 0 && previous[name] <= Number.MAX_SAFE_INTEGER))
                throw codedError(
                    "ERR_OUT_OF_RANGE",
                    "The value of prevValue." + name + " is out of range",
                    RangeError
                );
        }
    }
    return native.control(id, "cpu").then((text) => {
        const stats = JSON.parse(text);
        if (previous) {
            stats.user -= previous.user;
            stats.system -= previous.system;
        }
        return stats;
    });
}
export function heapSnapshot(id, options) {
    if (options !== undefined) validateObject(options, "options");
    return native.control(id, "snapshot").then((data) => {
        const { Readable } = getBuiltin("node:stream");
        const stream = new Readable({ read() {} });
        stream.push(Buffer.from(data));
        stream.push(null);
        return stream;
    });
}
export async function serviceRequests() {
    for (;;) {
        const request = await native.readControl();
        if (!request) return;
        try {
            switch (request.operation) {
                case "cpu":
                    request.reply(JSON.stringify(process.threadCpuUsage()), null);
                    break;
                case "heap":
                    request.reply(JSON.stringify(getBuiltin("node:v8").getHeapStatistics()), null);
                    break;
                case "snapshot": {
                    const stream = getBuiltin("node:v8").getHeapSnapshot();
                    const chunks = [];
                    for await (const chunk of stream) chunks.push(chunk);
                    request.reply(Buffer.concat(chunks).toString(), null);
                    break;
                }
                default:
                    throw codedError("ERR_INVALID_ARG_VALUE", "Unknown worker request");
            }
        } catch (error) {
            request.reply(error.message, error.code ?? "ERR_OPERATION_FAILED");
        }
    }
}
