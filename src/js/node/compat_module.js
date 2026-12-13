import { Module } from "../node.js";
import urlModule from "./url.js";
import { path, cjsHooks, cjsCache, cjsResolve, cjsResolveDefault, cjsEvaluate } from "../core.js";
import { getBuiltin, tryBuiltin, resolveBuiltin, syncBuiltinESMExports } from "../registry.js";

// Adds the Node `Module` surface, synchronous CommonJS loader hooks, source
// map helpers, and the remaining `node:module` utilities to the shared built-in object.

const { createRequire, isBuiltin } = Module;
const processObject = globalThis.process;
const nativeFs = globalThis.njs && globalThis.njs.fs;

function moduleError(code, message, Base = TypeError) {
    const error = new Base(message);
    error.code = code;
    return error;
}

function receivedType(value) {
    return value === null ? "null" : typeof value;
}

// ---------------------------------------------------------------------------
// Filesystem helpers. Always prefer the native `njs.fs` bridge so these
// helpers behave the same during bootstrap and after `node:fs` is patched.
// ---------------------------------------------------------------------------

function statPath(filename, follow) {
    const target = String(filename);
    if (nativeFs && typeof nativeFs.statSync === "function") {
        return nativeFs.statSync(target, follow !== false);
    }
    const fsModule = getBuiltin("node:fs");
    return fsModule.statSync(target);
}

function fileExists(filename) {
    try {
        statPath(filename, true);
        return true;
    } catch (_) {
        return false;
    }
}

function isDirectory(filename) {
    try {
        const stat = statPath(filename, true);
        return stat.isDirectory === true || (
            typeof stat.isDirectory === "function" && stat.isDirectory()
        );
    } catch (_) {
        return false;
    }
}

function readTextFile(filename) {
    const target = String(filename);
    if (nativeFs && typeof nativeFs.readTextFileSync === "function") {
        return nativeFs.readTextFileSync(target);
    }
    const fsModule = getBuiltin("node:fs");
    return String(fsModule.readFileSync(target, "utf8"));
}

function currentDirectory() {
    try {
        return processObject && typeof processObject.cwd === "function"
            ? processObject.cwd()
            : "/";
    } catch (_) {
        return "/";
    }
}

function pathToFileHref(filename) {
    if (urlModule && typeof urlModule.pathToFileURL === "function") {
        return urlModule.pathToFileURL(String(filename)).href;
    }
    return "file://" + encodeURI(String(filename));
}

function fileHrefToPath(href) {
    if (urlModule && typeof urlModule.fileURLToPath === "function") {
        return urlModule.fileURLToPath(String(href));
    }
    return decodeURI(String(href).replace(/^file:\/\//, ""));
}

function findLongestRegisteredExtension(filename) {
    // Node walks every dotted suffix and falls back to `.js`; `.cjs` therefore
    // uses the JavaScript handler even though it has no explicit entry.
    const name = path.basename(filename);
    let start = 0;
    let index;
    while ((index = name.indexOf(".", start)) !== -1) {
        start = index + 1;
        if (index === 0) continue;
        const extension = name.slice(index);
        if (Module._extensions && Module._extensions[extension]) return extension;
    }
    return ".js";
}

// ---------------------------------------------------------------------------
// Module prototype.
// ---------------------------------------------------------------------------

const kModuleParent = Symbol("nanojs.module.parent");

Object.defineProperty(Module.prototype, "parent", {
    configurable: false,
    enumerable: false,
    get() {
        return this[kModuleParent] === undefined ? null : this[kModuleParent];
    },
    set(value) {
        this[kModuleParent] = value;
    },
});

Object.defineProperty(Module.prototype, "isPreloading", {
    configurable: true,
    enumerable: false,
    get() {
        return false;
    },
});

Module.prototype._compile = function _compile(content, filename) {
    if (typeof content !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "content" argument must be of type string. Received type ' + receivedType(content),
        );
    }
    if (typeof filename !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "filename" argument must be of type string. Received type ' + receivedType(filename),
        );
    }
    this.filename = filename;
    this.path = path.dirname(filename);
    this.paths = nodeModulePaths(this.path);
    return cjsEvaluate(this, content, this.parent);
};

Module.prototype.load = function load(filename) {
    if (typeof filename !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "filename" argument must be of type string. Received type ' + receivedType(filename),
        );
    }
    const extension = findLongestRegisteredExtension(filename);
    const handler = Module._extensions[extension];
    if (typeof handler !== "function") {
        throw moduleError(
            "ERR_UNKNOWN_FILE_EXTENSION",
            "Unknown file extension " + JSON.stringify(extension) + " for " + filename,
        );
    }
    this.filename = filename;
    this.path = path.dirname(filename);
    this.paths = nodeModulePaths(this.path);
    handler(this, filename);
    this.loaded = true;
    return this.exports;
};

// core.js consults this hook while creating CJS module records, so every
// loaded module is a real Module instance. The hook is intentionally optional
// for builds where this bootstrap is not mounted.
cjsHooks.createModule = function createModule(filename, parentFilename) {
    const parent = parentFilename ? cjsCache[parentFilename] || null : null;
    const module = new Module(filename, parent);
    module.filename = filename;
    module.path = path.dirname(filename);
    module.paths = nodeModulePaths(module.path);
    return module;
};

// ---------------------------------------------------------------------------
// Resolution helpers.
// ---------------------------------------------------------------------------

function resolveFilename(request, parent, _isMain) {
    if (typeof request !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "request" argument must be of type string. Received type ' + receivedType(request),
        );
    }
    if (resolveBuiltin(request)) return request;
    const directory = parent && typeof parent.path === "string"
        ? parent.path
        : currentDirectory();
    const parentFilename = parent && typeof parent.filename === "string"
        ? parent.filename
        : undefined;
    return cjsResolve(request, directory, parentFilename);
}

function load(request, parent, isMain) {
    if (typeof request === "string" && request.startsWith("node:")) return tryBuiltin(request);
    const filename = resolveFilename(request, parent, isMain);
    const builtin = tryBuiltin(filename);
    if (builtin) return builtin;
    const base = parent && typeof parent.filename === "string" && parent.filename
        ? parent.filename
        : path.join(currentDirectory(), "__njs_module_loader__.js");
    return createRequire(base)(filename);
}

function nodeModulePaths(from) {
    if (typeof from !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "from" argument must be of type string. Received type ' + receivedType(from),
        );
    }
    let directory = path.resolve(from);
    const paths = [];
    while (true) {
        if (path.basename(directory) !== "node_modules") {
            const candidate = path.join(directory, "node_modules");
            if (!paths.includes(candidate)) paths.push(candidate);
        }
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    if (!paths.includes("/node_modules")) paths.push("/node_modules");
    return paths;
}

