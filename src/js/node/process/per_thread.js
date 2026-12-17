import runtime from "njs:native/runtime";
import native from "njs:native/std";
import { check as checkPermission } from "../permission.js";
import { codedError, invalidArgValue } from "../errors.js";
import { validateString, validateArray, validateObject } from "../validators.js";
export function execve(file, args, env = process.env) {
    if (runtime.workerEnv)
        throw codedError(
            "ERR_WORKER_UNSUPPORTED_OPERATION",
            "process.execve() is not supported in workers",
            TypeError
        );
    if (process.platform === "win32")
        throw codedError(
            "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
            "process.execve is unavailable on Windows",
            TypeError
        );
    validateString(file, "execPath");
    checkPermission("child", file);
    validateArray(args, "args");
    validateObject(env, "env");
    for (const [i, arg] of args.entries())
        if (typeof arg !== "string" || arg.includes("\0"))
            throw invalidArgValue("args[" + i + "]", arg, "must be a string without null bytes");
    const pairs = Object.entries(env).map(([k, v]) => {
        if (k.includes("\0") || typeof v !== "string" || v.includes("\0"))
            throw invalidArgValue(
                "env",
                env,
                "must be an object with string keys and values without null bytes"
            );
        return k + "=" + v;
    });
    try {
        return native.process._execve(file, args, pairs);
    } catch (error) {
        error.message = "process.execve failed with error code " + error.code;
        throw error;
    }
}
