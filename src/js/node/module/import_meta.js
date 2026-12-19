import runtime from "njs:native/runtime";
import { path, cjsHooks } from "../../core.js";
import { isBuiltin } from "../../registry.js";
import { codedError } from "../errors.js";
import url from "../url.js";
import { resolveRequest, findPath } from "./resolution.js";
import codec from "../../codec.js";

runtime.setHook("runModule", function runModule(meta, evaluate) {
    meta.main = true;
    runtime.mainURL = meta.url;
    return evaluate();
});

export function resolveURL(specifier, parent) {
    const text = String(specifier);
    if (isBuiltin(text)) return text.startsWith("node:") ? text : "node:" + text;
    // Absolute ESM specifiers are URL paths. Preserve existing percent escapes.
    if (path.isAbsolute(text)) {
        if (path.sep === "\\" && !text.startsWith("/")) {
            const slash = text.replaceAll("\\", "/");
            return new url.URL((slash.startsWith("//") ? "file:" : "file:///") + slash).href;
        }
        return new url.URL(text, parent || "file:///").href;
    }
    if (
        /^(?:\.{1,2}(?:\/|$)|\/|[a-z][a-z0-9+.-]*:)/i.test(text) ||
        (path.sep === "\\" && /^\.{1,2}\\/.test(text))
    )
        return new url.URL(text, parent || undefined).href;
    const filename = url.fileURLToPath(parent);
    const resolved =
        cjsHooks.packageResolve?.(filename, text, true) ??
        resolveRequest(text, path.dirname(filename), undefined, true);
    return isBuiltin(resolved) ? resolved : url.pathToFileURL(resolved).href;
}

runtime.setHook("metaResolver", (filename, href) => {
    return function resolve(specifier, parent = href ?? url.pathToFileURL(filename).href) {
        return resolveURL(specifier, parent);
    };
});
runtime.setHook("missingImport", (name, base) => {
    throw codedError(
        "ERR_MODULE_NOT_FOUND",
        "Cannot find module '" + name + "' imported from " + base
    );
});
runtime.setHook("directoryImport", (directory, base) => {
    const file = findPath(directory + "/", []);
    let message =
        "Directory import " +
        directory +
        " is not supported resolving ES modules imported from " +
        base;
    if (file) message += '\nDid you mean to import "' + file + '"?';
    throw codedError("ERR_UNSUPPORTED_DIR_IMPORT", message);
});
export function dataSource(name) {
    const comma = name.indexOf(",");
    if (comma < 0) throw codedError("ERR_INVALID_URL", "Invalid URL", TypeError);
    const fields = name.slice(5, comma).toLowerCase().split(";");
    if (!["text/javascript", "application/javascript"].includes(fields[0]))
        throw codedError(
            "ERR_UNKNOWN_MODULE_FORMAT",
            "Unsupported data URL media type: " + fields[0],
            TypeError
        );
    const source = decodeURIComponent(name.slice(comma + 1).split("#", 1)[0]);
    return fields.at(-1) === "base64"
        ? codec.decodeBytes(codec.base64ToBytes(source, /[-_]/.test(source)), "utf8")
        : source;
}
runtime.setHook("dataModule", dataSource);