const globalPaths = [];

function initializeGlobalPaths() {
    const paths = [];
    const env = processObject && processObject.env ? processObject.env : null;
    if (env && typeof env.HOME === "string" && env.HOME) {
        paths.push(path.join(env.HOME, ".node_modules"));
        paths.push(path.join(env.HOME, ".node_libraries"));
    }
    if (env && typeof env.NODE_PATH === "string" && env.NODE_PATH) {
        for (const entry of env.NODE_PATH.split(path.delimiter)) {
            if (entry) paths.push(entry);
        }
    }
    const execPath = processObject && processObject.execPath;
    if (typeof execPath === "string" && execPath.startsWith("/")) {
        paths.push(path.resolve(path.dirname(execPath), "..", "lib", "node"));
    }
    paths.push("/usr/local/lib/node");

    globalPaths.length = 0;
    for (const entry of paths) {
        if (entry && !globalPaths.includes(entry)) globalPaths.push(entry);
    }
}

function resolveLookupPaths(request, parent) {
    if (isBuiltin(request)) return null;
    let parentPath = parent && typeof parent.path === "string" ? parent.path : null;
    if (parentPath === null) {
        const parentFile = parent && typeof parent.filename === "string" && parent.filename
            ? parent.filename
            : parent && typeof parent.id === "string" && parent.id
                ? parent.id
                : null;
        if (parentFile) parentPath = path.dirname(parentFile);
    }
    if (
        request === "." ||
        request === ".." ||
        request.startsWith("./") ||
        request.startsWith("../")
    ) {
        return [parentPath || currentDirectory()];
    }
    const paths = [];
    const parentPaths = parent && Array.isArray(parent.paths) && parent.paths.length
        ? parent.paths
        : nodeModulePaths(parentPath || currentDirectory());
    for (const entry of parentPaths) {
        if (!paths.includes(entry)) paths.push(entry);
    }
    for (const entry of globalPaths) {
        if (!paths.includes(entry)) paths.push(entry);
    }
    return paths;
}

function findPath(request, paths, _isMain) {
    if (typeof request !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "request" argument must be of type string. Received type ' + receivedType(request),
        );
    }
    if (isBuiltin(request)) return false;
    let search = paths;
    if (search === undefined || search === null) {
        search = path.isAbsolute(request) ? [] : nodeModulePaths(currentDirectory());
    } else if (!Array.isArray(search)) {
        search = [search];
    }

    if (path.isAbsolute(request)) {
        try {
            return cjsResolveDefault(request, "/");
        } catch (_) {
            return false;
        }
    }

    for (const directory of search) {
        if (typeof directory !== "string") continue;
        try {
            return cjsResolveDefault(path.resolve(directory, request), directory);
        } catch (_) {
            // Fall through to a package.json `main` lookup.
        }
        if (request.startsWith("./") || request.startsWith("../")) continue;
        const packageDirectory = path.join(directory, request);
        const info = readPackage(packageDirectory);
        if (!info.exists) continue;
        const main = typeof info.main === "string" && info.main ? info.main : "index.js";
        try {
            return cjsResolveDefault(path.resolve(packageDirectory, main), packageDirectory);
        } catch (_) {
            // Keep searching the remaining lookup paths.
        }
    }
    return false;
}

function preloadModules(requests, parent) {
    if (!Array.isArray(requests)) {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "requests" argument must be an instance of Array. Received type ' +
                receivedType(requests),
        );
    }
    for (const request of requests) load(request, parent, false);
}

// ---------------------------------------------------------------------------
// package.json helpers.
// ---------------------------------------------------------------------------

function readPackage(directory) {
    if (typeof directory !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "paths[0]" argument must be of type string. Received type ' +
                receivedType(directory),
        );
    }
    const pjsonPath = path.join(directory, "package.json");
    const result = Object.create(null);
    let data = null;
    try {
        data = JSON.parse(readTextFile(pjsonPath));
    } catch (_) {
        data = null;
    }
    if (data && typeof data === "object") {
        for (const key of ["name", "main", "type", "exports", "imports"]) {
            if (data[key] !== undefined) result[key] = data[key];
        }
        if (result.type === undefined) result.type = "none";
        result.exists = true;
    } else {
        result.type = "none";
        result.exists = false;
    }
    result.pjsonPath = pjsonPath;
    return result;
}

function nearestPackageJSON(target) {
    let directory = isDirectory(target) ? target : path.dirname(target);
    while (true) {
        const candidate = path.join(directory, "package.json");
        if (fileExists(candidate)) return candidate;
        const parent = path.dirname(directory);
        if (parent === directory) return undefined;
        directory = parent;
    }
}

function findPackageJSON(specifier, base = "data:") {
    if (arguments.length === 0) {
        throw moduleError("ERR_MISSING_ARGS", 'The "specifier" argument is required');
    }
    specifier = String(specifier);
    if (typeof base !== "string") {
        if (base !== null && typeof base === "object" && typeof base.href === "string") {
            base = base.href;
        } else {
            throw moduleError(
                "ERR_INVALID_ARG_TYPE",
                'The "base" argument must be of type string. Received type ' +
                    receivedType(base),
            );
        }
    }

    const first = specifier[0];
    const isURLSpecifier = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier);
    const isBare = specifier !== "" && first !== "." && first !== "/" && !isURLSpecifier;
    if (!isBare && !isURLSpecifier && base === "data:") {
        throw moduleError(
            "ERR_UNSUPPORTED_RESOLVE_REQUEST",
            'Failed to resolve module specifier "' + specifier + '" from "data:"',
        );
    }
    if (isURLSpecifier && !specifier.startsWith("file:")) {
        throw moduleError(
            "ERR_INVALID_URL_SCHEME",
            "The URL must be of scheme file",
        );
    }

    let baseDirectory = currentDirectory();
    if (base.startsWith("file:")) {
        baseDirectory = path.dirname(fileHrefToPath(base));
    } else if (base.startsWith("data:") || base.startsWith("node:")) {
        baseDirectory = currentDirectory();
    } else if (path.isAbsolute(base)) {
        baseDirectory = isDirectory(base) ? base : path.dirname(base);
    } else {
        try {
            baseDirectory = path.dirname(path.resolve(currentDirectory(), base));
        } catch (_) {
            baseDirectory = currentDirectory();
        }
    }

    if (specifier === "") return undefined;
    if (isBare) {
        for (const modules of nodeModulePaths(baseDirectory)) {
            const candidate = path.join(modules, specifier, "package.json");
            if (fileExists(candidate)) return candidate;
        }
        throw moduleError(
            "ERR_MODULE_NOT_FOUND",
            "Cannot find package '" + specifier + "' imported from " + base,
        );
    }

    let target;
    if (specifier.startsWith("file:")) target = fileHrefToPath(specifier);
    else if (specifier.startsWith("/")) target = specifier;
    else target = path.resolve(baseDirectory, specifier);
    if (!fileExists(target)) {
        throw moduleError(
            "ERR_MODULE_NOT_FOUND",
            "Cannot find module '" + specifier + "' imported from " + base,
        );
    }
    return nearestPackageJSON(target);
}

