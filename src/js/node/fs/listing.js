import { path } from "../../core.js";
import { validateBoolean, validateUint32 } from "../validators.js";
import { toPath, optionEncoding, encodeName } from "./inputs.js";
import { Dirent } from "./common.js";
export function dirOptions(options) {
    if (options?.bufferSize !== undefined)
        validateUint32(options.bufferSize, "options.bufferSize", true);
    return {
        encoding: optionEncoding(options, "utf8"),
        recursive: options?.recursive,
        withFileTypes: true,
    };
}
export function* listing(file, options) {
    const encoding = optionEncoding(options, "utf8");
    const root = toPath(file);
    const { recursive = false, withFileTypes = false } = options ?? {};
    validateBoolean(recursive, "options.recursive");
    const dirs = [""];
    const results = [];
    for (const relative of dirs) {
        const parent = relative ? path.join(root, relative) : root;
        const entries = yield parent;
        for (const entry of entries) {
            const child = relative ? path.join(relative, entry.name) : entry.name;
            if (recursive && entry.kind === "dir") dirs.push(child);
            const name = entry.rawName
                ? encodeName(entry.rawName, encoding)
                : encodeName(entry.name, encoding);
            if (withFileTypes) {
                entry.name = name;
                results.push(new Dirent(parent, entry));
            } else results.push(relative ? encodeName(child, encoding) : name);
        }
    }
    return results;
}
