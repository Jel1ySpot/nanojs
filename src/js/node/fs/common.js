import native from "njs:native/std";
import codec from "../../codec.js";
import urlClasses from "../../url.js";
import { getBuiltin } from "../../registry.js";
import { ERRNO, codedError, invalidArgType } from "../errors.js";
const { URL } = urlClasses;
const { nativeFs } = native;
function toPath(value) {
    if (value instanceof URL) return getBuiltin("node:url").fileURLToPath(value);
    if (value instanceof Uint8Array) return codec.decodeBytes(value, "utf8");
    return String(value);
}

function optionEncoding(options, fallback) {
    if (options === undefined || options === null) return fallback;
    if (typeof options === "string") {
        return options === "buffer" ? "buffer" : codec.normalizeEncoding(options);
    }
    if (
        typeof options === "object" &&
        options.encoding !== undefined &&
        options.encoding !== null
    ) {
        return options.encoding === "buffer" ? "buffer" : codec.normalizeEncoding(options.encoding);
    }
    return fallback;
}

function platformError(code, message, syscall, path) {
    const suffix = path === undefined ? "" : ", " + syscall + " '" + path + "'";
    const error = new Error(code + ": " + message + suffix);
    error.code = code;
    error.errno = ERRNO[code] ?? 0;
    error.syscall = syscall;
    if (path !== undefined) error.path = path;
    return error;
}

function asView(value, name) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw new TypeError("The '" + name + "' argument must be a Buffer or Uint8Array");
}

function normalizeOffset(offset, length, size) {
    let start = offset === undefined || offset === null ? 0 : Math.trunc(Number(offset));
    if (!Number.isFinite(start) || start < 0 || start > size) {
        throw new RangeError("offset is outside the bounds of the buffer");
    }
    let count = length === undefined || length === null ? size - start : Math.trunc(Number(length));
    if (!Number.isFinite(count) || count < 0) {
        throw new RangeError("length must be a non-negative number");
    }
    if (start + count > size) count = size - start;
    return { offset: start, length: count };
}

function normalizePosition(position) {
    if (position === undefined || position === null) return -1;
    const value = Number(position);
    if (!Number.isFinite(value) || value < 0) return -1;
    return Math.trunc(value);
}

function normalizeOpenMode(mode) {
    if (mode === undefined || mode === null) return 0o666;
    if (typeof mode === "string") {
        if (!/^[0-7]+$/.test(mode)) {
            const error = new TypeError(
                "The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received '" +
                    mode +
                    "'"
            );
            error.code = "ERR_INVALID_ARG_VALUE";
            throw error;
        }
        return Number.parseInt(mode, 8);
    }
    if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0xffffffff) {
        const error = new RangeError("The argument 'mode' must be a 32-bit unsigned integer");
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    return mode;
}

// -----------------------------------------------------------------------
// Stats
// -----------------------------------------------------------------------

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFBLK = 0o060000;
const S_IFCHR = 0o020000;
const S_IFIFO = 0o010000;
const S_IFSOCK = 0o140000;

class Stats {
    constructor(data) {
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
    }
    isFile() {
        return (this.mode & S_IFMT) === S_IFREG;
    }
    isDirectory() {
        return (this.mode & S_IFMT) === S_IFDIR;
    }
    isSymbolicLink() {
        return (this.mode & S_IFMT) === S_IFLNK;
    }
    isBlockDevice() {
        return (this.mode & S_IFMT) === S_IFBLK;
    }
    isCharacterDevice() {
        return (this.mode & S_IFMT) === S_IFCHR;
    }
    isFIFO() {
        return (this.mode & S_IFMT) === S_IFIFO;
    }
    isSocket() {
        return (this.mode & S_IFMT) === S_IFSOCK;
    }
}

// `O_NONBLOCK` is the one open flag callers combine with a numeric mask to
// keep a read from blocking; its value differs across Unix releases. The
// native descriptor layer reports the host value so this table cannot drift
// from the flags `openSync`/`open` accept. Every other entry stays a fixed
// Linux ABI value until the table is generated from native constants.
const nativeOpenFlags =
    nativeFs._nativeOpenFlags && typeof nativeFs._nativeOpenFlags === "object"
        ? nativeFs._nativeOpenFlags
        : null;
const constants = {
    F_OK: 0,
    R_OK: 4,
    W_OK: 2,
    X_OK: 1,
    O_RDONLY: 0,
    O_WRONLY: 1,
    O_RDWR: 2,
    O_CREAT: 0o100,
    O_EXCL: 0o200,
    O_NOCTTY: 0o400,
    O_TRUNC: 0o1000,
    O_APPEND: 0o2000,
    O_NONBLOCK:
        nativeOpenFlags && typeof nativeOpenFlags.O_NONBLOCK === "number"
            ? nativeOpenFlags.O_NONBLOCK
            : 0o4000,
    O_DSYNC: 0o10000,
    O_DIRECT: 0o40000,
    O_LARGEFILE: 0o100000,
    O_DIRECTORY: 0o200000,
    O_NOFOLLOW: 0o400000,
    O_NOATIME: 0o1000000,
    O_CLOEXEC: 0o2000000,
    O_SYNC: 0o4010000,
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
    if (typeof time === "number") return time;
    throw new TypeError('The "time" argument must be an instance of Date or a number of seconds');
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

function disposableDirectory(path, remove) {
    const result = { path, remove };
    if (typeof Symbol.dispose === "symbol") {
        result[Symbol.dispose] = remove;
    }
    return result;
}

function copyMode(mode) {
    if (mode == null) return 0;
    if (typeof mode !== "number") {
        throw codedError("ERR_INVALID_ARG_TYPE", "mode must be a number", TypeError);
    }
    mode = Math.trunc(mode);
    if (!(mode >= 0 && mode <= 7)) {
        throw codedError("ERR_OUT_OF_RANGE", "mode must be between 0 and 7", RangeError);
    }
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
    normalizeOpenMode,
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
