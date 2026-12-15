import runtime from "njs:native/runtime";
import std from "njs:native/std";
import codec from "../../codec.js";
import { cjsHooks } from "../../core.js";
import url from "../url.js";
import { validateBoolean, validateObject } from "../validators.js";
import { SourceMap } from "./source_map.js";

const cache = new Map();
let support;

function load(source, filename) {
    if (!support.nodeModules && filename.includes("/node_modules/")) return;
    const matches = source.matchAll(/^[ \t]*\/\/[#@]\s*sourceMappingURL=(\S+)/gm);
    let target;
    for (const match of matches) target = match[1];
    if (!target) return;
    const key = url.pathToFileURL(filename).href;
    let base = key;
    let text;
    try {
        if (target.startsWith("data:")) {
            const index = target.indexOf(",");
            if (index < 0) return;
            const content = target.slice(index + 1);
            text = target.slice(0, index).endsWith(";base64")
                ? codec.decodeBytes(codec.base64ToBytes(content), "utf8")
                : decodeURIComponent(content);
        } else {
            const file = new url.URL(target, key);
            if (file.protocol !== "file:") return;
            base = file.href;
            text = std.fs.readTextFileSync(url.fileURLToPath(file));
        }
        const payload = JSON.parse(text);
        if (payload.version !== 3 || !Array.isArray(payload.sources)) return;
        const prefix = payload.sourceRoot ? payload.sourceRoot.replace(/\/?$/, "/") : "";
        payload.sources = payload.sources.map((name) => new url.URL(prefix + name, base).href);
        cache.set(
            key,
            new SourceMap(payload, { lineLengths: source.split("\n").map((line) => line.length) })
        );
    } catch (error) {
        // Missing or malformed debug metadata must not prevent execution.
        if (
            error instanceof SyntaxError ||
            error instanceof URIError ||
            error.code === "ERR_INVALID_URL" ||
            error.code === "ENOENT" ||
            error.code === "EACCES"
        )
            return;
        throw error;
    }
}

export function findSourceMap(filename) {
    if (typeof filename !== "string" || filename.startsWith("node:")) return;
    return cache.get(filename.startsWith("file:") ? filename : url.pathToFileURL(filename).href);
}

export function setSourceMapsSupport(enabled, options = {}) {
    validateBoolean(enabled, "enabled");
    validateObject(options, "options");
    const { nodeModules = false, generatedCode = false } = options;
    validateBoolean(nodeModules, "options.nodeModules");
    validateBoolean(generatedCode, "options.generatedCode");
    support = Object.freeze({ __proto__: null, enabled, nodeModules, generatedCode });
    cjsHooks.sourceMap = enabled ? load : undefined;
}

export function getSourceMapsSupport() {
    return support;
}
const enabled = runtime.enableSourceMaps === true;
setSourceMapsSupport(enabled, { nodeModules: enabled, generatedCode: enabled });