// ---------------------------------------------------------------------------
// Source maps.
// ---------------------------------------------------------------------------

const BASE64_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = Object.create(null);
const kParseMappingPayload = Symbol("parseMappingPayload");
const kParseMap = Symbol("parseMap");
for (let index = 0; index < BASE64_DIGITS.length; index += 1) {
    BASE64_VALUES[BASE64_DIGITS[index]] = index;
}

class StringCharIterator {
    constructor(string) {
        this.string = string;
        this.position = 0;
    }
    next() {
        return this.string[this.position++];
    }
    peek() {
        return this.string[this.position];
    }
    hasNext() {
        return this.position < this.string.length;
    }
}

function isMappingSeparator(char) {
    return char === "," || char === ";" || char === undefined;
}

function decodeVLQ(iterator) {
    let result = 0;
    let shift = 0;
    let digit;
    do {
        digit = BASE64_VALUES[iterator.next()];
        result += (digit & 31) << shift;
        shift += 5;
    } while (digit & 32);
    const negative = result & 1;
    result >>= 1;
    return negative ? -result : result;
}

function compareSourceMapEntry(left, right) {
    for (let index = 0; index < 5; index += 1) {
        const a = left[index] === undefined ? 0 : left[index];
        const b = right[index] === undefined ? 0 : right[index];
        if (a !== b) return a < b ? -1 : 1;
    }
    return 0;
}

function cloneSourceMapV3(payload) {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "payload" argument must be of type object. Received type ' +
                receivedType(payload),
        );
    }
    const clone = {
        version: payload.version,
        sources: Array.isArray(payload.sources) ? payload.sources.slice() : [],
        names: Array.isArray(payload.names) ? payload.names.slice() : [],
        mappings: typeof payload.mappings === "string" ? payload.mappings : "",
    };
    if (payload.file !== undefined) clone.file = payload.file;
    if (payload.sourceRoot !== undefined) clone.sourceRoot = payload.sourceRoot;
    if (Array.isArray(payload.sourcesContent)) {
        clone.sourcesContent = payload.sourcesContent.slice();
    }
    if (Array.isArray(payload.sections)) {
        clone.sections = payload.sections.map((section) => {
            if (!section || typeof section !== "object") return section;
            const copy = {
                offset: section.offset,
                map: cloneSourceMapV3(section.map),
            };
            return copy;
        });
    }
    return clone;
}

class SourceMap {
    constructor(payload, options) {
        this._payload = cloneSourceMapV3(
            payload instanceof SourceMap ? payload.payload : payload,
        );
        this._mappings = [];
        this._sources = Object.create(null);
        this._sourceContentByURL = Object.create(null);
        this._lineLengths = undefined;
        this[kParseMappingPayload]();
        if (options && Array.isArray(options.lineLengths) && options.lineLengths.length) {
            this._lineLengths = options.lineLengths.slice();
        }
    }

    get payload() {
        return cloneSourceMapV3(this._payload);
    }

    get lineLengths() {
        return this._lineLengths ? this._lineLengths.slice() : undefined;
    }

    [kParseMappingPayload]() {
        if (this._payload.sections) {
            for (const section of this._payload.sections) {
                this[kParseMap](section.map, section.offset.line, section.offset.column);
            }
        } else {
            this[kParseMap](this._payload, 0, 0);
        }
        this._mappings.sort(compareSourceMapEntry);
    }

    [kParseMap](map, lineNumber, columnNumber) {
        let sourceIndex = 0;
        let sourceLineNumber = 0;
        let sourceColumnNumber = 0;
        let nameIndex = 0;

        const sources = [];
        for (let index = 0; index < map.sources.length; index += 1) {
            const url = map.sources[index];
            sources.push(url);
            this._sources[url] = true;
            if (map.sourcesContent && map.sourcesContent[index]) {
                this._sourceContentByURL[url] = map.sourcesContent[index];
            }
        }

        const iterator = new StringCharIterator(map.mappings);
        let sourceURL = sources[sourceIndex];
        let name; // Node keeps the previous name when a segment omits it.
        while (true) {
            if (iterator.peek() === ",") {
                iterator.next();
            } else {
                while (iterator.peek() === ";") {
                    lineNumber += 1;
                    columnNumber = 0;
                    iterator.next();
                }
                if (!iterator.hasNext()) break;
            }

            columnNumber += decodeVLQ(iterator);
            if (isMappingSeparator(iterator.peek())) {
                this._mappings.push([lineNumber, columnNumber]);
                continue;
            }

            const sourceIndexDelta = decodeVLQ(iterator);
            if (sourceIndexDelta) {
                sourceIndex += sourceIndexDelta;
                sourceURL = sources[sourceIndex];
            }
            sourceLineNumber += decodeVLQ(iterator);
            sourceColumnNumber += decodeVLQ(iterator);

            if (!isMappingSeparator(iterator.peek())) {
                nameIndex += decodeVLQ(iterator);
                name = map.names ? map.names[nameIndex] : undefined;
            }

            this._mappings.push([
                lineNumber,
                columnNumber,
                sourceURL,
                sourceLineNumber,
                sourceColumnNumber,
                name,
            ]);
        }
    }

    findEntry(lineOffset, columnOffset) {
        let first = 0;
        let count = this._mappings.length;
        while (count > 1) {
            const step = count >> 1;
            const middle = first + step;
            const mapping = this._mappings[middle];
            if (
                lineOffset < mapping[0] ||
                (lineOffset === mapping[0] && columnOffset < mapping[1])
            ) {
                count = step;
            } else {
                first = middle;
                count -= step;
            }
        }
        const entry = this._mappings[first];
        if (
            !first &&
            entry &&
            (lineOffset < entry[0] ||
                (lineOffset === entry[0] && columnOffset < entry[1]))
        ) {
            return {};
        } else if (!entry) {
            return {};
        }
        return {
            generatedLine: entry[0],
            generatedColumn: entry[1],
            originalSource: entry[2],
            originalLine: entry[3],
            originalColumn: entry[4],
            name: entry[5],
        };
    }

