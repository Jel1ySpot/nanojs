import { validateImporter } from "./imports.js";
import { invalidArgType, invalidArgValue } from "../errors.js";
import {
    validateObject,
    validateString,
    validateBoolean,
    validateUint32,
    validateInt32,
} from "../validators.js";
export const contextHandles = new WeakMap();
export function isContext(value) {
    validateObject(value, "object", { allowArray: true });
    return contextHandles.has(value);
}
export function checkCode(code) {
    validateString(code, "code");
}
export function checkSandbox(sandbox) {
    validateObject(sandbox, "contextObject", { allowArray: true });
}
export function checkInteger(name, value) {
    validateInt32(value, name);
    return value;
}
export function validateCache(options) {
    if (options.cachedData !== undefined && !ArrayBuffer.isView(options.cachedData))
        throw invalidArgType(
            "options.cachedData",
            ["Buffer", "TypedArray", "DataView"],
            options.cachedData
        );
    if (options.produceCachedData !== undefined)
        validateBoolean(options.produceCachedData, "options.produceCachedData");
}
export function contextOptions(options = {}) {
    validateObject(options, "options");
    for (const name of ["name", "origin"])
        if (options[name] !== undefined) validateString(options[name], "options." + name);
    if (options.microtaskMode !== undefined && options.microtaskMode !== "afterEvaluate")
        throw invalidArgValue("options.microtaskMode", options.microtaskMode);
    if (options.codeGeneration !== undefined) {
        validateObject(options.codeGeneration, "options.codeGeneration");
        for (const key of ["strings", "wasm"])
            if (options.codeGeneration[key] !== undefined)
                validateBoolean(options.codeGeneration[key], "options.codeGeneration." + key);
    }
    return options;
}
const names = ["filename", "contextName", "contextOrigin"];
const offsets = ["lineOffset", "columnOffset"];
const switches = ["displayErrors", "breakOnSigint"];
export function normalizeOptions(options = {}, filenameAllowed = true) {
    if (filenameAllowed && typeof options === "string") options = { filename: options };
    validateObject(options, "options");
    const normalized = {};
    if (options.importModuleDynamically !== undefined)
        normalized.importModuleDynamically = validateImporter(options.importModuleDynamically);
    for (let i = 0; i < names.length; i++) {
        const key = names[i];
        if (options[key] === undefined) continue;
        validateString(options[key], "options." + key);
        normalized[key] = options[key];
    }
    if (normalized.filename?.includes("\0"))
        throw invalidArgValue(
            "options.filename",
            normalized.filename,
            "must not contain null bytes"
        );
    for (let i = 0; i < offsets.length; i++) {
        const key = offsets[i];
        if (options[key] !== undefined)
            normalized[key] = checkInteger("options." + key, options[key]);
    }
    if (options.timeout !== undefined) {
        validateUint32(options.timeout, "options.timeout", true);
        normalized.timeout = options.timeout;
    }
    for (let i = 0; i < switches.length; i++) {
        const key = switches[i];
        if (options[key] !== undefined) {
            validateBoolean(options[key], "options." + key);
            normalized[key] = options[key];
        }
    }
    validateCache(options);
    return normalized;
}
