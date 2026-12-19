import platformConstants from "njs:native/constants";
import native from "njs:native/std";
import { getBuiltin } from "../../registry.js";
import { ERRNO, invalidArgType } from "../errors.js";
import { validateInteger } from "../validators.js";
import { asView, toPath, optionEncoding, normalizeOffset, normalizePosition } from "./inputs.js";
const { nativeFs } = native;
function platformError(code, message, syscall, path) {
    const suffix = path === undefined ? "" : ", " + syscall + " '" + path + "'";
    const error = new Error(code + ": " + message + suffix);
    error.code = code;
    error.errno = ERRNO[code] ?? 0;
    error.syscall = syscall;
    if (path !== undefined) error.path = path;
    return error;
}

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFBLK = 0o060000;
const S_IFCHR = 0o020000;
const S_IFIFO = 0o010000;
const S_IFSOCK = 0o140000;

class Stats {
    constructor(data, options) {
        if (typeof data === "number") {
            const [
                dev,
                mode,
                nlink,
                uid,
                gid,
                rdev,
                blksize,
                ino,
                size,
                blocks,
                atimeMs,
                mtimeMs,
                ctimeMs,
                birthtimeMs,
            ] = arguments;
            data = {
                dev,
                mode,
                nlink,
                uid,
                gid,
                rdev,
                blksize,
                ino,
                size,
                blocks,
                atimeMs,
                mtimeMs,
                ctimeMs,
                birthtimeMs,
            };
        }
        this.dev = data.dev;
        this.ino = data.ino;
        this.mode = data.mode;
        this.nlink = data.nlink;
        this.uid = data.uid;
        this.gid = data.gid;
        this.rdev = data.rdev;
        this.size = data.size;
        this.blksize = data.blksize;
        this.blocks = data.blocks;
        this.atimeMs = data.atimeMs;
        this.mtimeMs = data.mtimeMs;
        this.ctimeMs = data.ctimeMs;
        this.birthtimeMs = data.birthtimeMs;
        this.atime = new Date(Math.round(data.atimeMs));
        this.mtime = new Date(Math.round(data.mtimeMs));
        this.ctime = new Date(Math.round(data.ctimeMs));
        this.birthtime = new Date(Math.round(data.birthtimeMs));
        if (options?.bigint) {
            for (const key of Object.keys(this)) {
                if (typeof this[key] !== "number") continue;
                if (key.endsWith("Ms"))
                    this[key.slice(0, -2) + "Ns"] =
                        data[key.slice(0, -2) + "Ns"] ?? BigInt(Math.trunc(this[key] * 1e6));
                this[key] = BigInt(Math.trunc(this[key]));
            }
        }
    }
    isFile() {
        return (Number(this.mode) & S_IFMT) === S_IFREG;
    }
    isDirectory() {
        return (Number(this.mode) & S_IFMT) === S_IFDIR;
    }
    isSymbolicLink() {
        return (Number(this.mode) & S_IFMT) === S_IFLNK;
    }
    isBlockDevice() {
        return (Number(this.mode) & S_IFMT) === S_IFBLK;
    }
    isCharacterDevice() {
        return (Number(this.mode) & S_IFMT) === S_IFCHR;
    }
    isFIFO() {
        return (Number(this.mode) & S_IFMT) === S_IFIFO;
    }
    isSocket() {
        return (Number(this.mode) & S_IFMT) === S_IFSOCK;
    }
}

// Numeric flags must agree with the masks accepted by the descriptor layer.
const nativeOpenFlags =
    nativeFs._nativeOpenFlags && typeof nativeFs._nativeOpenFlags === "object"
        ? nativeFs._nativeOpenFlags
        : null;
