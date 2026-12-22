import { loadedBuiltin, resolveBuiltin } from "../../registry.js";
import runtime from "njs:native/runtime";
import { loadMap } from "./package_map.js";
import std from "njs:native/std";
import { path, cjsHooks } from "../../core.js";
import { invalidArgValue } from "../errors.js";
import { validateString } from "../validators.js";
import Module from "../module_base.js";
import processObject from "../process.js";

const { isBuiltin } = Module;
let packageMap;
function scope(directory, accessibleOnly = false) {
    while (path.basename(directory) !== "node_modules") {
        if (
            accessibleOnly &&
            processObject.permission &&
            !processObject.permission.has("fs.read", path.join(directory, "package.json"))
        )
            return;
        const info = Module._readPackage(directory);
        if (info.exists) return info;
        const parent = path.dirname(directory);
        if (directory === parent) return;
        directory = parent;
    }
}
export function packageType(filename) {
    return scope(path.dirname(filename), true)?.type;
}
export function isModule(filename, syntax = false) {
    const type = packageType(filename);
    if (type === "module" || type === "commonjs") return type === "module";
    return syntax;
}
const preserveSymlinks =
    runtime.preserveSymlinks || processObject.env.NODE_PRESERVE_SYMLINKS === "1";
const currentDirectory = () => processObject.cwd();
const moduleError = (code, message, Type = TypeError) => Object.assign(new Type(message), { code });
const relativePattern = path.sep === "\\" ? /^\.{1,2}(?:[\\/]|$)/ : /^\.{1,2}(?:\/|$)/;
const isRelative = (request) => relativePattern.test(request);
function nodeModulePaths(from) {
    validateString(from, "from");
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
    return paths;
}

const globalPaths = [];

function initializeGlobalPaths() {
    const paths = [];
    const env = processObject && processObject.env ? processObject.env : null;
    if (env && typeof env.NODE_PATH === "string" && env.NODE_PATH) {
        for (const entry of env.NODE_PATH.split(path.delimiter)) {
            if (entry) paths.push(entry);
        }
    }
    const home = path.sep === "\\" ? env?.USERPROFILE : env?.HOME;
    if (home) {
        paths.push(path.join(home, ".node_modules"));
        paths.push(path.join(home, ".node_libraries"));
    }
    const execPath = processObject && processObject.execPath;
    if (typeof execPath === "string" && path.isAbsolute(execPath)) {
        paths.push(
            path.resolve(path.dirname(execPath), path.sep === "\\" ? "." : "..", "lib", "node")
        );
    }

    globalPaths.length = 0;
    for (const entry of paths) {
        if (entry && !globalPaths.includes(entry)) globalPaths.push(entry);
    }
}

function resolveLookupPaths(request, parent) {
    if (isBuiltin(request)) return null;
    let parentPath = parent?.path ?? null;
    if (parentPath === null) {
        const parentFile =
            parent && typeof parent.filename === "string" && parent.filename
                ? parent.filename
                : parent && typeof parent.id === "string" && parent.id
                  ? parent.id
                  : null;
        if (parentFile) parentPath = path.dirname(parentFile);
    }
    if (isRelative(request)) {
        return [parentPath || "."];
    }
    const paths = [];
    const parentPaths =
        parent && Array.isArray(parent.paths) && parent.paths.length
            ? parent.paths
            : nodeModulePaths(parentPath || currentDirectory());
    for (let i = 0; i < parentPaths.length; i++) {
        const entry = parentPaths[i];
        if (!paths.includes(entry)) paths.push(entry);
    }
    for (let i = 0; i < globalPaths.length; i++) {
        const entry = globalPaths[i];
        if (!paths.includes(entry)) paths.push(entry);
    }
    return paths;
}

