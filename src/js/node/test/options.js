import { invalidArgValue } from "../errors.js";
import {
    validateObject,
    validateArray,
    validateBoolean,
    validateInteger,
    validateString,
    validateFunction,
    validateAbortSignal,
} from "../validators.js";

export function validateRun(options) {
    for (const key of ["forceExit", "watch", "coverage", "only"]) {
        if (options[key] !== undefined) validateBoolean(options[key], "options." + key);
    }
    if (options.signal !== undefined) validateAbortSignal(options.signal, "options.signal");
    if (options.cwd !== undefined) validateString(options.cwd, "options.cwd");
    if (options.setup !== undefined) validateFunction(options.setup, "options.setup");
    if (options.globalSetupPath !== undefined)
        validateString(options.globalSetupPath, "options.globalSetupPath");
    if (options.concurrency !== undefined && typeof options.concurrency !== "boolean")
        validateInteger(options.concurrency, "options.concurrency", 1);
    if (options.env !== undefined) {
        validateObject(options.env, "options.env");
        if (options.isolation === "none")
            throw invalidArgValue(
                "options.env",
                options.env,
                "is not supported with isolation='none'"
            );
    }
    if (options.watch && options.forceExit)
        throw invalidArgValue("options.forceExit", true, "is not supported with watch mode");
    if (options.shard !== undefined) {
        validateObject(options.shard, "options.shard");
        const { index, total } = options.shard;
        validateInteger(total, "options.shard.total", 1);
        validateInteger(index, "options.shard.index", 1, total);
        if (options.watch)
            throw invalidArgValue("options.shard", true, "shards not supported with watch mode");
    }
    for (const key of ["files", "globPatterns", "argv", "execArgv"]) {
        const list = options[key];
        if (list === undefined) continue;
        validateArray(list, "options." + key);
        list.forEach((value, i) => validateString(value, "options." + key + "[" + i + "]"));
    }
    if (options.files && options.globPatterns)
        throw invalidArgValue(
            "options.globPatterns",
            options.globPatterns,
            "cannot be used with 'options.files'"
        );
    for (const key of ["lineCoverage", "branchCoverage", "functionCoverage"]) {
        if (options[key] !== undefined) validateInteger(options[key], "options." + key, 0, 100);
    }
    for (const key of ["coverageIncludeGlobs", "coverageExcludeGlobs"]) {
        const value = options[key];
        if (value === undefined || typeof value === "string") continue;
        validateArray(value, "options." + key);
        value.forEach((pattern, index) =>
            validateString(pattern, "options." + key + "[" + index + "]")
        );
    }
}
