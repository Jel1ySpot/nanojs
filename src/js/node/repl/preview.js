import bridge from "njs:native/registry";
import { member } from "./member.js";
import { lexicalBindings, property } from "./completer.js";
import { writer } from "./eval.js";

// Reuse completion's non-executing expression subset. Do not evaluate
// user code, load lazy globals or call an object's inspection hooks.
function inspectInput(server, source) {
    if (!source || source.length > 1024 || server._buffer || server.editorMode) return;
    const context = server.context;
    if (bridge.isProxy(context)) return;
    const bindings = lexicalBindings(server);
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
        return "ReferenceError: " + source + " is not defined";
    }
    const value = member(source, lookup, property);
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
    const text = inspectInput(server, server.line.trim());
    if (!text) return;
    const line = text.split(/[\r\n\v\f\u2028\u2029]/, 1)[0].slice(0, server.columns - 1);
    const output = server.useColors ? "\x1b[90m" + line + "\x1b[39m" : "// " + line;
    server.output.write("\n" + output + "\x1b[" + (server.getCursorPos().cols + 1) + "G\x1b[1A");
    server._previewVisible = true;
}
export function clearPreview(server) {
    if (!server._previewVisible) return;
    server.output.write("\x1b[1B\x1b[2K\x1b[1A");
    server._previewVisible = false;
}
