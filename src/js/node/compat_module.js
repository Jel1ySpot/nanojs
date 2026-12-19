import std from "njs:native/std";
import runtime from "njs:native/runtime";
import {
    nodeModulePaths,
    globalPaths,
    initializeGlobalPaths,
    resolveLookupPaths,
    findPath,
    readPackage,
    resolveRequest,
    scopeTarget,
    HOOK_CONDITIONS_REQUIRE,
    isModule,
    packageType,
} from "./module/resolution.js";
import Module from "./module_base.js";
import { isPreloading, preloadParent } from "./module/preload.js";
import {
    compileCacheStatus,
    enableCompileCache,
    flushCompileCache,
    getCompileCacheDir,
} from "./module/compile_cache.js";
import { validateString, validateObject } from "./validators.js";
import { SourceMap } from "./module/source_map.js";
import {
    getSourceMapsSupport,
    setSourceMapsSupport,
    findSourceMap,
} from "./module/source_map_cache.js";
import urlModule from "./url.js";
import { path, cjsHooks, cjsCache, cjsResolve, cjsEvaluate, cjsRequireModule } from "../core.js";
import { getBuiltin, loadedBuiltin, resolveBuiltin, syncBuiltinESMExports } from "../registry.js";

// Adds the Node `Module` surface, synchronous CommonJS loader hooks, source
// map helpers, and the remaining `node:module` utilities to the shared built-in object.

const { createRequire, isBuiltin } = Module;
import processObject from "./process.js";
const nativeFs = std.fs;

function moduleError(code, message, Base = TypeError) {
    const error = new Base(message);
    error.code = code;
    return error;
}

function receivedType(value) {
    return value === null ? "null" : typeof value;
}

// ---------------------------------------------------------------------------
// CommonJS lookup uses native stat before node:fs is initialized.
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
        return (
            stat.isDirectory === true ||
            (typeof stat.isDirectory === "function" && stat.isDirectory())
        );
    } catch (_) {
        return false;
    }
}

function readTextFile(filename) {
    const target = String(filename);
    const fs = loadedBuiltin("fs");
    return fs ? String(fs.readFileSync(target, "utf8")) : nativeFs.readTextFileSync(target);
}

