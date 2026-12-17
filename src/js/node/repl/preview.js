import bridge from "njs:native/registry";
import { member } from "./member.js";
import { lexicalBindings, property, suggest } from "./completer.js";
import runtime from "njs:native/runtime";
import { REPL_MODE_STRICT, writer } from "./eval.js";

// Reuse completion's non-executing expression subset. Do not evaluate
// user code, load lazy globals or call an object's inspection hooks.
function inspectInput(server, source, bindings, suggestion) {
    const context = server.context;
    function lookup(name) {
        if (Object.hasOwn(bindings, name)) return bindings[name];
        if (name === "true") return true;
        if (name === "false") return false;
        return property(context, name);
    }
    if (
        /^[A-Za-z_$][\w$]*$/.test(source) &&
        !Object.hasOwn(bindings, source) &&
        !Object.hasOwn(context, source) &&
        !/^(true|false|null|this|undefined)$/.test(source)
    ) {
        if (
            suggestion === undefined &&
            (server.replMode === REPL_MODE_STRICT || runtime.execArgv.includes("--use-strict"))
        )
            return "ReferenceError: " + source + " is not defined";
        return;
    }
    const preview = Object.create(null);
    const value = member(source, lookup, property, preview);
    if (preview.error) return preview.error;
    if (preview.literal) return writer(value);
    if (typeof value === "function" && !bridge.isProxy(value)) {
        const name = Object.getOwnPropertyDescriptor(value, "name")?.value;
        if (typeof name === "string" && /^[\w$]+$/.test(name)) return "[Function: " + name + "]";
    }
    if (!["string", "number", "boolean", "bigint"].includes(typeof value)) return;
    const text = writer(value);
    if (text !== source) return text;
}
export function showPreview(server) {
    if (
        !server.isCompletionEnabled ||
        !server.line ||
        server.cursor !== server.line.length ||
        server.closed
    )
        return;
    const source = server.line.trim();
    if (
        !source ||
        source.length > 1024 ||
        server._buffer ||
        server.editorMode ||
        server._isMultiline ||
        bridge.isProxy(server.context)
    )
        return;
    const bindings = lexicalBindings(server);
    if (server._dismissedPreview !== server.line) server._dismissedPreview = undefined;
    const suffix = server._dismissedPreview ? undefined : suggest(server, bindings);
    const cursor = server.getCursorPos();
    if (suffix) {
        const hint = server.useColors ? "\x1b[90m" + suffix + "\x1b[39m" : " // " + suffix;
        if (cursor.cols + suffix.length + (server.useColors ? 0 : 4) < server.columns) {
            server.output.write(hint + "\x1b[" + (cursor.cols + 1) + "G");
            server._completionPreview = suffix;
        }
    }
    const text = inspectInput(server, source + (server._completionPreview || ""), bindings, suffix);
    if (!text || text === source) return;
    const line = text.split(/[\r\n\v\f\u2028\u2029]/, 1)[0].slice(0, server.columns - 1);
    const output = server.useColors ? "\x1b[90m" + line + "\x1b[39m" : "// " + line;
    server.output.write("\n" + output + "\x1b[" + (cursor.cols + 1) + "G\x1b[1A");
    server._previewVisible = true;
}
export function clearPreview(server, key) {
    if (server._previewVisible) {
        server.output.write("\x1b[1B\x1b[2K\x1b[1A");
        server._previewVisible = false;
    }
    if (server._completionPreview) {
        server.output.write("\x1b[0K");
        const suffix = server._completionPreview;
        server._completionPreview = "";
        if (key?.name === "escape") server._dismissedPreview = server.line;
        if (
            (key?.name === "enter" || key?.name === "return") &&
            !key.ctrl &&
            !key.shift &&
            !key.meta &&
            server.cursor === server.line.length
        ) {
            server._insertString(suffix);
        }
    }
}