    findOrigin(lineNumber, columnNumber) {
        const range = this.findEntry(lineNumber - 1, columnNumber - 1);
        if (
            range.originalSource === undefined ||
            range.originalLine === undefined ||
            range.originalColumn === undefined ||
            range.generatedLine === undefined ||
            range.generatedColumn === undefined
        ) {
            return {};
        }
        const lineOffset = lineNumber - range.generatedLine;
        const columnOffset = columnNumber - range.generatedColumn;
        return {
            name: range.name,
            fileName: range.originalSource,
            lineNumber: range.originalLine + lineOffset,
            columnNumber: range.originalColumn + columnOffset,
        };
    }
}

let sourceMapsSupport = Object.freeze(Object.assign(Object.create(null), {
    enabled: false,
    nodeModules: false,
    generatedCode: false,
}));

function getSourceMapsSupport() {
    return sourceMapsSupport;
}

function setSourceMapsSupport(enabled, options = {}) {
    if (typeof enabled !== "boolean") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "enabled" argument must be of type boolean. Received type ' +
                receivedType(enabled),
        );
    }
    if (options === null || typeof options !== "object") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "options" argument must be of type object. Received type ' +
                receivedType(options),
        );
    }
    const nodeModules = options.nodeModules === undefined ? false : options.nodeModules;
    const generatedCode = options.generatedCode === undefined ? false : options.generatedCode;
    if (typeof nodeModules !== "boolean") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "options.nodeModules" property must be of type boolean. Received type ' +
                receivedType(nodeModules),
        );
    }
    if (typeof generatedCode !== "boolean") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "options.generatedCode" property must be of type boolean. Received type ' +
                receivedType(generatedCode),
        );
    }
    sourceMapsSupport = Object.freeze(Object.assign(Object.create(null), {
        enabled,
        nodeModules,
        generatedCode,
    }));
}

function findSourceMap(sourceURL) {
    if (typeof sourceURL !== "string") return undefined;
    if (sourceURL.startsWith("node:")) return undefined;
    // nanojs does not collect source maps produced by the ESM/CJS loaders, so
    // there is never an entry to return. The API stays available for code
    // that probes it defensively.
    return undefined;
}

// ---------------------------------------------------------------------------
// Compile cache surface. nanojs has no on-disk bytecode cache, so enabling it
// reports FAILED instead of pretending that compilation results are cached.
// ---------------------------------------------------------------------------

const compileCacheStatus = Object.freeze(Object.assign(Object.create(null), {
    FAILED: 0,
    ENABLED: 1,
    ALREADY_ENABLED: 2,
    DISABLED: 3,
}));

let compileCacheDirectory;

function enableCompileCache(options) {
    let directory;
    if (options !== null && typeof options === "object") {
        directory = options.directory;
    } else {
        directory = options;
    }
    if (directory !== undefined && typeof directory !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "options.directory" property must be of type string. Received type ' +
                receivedType(directory),
        );
    }
    return {
        status: compileCacheStatus.FAILED,
        message: "nanojs does not provide a compile cache",
    };
}

function flushCompileCache() {
    return undefined;
}

function getCompileCacheDir() {
    return compileCacheDirectory || undefined;
}

const moduleConstants = Object.freeze(Object.assign(Object.create(null), {
    compileCacheStatus,
}));

// ---------------------------------------------------------------------------
// Synchronous loader hooks. The CommonJS loader consults these bridges; the
// built-in ESM loader does not run them.
// ---------------------------------------------------------------------------

const resolveHooks = [];
const loadHooks = [];
let nextHookId = 0;
const kHookId = Symbol("nanojs.module.hookId");

class ModuleHooks {
    constructor(resolve, load) {
        this.resolve = resolve;
        this.load = load;
        this[kHookId] = ++nextHookId;
    }

    deregister() {
        const id = this[kHookId];
        let index = resolveHooks.findIndex((hook) => hook[kHookId] === id);
        if (index !== -1) resolveHooks.splice(index, 1);
        index = loadHooks.findIndex((hook) => hook[kHookId] === id);
        if (index !== -1) loadHooks.splice(index, 1);
    }
}

function validateHook(value, name) {
    if (value !== undefined && typeof value !== "function") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "' + name + '" property must be of type function. Received type ' +
                receivedType(value),
        );
    }
}

function registerHooks(hooks) {
    if (hooks === null || typeof hooks !== "object") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "hooks" argument must be of type object. Received type ' +
                receivedType(hooks),
        );
    }
    const resolve = hooks.resolve;
    const load = hooks.load;
    validateHook(resolve, "hooks.resolve");
    validateHook(load, "hooks.load");

    const instance = new ModuleHooks(resolve, load);
    if (typeof resolve === "function") resolveHooks.push(instance);
    if (typeof load === "function") loadHooks.push(instance);
    return instance;
}

const HOOK_CONDITIONS_REQUIRE = ["require", "node", "node-addons", "module-sync"];

function ensureHookSync(result, name) {
    if (result && typeof result.then === "function") {
        throw moduleError(
            "ERR_INVALID_RETURN_VALUE",
            "The \"" + name + "\" hook must return synchronously",
        );
    }
    return result;
}

function hookUrl(value) {
    const text = String(value);
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(text)) return text;
    if (text.startsWith("/")) return pathToFileHref(text);
    return text;
}

function hookPath(value) {
    const text = String(value);
    if (text.startsWith("file:")) return fileHrefToPath(text);
    return text;
}

function formatForPath(filename) {
    const extension = path.extname(filename);
    if (extension === ".json") return "json";
    if (extension === ".mjs") return "module";
    if (extension === ".cjs" || extension === ".js") return "commonjs";
    return undefined;
}