function currentDirectory() {
    try {
        return processObject && typeof processObject.cwd === "function" ? processObject.cwd() : "/";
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

Object.defineProperty(Module.prototype, "isPreloading", { configurable: true, get: isPreloading });

Module.prototype._compile = function _compile(content, filename) {
    if (typeof content !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "content" argument must be of type string. Received type ' + receivedType(content)
        );
    }
    if (typeof filename !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "filename" argument must be of type string. Received type ' +
                receivedType(filename)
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
            'The "filename" argument must be of type string. Received type ' +
                receivedType(filename)
        );
    }
    const extension = findLongestRegisteredExtension(filename);
    const handler = Module._extensions[extension];
    if (typeof handler !== "function") {
        throw moduleError(
            "ERR_UNKNOWN_FILE_EXTENSION",
            "Unknown file extension " + JSON.stringify(extension) + " for " + filename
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
cjsHooks.validateString = validateString;
cjsHooks.validateObject = validateObject;
cjsHooks.createModule = function createModule(filename, parentFilename) {
    const parent = parentFilename
        ? (preloadParent(parentFilename) ?? cjsCache[parentFilename] ?? null)
        : null;
    const module = new Module(filename, parent);
    module.filename = filename;
    module.path = path.dirname(filename);
    module.paths =
        !path.isAbsolute(filename) && urlModule.URL.canParse(filename)
            ? []
            : nodeModulePaths(module.path);
    return module;
};

// ---------------------------------------------------------------------------
// Resolution helpers.
// ---------------------------------------------------------------------------

function resolveFilename(request, parent, _isMain, options) {
    if (typeof request !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "request" argument must be of type string. Received type ' + receivedType(request)
        );
    }
    if (resolveBuiltin(request)) return request;
    const directory = parent?.path ?? currentDirectory();
    const parentFilename =
        parent && typeof parent.filename === "string" ? parent.filename : undefined;
    return cjsResolve(request, directory, parentFilename, options);
}

function load(request, parent, isMain) {
    const directory = parent?.path ?? currentDirectory();
    const base = parent?.filename || path.join(directory, "module-loader.js");
    return createRequire(base)(request);
}

function preloadModules(requests, parent) {
    if (!Array.isArray(requests)) {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "requests" argument must be an instance of Array. Received type ' +
                receivedType(requests)
        );
    }
    for (const request of requests) load(request, parent, false);
}

// ---------------------------------------------------------------------------
// package.json helpers.
// ---------------------------------------------------------------------------

function nearestPackageJSON(target) {
    let directory = isDirectory(target) ? target : path.dirname(target);
    while (true) {
        if (fileExists(path.join(directory, "nano.toml"))) return undefined;
        const candidate = path.join(directory, "package.json");
        if (fileExists(candidate)) return path.toNamespacedPath(candidate);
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
                'The "base" argument must be of type string. Received type ' + receivedType(base)
            );
        }
    }

    const first = specifier[0];
    const absolute = path.isAbsolute(specifier);
    const isURLSpecifier = !absolute && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier);
    const isBare = specifier !== "" && first !== "." && !absolute && !isURLSpecifier;
    if (!isBare && !isURLSpecifier && base === "data:") {
        throw moduleError(
            "ERR_UNSUPPORTED_RESOLVE_REQUEST",
            'Failed to resolve module specifier "' + specifier + '" from "data:"'
        );
    }
    if (isURLSpecifier && !specifier.startsWith("file:")) {
        throw moduleError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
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
        const parent = path.join(baseDirectory, "_");
        if (!specifier.startsWith("#")) {
            const name = specifier
                .split("/")
                .slice(0, specifier.startsWith("@") ? 2 : 1)
                .join("/");
            const archive = cjsHooks.packageManifest?.(parent, name);
            if (archive) return path.toNamespacedPath(archive);
            const own = nearestPackageJSON(parent);
            if (own) {
                const info = Module._readPackage(path.dirname(own));
                if (info.name === name && info.exports !== undefined) return own;
            }
            if (!cjsHooks.packageResolve) {
                for (const modules of nodeModulePaths(baseDirectory)) {
                    const candidate = path.join(modules, name, "package.json");
                    if (fileExists(candidate)) return path.toNamespacedPath(candidate);
                }
            }
        }
        const resolved =
            cjsHooks.packageResolve?.(parent, specifier, true) ??
            resolveRequest(specifier, baseDirectory, undefined, true);
        if (isBuiltin(resolved))
            throw moduleError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file");
        const archive = cjsHooks.packageManifest?.(resolved, "");
        return archive ? path.toNamespacedPath(archive) : nearestPackageJSON(resolved);
    }

    let target;
    if (specifier.startsWith("file:")) target = fileHrefToPath(specifier);
    else if (path.isAbsolute(specifier)) target = specifier;
    else target = path.resolve(baseDirectory, specifier);
    const archived = cjsHooks.packageManifest?.(target, "");
    if (archived) return path.toNamespacedPath(archived);
    if (!fileExists(target) && !isDirectory(target)) {
        throw moduleError(
            "ERR_MODULE_NOT_FOUND",
            "Cannot find module '" + specifier + "' imported from " + base
        );
    }
    return nearestPackageJSON(target);
}

const moduleConstants = Object.freeze(
    Object.assign(Object.create(null), {
        compileCacheStatus,
    })
);

// ---------------------------------------------------------------------------
// Synchronous loader hooks run newest first for both CommonJS and ESM.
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
            'The "' +
                name +
                '" property must be of type function. Received type ' +
                receivedType(value)
        );
    }
}

