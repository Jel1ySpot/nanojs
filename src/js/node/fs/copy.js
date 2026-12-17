import * as fs from "./sync.js";
import { check as checkPermission } from "../permission.js";
import { path } from "../../core.js";
import { toPath } from "./inputs.js";
import { copyMode } from "./common.js";
import { validateBoolean, validateFunction, validateObject } from "../validators.js";
import { codedError, ERRNO } from "../errors.js";
function copyError(code, message, dest, reason = "EINVAL") {
    const info = { code: reason, errno: -ERRNO[reason], syscall: "cp", path: dest, message };
    return Object.assign(codedError(code, "cp returned " + reason + " (" + message + ") " + dest), {
        info,
        errno: info.errno,
        path: dest,
        syscall: "cp",
    });
}
export function copyOptions(options = {}) {
    validateObject(options, "options");
    const opts = {
        dereference: false,
        errorOnExist: false,
        force: true,
        preserveTimestamps: false,
        recursive: false,
        verbatimSymlinks: false,
        ...options,
    };
    for (const key of [
        "dereference",
        "errorOnExist",
        "force",
        "preserveTimestamps",
        "recursive",
        "verbatimSymlinks",
    ])
        validateBoolean(opts[key], "options." + key);
    opts.mode = copyMode(opts.mode);
    if (opts.dereference && opts.verbatimSymlinks)
        throw codedError(
            "ERR_INCOMPATIBLE_OPTION_PAIR",
            'Option "dereference" cannot be used in combination with option "verbatimSymlinks"',
            TypeError
        );
    if (opts.filter !== undefined) validateFunction(opts.filter, "options.filter");
    return opts;
}
function contains(parent, child) {
    const rel = path.relative(parent, child);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
function* copyLink(io, src, dest, target, options) {
    const link = yield io.readlink(src);
    const absolute = path.resolve(path.dirname(src), link);
    if (target?.isSymbolicLink()) {
        const other = path.resolve(path.dirname(dest), yield io.readlink(dest));
        if ((yield io.stat(src)).isDirectory()) {
            if (contains(absolute, other))
                throw copyError(
                    "ERR_FS_CP_EINVAL",
                    "cannot copy " + absolute + " to a subdirectory of self " + other,
                    dest
                );
            if (contains(other, absolute))
                throw copyError(
                    "ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY",
                    "cannot overwrite " + other + " with " + absolute,
                    dest
                );
        }
        yield io.unlink(dest);
    }
    // The destination tree may not contain the target yet.
    const type =
        path.sep === "\\" && (yield io.stat(src, { throwIfNoEntry: false }))?.isDirectory()
            ? "dir"
            : undefined;
    yield io.symlink(options.verbatimSymlinks ? link : absolute, dest, type);
}

// The synchronous driver feeds each result back immediately. The asynchronous
// driver awaits every filesystem operation and user filter before continuing.
function* copy(io, src, dest, options, parents = new Set()) {
    if (options.filter) {
        const include = options.filter(src, dest);
        if (io === sync && typeof include?.then === "function")
            throw codedError(
                "ERR_INVALID_RETURN_VALUE",
                'Expected a boolean to be returned from the "filter" function but got an instance of Promise.',
                TypeError
            );
        if (!(yield include)) return;
    }
    const stat = yield options.dereference ? io.stat(src) : io.lstat(src);
    checkPermission("fs.write", dest);
    let target;
    try {
        target = yield options.dereference ? io.stat(dest) : io.lstat(dest);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    if (target && stat.dev === target.dev && stat.ino === target.ino) {
        throw copyError("ERR_FS_CP_EINVAL", "Source and destination are identical", dest);
    }
    if (target && target.isDirectory() !== stat.isDirectory()) {
        const code = stat.isDirectory() ? "ERR_FS_CP_DIR_TO_NON_DIR" : "ERR_FS_CP_NON_DIR_TO_DIR";
        throw copyError(
            code,
            stat.isDirectory()
                ? "cannot overwrite non-directory " + dest + " with directory " + src
                : "cannot overwrite directory " + dest + " with non-directory " + src,
            dest,
            stat.isDirectory() ? "EISDIR" : "ENOTDIR"
        );
    }
    if (stat.isSocket())
        throw copyError("ERR_FS_CP_SOCKET", "cannot copy a socket file: " + dest, dest);
    if (stat.isFIFO())
        throw copyError("ERR_FS_CP_FIFO_PIPE", "cannot copy a FIFO pipe: " + dest, dest);
    if (target && !options.force && options.errorOnExist)
        throw copyError("ERR_FS_CP_EEXIST", dest + " already exists", dest, "EEXIST");
    if (stat.isDirectory()) {
        if (!options.recursive) throw copyError("ERR_FS_EISDIR", "Recursive option required", src);
        const identity = stat.dev + "/" + stat.ino;
        if (parents.has(identity)) throw copyError("ELOOP", "Directory cycle", src);
        parents.add(identity);
        if (!target) yield io.mkdir(dest, { recursive: true });
        for (const name of yield io.readdir(src)) {
            yield* copy(io, path.join(src, name), path.join(dest, name), options, parents);
        }
        parents.delete(identity);
    } else {
        yield io.mkdir(path.dirname(dest), { recursive: true });
        if (stat.isSymbolicLink()) {
            yield* copyLink(io, src, dest, target, options);
            return;
        }
        if (target && !options.force) return;
        if (target) yield io.unlink(dest);
        yield io.copyFile(src, dest, options.mode);
    }
    if (options.preserveTimestamps) {
        const updated = yield io.stat(src);
        yield io.utimes(dest, updated.atime, updated.mtime);
    }
    if (!target || !stat.isDirectory()) yield io.chmod(dest, stat.mode & 0o7777);
}

function* copyTree(io, src, dest, options) {
    options = copyOptions(options);
    src = toPath(src);
    dest = toPath(dest);
    const sourceStat = yield options?.dereference ? io.stat(src) : io.lstat(src);
    if (!sourceStat.isDirectory()) {
        yield* copy(io, src, dest, options);
        return;
    }
    if (contains(path.resolve(src), path.resolve(dest)))
        throw copyError("ERR_FS_CP_EINVAL", "Destination is inside source", dest);
    const source = yield io.realpath(src);
    // Resolve existing destination ancestors, including directory symlinks,
    // before creating anything in the source tree.
    let ancestor = path.dirname(path.resolve(dest));
    while (true) {
        try {
            const canonical = yield io.realpath(ancestor);
            if (contains(source, canonical)) {
                throw copyError("ERR_FS_CP_EINVAL", "Destination is inside source", dest);
            }
            break;
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            ancestor = path.dirname(ancestor);
        }
    }
    yield* copy(io, src, dest, options);
}

const sync = {};
for (const name of [
    "stat",
    "lstat",
    "mkdir",
    "readdir",
    "unlink",
    "symlink",
    "readlink",
    "copyFile",
    "chmod",
    "utimes",
    "realpath",
]) {
    sync[name] = fs[name + "Sync"];
}
export function cpSync(src, dest, options) {
    const steps = copyTree(sync, src, dest, options);
    let step = steps.next();
    while (!step.done) step = steps.next(step.value);
}

export function copyAsync(promises) {
    return async function cp(src, dest, options) {
        const steps = copyTree(promises, src, dest, options);
        let step = steps.next();
        while (!step.done) {
            let value;
            try {
                value = await step.value;
            } catch (error) {
                step = steps.throw(error);
                continue;
            }
            step = steps.next(value);
        }
    };
}