cjsHooks.resolve = function cjsResolveHook(
    specifier,
    fromDirectory,
    parentFilename,
) {
    if (resolveHooks.length === 0) return undefined;
    const parentURL = parentFilename
        ? pathToFileHref(parentFilename)
        : pathToFileHref(path.join(fromDirectory, "__nanojs_hook_parent__.js"));
    const context = {
        conditions: HOOK_CONDITIONS_REQUIRE.slice(),
        importAttributes: null,
        parentURL,
    };

    function nextResolve(currentSpecifier, _currentContext) {
        const resolved = cjsResolveDefault(String(currentSpecifier), fromDirectory);
        return {
            url: hookUrl(resolved),
            format: formatForPath(resolved),
            shortCircuit: true,
        };
    }

    function run(index, currentSpecifier, currentContext) {
        if (index >= resolveHooks.length) {
            return nextResolve(currentSpecifier, currentContext);
        }
        const hook = resolveHooks[index];
        return ensureHookSync(
            hook.resolve(
                currentSpecifier,
                currentContext,
                (nextSpecifier, nextContext) =>
                    run(index + 1, nextSpecifier, nextContext || currentContext),
            ),
            "resolve",
        );
    }

    const result = run(0, specifier, context);
    if (result === undefined || result === null) return undefined;
    if (typeof result !== "object" || typeof result.url !== "string") {
        throw moduleError(
            "ERR_INVALID_RETURN_VALUE",
            "The \"resolve\" hook must return an object with a \"url\" property",
        );
    }
    return hookPath(result.url);
};

cjsHooks.load = function cjsLoadHook(filename) {
    if (loadHooks.length === 0) return undefined;
    const url = pathToFileHref(filename);
    const format = formatForPath(filename) || "commonjs";
    const context = {
        conditions: HOOK_CONDITIONS_REQUIRE.slice(),
        format,
        importAttributes: null,
    };

    function nextLoad(_currentUrl, currentContext) {
        return {
            format: currentContext && currentContext.format
                ? currentContext.format
                : format,
            source: null,
            shortCircuit: true,
        };
    }

    function run(index, currentUrl, currentContext) {
        if (index >= loadHooks.length) {
            return nextLoad(currentUrl, currentContext);
        }
        const hook = loadHooks[index];
        return ensureHookSync(
            hook.load(
                currentUrl,
                currentContext,
                (nextUrl, nextContext) =>
                    run(index + 1, nextUrl, nextContext || currentContext),
            ),
            "load",
        );
    }

    const result = run(0, url, context);
    if (result === undefined || result === null) return undefined;
    if (typeof result !== "object") {
        throw moduleError(
            "ERR_INVALID_RETURN_VALUE",
            "The \"load\" hook must return an object",
        );
    }
    if (result.source === undefined || result.source === null) return undefined;
    return {
        source: String(result.source),
        format: typeof result.format === "string" ? result.format : undefined,
    };
};

function register(_specifier, _parentURL, _options) {
    throw moduleError(
        "ERR_NANOJS_UNSUPPORTED",
        "module.register() needs the asynchronous off-thread loader, which nanojs does not provide; " +
            "module.registerHooks() is available for CommonJS require()",
    );
}

function runMain(main) {
    if (main === undefined) {
        main = processObject && processObject.argv ? processObject.argv[1] : undefined;
    }
    if (typeof main !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "main" argument must be of type string. Received type ' +
                receivedType(main),
        );
    }
    if (isBuiltin(main)) return load(main, null, true);
    const resolved = resolveFilename(path.resolve(main), null, true);
    if (typeof resolved !== "string") return undefined;
    if (path.extname(resolved) === ".mjs") {
        throw moduleError(
            "ERR_NANOJS_UNSUPPORTED",
            "runMain() cannot execute an ES module in nanojs",
        );
    }
    return load(resolved, null, true);
}

// ---------------------------------------------------------------------------
// TypeScript type stripping. Only common annotation forms are recognized; the
// parser rejects constructs that would need code generation instead of
// silently dropping them.
// ---------------------------------------------------------------------------