function registerHooks(hooks) {
    if (hooks === null || typeof hooks !== "object") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "hooks" argument must be of type object. Received type ' + receivedType(hooks)
        );
    }
    const resolve = hooks.resolve;
    const load = hooks.load;
    validateHook(resolve, "hooks.resolve");
    validateHook(load, "hooks.load");

    if (resolve || load) runtime.load("node/module/loader.js").installSync(resolveHooks, loadHooks);
    const instance = new ModuleHooks(resolve, load);
    if (typeof resolve === "function") resolveHooks.push(instance);
    if (typeof load === "function") loadHooks.push(instance);
    return instance;
}

function hookUrl(value) {
    const text = String(value);
    if (path.isAbsolute(text)) return pathToFileHref(text);
    return text;
}

function hookPath(value) {
    const text = String(value);
    if (text.startsWith("file:")) return fileHrefToPath(text);
    return text;
}

function formatForPath(filename) {
    if (!path.isAbsolute(filename)) return resolveBuiltin(filename) ? "builtin" : undefined;
    const kind = cjsHooks.packageKind?.(filename);
    if (kind != null) return ["module", "commonjs", "json"][kind];
    const extension = path.extname(filename);
    if (extension === ".json") return "json";
    if (extension === ".mjs") return "module";
    if (extension === ".cjs") return "commonjs";
    if (extension === ".js" || !extension) return packageType(filename);
}

cjsHooks.hasResolveHooks = () => resolveHooks.length !== 0;
cjsHooks.resolve = function (specifier, fromDirectory, parentFilename, options, details) {
    function defaultResolve(name, parent) {
        const builtin = resolveBuiltin(name);
        if (builtin) return builtin;
        if (
            parent &&
            !path.isAbsolute(parent) &&
            urlModule.URL.canParse(parent) &&
            !path.isAbsolute(name)
        )
            throw moduleError(
                "MODULE_NOT_FOUND",
                "Cannot resolve " + name + " from " + parent,
                Error
            );
        const archived =
            options?.paths === undefined && cjsHooks.packageResolve?.(parent ?? "", name);
        return (
            archived ||
            resolveRequest(
                name,
                parent && path.isAbsolute(parent) ? path.dirname(parent) : fromDirectory,
                options
            )
        );
    }
    if (!resolveHooks.length) return defaultResolve(specifier, parentFilename);
    const parentURL = parentFilename
        ? hookUrl(parentFilename)
        : pathToFileHref(path.join(fromDirectory, "__nanojs_hook_parent__.js"));
    const context = {
        conditions: HOOK_CONDITIONS_REQUIRE.slice(),
        importAttributes: {},
        parentURL,
    };
    const loader = runtime.load("node/module/loader.js");
    const result = loader.runSync(resolveHooks, "resolve", specifier, context, (name, ctx) => {
        const resolved = defaultResolve(
            String(name),
            ctx.parentURL === parentURL ? parentFilename : hookPath(ctx.parentURL)
        );
        return { url: hookUrl(resolved), format: formatForPath(resolved), shortCircuit: true };
    });
    if (typeof result?.url !== "string" || !urlModule.URL.canParse(result.url))
        throw moduleError("ERR_INVALID_RETURN_VALUE", "resolve must return an absolute URL");
    if (details) {
        details.format = result.format;
        details.importAttributes = result.importAttributes;
    }
    return hookPath(result.url);
};

