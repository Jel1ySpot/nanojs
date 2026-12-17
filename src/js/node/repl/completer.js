import { builtinModules, getBuiltin } from "../../registry.js";
import bridge from "njs:native/registry";
import nativeVm from "njs:native/vm";
import { contextHandles } from "../vm/options.js";
import { commonPrefix } from "../readline/interface.js";
import { member } from "./member.js";

export const modules = builtinModules.filter(
    (name) => !name.startsWith("_") && !name.startsWith("node:")
);
const keywords =
    "async await break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof let new null return static super switch this throw true try typeof var void while with yield".split(
        " "
    );
const prefixed = builtinModules
    .filter((name) => !name.startsWith("_"))
    .map((name) => (name.startsWith("node:") ? name : "node:" + name));
export function property(object, name) {
    while (object != null && !bridge.isProxy(object)) {
        const descriptor = Object.getOwnPropertyDescriptor(object, name);
        if (descriptor) return descriptor.value;
        object = Object.getPrototypeOf(object);
    }
}
function directoryEntries(dir) {
    try {
        return getBuiltin("fs").readdirSync(dir, { withFileTypes: true });
    } catch (error) {
        if (["ENOENT", "EACCES", "ENOTDIR", "ERR_ACCESS_DENIED"].includes(error.code)) return [];
        throw error;
    }
}
function fileNames(word) {
    const fs = getBuiltin("fs");
    const path = getBuiltin("path");
    const directory =
        word.endsWith("/") || (fs.existsSync(word) && fs.statSync(word).isDirectory());
    const prefix = directory ? "" : path.basename(word);
    const entries = directoryEntries(directory ? word : path.dirname(word));
    return [
        entries
            .map((d) => d.name)
            .filter((name) => name.startsWith(prefix))
            .sort(),
        prefix,
    ];
}
function groups(parts) {
    const result = [];
    for (const part of parts)
        if (part.length) {
            if (result.length) result.push("");
            result.push(...part.sort());
        }
    return result;
}
function packages(server, word, esm) {
    if (word === ".") return ["./", "../"];
    if (word === "..") return ["../"];
    const path = getBuiltin("path");
    const prefix = word.slice(0, word.lastIndexOf("/") + 1);
    const relative = word.startsWith(".") || word.startsWith("/");
    const matches = new Set();
    for (const root of relative ? [process.cwd()] : server.context.module.paths) {
        for (const entry of directoryEntries(path.resolve(root, prefix))) {
            const name = prefix + entry.name;
            if (!name.startsWith(word) || entry.name.startsWith(".")) continue;
            if (entry.isDirectory()) {
                matches.add(name);
                matches.add(name + "/");
            } else if (/\.(?:js|json|node)$/.test(name))
                matches.add(esm ? name : name.slice(0, name.lastIndexOf(".")));
        }
    }
    return groups([
        prefixed.filter((name) => name.startsWith(word)),
        modules.filter((name) => name.startsWith(word)),
        [...matches],
    ]);
}
export function lexicalBindings(server) {
    return nativeVm.lexicalSnapshot(server.useGlobal ? 0 : contextHandles.get(server.context));
}
function rootValue(server, bindings, name, loadModules) {
    if (Object.hasOwn(bindings, name)) return bindings[name];
    const context = server.context;
    if (Object.hasOwn(context, name)) {
        if (
            loadModules &&
            server._loaders.has(name) &&
            Object.getOwnPropertyDescriptor(context, name)?.get === server._loaders.get(name)
        )
            return getBuiltin(name);
        return property(context, name);
    }
}
function objectNames(server, expression, bindings = lexicalBindings(server), loadModules = true) {
    const separator = expression.lastIndexOf(".") + 1;
    const prefix = expression.slice(0, separator);
    const text = prefix.endsWith("?.") ? prefix.slice(0, -2) : prefix.slice(0, -1);
    let object = separator
        ? member(text, (name) => rootValue(server, bindings, name, loadModules), property)
        : server.context;
    const match = expression.slice(separator).toLowerCase();
    const seen = new Set();
    const levels = [];
    while (object != null && !bridge.isProxy(object)) {
        const level = [];
        const names = Object.getOwnPropertyNames(object);
        if (!separator && object === server.context) names.push(...Object.keys(bindings));
        for (const key of names) {
            if (
                !/^[a-zA-Z_$][\w$]*$/.test(key) ||
                /^__(define|lookup)(Getter|Setter)__$/.test(key) ||
                !key.toLowerCase().startsWith(match) ||
                seen.has(key)
            )
                continue;
            seen.add(key);
            level.push(prefix + key);
        }
        levels.push(level);
        object = Object.getPrototypeOf(object);
    }
    if (!separator && match) {
        const words = keywords.filter((word) => word.startsWith(match) && !seen.has(word));
        return groups([words, ...levels]);
    }
    return groups(levels.reverse());
}
// Preview only identifiers. Explicit Tab completion also supports module
// loading and file names, which must never run on individual keystrokes.
export function suggest(server, bindings) {
    const line = server.line;
    const word = /(?:^|[\s:=(,+!?])([a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*)*)$/.exec(line)?.[1];
    if (!word || /['"`/]/.test(line) || /^\s*(?:let|var|const|function|class)\s/.test(line)) return;
    const names = objectNames(server, word, bindings, false).filter(Boolean);
    if (!names.length) return;
    const prefix = commonPrefix(names);
    return prefix.startsWith(word) ? prefix.slice(word.length) : "";
}

export function complete(line, callback) {
    const request = /\b(?:require|import)\s*\(\s*(['"`])([^'"`]*)$/.exec(line);
    if (request)
        return callback(null, [
            packages(this, request[2], request[0].startsWith("import")),
            request[2],
        ]);
    const file = /\bfs\.(?:promises\.)?\w+\s*\(\s*['"`]([^'"`]*)$/.exec(line);
    if (file) return callback(null, fileNames(file[1]));
    if (/^\s*(?:let|const|var|class|function)\s+[\w$]*$/.test(line))
        return callback(null, [[], undefined]);
    const word = line
        .trimStart()
        .replace(/^(?:(?:delete|typeof|void|new|await)\s+|[!+~-])+/, "")
        .replace(/^(?:let|const|var)\s+[\w$]+\s*=\s*/, "");
    if (!/^[\w$]*$/.test(word) && !/[.][\w$]*$/.test(word)) return callback(null, [[], undefined]);
    if (word.startsWith(".")) {
        const command = word.slice(1);
        return callback(null, [
            Object.keys(this.commands)
                .filter((name) => name.startsWith(command))
                .sort(),
            command,
        ]);
    }
    let matches = objectNames(this, word);
    if (this.editorMode && matches.length > 1) {
        let prefix = matches[0];
        while (prefix && !matches.at(-1).startsWith(prefix)) prefix = prefix.slice(0, -1);
        matches = prefix.length > word.length ? [prefix] : [];
    }
    callback(null, [matches, word]);
}