function stripTypeScriptTypes(code, options = {}) {
    if (typeof code !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "code" argument must be of type string. Received type ' +
                receivedType(code),
        );
    }
    if (options === null || typeof options !== "object") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "options" argument must be of type object. Received type ' +
                receivedType(options),
        );
    }
    const mode = options.mode === undefined ? "strip" : options.mode;
    if (mode !== "strip" && mode !== "transform") {
        throw moduleError(
            "ERR_INVALID_ARG_VALUE",
            'The argument \'options.mode\' must be one of: \'strip\', \'transform\'. Received \'' +
                String(mode) + "'",
        );
    }
    if (mode === "transform") {
        throw moduleError(
            "ERR_NANOJS_UNSUPPORTED",
            "stripTypeScriptTypes() transform mode is not supported by nanojs",
        );
    }
    if (options.sourceMap) {
        throw moduleError(
            "ERR_NANOJS_UNSUPPORTED",
            "stripTypeScriptTypes() source map generation is not supported by nanojs",
        );
    }

    const source = String(code);
    const output = source.split("");
    const codeMask = analyzeCode(source);
    const codeOnly = source
        .split("")
        .map((char, index) => (codeMask[index] ? char : " "))
        .join("");
    const mask = (start, end) => {
        for (let index = start; index < end; index += 1) {
            if (output[index] !== "\n" && output[index] !== "\r") output[index] = " ";
        }
    };

    // Constructs that require real code generation are rejected in strip mode,
    // matching Node rather than emitting JavaScript with TS syntax still in it.
    if (/(^|[^A-Za-z0-9_$])(?:const\s+)?enum\s+[A-Za-z_$]/.test(codeOnly)) {
        throw tsSyntaxError("Enums are not supported by nanojs stripTypeScriptTypes()");
    }
    if (/(^|[^A-Za-z0-9_$])namespace\s+[A-Za-z_$]/.test(codeOnly)) {
        throw tsSyntaxError("Namespaces are not supported by nanojs stripTypeScriptTypes()");
    }
    if (/constructor\s*\([^)]*\b(?:public|private|protected|readonly)\b/.test(codeOnly)) {
        throw tsSyntaxError("Parameter properties are not supported by nanojs stripTypeScriptTypes()");
    }
    if (/(^|[^A-Za-z0-9_$])import\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=/.test(codeOnly)) {
        throw tsSyntaxError("TypeScript import-equals is not supported by nanojs stripTypeScriptTypes()");
    }

    // `declare` statements have no runtime representation.
    for (let index = 0; index < source.length; index += 1) {
        if (!codeMask[index]) continue;
        if (!source.startsWith("declare", index) || !isWordBoundary(source, index - 1) ||
            !isWordBoundary(source, index + 7)) {
            continue;
        }
        const next = skipSpace(source, index + 7);
        if (!/^(?:const|let|var|function|class|interface|type|namespace|module|global|enum|abstract)\b/.test(
            source.slice(next),
        )) {
            continue;
        }
        const end = findStatementEnd(source, index + 7);
        mask(index, end);
        index = end - 1;
    }

    // Remove `interface` and `type` declarations, including their bodies.
    for (let index = 0; index < source.length; index += 1) {
        if (!codeMask[index]) continue;
        if (!isWordBoundary(source, index - 1)) continue;
        if (source.startsWith("interface", index) && isWordBoundary(source, index + 9)) {
            let cursor = skipSpaceAndComments(source, index + 9);
            while (cursor < source.length && source[cursor] !== "{") cursor += 1;
            if (cursor >= source.length) break;
            const end = matchBracket(source, cursor, "{", "}");
            if (end < 0) throw tsSyntaxError("Unterminated interface declaration");
            mask(index, end + 1);
            index = end;
            continue;
        }
        if (source.startsWith("type", index) && isWordBoundary(source, index + 4)) {
            let cursor = skipSpace(source, index + 4);
            if (cursor >= source.length || !isIdentifierStart(source[cursor])) continue;
            cursor = skipIdentifier(source, cursor);
            cursor = skipSpace(source, cursor);
            if (source[cursor] === "<") {
                const close = matchBracket(source, cursor, "<", ">");
                if (close < 0) continue;
                cursor = skipSpace(source, close + 1);
            }
            if (source[cursor] !== "=") continue;
            let end = findStatementEnd(source, cursor + 1);
            mask(index, end);
            index = end;
        }
    }

    // Remove `as Type` / `satisfies Type` assertions and non-null `!`.
    for (let index = 0; index < source.length; index += 1) {
        if (!codeMask[index] || output[index] === " ") continue;
        if (isWordBoundary(source, index - 1)) {
            const keyword = source.startsWith("satisfies", index)
                ? "satisfies"
                : source.startsWith("as", index)
                    ? "as"
                    : null;
            if (keyword && isWordBoundary(source, index + keyword.length)) {
                let end = scanTypeExpression(source, index + keyword.length);
                mask(index, end);
                index = end - 1;
                continue;
            }
        }
        if (source[index] === "!" && isNonNullAssertion(source, index)) {
            mask(index, index + 1);
        }
    }

    // Remove `: Type` annotations after identifiers, `)` and `]`.
    const braceKind = analyzeBraces(source);
    for (let index = 0; index < source.length; index += 1) {
        if (!codeMask[index] || output[index] !== ":") continue;
        if (!isTypeAnnotationPosition(source, index, braceKind)) continue;
        const end = scanTypeExpression(source, index + 1);
        if (end <= index + 1) continue;
        let start = index;
        const previous = previousSignificantIndex(source, index);
        if (previous >= 0 && source[previous] === "?") start = previous;
        mask(start, end);
        index = end - 1;
    }

    // Remove generic parameter lists in declarations.
    for (let index = 0; index < source.length; index += 1) {
        if (!codeMask[index] || source[index] !== "<") continue;
        if (!isGenericParameterList(source, index)) continue;
        const end = matchBracket(source, index, "<", ">");
        if (end < 0) continue;
        const previous = previousSignificantIndex(source, index);
        const prefix = source.slice(Math.max(0, previous - 32), previous + 1);
        if (/=\s*$/.test(prefix)) {
            const next = skipSpace(source, end + 1);
            if (source[next] !== "(") {
                throw tsSyntaxError(
                    "Angle-bracket type assertions are not supported by nanojs stripTypeScriptTypes()",
                );
            }
        }
        mask(index, end + 1);
        index = end;
    }

    return output.join("");
}

function isWordBoundary(source, index) {
    if (index < 0 || index >= source.length) return true;
    return !/[A-Za-z0-9_$]/.test(source[index]);
}

function isIdentifierStart(char) {
    return /[A-Za-z_$]/.test(char || "");
}

function skipIdentifier(source, index) {
    while (index < source.length && /[A-Za-z0-9_$]/.test(source[index])) index += 1;
    return index;
}

function skipSpace(source, index) {
    while (index < source.length && /\s/.test(source[index])) index += 1;
    return index;
}

function skipSpaceAndComments(source, index) {
    while (index < source.length) {
        if (/\s/.test(source[index])) {
            index += 1;
        } else if (source.startsWith("//", index)) {
            while (index < source.length && source[index] !== "\n") index += 1;
        } else if (source.startsWith("/*", index)) {
            const end = source.indexOf("*/", index + 2);
            index = end < 0 ? source.length : end + 2;
        } else {
            break;
        }
    }
    return index;
}

function matchBracket(source, start, open, close) {
    let depth = 0;
    for (let index = start; index < source.length; index += 1) {
        const char = source[index];
        if (char === "\"" || char === "'" || char === "`") {
            index = skipString(source, index, char) - 1;
        } else if (source.startsWith("//", index)) {
            while (index < source.length && source[index] !== "\n") index += 1;
        } else if (source.startsWith("/*", index)) {
            const end = source.indexOf("*/", index + 2);
            index = end < 0 ? source.length : end + 1;
        } else if (char === open) {
            depth += 1;
        } else if (char === close) {
            depth -= 1;
            if (depth === 0) return index;
        }
    }
    return -1;
}

function skipString(source, index, quote) {
    index += 1;
    while (index < source.length) {
        if (source[index] === "\\") {
            index += 2;
        } else if (source[index] === quote) {
            return index + 1;
        } else {
            index += 1;
        }
    }
    return index;
}

function findStatementEnd(source, index) {
    let depth = 0;
    for (; index < source.length; index += 1) {
        const char = source[index];
        if (char === "\"" || char === "'" || char === "`") {
            index = skipString(source, index, char) - 1;
        } else if (source.startsWith("//", index)) {
            while (index < source.length && source[index] !== "\n") index += 1;
        } else if (source.startsWith("/*", index)) {
            const end = source.indexOf("*/", index + 2);
            index = end < 0 ? source.length : end + 1;
        } else if (char === "{" || char === "(" || char === "[") {
            depth += 1;
        } else if (char === "}" || char === ")" || char === "]") {
            if (depth === 0) return index;
            depth -= 1;
        } else if (char === ";" && depth === 0) {
            return index + 1;
        } else if (char === "\n" && depth === 0) {
            return index + 1;
        }
    }
    return index;
}