cjsHooks.load = function (filename, details) {
    if (!loadHooks.length && !details?.format) return;
    const url = hookUrl(filename);
    const format = details?.format ?? formatForPath(filename);
    const context = {
        conditions: HOOK_CONDITIONS_REQUIRE.slice(),
        format,
        importAttributes: details?.importAttributes ?? {},
    };
    const loader = runtime.load("node/module/loader.js");
    const result = loader.runSync(loadHooks, "load", url, context, (name, ctx) => {
        if (name !== url || (!path.isAbsolute(filename) && urlModule.URL.canParse(filename)))
            return loader.load(name, ctx);
        return { format: ctx.format, source: null, shortCircuit: true };
    });
    if (!result || typeof result !== "object")
        throw moduleError("ERR_INVALID_RETURN_VALUE", "load must return an object");
    if (result.source == null && result.format === formatForPath(filename) && !details?.format)
        return;
    return {
        source: result.source == null ? undefined : loader.sourceText(result.source),
        format: result.format ?? format,
    };
};

function register(specifier, parentURL, options) {
    if (!cjsHooks.registerLoader)
        throw moduleError("ERR_NANOJS_UNSUPPORTED", "module.register() requires async-io");
    if (parentURL && typeof parentURL === "object" && !(parentURL instanceof urlModule.URL)) {
        options = parentURL;
        parentURL = options.parentURL;
    }
    if (options?.transferList?.length)
        throw moduleError("ERR_NANOJS_UNSUPPORTED", "Loader transfer lists are unavailable");
    const parent = parentURL ?? pathToFileHref(path.join(currentDirectory(), "[loader]"));
    const href = runtime.load("node/module/loader.js").resolveURL(specifier, parent);
    const data = options?.data;
    const active = new Set();
    function validate(value) {
        if (
            value === null ||
            typeof value === "boolean" ||
            typeof value === "string" ||
            Number.isFinite(value)
        )
            return;
        const invalid = () => {
            throw moduleError("ERR_NANOJS_UNSUPPORTED", "Loader data requires JSON values");
        };
        if (
            typeof value !== "object" ||
            active.has(value) ||
            ![null, Array.isArray(value) ? Array.prototype : Object.prototype].includes(
                Object.getPrototypeOf(value)
            )
        )
            invalid();
        active.add(value);
        const array = Array.isArray(value);
        const keys = Reflect.ownKeys(value);
        if (array && keys.length !== value.length + 1) invalid();
        for (const key of keys) {
            if (array && key === "length") continue;
            if (
                array &&
                (typeof key !== "string" ||
                    !Number.isInteger(+key) ||
                    +key < 0 ||
                    +key >= value.length ||
                    String(+key) !== key)
            )
                invalid();
            const property = Object.getOwnPropertyDescriptor(value, key);
            if (typeof key === "symbol" || !property?.enumerable || !("value" in property))
                invalid();
            validate(property.value);
        }
        active.delete(value);
    }
    if (data !== undefined) validate(data);
    const payload = JSON.stringify({ data });
    cjsHooks.registerLoader(href, payload);
}

