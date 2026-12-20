import runtime from "njs:native/runtime";
import std from "njs:native/std";
import codec from "../../codec.js";
import { cjsHooks, path as filePath } from "../../core.js";
import url from "../url.js";
import { validateBoolean, validateObject } from "../validators.js";
import { cachedSourceMap } from "./source_map.js";
import { sourceDirectives } from "./source_map_comments.js";

const modules = new Map();
const aliases = new Map();
const generated = new Map();
const maxMapBytes = 8 * 1024 * 1024;
const maxSourceBytes = 1024 * 1024;
const maxExcerptLength = 16384;
export const stackMapping = { refresh: undefined };
let support;

function sourceKey(filename) {
    if (!filename || typeof filename !== "string" || filename.startsWith("node:")) return;
    return /^(?:file:|data:|[a-z][\w+.-]*:\/\/)/i.test(filename)
        ? url.URL.parse(filename)?.href
        : url.pathToFileURL(filename).href;
}

// Debug metadata can name arbitrary files. Don't open devices, follow a final
// symlink, wait for a pipe, or read beyond the checked size if the file grows.
function readMetadata(name, limit) {
    const fs = std.nativeFs;
    try {
        const before = std.fs.statSync(name, false);
        if (!before.isFile || !before.size || before.size > limit) return;
        const fd = fs._openNumericSync(name, fs._nativeOpenFlags?.O_NONBLOCK ?? 0, 0);
        try {
            const stat = fs._fstatSync(fd);
            if (
                !stat.isFile ||
                stat.dev !== before.dev ||
                stat.ino !== before.ino ||
                stat.size !== before.size
            )
                return;
            const data = fs._readSync(fd, stat.size, 0);
            if (data.length === stat.size) return codec.decodeBytes(data, "utf8");
        } finally {
            fs._closeSync(fd);
        }
    } catch (error) {
        if (!error.syscall && error.code !== "ERR_ACCESS_DENIED") throw error;
    }
}

function parseMap(target, base, source) {
    let text;
    if (/^data:/i.test(target)) {
        const index = target.indexOf(",");
        if (index < 0 || target.length > 2 * maxMapBytes) return;
        const format = target.slice(0, index).toLowerCase();
        if (format.split(";", 1)[0] !== "data:application/json") return;
        const content = target.slice(index + 1);
        text = format.endsWith(";base64")
            ? codec.decodeBytes(codec.base64ToBytes(content), "utf8")
            : decodeURIComponent(content);
    } else {
        const file = url.URL.parse(target, base);
        if (file?.protocol !== "file:") return;
        const name = url.fileURLToPath(file);
        if (/[\x00-\x1f\x7f]/.test(name)) return;
        base = file.href;
        text = readMetadata(name, maxMapBytes);
    }
    if (!text || text.length > maxMapBytes) return;
    const payload = JSON.parse(text);
    if (
        payload?.version !== 3 ||
        payload.sections !== undefined ||
        typeof payload.mappings !== "string" ||
        !Array.isArray(payload.sources) ||
        (payload.sourceRoot != null && typeof payload.sourceRoot !== "string") ||
        (payload.names != null &&
            (!Array.isArray(payload.names) ||
                payload.names.some((name) => typeof name !== "string"))) ||
        (payload.sourcesContent != null &&
            (!Array.isArray(payload.sourcesContent) ||
                payload.sourcesContent.some(
                    (value) => value !== null && typeof value !== "string"
                )))
    )
        return;
    const root = payload.sourceRoot ? payload.sourceRoot.replace(/\/?$/, "/") : "";
    for (let i = 0; i < payload.sources.length; i++) {
        if (typeof payload.sources[i] !== "string") return;
        const path = root + payload.sources[i];
        const resolved = filePath.isAbsolute(path)
            ? url.pathToFileURL(path)
            : new url.URL(path, base);
        // Reject malformed file URLs before they reach stack formatting.
        if (resolved.protocol === "file:" && /[\x00-\x1f\x7f]/.test(url.fileURLToPath(resolved)))
            return;
        payload.sources[i] = resolved.href;
    }
    payload.sourceRoot = "";
    const lengths = [];
    let start = 0;
    for (const match of source.matchAll(/[\n\u2028\u2029]/g)) {
        lengths.push(match.index - start);
        start = match.index + 1;
    }
    lengths.push(source.length - start);
    return cachedSourceMap(payload, lengths);
}