const packageFields = ["name", "main", "type", "exports", "imports"];
const packageCache = new Map();
const packageResolvers = new WeakMap();
function packageTarget(info, key, conditions, privateImport) {
    const cached = info && packageResolvers.get(info);
    const field = privateImport ? "imports" : "exports";
    if (cached && cached[field] === info[field])
        return cached.resolve(key, conditions, privateImport);
    // A custom Module._readPackage can supply or replace either map.
    const resolve = cjsHooks.parsePackage(JSON.stringify({ [field]: info?.[field] }));
    if (!resolve) throw moduleError("ERR_INVALID_PACKAGE_CONFIG", "Invalid package config", Error);
    return resolve(key, conditions, privateImport);
}
function readPackage(directory) {
    validateString(directory, "paths[0]");
    const nanoPath = path.resolve(directory, "nano.toml");
    const nano = Module._stat(nanoPath) === 0;
    const pjsonPath = nano ? nanoPath : path.resolve(directory, "package.json");
    if (packageCache.has(pjsonPath)) {
        const cached = packageCache.get(pjsonPath);
        if (cached === null)
            throw moduleError(
                "ERR_INVALID_PACKAGE_CONFIG",
                "Invalid package config " + pjsonPath,
                Error
            );
        return cached;
    }
    const result = Object.create(null);
    let text;
    try {
        text = std.fs.readTextFileSync(pjsonPath).replace(/^\uFEFF/, "");
    } catch (error) {
        if (error.code === "ERR_ACCESS_DENIED") throw error;
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.code !== "EISDIR")
            throw moduleError(
                "ERR_INVALID_PACKAGE_CONFIG",
                "Cannot read package config " + pjsonPath + ": " + error.message,
                Error
            );
    }
    if (text !== undefined) {
        if (nano) text = cjsHooks.nanoScope(text);
        const resolve = text && cjsHooks.parsePackage(text);
        if (!resolve) {
            packageCache.set(pjsonPath, null);
            throw moduleError(
                "ERR_INVALID_PACKAGE_CONFIG",
                "Invalid package config " + pjsonPath,
                Error
            );
        }
        const data = JSON.parse(text);
        for (let i = 0; i < packageFields.length; i++) {
            const key = packageFields[i];
            if (Object.hasOwn(data, key)) result[key] = data[key];
        }
        packageResolvers.set(result, { resolve, imports: result.imports, exports: result.exports });
        if (result.type === undefined) result.type = "none";
        result.exists = true;
        if (nano) result.nano = true;
    } else {
        result.type = "none";
        result.exists = false;
    }
    result.pjsonPath = pjsonPath;
    packageCache.set(pjsonPath, result);
    return result;
}

const HOOK_CONDITIONS_REQUIRE = ["require", "node", "module-sync"];
if (!runtime.noAddons && (!processObject.permission || processObject.permission.has("addon")))
    HOOK_CONDITIONS_REQUIRE.push("node-addons");
export const importConditions = [
    "import",
    ...HOOK_CONDITIONS_REQUIRE.slice(1),
    ...(runtime.conditions ?? []),
];
HOOK_CONDITIONS_REQUIRE.push(...(runtime.conditions ?? []));
function file(candidate) {
    if (Module._stat(candidate) !== 0) return;
    return preserveSymlinks ? candidate : (loadedBuiltin("fs") ?? std.fs).realpathSync(candidate);
}
function withExtensions(base, extensions) {
    for (let i = 0; i < extensions.length; i++) {
        const match = file(base + extensions[i]);
        if (match) return match;
    }
}
function fromPath(base, directoryOnly, extensions) {
    if (!directoryOnly) {
        const permissions = processObject.permission;
        if (permissions && !runtime.permissions.audit && !permissions.has("fs.read", base)) {
            for (const ext of extensions) {
                const candidate = base + ext;
                if (!permissions.has("fs.read", candidate)) continue;
                const match = file(candidate);
                if (match) return match;
            }
        }
        const match = file(base) ?? withExtensions(base, extensions);
        if (match) return match;
    }
    if (Module._stat(base) !== 1) return;
    const info = Module._readPackage(base);
    if (typeof info.main === "string" && info.main) {
        const main = path.resolve(base, info.main);
        const match =
            file(main) ??
            withExtensions(main, extensions) ??
            withExtensions(path.join(main, "index"), extensions);
        if (match) return match;
    }
    return withExtensions(path.join(base, "index"), extensions);
}
function exactTarget(base, target, conditions) {
    const filename = path.resolve(base, target);
    const match = file(filename);
    if (match) return match;
    const esm = conditions === importConditions;
    if (esm && Module._stat(filename) === 1)
        throw moduleError(
            "ERR_UNSUPPORTED_DIR_IMPORT",
            "Directory import '" + filename + "' is not supported",
            Error
        );
    throw moduleError(
        esm ? "ERR_MODULE_NOT_FOUND" : "MODULE_NOT_FOUND",
        "Cannot find module '" + filename + "'",
        Error
    );
}
function packageExports(request, root, conditions, mappedBase) {
    const parts = request.split("/");
    const count = request.startsWith("@") ? 2 : 1;
    if (parts.length < count || !parts[0]) return;
    const base = mappedBase ?? path.join(root, parts.slice(0, count).join("/"));
    if (Module._stat(base) !== 1) return;
    const info = Module._readPackage(base);
    const subpath = parts.length === count ? "." : "./" + parts.slice(count).join("/");
    if (info.exports === undefined)
        return mappedBase
            ? fromPath(
                  path.resolve(base, subpath),
                  subpath === ".",
                  Object.keys(Module._extensions)
              )
            : undefined;
    const target = packageTarget(
        info,
        subpath,
        info.nano ? ["nanojs", ...conditions] : conditions,
        false
    );
    return exactTarget(base, target, conditions);
}

