import runtime from "njs:native/runtime";
import std from "njs:native/std";
import { path, cjsHooks } from "../core.js";
import { validateString } from "./validators.js";
import { nativeError } from "./errors.js";
import { subscribed } from "./diagnostics.js";
import codec from "../codec.js";

const names = new Map([
    ["fs.read", ["FileSystemRead", "fs-read"]],
    ["fs.write", ["FileSystemWrite", "fs-write"]],
    ["child", ["ChildProcess", "child-process"]],
    ["worker", ["WorkerThreads", "worker"]],
    ["wasi", ["WASI", "wasi"]],
    ["addon", ["Addon", "addons"]],
    ["inspector", ["Inspector", "inspector"]],
    ["net", ["Network", "net"]],
    ["openssl.store", ["OpenSSLStore", "openssl-store"]],
]);
const resolve = path.resolve;
const readFile = std.fs.readFileSync;
export function readStoreFile(file) {
    check("openssl.store", "");
    return readFile(file);
}
function canonical(value) {
    // Resolve a namespaced drive as a drive, not a UNC share. UNC resolution
    // drops the trailing separator of a drive root.
    if (path.sep === "\\" && /^\\\\\?\\[A-Za-z]:\\/.test(value)) value = value.slice(4);
    const absolute = resolve(std.process.cwd(), value);
    return path.sep === "\\" ? path.toNamespacedPath(absolute) : absolute;
}
function paths(values) {
    const list = new Map();
    for (const value of values) {
        if (value === "*") {
            list.set("*", () => true);
            continue;
        }
        const index = value.indexOf("*");
        const prefix = canonical(index < 0 ? value : value.slice(0, index));
        let directory = false;
        if (index < 0) {
            try {
                directory = std.fs.statSync(prefix, true).isDirectory;
            } catch (error) {
                if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
            }
        }
        const nested = prefix.endsWith(path.sep) ? prefix : prefix + path.sep;
        const boundary = value[index - 1] === "/" || value[index - 1] === path.sep;
        list.set(
            canonical(value),
            index < 0
                ? (file) => file === prefix || (directory && file.startsWith(nested))
                : (file) => file === prefix || file.startsWith(boundary ? nested : prefix)
        );
    }
    return list;
}
const grants = runtime.permissions;
const scopes = new Set(grants?.scopes);
const allowed = new Map();
if (grants) {
    allowed.set("fs.read", paths([...grants.read, runtime.entry, ...grants.preloads]));
    allowed.set("fs.write", paths(grants.write));
}
function notify(scope, resource, drop = false) {
    const setting = names.get(scope);
    if (!setting) return;
    const channel = scope.startsWith("fs.") ? "fs" : scope.replace(".", "-");
    subscribed("node:permission-model:" + channel)?.publish({
        permission: setting[0],
        resource,
        drop,
    });
}
function has(scope, reference) {
    if (reference instanceof Uint8Array) reference = codec.decodeBytes(reference, "utf8");
    const result = granted(scope, reference);
    if (!result) notify(scope, reference);
    return result;
}
function granted(scope, reference) {
    validateString(scope, "scope");
    if (reference != null) validateString(reference, "reference");
    if (scope === "fs") return has("fs.read", reference) && has("fs.write", reference);
    const rules = allowed.get(scope);
    if (!rules) return scopes.has(scope);
    if (rules.has("*")) return true;
    if (reference == null) return false;
    const target = canonical(reference);
    for (const match of rules.values()) if (match(target)) return true;
    return false;
}
// Event filtering must not publish the rejected filename to diagnostics subscribers.
export function canReadWatchEvent(root, name) {
    return !grants || grants.audit || granted("fs.read", resolve(root, name));
}
function drop(scope, reference) {
    validateString(scope, "scope");
    if (reference != null) validateString(reference, "reference");
    if (scope === "fs") {
        drop("fs.read", reference);
        drop("fs.write", reference);
        return;
    }
    const rules = allowed.get(scope);
    notify(scope, reference, true);
    if (!rules) scopes.delete(scope);
    else if (reference == null) rules.clear();
    else rules.delete(reference === "*" ? "*" : canonical(reference));
    if (rules) cjsHooks.cachePermissionChanged?.();
}
export const permission = grants ? Object.freeze({ has, drop }) : undefined;
// The permission key is canonical even for APIs that expose the original
// caller-supplied resource on denial (such as process reports).
export function check(scope, resource, reportedResource) {
    if (!grants) return;
    if (resource instanceof Uint8Array) resource = codec.decodeBytes(resource, "utf8");
    if (has(scope, resource) || grants.audit) return;
    const [permission, flag] = names.get(scope);
    const err = nativeError(
        "ERR_ACCESS_DENIED",
        "Access to this API has been restricted. Use --allow-" + flag + " to manage permissions."
    );
    err.permission = permission;
    if (resource !== undefined)
        err.resource =
            reportedResource ??
            (path.sep === "\\" && scope.startsWith("fs.") && typeof resource === "string"
                ? canonical(resource)
                : resource);
    throw err;
}
function checkFile(operation, file, arg) {
    switch (operation) {
        case "open":
        case "openNumeric":
        case "openBytes": {
            const numeric = typeof arg === "number";
            // 0x40 is O_CREAT on Linux and O_TEMPORARY (delete on close)
            // on Windows. Both require write access.
            if (
                numeric
                    ? (arg & 3) !== 1
                    : arg.startsWith("r") || arg.startsWith("sr") || arg.includes("+")
            )
                check("fs.read", file);
            if (
                numeric
                    ? (arg & (3 | 64 | 512 | 1024 | (path.sep === "\\" ? 256 | 8 : 0))) !== 0
                    : /[aw+]/.test(arg)
            )
                check("fs.write", file);
            return;
        }
        case "symlink":
            if (!has("fs") && !grants.audit)
                throw nativeError(
                    "ERR_ACCESS_DENIED",
                    "fs.symlink API requires full fs.read and fs.write permissions."
                );
            return;
        case "mkdtemp":
            check("fs.write", file + "XXXXXX");
            return;
        case "link":
        case "copyFile":
        case "rename":
            check("fs.read", file);
            if (operation === "rename" || operation === "link") check("fs.write", file);
            check("fs.write", arg);
            return;
        case "access":
        case "accessMode":
        case "accessCallback":
            check("fs.read", file);
            if (arg & 2) check("fs.write", file);
            return;
        case "lstat":
        case "readFile":
        case "readTextFile":
        case "existsBytes":
        case "stat":
        case "statfs":
        case "readdir":
        case "readlink":
        case "realpath":
            check("fs.read", file);
            return;
        case "fsync":
        case "fdatasync":
        case "fchmod":
        case "fchown":
        case "futimes":
        case "ftruncate":
            check("fs.write");
            return;
        default:
            check("fs.write", file);
    }
}
export function install() {
    if (!grants) return;
    runtime.setHook("moduleRead", (resource) => check("fs.read", resource));
    for (const bridge of [std.fs, std.nativeFs]) {
        for (const key of Object.keys(bridge)) {
            const operation = key.replace(/^_/, "").replace(/Sync$/, "");
            const original = bridge[key];
            if (typeof original !== "function" || /^(?:read|write|close|fstat)$/.test(operation))
                continue;
            bridge[key] = function (file, ...args) {
                const target = file instanceof Uint8Array ? file : String(file);
                try {
                    checkFile(operation, target, args[0]);
                } catch (error) {
                    if (operation === "accessCallback") {
                        process.nextTick(args[1], error);
                        return;
                    }
                    if (key.startsWith("_") && !key.endsWith("Sync")) return Promise.reject(error);
                    throw error;
                }
                return original(file, ...args);
            };
        }
    }
}
