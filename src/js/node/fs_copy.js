(function installFileCopy() {
"use strict";

const fs = globalThis.__njs_get_builtin("node:fs");
const path = globalThis.__njs_get_builtin("node:path");
const { fileURLToPath } = globalThis.__njs_get_builtin("node:url");

function copyError(code, message, dest) {
    return Object.assign(new Error(message), { code, path: dest, syscall: "cp" });
}

function toPath(value) {
    if (typeof value === "string") return value;
    if (value instanceof Uint8Array) return Buffer.from(value).toString();
    return fileURLToPath(value);
}

// The synchronous driver feeds each result back immediately. The asynchronous
// driver awaits every filesystem operation and user filter before continuing.
function* copy(io, src, dest, options, parents = new Set()) {
    if (options.filter && !(yield options.filter(src, dest))) return;
    const stat = yield options.dereference ? io.stat(src) : io.lstat(src);
    let target;
    try {
        target = yield io.lstat(dest);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    if (target && stat.dev === target.dev && stat.ino === target.ino) {
        throw copyError("ERR_FS_CP_EINVAL", "Source and destination are identical", dest);
    }
    if (target && target.isDirectory() !== stat.isDirectory()) {
        const code = stat.isDirectory() ? "ERR_FS_CP_DIR_TO_NON_DIR" : "ERR_FS_CP_NON_DIR_TO_DIR";
        throw copyError(code, "Source and destination types differ", dest);
    }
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
        if (target && options.force === false) {
            if (options.errorOnExist) throw copyError("EEXIST", "Destination exists", dest);
            return;
        }
        yield io.mkdir(path.dirname(dest), { recursive: true });
        if (target) yield io.unlink(dest);
        if (stat.isSymbolicLink()) {
            yield io.symlink(yield io.readlink(src), dest);
            return;
        }
        yield io.copyFile(src, dest);
        yield io.chmod(dest, stat.mode & 0o777);
    }
    if (options.preserveTimestamps) yield io.utimes(dest, stat.atime, stat.mtime);
}

function* copyTree(io, src, dest, options) {
    src = toPath(src);
    dest = toPath(dest);
    const sourceStat = yield options?.dereference ? io.stat(src) : io.lstat(src);
    if (!sourceStat.isDirectory()) {
        yield* copy(io, src, dest, options ?? {});
        return;
    }
    const source = yield io.realpath(src);
    // Resolve existing destination ancestors, including directory symlinks,
    // before creating anything in the source tree.
    let ancestor = path.dirname(path.resolve(dest));
    while (true) {
        try {
            const canonical = yield io.realpath(ancestor);
            const relative = path.relative(source, canonical);
            if (!relative || (relative !== ".." && !relative.startsWith("../"))) {
                throw copyError("ERR_FS_CP_EINVAL", "Destination is inside source", dest);
            }
            break;
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            ancestor = path.dirname(ancestor);
        }
    }
    yield* copy(io, src, dest, options ?? {});
}

const sync = {};
for (const name of ["stat", "lstat", "mkdir", "readdir", "unlink", "symlink",
    "readlink", "copyFile", "chmod", "utimes", "realpath"]) {
    sync[name] = fs[name + "Sync"];
}
fs.cpSync = function cpSync(src, dest, options) {
    const steps = copyTree(sync, src, dest, options);
    let step = steps.next();
    while (!step.done) step = steps.next(step.value);
};

if (fs.promises) {
    fs.promises.cp = async function cp(src, dest, options) {
        const steps = copyTree(fs.promises, src, dest, options);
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
    fs.cp = globalThis.__njs_get_builtin("node:util").callbackify(fs.promises.cp);
}
})();
