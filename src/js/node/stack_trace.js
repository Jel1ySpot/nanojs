import runtime from "njs:native/runtime";
import {
    findSourceMap,
    getSourceMapsSupport,
    mappedExcerpt,
    stackMapping,
} from "./module/source_map_cache.js";
import url from "./url.js";
import { getBuiltin } from "../registry.js";
import { getErrorEventOrigin } from "./events.js";

runtime.setHook("inspectThrown", (value) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function"))
        return { text: typeof value === "symbol" ? "" : String(value), hint: true };
    if (!runtime.isProxy(value)) {
        for (const key of ["name", "stack"]) {
            if (Object.getOwnPropertyDescriptor(value, key)?.get)
                return { text: "[object Object]", hint: true };
        }
    }
    return {
        text: getBuiltin("util").inspect(value, { customInspect: false, getters: false }),
        hint: false,
    };
});

const mappedOrigins = new WeakMap();
runtime.setHook("mappedRejection", (error) => {
    const origin = mappedOrigins.get(error);
    if (!origin) return;
    const excerpt = mappedExcerpt(origin.file, origin.line, origin.column);
    if (excerpt) return excerpt + "\n" + displayError(error);
});
const nativeErrors = new WeakMap();
export function rememberDiagnostic(error, text) {
    nativeErrors.set(error, text);
}
runtime.setHook("errorDiagnostic", (error) => {
    const origin = getErrorEventOrigin(error);
    const diagnostic = nativeErrors.get(error);
    if (!origin)
        return diagnostic === undefined ? undefined : { text: diagnostic, hasExcerpt: true };
    const emitter = origin.name ? " on " + origin.name + " instance" : "";
    return {
        text:
            (diagnostic ?? displayError(error)) +
            "\nEmitted 'error' event" +
            emitter +
            " at:\n" +
            displayFrames(origin.stack).replace(
                /^    at <anonymous> \((.+:\d+:\d+)\)$/gm,
                "    at $1"
            ),
        hasExcerpt: diagnostic !== undefined,
    };
});

function mappedFrame(frame, caller) {
    const file = frame?.getFileName?.();
    const support = getSourceMapsSupport();
    if (
        !file ||
        file.startsWith("njs:") ||
        !support.enabled ||
        (!support.nodeModules && file.includes("/node_modules/"))
    )
        return String(frame);
    const map = findSourceMap(file);
    const entry = map?.findEntry(frame.getLineNumber() - 1, frame.getColumnNumber() - 1);
    if (!entry?.originalSource) return String(frame);
    let name = frame.getFunctionName();
    const type = frame.getTypeName();
    if (frame.isEval() && (!name || name === "<eval>")) name = "eval";
    if (!name && caller?.getFileName?.() === file) {
        name = map.findEntry(caller.getLineNumber() - 1, caller.getColumnNumber() - 1).name;
    }
    if (!name || name === "<eval>") name = "<anonymous>";
    if (type && !frame.isConstructor() && !name.startsWith(type + ".")) name = type + "." + name;
    const source = entry.originalSource.startsWith("file:")
        ? url.fileURLToPath(entry.originalSource)
        : entry.originalSource;
    const position = source + ":" + (entry.originalLine + 1) + ":" + (entry.originalColumn + 1);
    return (frame.isConstructor() ? "new " : "") + name + " (" + position + ")";
}

export function displayFrames(stack) {
    if (getSourceMapsSupport().enabled && stack.includes("    at async ")) {
        stack = stack.replace(
            /^(    at async .+? \()(.+):(\d+):(\d+)\)$/gm,
            (line, prefix, file, row, column) => {
                const entry = findSourceMap(file)?.findEntry(row - 1, column - 1);
                if (!entry?.originalSource) return line;
                const source = entry.originalSource.startsWith("file:")
                    ? url.fileURLToPath(entry.originalSource)
                    : entry.originalSource;
                return (
                    prefix +
                    source +
                    ":" +
                    (entry.originalLine + 1) +
                    ":" +
                    (entry.originalColumn + 1) +
                    ")"
                );
            }
        );
    }
    if (runtime.mainURL || runtime.inlineBuiltins)
        stack = stack.replaceAll(
            "(" + runtime.entry + ":",
            "(" + (runtime.mainURL ?? "[eval]") + ":"
        );
    return stack
        .replace(/^(    at (?:.+? \()?)njs:internal\/(?:node\/)?/gm, "$1node:internal/")
        .replace(/^    at <eval> \((.+:\d+:\d+)\)$/gm, "    at $1")
        .trimEnd();
}

export function displayError(error) {
    const descriptor = Object.getOwnPropertyDescriptor(error, "stack");
    const stack = descriptor?.get ? undefined : error.stack;
    if (!stack || typeof stack !== "string") return Error.prototype.toString.call(error);
    return displayFrames(
        stack.startsWith("    at ") ? Error.prototype.toString.call(error) + "\n" + stack : stack
    );
}

// Preserve the native fast path when source maps are off.
const native = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
export function ErrorPrepareStackTrace(error, frames) {
    if (frames.length && getSourceMapsSupport().enabled && Error.isError(error)) {
        const first = frames[0];
        const file = first?.getFileName?.();
        if (file && findSourceMap(file))
            mappedOrigins.set(error, {
                file,
                line: first.getLineNumber(),
                column: first.getColumnNumber(),
            });
    }
    return (
        Error.prototype.toString.call(error) +
        frames.map((frame, i) => "\n    at " + mappedFrame(frame, frames[i + 1])).join("")
    );
}
runtime.setHook("defaultPrepare", ErrorPrepareStackTrace);
let prepare = ErrorPrepareStackTrace;
function refresh() {
    native.set.call(
        Error,
        prepare === ErrorPrepareStackTrace && !getSourceMapsSupport().enabled ? undefined : prepare
    );
}
stackMapping.refresh = refresh;
if (getSourceMapsSupport().enabled) refresh();
Object.defineProperty(Error, "prepareStackTrace", {
    configurable: true,
    get() {
        return prepare;
    },
    set(value) {
        prepare = value;
        refresh();
    },
});
