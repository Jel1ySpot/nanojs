import { loadedBuiltin } from "../../registry.js";
import runtime from "njs:native/runtime";
import { loadMap } from "./package_map.js";
import std from "njs:native/std";
import { path } from "../../core.js";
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
export function isModule(filename, syntax = false) {
    const type = scope(path.dirname(filename), true)?.type;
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
function readPackage(directory) {
    validateString(directory, "paths[0]");
    const pjsonPath = path.join(directory, "package.json");
    const result = Object.create(null);
    let data = null;
    try {
        data = JSON.parse(std.fs.readTextFileSync(pjsonPath));
    } catch (error) {
        if (error.code === "ERR_ACCESS_DENIED") throw error;
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.code !== "EISDIR")
            throw moduleError(
                "ERR_INVALID_PACKAGE_CONFIG",
                "Cannot read package config " + pjsonPath + ": " + error.message,
                Error
            );
    }
    if (data && typeof data === "object") {
        for (let i = 0; i < packageFields.length; i++) {
            const key = packageFields[i];
            if (Object.hasOwn(data, key)) result[key] = data[key];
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

const HOOK_CONDITIONS_REQUIRE = ["require", "node", "module-sync"];
if (!runtime.noAddons && (!processObject.permission || processObject.permission.has("addon")))
    HOOK_CONDITIONS_REQUIRE.push("node-addons");
function packageTarget(target, conditions) {
    if (typeof target === "string" || target === null) return target;
    if (Array.isArray(target)) {
        for (const item of target) {
            const selected = packageTarget(item, conditions);
            if (selected !== undefined) return selected;
        }
        return undefined;
    }
    if (target && typeof target === "object")
        for (const [key, value] of Object.entries(target))
            if (key === "default" || conditions.includes(key)) {
                const selected = packageTarget(value, conditions);
                if (selected !== undefined) return selected;
            }
}

export const importConditions = [
    "import",
    ...HOOK_CONDITIONS_REQUIRE.slice(1),
    ...runtime.conditions,
];
HOOK_CONDITIONS_REQUIRE.push(...runtime.conditions);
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
function mappedTarget(map, key, conditions) {
    if (Object.hasOwn(map, key)) return packageTarget(map[key], conditions);
    let best;
    for (const pattern of Object.keys(map)) {
        const star = pattern.indexOf("*");
        if (
            star < 0 ||
            !key.startsWith(pattern.slice(0, star)) ||
            !key.endsWith(pattern.slice(star + 1))
        )
            continue;
        if (
            !best ||
            star > best.indexOf("*") ||
            (star === best.indexOf("*") && pattern.length > best.length)
        )
            best = pattern;
    }
    if (!best) return;
    const star = best.indexOf("*");
    const replacement = key.slice(star, key.length - best.length + star + 1);
    return packageTarget(map[best], conditions)?.replaceAll("*", () => replacement);
}
function packageExports(request, root, conditions, mappedBase) {
    const parts = request.split("/");
    const count = request.startsWith("@") ? 2 : 1;
    if (parts.length < count || !parts[0] || parts.some((k) => k === ".." || k === ".")) return;
    const base = mappedBase ?? path.join(root, parts.slice(0, count).join("/"));
    if (Module._stat(base) !== 1) return;
    const info = Module._readPackage(base);
    const subpath = parts.length === count ? "." : "./" + parts.slice(count).join("/");
    if (info.exports == null)
        return mappedBase
            ? fromPath(
                  path.resolve(base, subpath),
                  subpath === ".",
                  Object.keys(Module._extensions)
              )
            : undefined;
    const map = info.exports;
    const selected =
        typeof map === "object" && Object.keys(map).some((k) => k.startsWith("."))
            ? mappedTarget(map, subpath, conditions)
            : subpath === "."
              ? packageTarget(map, conditions)
              : undefined;
    if (!selected)
        throw moduleError(
            "ERR_PACKAGE_PATH_NOT_EXPORTED",
            "Package subpath '" + subpath + "' is not defined by 'exports' in " + info.pjsonPath,
            Error
        );
    if (
        !selected.startsWith("./") ||
        selected.split("/").some((k) => k === ".." || k === "node_modules")
    )
        throw moduleError(
            "ERR_INVALID_PACKAGE_TARGET",
            "Invalid package target " + selected,
            Error
        );
    const filename = path.resolve(base, selected);
    const match = file(filename);
    if (!match)
        throw moduleError("MODULE_NOT_FOUND", "Cannot find module '" + filename + "'", Error);
    return match;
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
    if (request.startsWith("#")) {
        const info = scope(directory);
        const target = info?.imports && mappedTarget(info.imports, request, conditions);
        if (!target)
            throw moduleError(
                "ERR_PACKAGE_IMPORT_NOT_DEFINED",
                "Package import specifier '" + request + "' is not defined",
                Error
            );
        if (isBuiltin(target)) return target.startsWith("node:") ? target : "node:" + target;
        if (
            !target ||
            target.startsWith("#") ||
            target.startsWith("/") ||
            target.includes("\\") ||
            target.includes(":") ||
            (target.startsWith(".") && !target.startsWith("./")) ||
            target.split("/").some((k) => k === ".." || k === "node_modules")
        )
            throw moduleError(
                "ERR_INVALID_PACKAGE_TARGET",
                "Invalid package target " + target,
                Error
            );
        return resolveRequest(target, path.dirname(info.pjsonPath), undefined, esm);
    }
    if (!relative && !path.isAbsolute(request)) {
        const info = scope(directory, true);
        if (
            info?.exports != null &&
            info.name &&
            (request === info.name || request.startsWith(info.name + "/"))
        ) {
            const self = packageExports(request, null, conditions, path.dirname(info.pjsonPath));
            if (self) return self;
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