function runMain(main) {
    if (main === undefined) {
        main = processObject && processObject.argv ? processObject.argv[1] : undefined;
    }
    if (typeof main !== "string") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "main" argument must be of type string. Received type ' + receivedType(main)
        );
    }
    if (isBuiltin(main)) return load(main, null, true);
    const resolved = resolveFilename(path.resolve(main), null, true);
    if (typeof resolved !== "string") return undefined;
    if (path.extname(resolved) === ".mjs") {
        throw moduleError(
            "ERR_NANOJS_UNSUPPORTED",
            "runMain() cannot execute an ES module in nanojs"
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
            'The "code" argument must be of type string. Received type ' + receivedType(code)
        );
    }
    if (options === null || typeof options !== "object") {
        throw moduleError(
            "ERR_INVALID_ARG_TYPE",
            'The "options" argument must be of type object. Received type ' + receivedType(options)
        );
    }
    const mode = options.mode === undefined ? "strip" : options.mode;
    if (mode !== "strip" && mode !== "transform") {
        throw moduleError(
            "ERR_INVALID_ARG_VALUE",
            "The argument 'options.mode' must be one of: 'strip', 'transform'. Received '" +
                String(mode) +
                "'"
        );
    }
    if (mode === "transform") {
        throw moduleError(
            "ERR_NANOJS_UNSUPPORTED",
            "stripTypeScriptTypes() transform mode is not supported by nanojs"
        );
    }
    if (options.sourceMap) {
        throw moduleError(
            "ERR_NANOJS_UNSUPPORTED",
            "stripTypeScriptTypes() source map generation is not supported by nanojs"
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
        throw tsSyntaxError(
            "Parameter properties are not supported by nanojs stripTypeScriptTypes()"
        );
    }
    if (/(^|[^A-Za-z0-9_$])import\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=/.test(codeOnly)) {
        throw tsSyntaxError(
            "TypeScript import-equals is not supported by nanojs stripTypeScriptTypes()"
        );
    }

    // `declare` statements have no runtime representation.
    for (let index = 0; index < source.length; index += 1) {
        if (!codeMask[index]) continue;
        if (
            !source.startsWith("declare", index) ||
            !isWordBoundary(source, index - 1) ||
            !isWordBoundary(source, index + 7)
        ) {
            continue;
        }
        const next = skipSpace(source, index + 7);
        if (
            !/^(?:const|let|var|function|class|interface|type|namespace|module|global|enum|abstract)\b/.test(
                source.slice(next)
            )
        ) {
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
                    "Angle-bracket type assertions are not supported by nanojs stripTypeScriptTypes()"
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
        if (char === '"' || char === "'" || char === "`") {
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
        if (char === '"' || char === "'" || char === "`") {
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
        if (char === '"' || char === "'" || char === "`") {
            index = skipString(source, index, char) - 1;
            sawToken = true;
        } else if (source.startsWith("//", index)) {
            while (index < source.length && source[index] !== "\n") index += 1;
            index -= 1;
        } else if (source.startsWith("/*", index)) {
            const close = source.indexOf("*/", index + 2);
            index = close < 0 ? source.length : close + 1;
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
        if (char === '"' || char === "'" || char === "`") {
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
        if (char === '"' || char === "'" || char === "`") {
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
    if (
        terminator === "=" ||
        terminator === "," ||
        terminator === ")" ||
        terminator === ";" ||
        terminator === "{" ||
        terminator === "\n" ||
        terminator === undefined
    ) {
        return /^[\s]*[A-Za-z0-9_$"'([{-]/.test(source.slice(index + 1, end));
    }
    return false;
}

function isNonNullAssertion(source, index) {
    const next = source[index + 1];
    if (next === "=") return false;
    if (next === "!") return false;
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
    return (
        /\b(function|class|interface|type)\s+[A-Za-z0-9_$]+\s*$/.test(prefix) ||
        /=\s*$/.test(prefix)
    );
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
    const text =
        "MODULE " +
        (util && typeof util.format === "function"
            ? util.format(...args)
            : args.map(String).join(" ")) +
        "\n";
    const stderr = processObject && processObject.stderr;
    if (stderr && typeof stderr.write === "function") stderr.write(text);
};
Module._extensions = Object.create(null);
cjsHooks.extensions = Module._extensions;
cjsHooks.loadExtension = (module, filename) => module.load(filename);
cjsHooks.requireModule = !runtime.noRequireModule;
cjsHooks.isModule = isModule;
runtime.setHook("packageType", packageType);
runtime.setHook("cjsReexport", (base, id) => {
    if (Module.isBuiltin(id) || (!path.isAbsolute(base) && !path.isAbsolute(id))) return;
    let target;
    try {
        target = cjsHooks.packageResolve?.(base, id) ?? resolveRequest(id, path.dirname(base));
        if (
            cjsHooks.packageKind?.(target) == null &&
            processObject.permission &&
            !processObject.permission.has("fs.read", target)
        )
            return;
    } catch (error) {
        // Optional imports in dead branches need not exist at link time.
        if (
            [
                "MODULE_NOT_FOUND",
                "ERR_MODULE_NOT_FOUND",
                "ERR_PACKAGE_IMPORT_NOT_DEFINED",
                "ERR_PACKAGE_PATH_NOT_EXPORTED",
                "ERR_ACCESS_DENIED",
                "EACCES",
                "EPERM",
            ].includes(error.code)
        )
            return;
        throw error;
    }
    if (path.isAbsolute(target) && /\.(c?js)$/.test(target)) return target;
});
const circularExports = new Proxy(
    {},
    {
        get(target, key, receiver) {
            if (key !== "__esModule" && !Reflect.has(target, key))
                processObject.emitWarning(
                    "Accessing non-existent property '" +
                        String(key) +
                        "' of module exports inside circular dependency"
                );
            return Reflect.get(target, key, receiver);
        },
    }
);
const circular = new WeakMap();
cjsHooks.circular = (module) => {
    const value = module.exports;
    if (
        value &&
        typeof value === "object" &&
        !runtime.isProxy(value) &&
        Object.getPrototypeOf(value) === Object.prototype &&
        !value.__esModule &&
        Object.isExtensible(value)
    ) {
        circular.set(module, value);
        Object.setPrototypeOf(value, circularExports);
    }
};
cjsHooks.finishLoading = (module) => {
    const value = circular.get(module);
    if (value && Object.getPrototypeOf(value) === circularExports) {
        Object.setPrototypeOf(value, Object.prototype);
        circular.delete(module);
    }
};
runtime.setHook("packageScope", (request, base, esm) =>
    scopeTarget(request, path.dirname(base), esm)
);
runtime.setHook("packageImport", (name, base) =>
    resolveRequest(name, path.dirname(base), undefined, true)
);
runtime.setHook("runMain", (filename) => {
    if (Module.runMain === runMain) return false;
    Module.runMain(filename);
    return true;
});
Module._extensions[".js"] = function compileJavaScript(module, filename) {
    const source = readTextFile(filename);
    if (
        (filename.endsWith(".js") || !path.extname(filename)) &&
        cjsHooks.moduleSyntax(source) &&
        isModule(filename, true)
    ) {
        delete cjsCache[filename];
        module.exports = cjsRequireModule(filename);
        cjsCache[filename] = module;
    } else module._compile(source, filename);
};
Module._extensions[".json"] = function compileJson(module, filename) {
    const source = readTextFile(filename);
    try {
        module.exports = JSON.parse(source);
    } catch (error) {
        throw moduleError("ERR_INVALID_JSON", filename + ": " + error.message, SyntaxError);
    }
    module.loaded = true;
};
Module._extensions[".node"] = function loadAddon(module, filename) {
    processObject.dlopen(module, filename);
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
                receivedType(filename)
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
        if (error?.code === "ERR_ACCESS_DENIED") throw error;
        if (error && error.code === "ENOENT") return -2;
        if (error && error.code === "ENOTDIR") return -20;
        if (error && typeof error.errno === "number") return -Math.abs(error.errno);
        return -2;
    }
}

let statImpl = moduleStat;
let statWarned = false;
Object.defineProperty(Module, "_stat", {
    configurable: true,
    enumerable: false,
    get() {
        return statImpl;
    },
    set(value) {
        if (!statWarned) {
            statWarned = true;
            processObject.emitWarning(
                "Module._stat is an experimental feature and might change at any time",
                "ExperimentalWarning"
            );
        }
        statImpl = value;
    },
});

const defaultWrapper = ["(function (exports, require, module, __filename, __dirname) { ", "\n});"];
let wrapperValue = defaultWrapper.slice();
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

const originalWrap = moduleWrap;
cjsHooks.wrap = (source) =>
    moduleWrap !== originalWrap ||
    wrapperValue[0] !== defaultWrapper[0] ||
    wrapperValue[1] !== defaultWrapper[1]
        ? moduleWrap(source)
        : undefined;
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

export default Module;