const constants = {
    ...platformConstants.fs,
    F_OK: 0,
    R_OK: 4,
    W_OK: 2,
    X_OK: 1,
    O_RDONLY: 0,
    O_WRONLY: 1,
    O_RDWR: 2,
    O_CREAT: nativeOpenFlags?.O_CREAT ?? 0o100,
    O_EXCL: nativeOpenFlags?.O_EXCL ?? 0o200,
    O_TRUNC: nativeOpenFlags?.O_TRUNC ?? 0o1000,
    O_APPEND: nativeOpenFlags?.O_APPEND ?? 0o2000,
    ...(native.process.platform() === "windows"
        ? {}
        : {
              O_NOCTTY: 0o400,
              O_NONBLOCK: nativeOpenFlags?.O_NONBLOCK ?? 0o4000,
              O_DSYNC: 0o10000,
              O_DIRECT: 0o40000,
              O_LARGEFILE: 0o100000,
              O_DIRECTORY: 0o200000,
              O_NOFOLLOW: 0o400000,
              O_CLOEXEC: 0o2000000,
              O_SYNC: 0o4010000,
          }),
    ...(native.process.platform() === "linux" ? { O_NOATIME: 0o1000000 } : {}),
    S_IRUSR: 0o400,
    S_IWUSR: 0o200,
    S_IXUSR: 0o100,
    S_IRGRP: 0o40,
    S_IWGRP: 0o20,
    S_IXGRP: 0o10,
    S_IROTH: 0o4,
    S_IWOTH: 0o2,
    S_IXOTH: 0o1,
    S_IRWXU: 0o700,
    S_IRWXG: 0o70,
    S_IRWXO: 0o7,
    UV_DIRENT_UNKNOWN: 0,
    UV_DIRENT_FILE: 1,
    UV_DIRENT_DIR: 2,
    UV_DIRENT_LINK: 3,
    UV_DIRENT_FIFO: 4,
    UV_DIRENT_SOCKET: 5,
    UV_DIRENT_CHAR: 6,
    UV_DIRENT_BLOCK: 7,
    UV_FS_COPYFILE_EXCL: 1,
    UV_FS_COPYFILE_FICLONE: 2,
    UV_FS_COPYFILE_FICLONE_FORCE: 4,
    UV_FS_O_FILEMAP: 0,
    UV_FS_O_RANDOM: 0,
    UV_FS_O_SEQUENTIAL: 0,
    UV_FS_O_SHORT_LIVED: 0,
    UV_FS_O_TEMPORARY: 0,
    UV_FS_SYMLINK_DIR: 1,
    UV_FS_SYMLINK_JUNCTION: 2,
    S_IFMT,
    S_IFREG,
    S_IFDIR,
    S_IFLNK,
    S_IFBLK,
    S_IFCHR,
    S_IFIFO,
    S_IFSOCK,
    COPYFILE_EXCL: 1,
    COPYFILE_FICLONE: 2,
    COPYFILE_FICLONE_FORCE: 4,
};
function toUnixTimestamp(time) {
    if (time instanceof Date) return time.getTime() / 1000;
    if (typeof time === "string" && time.trim()) time = Number(time);
    if (!Number.isFinite(time)) throw invalidArgType("time", ["Date", "Time in seconds"], time);
    return time < 0 ? Date.now() / 1000 : time;
}

function toDate(value) {
    return value instanceof Date ? value : Number(value);
}

class StatFs {
    constructor(data, options) {
        const bigint = Boolean(options && options.bigint);
        const convert = bigint ? (value) => BigInt(value) : (value) => Number(value);
        this.type = convert(data.type);
        this.bsize = convert(data.bsize);
        this.frsize = convert(data.frsize);
        this.blocks = convert(data.blocks);
        this.bfree = convert(data.bfree);
        this.bavail = convert(data.bavail);
        this.files = convert(data.files);
        this.ffree = convert(data.ffree);
    }
}

function asBufferList(buffers, name) {
    if (!Array.isArray(buffers) || !Array.from(buffers).every(ArrayBuffer.isView))
        throw invalidArgType(name, "an ArrayBufferView[]", buffers);
    return buffers.map((buffer) => asView(buffer, name));
}

function normalizeVectoredPosition(position) {
    if (position === undefined || position === null) return null;
    const value = Number(position);
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.trunc(value);
}

function disposableDirectory(path, remove, async = false) {
    const absolute = getBuiltin("path").resolve(path);
    const dispose = () => remove(absolute);
    return { path, remove: dispose, [async ? Symbol.asyncDispose : Symbol.dispose]: dispose };
}

function copyMode(mode) {
    if (mode == null) return 0;
    validateInteger(mode, "mode", 0, 7);
    return mode;
}

class Dirent {
    constructor(path, entry) {
        this.name = entry.name;
        this.parentPath = path;
        this.path = path;
        this._kind = entry.kind;
    }
    isFile() {
        return this._kind === "file";
    }
    isDirectory() {
        return this._kind === "dir";
    }
    isSymbolicLink() {
        return this._kind === "symlink";
    }
    isBlockDevice() {
        return false;
    }
    isCharacterDevice() {
        return false;
    }
    isFIFO() {
        return false;
    }
    isSocket() {
        return false;
    }
}

export {
    asView,
    asBufferList,
    normalizeOffset,
    normalizePosition,
    normalizeVectoredPosition,
    toUnixTimestamp,
    toDate,
    toPath,
    optionEncoding,
    platformError,
    Stats,
    StatFs,
    constants,
    disposableDirectory,
    copyMode,
    Dirent,
};