function register(source, filename, directives) {
    const isGenerated = directives !== undefined;
    const key = sourceKey(filename);
    if (!key) return;
    if (isGenerated) {
        generated.delete(key);
        if (!support.generatedCode) return;
    } else {
        const old = modules.get(key);
        if (old) {
            modules.delete(key);
            if (old.alias && aliases.get(old.alias) === old) aliases.delete(old.alias);
        }
    }
    if (!support.enabled || (!support.nodeModules && key.includes("/node_modules/"))) return;
    if (!directives && !source.includes("sourceMappingURL=")) return;
    const { sourceMappingURL, sourceURL } = directives ?? sourceDirectives(source);
    if (!sourceMappingURL) return;
    try {
        const map = parseMap(sourceMappingURL, key, source);
        if (!map) return;
        if (isGenerated) {
            generated.set(key, map);
        } else {
            const entry = { map, alias: sourceKey(sourceURL) };
            modules.set(key, entry);
            if (entry.alias) aliases.set(entry.alias, entry);
        }
    } catch (error) {
        // Debug metadata must not turn a successful load into an exception.
        if (
            error instanceof SyntaxError ||
            error instanceof URIError ||
            error.code === "ERR_INVALID_URL" ||
            error.code === "ERR_INVALID_FILE_URL_HOST" ||
            error.code === "ERR_INVALID_FILE_URL_PATH"
        )
            return;
        throw error;
    }
}

function load(source, filename) {
    if (!modules.size && (!support.enabled || !source.includes("sourceMappingURL="))) return;
    register(source, filename);
}

runtime.setHook("cacheSourceMap", load);
runtime.setHook("evalSource", (source) => {
    const directives = sourceDirectives(source);
    const filename = directives.sourceURL;
    if (!filename || /[\x00-\x1f\x7f]/.test(filename)) return;
    register(source, filename, directives);
    return filename;
});

export function mappedExcerpt(filename, line, column) {
    if (!support.enabled) return;
    const map = findSourceMap(filename);
    if (!map) return;
    const entry = map.findEntry(line - 1, column - 1);
    if (!entry.originalSource?.startsWith("file:")) return;
    let name = url.fileURLToPath(entry.originalSource);
    let source =
        map._sourceContentByURL[entry.originalSource] ?? readMetadata(name, maxSourceBytes);
    let rowIndex = entry.originalLine;
    let offset = entry.originalColumn;
    if (source == null) {
        const module = modules.get(sourceKey(filename));
        if (!module || module.map !== map) return;
        source = readMetadata(filename, maxSourceBytes);
        name = filename;
        rowIndex = line - 1;
        offset = column - 1;
    }
    if (!source || source.length > maxSourceBytes || rowIndex > source.length) return;
    const newline = /\r\n|[\r\n\u2028\u2029]/g;
    for (let i = 0; i < rowIndex; i++) {
        if (!newline.test(source)) return;
    }
    const start = newline.lastIndex;
    const end = newline.exec(source)?.index ?? source.length;
    if (end - start > maxExcerptLength || offset > end - start) return;
    const row = source.slice(start, end);
    const indent = row.slice(0, offset).replace(/[^\t]/g, " ");
    return name + ":" + (rowIndex + 1) + "\n" + row + "\n" + indent + "^\n";
}
runtime.setHook("mappedExcerpt", mappedExcerpt);

export function findSourceMap(filename) {
    if (!modules.size && !generated.size) return;
    const key = sourceKey(filename);
    if (!key || (!support.nodeModules && key.includes("/node_modules/"))) return;
    const entry = modules.get(key) ?? aliases.get(key);
    if (entry) return entry.map;
    if (support.generatedCode) return generated.get(key);
}

export function setSourceMapsSupport(enabled, options = {}) {
    validateBoolean(enabled, "enabled");
    validateObject(options, "options");
    const { nodeModules = false, generatedCode = false } = options;
    validateBoolean(nodeModules, "options.nodeModules");
    validateBoolean(generatedCode, "options.generatedCode");
    support = Object.freeze({ __proto__: null, enabled, nodeModules, generatedCode });
    cjsHooks.sourceMap = enabled || modules.size ? load : undefined;
    stackMapping.refresh?.();
}

export function getSourceMapsSupport() {
    return support;
}
const enabled = runtime.enableSourceMaps === true;
setSourceMapsSupport(enabled, { nodeModules: enabled, generatedCode: enabled });