// Locked dependencies and the filesystem resolver both consult the importing
// scope first. External names are passed back to the caller's dependency graph.
export function scopeTarget(request, directory, esm) {
    const conditions = esm ? importConditions : HOOK_CONDITIONS_REQUIRE;
    const info = scope(directory, !request.startsWith("#"));
    if (request.startsWith("#")) {
        const target = packageTarget(
            info,
            request,
            info?.nano ? ["nanojs", ...conditions] : conditions,
            true
        );
        if (target.startsWith("./"))
            return exactTarget(path.dirname(info.pjsonPath), target, conditions);
        if (isBuiltin(target)) return resolveBuiltin(target);
        return target;
    }
    if (
        info?.exports !== undefined &&
        info.name &&
        (request === info.name || request.startsWith(info.name + "/"))
    ) {
        return packageExports(request, null, conditions, path.dirname(info.pjsonPath));
    }
}
function findPath(request, paths, isMain = false, conditions = HOOK_CONDITIONS_REQUIRE) {
    validateString(request, "request");
    if (isBuiltin(request)) return false;
    const absolute = path.isAbsolute(request);
    const bare = !absolute && !isRelative(request);
    const roots = absolute ? ["/"] : (paths ?? nodeModulePaths(currentDirectory()));
    const directoryOnly =
        /(?:\/|^|\/\.{1,2})$/.test(path.sep === "\\" ? request.replaceAll("\\", "/") : request) ||
        request === "." ||
        request === "..";
    const extensions = Object.keys(Module._extensions);
    if (!extensions.includes(".cjs")) extensions.push(".cjs");
    for (let i = 0; i < roots.length; i++) {
        const root = roots[i];
        if (bare) {
            const exported = packageExports(request, root, conditions);
            if (exported) return exported;
            if (
                conditions === importConditions &&
                request.split("/").length > (request.startsWith("@") ? 2 : 1)
            ) {
                const target = path.resolve(root, request);
                const exact = file(target);
                if (exact) return exact;
                if (Module._stat(target) === 1)
                    throw moduleError(
                        "ERR_UNSUPPORTED_DIR_IMPORT",
                        "Directory import '" + target + "' is not supported",
                        Error
                    );
                continue;
            }
        }
        const match = fromPath(path.resolve(root, request), directoryOnly, extensions);
        if (match) return match;
    }
    return false;
}
function resolveRequest(request, directory, options, esm = false) {
    const relative = isRelative(request);
    const conditions = esm ? importConditions : HOOK_CONDITIONS_REQUIRE;
    if (!relative && !path.isAbsolute(request)) {
        const target = scopeTarget(request, directory, esm);
        if (target) {
            if (path.isAbsolute(target) || target.startsWith("node:") || isBuiltin(target))
                return target;
            return resolveRequest(target, path.dirname(scope(directory).pjsonPath), undefined, esm);
        }
    }
    if (runtime.packageMap && !relative && !path.isAbsolute(request)) {
        if (!packageMap) {
            packageMap = loadMap(runtime.packageMap);
            processObject.emitWarning(
                "Package map is an experimental feature and might change at any time",
                "ExperimentalWarning"
            );
        }
        const name = request
            .split("/")
            .slice(0, request.startsWith("@") ? 2 : 1)
            .join("/");
        const base = packageMap(directory, name);
        if (base) {
            const match = packageExports(request, null, conditions, base);
            if (match) return match;
        }
    }
    let roots;
    if (options?.paths !== undefined) {
        if (!Array.isArray(options.paths)) throw invalidArgValue("options.paths", options.paths);
        roots = [];
        for (let i = 0; i < options.paths.length; i++) {
            const from = options.paths[i];
            validateString(from, "paths[" + i + "]");
            if (relative) roots.push(path.resolve(from));
            else for (const dir of nodeModulePaths(from)) if (!roots.includes(dir)) roots.push(dir);
        }
        if (!relative && roots.length) roots.push(...globalPaths);
    } else if (!path.isAbsolute(request)) {
        roots = relative ? [directory] : nodeModulePaths(directory);
        if (!relative && !esm) roots = roots.concat(globalPaths);
    }
    const match = Module._findPath(request, roots, false, conditions);
    if (match) return match;
    throw moduleError(
        esm ? "ERR_MODULE_NOT_FOUND" : "MODULE_NOT_FOUND",
        "Cannot find module '" + request + "' from '" + directory + "'",
        Error
    );
}
export {
    nodeModulePaths,
    globalPaths,
    initializeGlobalPaths,
    resolveLookupPaths,
    findPath,
    readPackage,
    resolveRequest,
    HOOK_CONDITIONS_REQUIRE,
};
