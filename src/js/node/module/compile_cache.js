import { path, cjsHooks } from "../../core.js";
import { getBuiltin } from "../../registry.js";
import { codedError } from "../errors.js";
import { permission } from "../permission.js";
import process from "../process.js";

export const compileCacheStatus = Object.freeze(
    Object.assign(Object.create(null), {
        FAILED: 0,
        ENABLED: 1,
        ALREADY_ENABLED: 2,
        DISABLED: 3,
    })
);
const debug = /(?:^|[,\s])COMPILE_CACHE(?:$|[,\s])/i.test(process.env.NODE_DEBUG_NATIVE);
let directory;

function denied(target) {
    if (!permission) return;
    for (const access of ["write", "read"]) {
        if (!permission.has("fs." + access, target))
            return `Skipping compile cache because ${access} permission for ${target} is not granted`;
    }
}
function failure(message, status = compileCacheStatus.FAILED) {
    if (debug) process.stderr.write(message + "\n");
    return { status, message };
}
export function enableCompileCache(options) {
    const object = options !== null && typeof options === "object";
    let root = object ? options.directory : options;
    if (root === undefined) root = path.join(getBuiltin("os").tmpdir(), "node-compile-cache");
    if (typeof root !== "string")
        throw codedError("ERR_INVALID_ARG_TYPE", "cacheDir should be a string", TypeError);
    const env = process.env;
    if (env.NODE_DISABLE_COMPILE_CACHE === "1")
        return failure("Disabled by NODE_DISABLE_COMPILE_CACHE", compileCacheStatus.DISABLED);
    if (directory !== undefined) return { status: compileCacheStatus.ALREADY_ENABLED, directory };
    root = path.resolve(root);
    const portable =
        object && options.portable !== undefined
            ? Boolean(options.portable)
            : env.NODE_COMPILE_CACHE_PORTABLE === "1";
    const suffix = portable || !process.getuid ? "" : "-" + process.getuid();
    const target = path.join(
        root,
        `${process.version}-${process.arch}-${cjsHooks.cacheTag}${suffix}`
    );
    const reason = denied(root) ?? denied(target) ?? cjsHooks.enableCache(target, portable, debug);
    if (reason) return failure(reason);
    directory = target;
    if (permission)
        cjsHooks.cachePermissionChanged = () => {
            if (!denied(target)) return;
            cjsHooks.disableCache();
            directory = undefined;
            cjsHooks.cachePermissionChanged = undefined;
        };
    return { status: compileCacheStatus.ENABLED, directory: root };
}
export function flushCompileCache() {
    if (directory !== undefined) cjsHooks.flushCache();
}
export function getCompileCacheDir() {
    return directory;
}