function scanTypeExpression(source, index) {
    index = skipSpace(source, index);
    let depth = 0;
    let sawToken = false;
    let leadingBracket = null;
    for (; index < source.length; index += 1) {
        const char = source[index];
        if (char === "\"" || char === "'" || char === "`") {
            index = skipString(source, index, char) - 1;
            sawToken = true;
        } else if (source.startsWith("//", index)) {
            while (index < source.length && source[index] !== "\n") index += 1;
            index -= 1;
        } else if (source.startsWith("/*", index)) {
            const close = source.indexOf("*/", index + 2);
            index = (close < 0 ? source.length : close + 1);
        } else if (char === "(" || char === "[" || char === "<") {
            if (depth === 0 && !sawToken && leadingBracket === null) leadingBracket = char;
            depth += 1;
            sawToken = true;
        } else if (char === "{") {
            // `): number { ... }` starts a function body once a type token has
            // been seen; a leading `{` is an object type literal.
            if (depth === 0 && sawToken) return index;
            if (depth === 0 && !sawToken && leadingBracket === null) leadingBracket = "{";
            depth += 1;
            sawToken = true;
        } else if (char === ")" || char === "]" || char === "}" || char === ">") {
            if (depth === 0) return index;
            depth -= 1;
            if (depth === 0 && (char === ")" || char === "]" || char === "}")) {
                if (leadingBracket === "(" && char === ")") {
                    const next = skipSpace(source, index + 1);
                    if (source.startsWith("=>", next)) {
                        index = next + 1;
                        leadingBracket = null;
                        sawToken = true;
                        continue;
                    }
                }
                return index + 1;
            }
        } else if (depth === 0) {
            if (char === ";" || char === "," || char === "=" || char === "\n") return index;
            if (char === "|" || char === "&") {
                const next = source[index + 1];
                if (next === "|" || next === "&" || next === "=") return index;
            }
            if (/[A-Za-z0-9_$]/.test(char)) sawToken = true;
        }
    }
    return index;
}

function previousSignificantIndex(source, index) {
    let cursor = index - 1;
    while (cursor >= 0 && /\s/.test(source[cursor])) cursor -= 1;
    return cursor;
}

function previousWord(source, index) {
    let cursor = previousSignificantIndex(source, index);
    if (cursor < 0 || !/[A-Za-z0-9_$]/.test(source[cursor])) return "";
    let end = cursor + 1;
    while (cursor >= 0 && /[A-Za-z0-9_$]/.test(source[cursor])) cursor -= 1;
    return source.slice(cursor + 1, end);
}

function analyzeCode(source) {
    // Marks positions that are ordinary code (not string/template/comment
    // text) so punctuation inside literals is never treated as TypeScript.
    const code = new Uint8Array(source.length).fill(1);
    for (let index = 0; index < source.length; index += 1) {
        const char = source[index];
        if (char === "\"" || char === "'" || char === "`") {
            const end = skipString(source, index, char);
            code.fill(0, index, end);
            index = end - 1;
        } else if (source.startsWith("//", index)) {
            let end = index;
            while (end < source.length && source[end] !== "\n") end += 1;
            code.fill(0, index, end);
            index = end - 1;
        } else if (source.startsWith("/*", index)) {
            const close = source.indexOf("*/", index + 2);
            const end = close < 0 ? source.length : close + 2;
            code.fill(0, index, end);
            index = end - 1;
        }
    }
    return code;
}

function analyzeBraces(source) {
    // 0 = ordinary block, 1 = object literal/destructuring pattern,
    // 2 = class body. Positions outside any brace are -1.
    const kinds = new Int8Array(source.length).fill(-1);
    const stack = [];
    let current = -1;
    for (let index = 0; index < source.length; index += 1) {
        const char = source[index];
        if (char === "\"" || char === "'" || char === "`") {
            index = skipString(source, index, char) - 1;
            continue;
        }
        if (source.startsWith("//", index)) {
            while (index < source.length && source[index] !== "\n") index += 1;
            continue;
        }
        if (source.startsWith("/*", index)) {
            const end = source.indexOf("*/", index + 2);
            index = end < 0 ? source.length : end + 1;
            continue;
        }
        if (char === "{") {
            const prefix = source.slice(Math.max(0, index - 80), index);
            const word = previousWord(source, index);
            let kind = 0;
            if (/\bclass\b[^;{}]*$/.test(prefix)) {
                kind = 2;
            } else if (
                word === "return" ||
                word === "yield" ||
                word === "await" ||
                word === "typeof" ||
                word === "void" ||
                word === "delete" ||
                word === "new" ||
                word === "in" ||
                word === "of" ||
                word === "const" ||
                word === "let" ||
                word === "var" ||
                word === "case"
            ) {
                kind = 1;
            } else {
                const previous = previousSignificantIndex(source, index);
                const previousChar = previous >= 0 ? source[previous] : "";
                if (
                    previousChar === "=" ||
                    previousChar === "(" ||
                    previousChar === "[" ||
                    previousChar === "," ||
                    previousChar === ":" ||
                    previousChar === "?"
                ) {
                    kind = 1;
                }
            }
            stack.push(kind);
            current = kind;
        } else if (char === "}") {
            stack.pop();
            current = stack.length ? stack[stack.length - 1] : -1;
        }
        kinds[index] = current;
    }
    return kinds;
}

function findStatementStart(source, index) {
    let cursor = index - 1;
    while (cursor >= 0) {
        const char = source[cursor];
        if (char === ";" || char === "{" || char === "}" || char === "\n") break;
        cursor -= 1;
    }
    return cursor + 1;
}

function hasTernaryQuestion(text) {
    for (let index = 0; index < text.length; index += 1) {
        if (text[index] !== "?") continue;
        const next = text[index + 1];
        if (next === "?" || next === ".") {
            index += 1;
            continue;
        }
        // `a?:` optional markers are handled by the caller before this point.
        if (/^\s*$/.test(text.slice(index + 1))) continue;
        return true;
    }
    return false;
}

function isTypeAnnotationPosition(source, index, braceKind) {
    // Object literal keys and destructuring renames use `:` as punctuation.
    if (braceKind[index] === 1) return false;

    // Ternary `? :` pairs and `case x:` labels use `:` as punctuation. Type
    // annotations follow an identifier, `)`, `]`, or `?`.
    let cursor = previousSignificantIndex(source, index);
    if (cursor < 0) return false;
    const char = source[cursor];
    if (char === "?") return true;
    if (char === ")" || char === "]") return true;
    if (!/[A-Za-z0-9_$!]/.test(char)) return false;

    const statementStart = findStatementStart(source, index);
    const prefix = source.slice(statementStart, index);
    if (/\bcase\b[^?]*$/.test(prefix)) return false;
    if (hasTernaryQuestion(prefix)) return false;
    // A bare `identifier:` is a JavaScript label unless we are in a class body,
    // where the same shape declares a field.
    if (braceKind[index] !== 2 && /^\s*[A-Za-z_$][A-Za-z0-9_$]*\s*$/.test(prefix)) {
        return false;
    }

    // A type annotation is followed (after the type) by `=`, `,`, `)`, `{`,
    // `;`, or a newline; probe the scanned type for one of those terminators.
    const end = scanTypeExpression(source, index + 1);
    if (end <= index + 1) return false;
    let terminatorIndex = end;
    while (
        terminatorIndex < source.length &&
        (source[terminatorIndex] === " " ||
            source[terminatorIndex] === "\t" ||
            source[terminatorIndex] === "\r")
    ) {
        terminatorIndex += 1;
    }
    const terminator = source[terminatorIndex];
    if (terminator === "=" || terminator === "," || terminator === ")" ||
        terminator === ";" || terminator === "{" || terminator === "\n" ||
        terminator === undefined) {
        return /^[\s]*[A-Za-z0-9_$"'([{-]/.test(source.slice(index + 1, end));
    }
    return false;
}

function isNonNullAssertion(source, index) {
    const next = source[index + 1];
    if (next === "=") return false;
    if (next === "!" ) return false;
    let cursor = index - 1;
    while (cursor >= 0 && /\s/.test(source[cursor])) cursor -= 1;
    return cursor >= 0 && /[A-Za-z0-9_$)\]]/.test(source[cursor]);
}

