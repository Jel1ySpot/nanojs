(function bootstrapNodeConstants() {
"use strict";

// Node's legacy `constants` module is a frozen flat object assembled from the
// filesystem, OS, and crypto constant tables.  It is not an implementation of
// its own: every value is reused from the module that already owns it.
//
// The native bridge supplies the libc-derived numbers that the JavaScript
// facades do not carry yet (errno, signals, dlopen flags, and the stat mode
// bits).  `zlib.constants` is intentionally absent: Node's legacy object does
// not include it.  OpenSSL option/version constants come from
// `crypto.constants`, which carries Node's OpenSSL ABI values even though the
// crypto and TLS implementations are ring/rustls-based.

if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:constants requires the built-in registry");
}
if (typeof globalThis.__njs_get_builtin !== "function") {
    throw new Error("nanojs:node:constants requires __njs_get_builtin");
}

const registerBuiltin = globalThis.__njs_register_builtin;
const getBuiltin = globalThis.__njs_get_builtin;
const native = globalThis.__njs_node_constants;
delete globalThis.__njs_node_constants;

const fsModule = getBuiltin("node:fs");
const osModule = getBuiltin("node:os");
const cryptoModule = getBuiltin("node:crypto");

const hasOwn = (object, name) => Object.prototype.hasOwnProperty.call(object, name);
const isObject = (value) => value !== null && typeof value === "object";

const fsConstants = isObject(fsModule.constants) ? fsModule.constants : {};
const osConstants = isObject(osModule.constants) ? osModule.constants : {};
const cryptoConstants = isObject(cryptoModule.constants) ? cryptoModule.constants : {};

// Node 24's `constants` module exposes exactly these filesystem keys on
// Linux.  Existing `fs.constants` values win; the remaining keys are filled
// from the libc bridge and the fixed libuv ABI values below.
const NODE_FS_CONSTANTS = [
    "UV_FS_SYMLINK_DIR",
    "UV_FS_SYMLINK_JUNCTION",
    "O_RDONLY",
    "O_WRONLY",
    "O_RDWR",
    "UV_DIRENT_UNKNOWN",
    "UV_DIRENT_FILE",
    "UV_DIRENT_DIR",
    "UV_DIRENT_LINK",
    "UV_DIRENT_FIFO",
    "UV_DIRENT_SOCKET",
    "UV_DIRENT_CHAR",
    "UV_DIRENT_BLOCK",
    "S_IFMT",
    "S_IFREG",
    "S_IFDIR",
    "S_IFCHR",
    "S_IFBLK",
    "S_IFIFO",
    "S_IFLNK",
    "S_IFSOCK",
    "O_CREAT",
    "O_EXCL",
    "UV_FS_O_FILEMAP",
    "UV_FS_O_TEMPORARY",
    "UV_FS_O_SHORT_LIVED",
    "UV_FS_O_SEQUENTIAL",
    "UV_FS_O_RANDOM",
    "O_NOCTTY",
    "O_TRUNC",
    "O_APPEND",
    "O_DIRECTORY",
    "O_NOATIME",
    "O_NOFOLLOW",
    "O_SYNC",
    "O_DSYNC",
    "O_DIRECT",
    "O_NONBLOCK",
    "S_IRWXU",
    "S_IRUSR",
    "S_IWUSR",
    "S_IXUSR",
    "S_IRWXG",
    "S_IRGRP",
    "S_IWGRP",
    "S_IXGRP",
    "S_IRWXO",
    "S_IROTH",
    "S_IWOTH",
    "S_IXOTH",
    "F_OK",
    "R_OK",
    "W_OK",
    "X_OK",
    "UV_FS_COPYFILE_EXCL",
    "COPYFILE_EXCL",
    "UV_FS_COPYFILE_FICLONE",
    "COPYFILE_FICLONE",
    "UV_FS_COPYFILE_FICLONE_FORCE",
    "COPYFILE_FICLONE_FORCE",
];

// libuv's public ABI values.  `UV_FS_O_*` are zero on Unix (they are Windows
// share/access flags), and the remaining values are the same on every Unix
// release.  Values already provided by `fs.constants` take precedence.
const LIBUV_FS_CONSTANTS = Object.freeze({
    UV_FS_SYMLINK_DIR: 1,
    UV_FS_SYMLINK_JUNCTION: 2,
    UV_DIRENT_UNKNOWN: 0,
    UV_DIRENT_FILE: 1,
    UV_DIRENT_DIR: 2,
    UV_DIRENT_LINK: 3,
    UV_DIRENT_FIFO: 4,
    UV_DIRENT_SOCKET: 5,
    UV_DIRENT_CHAR: 6,
    UV_DIRENT_BLOCK: 7,
    UV_FS_O_FILEMAP: 0,
    UV_FS_O_TEMPORARY: 0,
    UV_FS_O_SHORT_LIVED: 0,
    UV_FS_O_SEQUENTIAL: 0,
    UV_FS_O_RANDOM: 0,
    UV_FS_COPYFILE_EXCL: 1,
    UV_FS_COPYFILE_FICLONE: 2,
    UV_FS_COPYFILE_FICLONE_FORCE: 4,
});

// Node exposes libuv's scheduling priorities.  These are kept as ABI values
// rather than copied from the shared `os.constants` table, which exists
// independently and therefore stays untouched.
const LIBUV_PRIORITY_CONSTANTS = Object.freeze({
    PRIORITY_LOW: 19,
    PRIORITY_BELOW_NORMAL: 10,
    PRIORITY_NORMAL: 0,
    PRIORITY_ABOVE_NORMAL: -7,
    PRIORITY_HIGH: -14,
    PRIORITY_HIGHEST: -20,
});

function copyPresent(target, source, names) {
    for (const name of names) {
        if (hasOwn(source, name)) target[name] = source[name];
    }
}

function copyMissing(target, source) {
    if (!isObject(source)) return;
    for (const name of Object.keys(source)) {
        if (!hasOwn(target, name)) target[name] = source[name];
    }
}

const constants = {};

for (const name of NODE_FS_CONSTANTS) {
    if (hasOwn(LIBUV_FS_CONSTANTS, name)) constants[name] = LIBUV_FS_CONSTANTS[name];
}
copyPresent(constants, fsConstants, NODE_FS_CONSTANTS);

if (isObject(native)) {
    const nativeFs = native.fs;
    if (isObject(nativeFs)) {
        for (const name of NODE_FS_CONSTANTS) {
            if (!hasOwn(constants, name) && hasOwn(nativeFs, name)) {
                constants[name] = nativeFs[name];
            }
        }
    }

    // Node flattens os.constants one level: errno, signals, priority, and
    // dlopen.  Top-level UV_UDP_REUSEADDR is not part of legacy constants.
    for (const group of ["errno", "signals", "dlopen"]) {
        copyMissing(constants, native[group]);
    }
}

// Priority values are libuv ABI values, not libc or a per-platform table.
copyMissing(constants, LIBUV_PRIORITY_CONSTANTS);

// Signals and the current errno/dlopen tables come from `node:os` when it
// exposes them, so the two modules cannot disagree.
for (const group of ["errno", "signals", "priority", "dlopen"]) {
    copyMissing(constants, osConstants[group]);
}

// `node:crypto` exposes exactly the option constants its implementation
// supports.  Copying the live table keeps this module honest: values for
// OpenSSL features this runtime does not implement are simply not present.
copyMissing(constants, cryptoConstants);

Object.freeze(constants);
registerBuiltin("node:constants", constants);

// This module is bootstrapped after `__njs_finalize_builtins()` so it can see
// the platform-extended fs/os tables.  The finalized `builtinModules` array
// therefore predates this registration; keep it truthful for consumers.
const moduleModule = getBuiltin("node:module");
if (moduleModule && Array.isArray(moduleModule.builtinModules)) {
    const builtins = moduleModule.builtinModules;
    if (!builtins.includes("constants")) builtins.push("constants");
}
})();
