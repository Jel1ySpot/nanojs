import { getBuiltin, loadedBuiltin } from "../registry.js";
import { displayError, displayFrames } from "./stack_trace.js";
import runtime from "njs:native/runtime";

function indent(text, depth) {
    return text.replaceAll("\n", "\n" + "  ".repeat(depth));
}

function details(error, seen) {
    if (seen.has(error)) return "[Circular]";
    const inspect = (value) =>
        getBuiltin("util").inspect(value, { customInspect: false, getters: false });
    const assertion = loadedBuiltin("assert") ?? loadedBuiltin("assert/strict");
    if (
        typeof assertion?.AssertionError === "function" &&
        error instanceof assertion.AssertionError
    ) {
        const render = assertion.AssertionError.prototype[Symbol.for("nodejs.util.inspect.custom")];
        return displayFrames(render.call(error));
    }
    const text = displayError(error);
    const fields = [];
    for (const key of ["code", "permission", "resource"]) {
        const value = Object.getOwnPropertyDescriptor(error, key)?.value;
        if (typeof value === "string")
            fields.push(key + ": " + (key === "resource" ? JSON.stringify(value) : inspect(value)));
    }
    const errors = Object.getOwnPropertyDescriptor(error, "errors")?.value;
    if (Array.isArray(errors)) {
        seen.add(error);
        const items = [];
        if (seen.size <= 8) {
            for (let i = 0; i < Math.min(errors.length, 100); ++i) {
                const item = Object.getOwnPropertyDescriptor(errors, i)?.value;
                items.push(Error.isError(item) ? details(item, seen) : inspect(item));
            }
        }
        if (items.length < errors.length)
            items.push(`... ${errors.length - items.length} more items`);
        seen.delete(error);
        fields.push(
            "[errors]: " + (items.length ? "[\n  " + indent(items.join(",\n"), 1) + "\n]" : "[]")
        );
    }
    return fields.length ? text + " {\n  " + indent(fields.join(",\n"), 1) + "\n}" : text;
}

export function enhanceError(error) {
    if (!Error.isError(error) || !Object.isExtensible(error)) return;
    const descriptor = Object.getOwnPropertyDescriptor(error, "stack");
    if (descriptor && !descriptor.writable) return;
    if (
        typeof Object.getOwnPropertyDescriptor(error, "code")?.value !== "string" &&
        !(error instanceof AggregateError)
    )
        return;
    error.stack = details(error, new Set());
}

function colorStack(text) {
    const gray = (value) => "\x1b[90m" + value + "\x1b[39m";
    let cwd;
    try {
        cwd = process.cwd() + "/";
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    return text.replace(/^    at .+$/gm, (line) => {
        if (/^    at (?:.*? \()?node:/.test(line)) return gray(line);
        if (!cwd || !line.endsWith(")")) return line;
        const start = line.indexOf("(" + cwd);
        if (start < 0) return line;
        const end = start + cwd.length + 1;
        return (
            line.slice(0, start) + gray(line.slice(start, end)) + line.slice(end, -1) + gray(")")
        );
    });
}

runtime.setHook("displayError", (error) => {
    const text = displayError(error).replace(
        /^    at <anonymous> \((.+:\d+:\d+)\)$/gm,
        "    at $1"
    );
    if (Error.stackTraceLimit === 0 && !text.includes("\n")) return "[" + text + "]";
    const color = process.env.FORCE_COLOR;
    return color !== undefined && color !== "0" && color !== "false" ? colorStack(text) : text;
});