function isGenericParameterList(source, index) {
    let cursor = index - 1;
    while (cursor >= 0 && /\s/.test(source[cursor])) cursor -= 1;
    if (cursor < 0) return false;
    if (!/[A-Za-z0-9_$=(,:]/.test(source[cursor])) return false;
    // Only `function f<T>`, `class C<T>`, `interface I<T>`, and arrow
    // functions `const f = <T>(...)` are common enough to handle here.
    const prefix = source.slice(Math.max(0, cursor - 32), cursor + 1);
    // Only declaration headers and arrow-function generic parameters are
    // recognized; comparisons like `a < b > c` must be left untouched.
    return /\b(function|class|interface|type)\s+[A-Za-z0-9_$]+\s*$/.test(prefix) ||
        /=\s*$/.test(prefix);
}

function tsSyntaxError(message) {
    return moduleError("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", message);
}

// ---------------------------------------------------------------------------
// Install the full surface on the shared built-in object.
// ---------------------------------------------------------------------------

Module.Module = Module;
Module.SourceMap = SourceMap;
Module._cache = cjsCache;
Module._pathCache = Object.create(null);
Module._debug = function debug(...args) {
    const env = processObject && processObject.env ? processObject.env.NODE_DEBUG : undefined;
    if (typeof env !== "string" || (env !== "*" && !/(^|,)\s*module\s*(,|$)/.test(env))) return;
    const util = getBuiltin("node:util");
    const text = "MODULE " + (util && typeof util.format === "function"
        ? util.format(...args)
        : args.map(String).join(" ")) + "\n";
    const stderr = processObject && processObject.stderr;
    if (stderr && typeof stderr.write === "function") stderr.write(text);
};
Module._extensions = Object.create(null);
Module._extensions[".js"] = function compileJavaScript(module, filename) {
    module._compile(readTextFile(filename), filename);
};
Module._extensions[".json"] = function compileJson(module, filename) {
    const source = readTextFile(filename);
    try {
        module.exports = JSON.parse(source);
    } catch (error) {
        throw moduleError(
            "ERR_INVALID_JSON",
            "Invalid JSON in '" + filename + "': " + error.message,
            SyntaxError,
        );
    }
    module.loaded = true;
};
Module._extensions[".node"] = function compileNativeAddon() {
    throw moduleError(
        "ERR_DLOPEN_FAILED",
        "nanojs does not support native addons",
        Error,
    );
};
Module._findPath = findPath;
Module._initPaths = initializeGlobalPaths;
Module._nodeModulePaths = nodeModulePaths;
Module._preloadModules = preloadModules;
Module._resolveFilename = resolveFilename;
Module._resolveLookupPaths = resolveLookupPaths;
cjsHooks.resolveLookupPaths = resolveLookupPaths;
Module._load = load;
Module.constants = moduleConstants;
Module.createRequire = createRequire;
Module.enableCompileCache = enableCompileCache;
Module.findPackageJSON = findPackageJSON;
Module.findSourceMap = findSourceMap;
Module.flushCompileCache = flushCompileCache;
Module.getCompileCacheDir = getCompileCacheDir;
Module.getSourceMapsSupport = getSourceMapsSupport;
Module.globalPaths = globalPaths;
Module.isBuiltin = isBuiltin;
Module.register = register;
Module.registerHooks = registerHooks;
Module.runMain = runMain;
Module.setSourceMapsSupport = setSourceMapsSupport;
Module.stripTypeScriptTypes = stripTypeScriptTypes;
Module.syncBuiltinESMExports = syncBuiltinESMExports;

// Node exposes these deprecated internals through non-enumerable accessors so
// they are patchable but absent from `Object.keys(require("node:module"))`.
let readPackageImpl = readPackage;
Object.defineProperty(Module, "_readPackage", {
    configurable: true,
    enumerable: false,
    get() {
        return readPackageImpl;
    },
    set(value) {
        readPackageImpl = value;
    },
});

function moduleStat(filename) {
    if (typeof filename !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "filename" argument must be of type string. Received type ' +
                receivedType(filename),
        );
    }
    // Matches Node's internalModuleStat contract: 0 for a file, 1 for a
    // directory, and a negative errno for failures (ENOENT maps to -2).
    try {
        const stat = statPath(filename, true);
        return stat.isDirectory === true ||
            (typeof stat.isDirectory === "function" && stat.isDirectory())
            ? 1
            : 0;
    } catch (error) {
        if (error && error.code === "ENOENT") return -2;
        if (error && error.code === "ENOTDIR") return -20;
        if (error && typeof error.errno === "number") return -Math.abs(error.errno);
        return -2;
    }
}

let statImpl = moduleStat;
Object.defineProperty(Module, "_stat", {
    configurable: true,
    enumerable: false,
    get() {
        return statImpl;
    },
    set(value) {
        statImpl = value;
    },
});

let wrapperValue = [
    "(function (exports, require, module, __filename, __dirname) { ",
    "\n});",
];
Object.defineProperty(Module, "wrapper", {
    configurable: false,
    enumerable: false,
    get() {
        return wrapperValue;
    },
    set(value) {
        wrapperValue = value;
    },
});

function moduleWrap(script) {
    return wrapperValue[0] + script + wrapperValue[1];
}

Object.defineProperty(Module, "wrap", {
    configurable: false,
    enumerable: false,
    get() {
        return moduleWrap;
    },
    set(value) {
        moduleWrap = value;
    },
});

initializeGlobalPaths();
