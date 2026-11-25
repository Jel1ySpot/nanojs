(function bootstrapNodePlatformExtra() {
"use strict";

const njs = globalThis.__njs_platform_njs;
delete globalThis.__njs_platform_njs;
if (!njs || typeof njs !== "object") {
    throw new Error("nanojs:node:platform bootstrap requires the native bridge");
}

// ---------------------------------------------------------------------------
// Finalize hook.
//
// The node bootstrap defines `__njs_finalize_builtins` near its end. Engine
// bootstrap calls that global after every node module has loaded, which is the
// first point where `node:fs`, `node:os`, `node:stream`, and `node:process`
// are all reachable. Intercepting the assignment avoids changing the shared
// engine bootstrap or the shared node bootstrap.
// ---------------------------------------------------------------------------

let finalizeOriginal = null;
let installed = false;

Object.defineProperty(globalThis, "__njs_finalize_builtins", {
    configurable: true,
    enumerable: false,
    get() {
        if (typeof finalizeOriginal !== "function") return undefined;
        return function finalizeWithPlatformExtra() {
            const result = finalizeOriginal();
            if (!installed) {
                installed = true;
                installExtras();
            }
            return result;
        };
    },
    set(value) {
        finalizeOriginal = value;
    },
});

function installExtras() {
    const getBuiltin = globalThis.__njs_get_builtin;
    const codec = globalThis.__njs_codec;
    const BufferCtor = globalThis.Buffer;
    if (typeof getBuiltin !== "function") {
        throw new Error("nanojs:node:platform requires the built-in registry");
    }
    if (!codec || typeof BufferCtor !== "function") {
        throw new Error("nanojs:node:platform requires codec and Buffer");
    }

    const fs = getBuiltin("node:fs");
    const os = getBuiltin("node:os");
    const process = njs.process;
    const nfs = njs.fs;
    const hasAsync = typeof nfs._open === "function";
    let promises = null;
    if (hasAsync) {
        try {
            promises = getBuiltin("node:fs/promises");
        } catch (_) {
            promises = null;
        }
    }

    // -----------------------------------------------------------------------
    // Shared helpers
    // -----------------------------------------------------------------------

    function toPath(value) {
        if (typeof URL !== "undefined" && value instanceof URL) {
            if (value.protocol !== "file:") {
                throw new TypeError("Only file: URLs are supported");
            }
            return decodeURIComponent(value.pathname);
        }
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
            return options.encoding === "buffer"
                ? "buffer"
                : codec.normalizeEncoding(options.encoding);
        }
        return fallback;
    }

    function errnoFor(code) {
        switch (code) {
            case "EPERM": return 1;
            case "ENOENT": return 2;
            case "ESRCH": return 3;
            case "EBADF": return 9;
            case "EACCES": return 13;
            case "EEXIST": return 17;
            case "EXDEV": return 18;
            case "ENOTDIR": return 20;
            case "EISDIR": return 21;
            case "EINVAL": return 22;
            case "EMFILE": return 24;
            case "ENOSPC": return 28;
            case "EROFS": return 30;
            case "EPIPE": return 32;
            case "ENAMETOOLONG": return 36;
            case "ENOSYS": return 38;
            case "ENOTEMPTY": return 39;
            case "ELOOP": return 40;
            case "ENOTSUP": return 95;
            default: return 0;
        }
    }

    function platformError(code, message, syscall, path) {
        const suffix = path === undefined
            ? ""
            : ", " + syscall + " '" + path + "'";
        const error = new Error(code + ": " + message + suffix);
        error.code = code;
        error.errno = -errnoFor(code);
        error.syscall = syscall;
        if (path !== undefined) error.path = path;
        return error;
    }

    function closedError() {
        return platformError("EBADF", "file handle is closed", "read");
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
        let count = length === undefined || length === null
            ? size - start
            : Math.trunc(Number(length));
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

    function bufferFromBytes(bytes) {
        return BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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

    class PlatformStats {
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
            this.atime = new Date(data.atimeMs);
            this.mtime = new Date(data.mtimeMs);
            this.ctime = new Date(data.ctimeMs);
            this.birthtime = new Date(data.birthtimeMs);
        }
        isFile() { return (this.mode & S_IFMT) === S_IFREG; }
        isDirectory() { return (this.mode & S_IFMT) === S_IFDIR; }
        isSymbolicLink() { return (this.mode & S_IFMT) === S_IFLNK; }
        isBlockDevice() { return (this.mode & S_IFMT) === S_IFBLK; }
        isCharacterDevice() { return (this.mode & S_IFMT) === S_IFCHR; }
        isFIFO() { return (this.mode & S_IFMT) === S_IFIFO; }
        isSocket() { return (this.mode & S_IFMT) === S_IFSOCK; }
    }

    function makeSyncStats(file, follow) {
        return new PlatformStats(nfs.statSync(toPath(file), follow));
    }

    // -----------------------------------------------------------------------
    // FileHandle
    // -----------------------------------------------------------------------

    class FileHandle {
        constructor(fd, path) {
            this.fd = fd;
            this._path = path;
            this._closed = false;
        }

        _requireOpen() {
            if (this._closed || this.fd < 0) throw closedError();
        }

        async read(buffer, offset, length, position) {
            this._requireOpen();
            if (
                buffer &&
                typeof buffer === "object" &&
                !(buffer instanceof Uint8Array) &&
                !ArrayBuffer.isView(buffer) &&
                !(buffer instanceof ArrayBuffer)
            ) {
                const options = buffer;
                buffer = options.buffer;
                offset = options.offset;
                length = options.length;
                position = options.position;
            }
            if (buffer === undefined || buffer === null) {
                buffer = BufferCtor.allocUnsafe(16384);
                offset = 0;
                length = buffer.length;
            }
            const view = asView(buffer, "buffer");
            const bounds = normalizeOffset(offset, length, view.length);
            const bytesRead = await new Promise((resolve, reject) => {
                nfs._read(this.fd, bounds.length, normalizePosition(position), resolve, reject);
            });
            if (bytesRead.length > 0) view.set(bytesRead, bounds.offset);
            return { bytesRead: bytesRead.length, buffer };
        }

        async write(data, offset, length, position) {
            this._requireOpen();
            if (typeof data === "string") {
                if (typeof offset === "string") {
                    length = offset;
                    offset = undefined;
                }
                const bytes = codec.encodeString(data, length || "utf8");
                const bytesWritten = await new Promise((resolve, reject) => {
                    nfs._write(this.fd, bytes, normalizePosition(offset), resolve, reject);
                });
                return { bytesWritten, buffer: data };
            }
            const view = asView(data, "buffer");
            const bounds = normalizeOffset(offset, length, view.length);
            const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
            const bytesWritten = await new Promise((resolve, reject) => {
                nfs._write(this.fd, slice, normalizePosition(position), resolve, reject);
            });
            return { bytesWritten, buffer: data };
        }

        async stat() {
            this._requireOpen();
            const data = await new Promise((resolve, reject) => {
                nfs._fstat(this.fd, resolve, reject);
            });
            return new PlatformStats(data);
        }

        async close() {
            if (this._closed) return;
            const fd = this.fd;
            await new Promise((resolve, reject) => {
                nfs._close(fd, resolve, reject);
            });
            this._closed = true;
            this.fd = -1;
        }

        async sync() {
            this._requireOpen();
            await new Promise((resolve, reject) => {
                nfs._fsync(this.fd, resolve, reject);
            });
        }

        async datasync() {
            this._requireOpen();
            await new Promise((resolve, reject) => {
                nfs._fdatasync(this.fd, resolve, reject);
            });
        }

        async truncate(length = 0) {
            this._requireOpen();
            await new Promise((resolve, reject) => {
                nfs._ftruncate(this.fd, Number(length) || 0, resolve, reject);
            });
        }

        async chmod(mode) {
            this._requireOpen();
            await new Promise((resolve, reject) => {
                nfs._fchmod(this.fd, Number(mode) || 0, resolve, reject);
            });
        }

        async chown(uid, gid) {
            this._requireOpen();
            await new Promise((resolve, reject) => {
                nfs._fchown(this.fd, Number(uid) || 0, Number(gid) || 0, resolve, reject);
            });
        }

        async readFile(options) {
            this._requireOpen();
            const encoding = optionEncoding(options, null);
            const chunks = [];
            let total = 0;
            for (;;) {
                const bytes = await new Promise((resolve, reject) => {
                    nfs._read(this.fd, 64 * 1024, -1, resolve, reject);
                });
                if (bytes.length === 0) break;
                const chunk = bufferFromBytes(bytes);
                chunks.push(chunk);
                total += chunk.length;
            }
            const output = BufferCtor.concat(chunks, total);
            if (!encoding || encoding === "buffer") return output;
            return codec.decodeBytes(output, encoding);
        }

        async writeFile(data, options) {
            this._requireOpen();
            const encoding = optionEncoding(options, "utf8");
            const bytes = typeof data === "string"
                ? codec.encodeString(data, encoding)
                : codec.bytesFrom(data);
            let written = 0;
            while (written < bytes.length) {
                const slice = bytes.subarray(written);
                const count = await new Promise((resolve, reject) => {
                    nfs._write(this.fd, slice, -1, resolve, reject);
                });
                if (count === 0) {
                    throw platformError("EIO", "write returned zero bytes", "write", this._path);
                }
                written += count;
            }
        }

        async appendFile(data, options) {
            return this.writeFile(data, options);
        }
    }

    if (typeof Symbol.asyncDispose === "symbol") {
        FileHandle.prototype[Symbol.asyncDispose] = function asyncDispose() {
            return this.close();
        };
    }

    // -----------------------------------------------------------------------
    // Synchronous fs extension
    // -----------------------------------------------------------------------

    const constants = fs.constants && typeof fs.constants === "object"
        ? fs.constants
        : {};
    // `O_NONBLOCK` is the one open flag callers combine with a numeric mask to
    // keep a read from blocking; its value differs across Unix releases. The
    // native descriptor layer reports the host value so this table cannot drift
    // from the flags `openSync`/`open` accept. Every other entry stays a fixed
    // Linux ABI value until the table is generated from native constants.
    const nativeOpenFlags = nfs._nativeOpenFlags && typeof nfs._nativeOpenFlags === "object"
        ? nfs._nativeOpenFlags
        : null;
    if (nativeOpenFlags) delete nfs._nativeOpenFlags;
    Object.assign(constants, {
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
        O_NONBLOCK: nativeOpenFlags && typeof nativeOpenFlags.O_NONBLOCK === "number"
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
    });
    fs.constants = constants;
    fs.F_OK = constants.F_OK;
    fs.R_OK = constants.R_OK;
    fs.W_OK = constants.W_OK;
    fs.X_OK = constants.X_OK;

    if (typeof fs.realpathSync === "function") {
        fs.realpathSync.native = fs.realpathSync;
    }
    if (typeof fs.realpath === "function") {
        fs.realpath.native = fs.realpath;
    }
    if (hasAsync && promises && typeof promises.realpath === "function") {
        promises.realpath.native = promises.realpath;
    }

    function openFdSync(file, flags, mode) {
        const path = toPath(file);
        const resolved = flags === undefined || flags === null ? "r" : flags;
        const permissions = mode === undefined || mode === null ? 0o666 : Number(mode);
        if (typeof resolved === "number") {
            return nfs._openNumericSync(path, resolved, permissions);
        }
        return nfs._openSync(path, String(resolved), permissions);
    }

    async function openFd(file, flags, mode) {
        const path = toPath(file);
        const resolved = flags === undefined || flags === null ? "r" : flags;
        const permissions = mode === undefined || mode === null ? 0o666 : Number(mode);
        return new Promise((resolve, reject) => {
            if (typeof resolved === "number") {
                nfs._openNumeric(path, resolved, permissions, resolve, reject);
            } else {
                nfs._open(path, String(resolved), permissions, resolve, reject);
            }
        });
    }

    fs.openSync = function openSync(file, flags = "r", mode = 0o666) {
        return openFdSync(file, flags, mode);
    };

    fs.closeSync = function closeSync(fd) {
        nfs._closeSync(Number(fd));
    };

    fs.readSync = function readSync(fd, buffer, offset, length, position) {
        const view = asView(buffer, "buffer");
        const bounds = normalizeOffset(offset, length, view.length);
        if (bounds.length === 0) return 0;
        const bytes = nfs._readSync(Number(fd), bounds.length, normalizePosition(position));
        view.set(bytes, bounds.offset);
        return bytes.length;
    };

    fs.writeSync = function writeSync(fd, data, offset, length, position) {
        if (typeof data === "string") {
            const bytes = codec.encodeString(data, length || "utf8");
            return nfs._writeSync(Number(fd), bytes, normalizePosition(offset));
        }
        const view = asView(data, "buffer");
        const bounds = normalizeOffset(offset, length, view.length);
        const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
        return nfs._writeSync(Number(fd), slice, normalizePosition(position));
    };

    fs.fstatSync = function fstatSync(fd) {
        return new PlatformStats(nfs._fstatSync(Number(fd)));
    };

    fs.fsyncSync = function fsyncSync(fd) {
        nfs._fsyncSync(Number(fd));
    };

    fs.fdatasyncSync = function fdatasyncSync(fd) {
        nfs._fdatasyncSync(Number(fd));
    };

    fs.ftruncateSync = function ftruncateSync(fd, length = 0) {
        nfs._ftruncateSync(Number(fd), Number(length) || 0);
    };

    fs.fchmodSync = function fchmodSync(fd, mode) {
        nfs._fchmodSync(Number(fd), Number(mode) || 0);
    };

    fs.fchownSync = function fchownSync(fd, uid, gid) {
        nfs._fchownSync(Number(fd), Number(uid) || 0, Number(gid) || 0);
    };

    fs.truncateSync = function truncateSync(file, length = 0) {
        nfs.truncateSync(toPath(file), Number(length) || 0);
    };

    fs.chmodSync = function chmodSync(file, mode) {
        nfs.chmodSync(toPath(file), Number(mode) || 0);
    };

    fs.chownSync = function chownSync(file, uid, gid) {
        nfs.chownSync(toPath(file), Number(uid) || 0, Number(gid) || 0);
    };

    fs.lchownSync = function lchownSync(file, uid, gid) {
        nfs.lchownSync(toPath(file), Number(uid) || 0, Number(gid) || 0);
    };

    fs.symlinkSync = function symlinkSync(target, path, type) {
        if (type !== undefined && type !== null && type !== "file" && type !== "dir" && type !== "junction") {
            throw new TypeError("unsupported symlink type: " + type);
        }
        nfs.symlinkSync(String(target), toPath(path));
    };

    fs.readlinkSync = function readlinkSync(file) {
        return nfs.readlinkSync(toPath(file));
    };

    fs.linkSync = function linkSync(existing, path) {
        nfs.linkSync(toPath(existing), toPath(path));
    };

    fs.mkdtempSync = function mkdtempSync(prefix) {
        return nfs.mkdtempSync(toPath(prefix));
    };

    fs.accessSync = function accessSync(file, mode = 0) {
        nfs.accessModeSync(toPath(file), Number(mode) || 0);
    };

    fs.statSync = function statSync(file) {
        return makeSyncStats(file, true);
    };

    fs.lstatSync = function lstatSync(file) {
        return makeSyncStats(file, false);
    };

    fs.Stats = PlatformStats;

    // -----------------------------------------------------------------------
    // Time, permissions, and filesystem metadata
    // -----------------------------------------------------------------------

    function toUnixTimestamp(time) {
        if (time instanceof Date) return time.getTime() / 1000;
        if (typeof time === "number") return time;
        throw new TypeError(
            'The "time" argument must be an instance of Date or a number of seconds',
        );
    }

    fs._toUnixTimestamp = toUnixTimestamp;

    function toDate(value) {
        return value instanceof Date ? value : Number(value);
    }

    fs.utimesSync = function utimesSync(file, atime, mtime) {
        nfs.utimesSync(toPath(file), toUnixTimestamp(toDate(atime)), toUnixTimestamp(toDate(mtime)));
    };

    fs.lutimesSync = function lutimesSync(file, atime, mtime) {
        nfs.lutimesSync(toPath(file), toUnixTimestamp(toDate(atime)), toUnixTimestamp(toDate(mtime)));
    };

    fs.futimesSync = function futimesSync(fd, atime, mtime) {
        nfs.futimesSync(Number(fd), toUnixTimestamp(toDate(atime)), toUnixTimestamp(toDate(mtime)));
    };

    fs.lchmodSync = function lchmodSync(file, mode) {
        nfs.lchmodSync(toPath(file), Number(mode) || 0);
    };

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

    fs.statfsSync = function statfsSync(file, options) {
        return new StatFs(nfs.statfsSync(toPath(file)), options);
    };

    fs.exists = function exists(file, callback) {
        if (typeof callback !== "function") {
            throw new TypeError("The callback argument must be a function");
        }
        let value = false;
        try {
            nfs.statSync(toPath(file), true);
            value = true;
        } catch (_) {
            value = false;
        }
        process.nextTick(() => callback(value));
    };

    if (typeof nfs.readFile === "function") {
        fs.openAsBlob = async function openAsBlob(file, options) {
            const bytes = await nfs.readFile(toPath(file));
            const BlobCtor = (typeof globalThis.Blob === "function" && globalThis.Blob) ||
                (getBuiltin("node:buffer") || {}).Blob;
            if (typeof BlobCtor !== "function") {
                throw new platformError("ENOSYS", "Blob is not available", "openAsBlob", toPath(file));
            }
            return new BlobCtor([BufferCtor.from(bytes)], {
                type: options && options.type !== undefined ? String(options.type) : "",
            });
        };
    }

    // -----------------------------------------------------------------------
    // Vectored I/O
    // -----------------------------------------------------------------------

    function asBufferList(buffers, name) {
        if (!Array.isArray(buffers)) {
            throw new TypeError("The '" + name + "' argument must be an array of Buffers");
        }
        return buffers.map((buffer) => asView(buffer, name));
    }

    function normalizeVectoredPosition(position) {
        if (position === undefined || position === null) return null;
        const value = Number(position);
        if (!Number.isFinite(value) || value < 0) return null;
        return Math.trunc(value);
    }

    fs.readvSync = function readvSync(fd, buffers, position) {
        const views = asBufferList(buffers, "buffers");
        let offset = normalizeVectoredPosition(position);
        let total = 0;
        for (const view of views) {
            if (view.length === 0) continue;
            const count = fs.readSync(fd, view, 0, view.length, offset);
            total += count;
            if (offset !== null) offset += count;
            if (count < view.length) break;
        }
        return total;
    };

    fs.writevSync = function writevSync(fd, buffers, position) {
        const views = asBufferList(buffers, "buffers");
        let offset = normalizeVectoredPosition(position);
        let total = 0;
        for (const view of views) {
            if (view.length === 0) continue;
            const count = fs.writeSync(fd, view, 0, view.length, offset);
            total += count;
            if (offset !== null) offset += count;
            if (count < view.length) break;
        }
        return total;
    };

    // -----------------------------------------------------------------------
    // Directory iteration
    // -----------------------------------------------------------------------

    function dirClosedError(path) {
        const error = new Error("Directory handle is closed");
        error.code = "ERR_DIR_CLOSED";
        error.path = path;
        return error;
    }

    class Dir {
        constructor(path, entries) {
            this.path = path;
            this._entries = entries || [];
            this._index = 0;
            this._closed = false;
        }

        read() {
            let entry;
            try {
                entry = this.readSync();
            } catch (error) {
                return Promise.reject(error);
            }
            return Promise.resolve(entry);
        }

        readSync() {
            if (this._closed) throw dirClosedError(this.path);
            if (this._index >= this._entries.length) return null;
            return this._entries[this._index++];
        }

        close() {
            this._closed = true;
            return Promise.resolve();
        }

        closeSync() {
            this._closed = true;
        }

        entries() {
            return this[Symbol.asyncIterator]();
        }

        [Symbol.asyncIterator]() {
            const dir = this;
            return {
                async next() {
                    const value = dir.readSync();
                    return { value: value === null ? undefined : value, done: value === null };
                },
                async return() {
                    dir.closeSync();
                    return { value: undefined, done: true };
                },
            };
        }
    }

    if (typeof Symbol.dispose === "symbol") {
        Dir.prototype[Symbol.dispose] = function dispose() {
            this.closeSync();
        };
    }
    if (typeof Symbol.asyncDispose === "symbol") {
        Dir.prototype[Symbol.asyncDispose] = function asyncDispose() {
            return this.close();
        };
    }

    fs.Dir = Dir;

    fs.opendirSync = function opendirSync(file, options) {
        const path = toPath(file);
        const entries = fs.readdirSync(path, { withFileTypes: true });
        return new Dir(path, entries);
    };

    fs.opendir = function opendir(file, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = {};
        }
        if (typeof callback !== "function") {
            throw new TypeError("The callback argument must be a function");
        }
        const path = toPath(file);
        let dir;
        try {
            dir = fs.opendirSync(path, options);
        } catch (error) {
            process.nextTick(() => callback(error));
            return;
        }
        process.nextTick(() => callback(null, dir));
    };

    // -----------------------------------------------------------------------
    // Recursive copy
    // -----------------------------------------------------------------------

    function dirnameOf(path) {
        const normalized = String(path).replace(/\/+$/, "");
        const index = normalized.lastIndexOf("/");
        if (index < 0) return ".";
        if (index === 0) return "/";
        return normalized.slice(0, index);
    }

    function copyError(code, message, syscall, path) {
        return platformError(code, message, syscall, path);
    }

    function copyEntrySync(src, dest, settings) {
        if (settings.filter && !settings.filter(src, dest)) return;
        const stat = settings.dereference ? fs.statSync(src) : fs.lstatSync(src);
        if (stat.isDirectory()) {
            if (!settings.recursive) {
                throw copyError(
                    "ERR_FS_EISDIR",
                    "Recursive option not enabled, cannot copy a directory: " + src + "/",
                    "cp",
                    src,
                );
            }
            let destStat = null;
            try {
                destStat = fs.lstatSync(dest);
            } catch (_) {
                destStat = null;
            }
            if (destStat !== null && !destStat.isDirectory()) {
                if (!settings.force) {
                    if (settings.errorOnExist) {
                        throw copyError("EEXIST", "dest already exists", "cp", dest);
                    }
                    return;
                }
                fs.rmSync(dest, { recursive: true, force: true });
                destStat = null;
            }
            if (destStat === null) {
                fs.mkdirSync(dest, { recursive: true, mode: stat.mode & 0o777 });
            }
            for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
                copyEntrySync(src + "/" + entry.name, dest + "/" + entry.name, settings);
            }
            if (settings.preserveTimestamps) {
                fs.utimesSync(dest, stat.atime, stat.mtime);
            }
            return;
        }

        if (stat.isSymbolicLink()) {
            let destStat = null;
            try {
                destStat = fs.lstatSync(dest);
            } catch (_) {
                destStat = null;
            }
            if (destStat !== null) {
                if (!settings.force) {
                    if (settings.errorOnExist) {
                        throw copyError("EEXIST", "dest already exists", "cp", dest);
                    }
                    return;
                }
                fs.rmSync(dest, { recursive: true, force: true });
            }
            fs.mkdirSync(dirnameOf(dest), { recursive: true });
            fs.symlinkSync(fs.readlinkSync(src), dest);
            return;
        }

        let destStat = null;
        try {
            destStat = fs.lstatSync(dest);
        } catch (_) {
            destStat = null;
        }
        if (destStat !== null) {
            if (!settings.force) {
                if (settings.errorOnExist) {
                    throw copyError("EEXIST", "dest already exists", "cp", dest);
                }
                return;
            }
            if (destStat.isDirectory()) {
                fs.rmSync(dest, { recursive: true, force: true });
            }
        }
        fs.mkdirSync(dirnameOf(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        fs.chmodSync(dest, stat.mode & 0o777);
        if (settings.preserveTimestamps) {
            fs.utimesSync(dest, stat.atime, stat.mtime);
        }
    }

    fs.cpSync = function cpSync(src, dest, options) {
        options = options && typeof options === "object" ? options : {};
        copyEntrySync(toPath(src), toPath(dest), {
            recursive: Boolean(options.recursive),
            force: options.force !== false,
            errorOnExist: Boolean(options.errorOnExist),
            dereference: Boolean(options.dereference),
            preserveTimestamps: Boolean(options.preserveTimestamps),
            filter: typeof options.filter === "function" ? options.filter : null,
        });
    };

    // -----------------------------------------------------------------------
    // Glob
    // -----------------------------------------------------------------------

    function expandBraces(pattern) {
        const open = pattern.indexOf("{");
        if (open < 0) return [pattern];
        let depth = 0;
        let close = -1;
        const alternatives = [];
        let start = open + 1;
        for (let index = open; index < pattern.length; index += 1) {
            const ch = pattern[index];
            if (ch === "{") {
                depth += 1;
            } else if (ch === "}") {
                depth -= 1;
                if (depth === 0) {
                    alternatives.push(pattern.slice(start, index));
                    close = index;
                    break;
                }
            } else if (ch === "," && depth === 1) {
                alternatives.push(pattern.slice(start, index));
                start = index + 1;
            }
        }
        if (close < 0 || alternatives.length < 2) return [pattern];
        const prefix = pattern.slice(0, open);
        const suffix = pattern.slice(close + 1);
        const expanded = [];
        for (const alternative of alternatives) {
            for (const value of expandBraces(prefix + alternative + suffix)) {
                expanded.push(value);
            }
        }
        return expanded;
    }

    function escapeRegExp(value) {
        return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    const segmentCache = new Map();

    function globSegmentRegExp(segment) {
        let compiled = segmentCache.get(segment);
        if (compiled !== undefined) return compiled;
        let source = "^";
        for (let index = 0; index < segment.length; index += 1) {
            const ch = segment[index];
            if (ch === "*") {
                source += "[^/]*";
            } else if (ch === "?") {
                source += "[^/]";
            } else if (ch === "[") {
                const end = segment.indexOf("]", index + 1);
                if (end < 0) {
                    source += "\\[";
                } else {
                    let body = segment.slice(index + 1, end);
                    if (body[0] === "!") body = "^" + body.slice(1);
                    source += "[" + body + "]";
                    index = end;
                }
            } else {
                source += escapeRegExp(ch);
            }
        }
        compiled = new RegExp(source + "$");
        segmentCache.set(segment, compiled);
        return compiled;
    }

    function globSegmentMatches(name, segment) {
        if (name[0] === "." && segment[0] !== ".") return false;
        return globSegmentRegExp(segment).test(name);
    }

    function normalizeGlobOptions(options) {
        options = options && typeof options === "object" ? options : {};
        return {
            cwd: options.cwd === undefined ? process.cwd() : toPath(options.cwd),
            withFileTypes: Boolean(options.withFileTypes),
            exclude: options.exclude,
        };
    }

    function makeGlobDirent(parentPath, name, kind) {
        if (typeof fs.Dirent === "function") {
            return new fs.Dirent(parentPath, { name, kind });
        }
        return { name, parentPath, path: parentPath };
    }

    function globCollect(pattern, options) {
        const settings = normalizeGlobOptions(options);
        const results = [];
        const excludes = [];
        if (Array.isArray(settings.exclude)) {
            for (const value of settings.exclude) excludes.push(String(value));
        }
        const excludeFunction = typeof settings.exclude === "function"
            ? settings.exclude
            : null;

        function excluded(relativePath, dirent) {
            if (relativePath !== "" && relativePath !== ".") {
                if (excludeFunction && excludeFunction(relativePath, dirent)) return true;
                for (const excludePattern of excludes) {
                    if (typeof globalThis.__njs_path_matches_glob === "function" &&
                        globalThis.__njs_path_matches_glob(relativePath, excludePattern, false)) {
                        return true;
                    }
                }
            }
            return false;
        }

        function emit(relativePath, absolutePath, dirent, absoluteMode) {
            if (excluded(relativePath, dirent)) return;
            if (settings.withFileTypes) {
                const slash = absolutePath.lastIndexOf("/");
                const parent = slash <= 0 ? "/" : absolutePath.slice(0, slash);
                const name = slash < 0 ? absolutePath : absolutePath.slice(slash + 1);
                const kind = dirent && typeof dirent.isDirectory === "function"
                    ? direntKind(dirent)
                    : direntKind(statAsDirent(parent, name, absolutePath));
                results.push(makeGlobDirent(parent, name, kind));
            } else {
                results.push(absoluteMode
                    ? absolutePath
                    : relativePath === "" ? "." : relativePath);
            }
        }

        function direntKind(dirent) {
            if (!dirent || typeof dirent.isDirectory !== "function") return "other";
            if (dirent.isDirectory()) return "dir";
            if (dirent.isFile()) return "file";
            if (dirent.isSymbolicLink()) return "symlink";
            return "other";
        }

        function readEntries(absolutePath) {
            try {
                return fs.readdirSync(absolutePath, { withFileTypes: true });
            } catch (_) {
                return [];
            }
        }

        function joinRelative(base, name) {
            return base === "" ? name : base + "/" + name;
        }

        function joinAbsolute(base, name) {
            return base === "/" ? "/" + name : base + "/" + name;
        }

        for (const expanded of expandBraces(pattern.replace(/\\/g, "/"))) {
            const absolute = expanded.startsWith("/");
            let normalized = expanded;
            while (normalized.startsWith("./")) normalized = normalized.slice(2);
            normalized = normalized.replace(/\/+/g, "/").replace(/\/+$/, "");
            if (normalized === "" ) normalized = ".";
            if (normalized.startsWith("../")) {
                throw copyError(
                    "ERR_INVALID_ARG_VALUE",
                    "glob patterns must not contain '..' segments",
                    "glob",
                    pattern,
                );
            }
            const segments = normalized.split("/").filter((part) => part !== "" && part !== ".");
            const startAbsolute = absolute ? "/" : settings.cwd;

            function walk(segmentIndex, relativePath, absolutePath) {
                if (segmentIndex >= segments.length) {
                    const parent = absPathDirname(absolutePath);
                    const name = absolutePath.slice(absolutePath.lastIndexOf("/") + 1);
                    emit(relativePath, absolutePath, statAsDirent(parent, name, absolutePath), absolute);
                    return;
                }
                const segment = segments[segmentIndex];
                if (segment === "**") {
                    if (segmentIndex === segments.length - 1) {
                        emit(relativePath, absolutePath, null, absolute);
                        for (const entry of readEntries(absolutePath)) {
                            if (entry.name[0] === ".") continue;
                            const childRelative = joinRelative(relativePath, entry.name);
                            if (excluded(childRelative, entry)) continue;
                            const childAbsolute = joinAbsolute(absolutePath, entry.name);
                            emit(childRelative, childAbsolute, entry, absolute);
                            if (entry.isDirectory()) {
                                walk(segmentIndex, childRelative, childAbsolute);
                            }
                        }
                        return;
                    }
                    walk(segmentIndex + 1, relativePath, absolutePath);
                    for (const entry of readEntries(absolutePath)) {
                        if (!entry.isDirectory()) continue;
                        if (entry.name[0] === ".") continue;
                        const childRelative = joinRelative(relativePath, entry.name);
                        if (excluded(childRelative, entry)) continue;
                        const childAbsolute = joinAbsolute(absolutePath, entry.name);
                        walk(segmentIndex, childRelative, childAbsolute);
                    }
                    return;
                }
                for (const entry of readEntries(absolutePath)) {
                    if (!globSegmentMatches(entry.name, segment)) continue;
                    const childRelative = joinRelative(relativePath, entry.name);
                    if (excluded(childRelative, entry)) continue;
                    const childAbsolute = joinAbsolute(absolutePath, entry.name);
                    if (segmentIndex === segments.length - 1) {
                        emit(childRelative, childAbsolute, entry, absolute);
                    } else if (entry.isDirectory()) {
                        walk(segmentIndex + 1, childRelative, childAbsolute);
                    }
                }
            }

            walk(0, "", startAbsolute === "/" ? "/" : startAbsolute);
        }
        return results;
    }

    function absPathDirname(path) {
        const index = path.lastIndexOf("/");
        if (index <= 0) return "/";
        return path.slice(0, index);
    }

    function statAsDirent(parentPath, name, absolutePath) {
        try {
            return fs.lstatSync(absolutePath);
        } catch (_) {
            return makeGlobDirent(parentPath, name, "other");
        }
    }

    fs.globSync = function globSync(pattern, options) {
        if (typeof pattern !== "string") {
            throw new TypeError("The pattern argument must be a string");
        }
        return globCollect(pattern, options);
    };

    fs.glob = function glob(pattern, options, callback) {
        if (typeof options === "function") {
            callback = options;
            options = {};
        }
        if (typeof callback !== "function") {
            throw new TypeError("The \"cb\" argument must be of type function. Received " +
                typeof callback);
        }
        let matches;
        try {
            matches = globCollect(pattern, options);
        } catch (error) {
            process.nextTick(() => callback(error));
            return;
        }
        process.nextTick(() => callback(null, matches));
    };

    // -----------------------------------------------------------------------
    // mkdtemp disposables
    // -----------------------------------------------------------------------

    function disposableDirectory(path, remove) {
        const result = { path, remove };
        if (typeof Symbol.dispose === "symbol") {
            result[Symbol.dispose] = remove;
        }
        return result;
    }

    fs.mkdtempDisposableSync = function mkdtempDisposableSync(prefix) {
        const path = nfs.mkdtempSync(toPath(prefix));
        return disposableDirectory(path, function remove() {
            fs.rmSync(path, { recursive: true, force: true });
        });
    };

    // -----------------------------------------------------------------------
    // watchFile / unwatchFile
    // -----------------------------------------------------------------------

    const fileWatchers = new Map();

    function statSignature(stat) {
        if (!stat) return null;
        return stat.dev + ":" + stat.ino + ":" + stat.size + ":" +
            stat.mtimeMs + ":" + stat.ctimeMs;
    }

    class StatWatcher extends (getBuiltin("node:events")) {
        constructor(path, interval, persistent) {
            super();
            this._path = path;
            this._interval = interval;
            this._persistent = persistent;
            this._timer = null;
            this._previous = null;
        }

        start() {
            if (this._timer !== null) return this;
            const self = this;
            this._previous = readStatOrNull(this._path);
            this._timer = setInterval(() => {
                const current = readStatOrNull(self._path);
                const previous = self._previous;
                if (statSignature(current) === statSignature(previous)) return;
                self._previous = current;
                if (current !== null) {
                    self.emit("change", current, previous === null ? current : previous);
                } else if (previous !== null) {
                    self.emit("change", previous, previous);
                }
            }, this._interval);
            if (!this._persistent && typeof this._timer.unref === "function") {
                this._timer.unref();
            }
            return this;
        }

        stop() {
            if (this._timer !== null) {
                clearInterval(this._timer);
                this._timer = null;
            }
            return this;
        }

        ref() {
            if (this._timer !== null && typeof this._timer.ref === "function") {
                this._timer.ref();
            }
            return this;
        }

        unref() {
            if (this._timer !== null && typeof this._timer.unref === "function") {
                this._timer.unref();
            }
            return this;
        }
    }

    function readStatOrNull(path) {
        try {
            return fs.statSync(path);
        } catch (_) {
            return null;
        }
    }

    fs.watchFile = function watchFile(file, options, listener) {
        if (typeof options === "function") {
            listener = options;
            options = {};
        }
        options = options && typeof options === "object" ? options : {};
        if (typeof listener !== "function") {
            throw new TypeError("The listener argument must be a function");
        }
        const path = toPath(file);
        const interval = Number(options.interval) > 0 ? Number(options.interval) : 5007;
        const watcher = new StatWatcher(path, interval, options.persistent !== false);
        watcher.on("change", listener);
        let list = fileWatchers.get(path);
        if (!list) {
            list = [];
            fileWatchers.set(path, list);
        }
        list.push(watcher);
        return watcher.start();
    };

    fs.unwatchFile = function unwatchFile(file, listener) {
        const path = toPath(file);
        const list = fileWatchers.get(path);
        if (!list) return;
        if (typeof listener === "function") {
            const remaining = [];
            for (const watcher of list) {
                watcher.removeListener("change", listener);
                if (watcher.listenerCount("change") === 0) {
                    watcher.stop();
                } else {
                    remaining.push(watcher);
                }
            }
            if (remaining.length === 0) fileWatchers.delete(path);
            else fileWatchers.set(path, remaining);
            return;
        }
        for (const watcher of list) watcher.stop();
        fileWatchers.delete(path);
    };

    // -----------------------------------------------------------------------
    // Utf8Stream
    // -----------------------------------------------------------------------

    function utf8CompleteLength(buffer) {
        const length = buffer.length;
        if (length === 0) return 0;
        let start = length - 1;
        let continuation = 0;
        while (start >= 0 && (buffer[start] & 0xc0) === 0x80 && continuation < 3) {
            start -= 1;
            continuation += 1;
        }
        if (start < 0) return length;
        const lead = buffer[start];
        let needed = 0;
        if (lead >= 0xf0) needed = 4;
        else if (lead >= 0xe0) needed = 3;
        else if (lead >= 0xc0) needed = 2;
        else return length;
        return length - start >= needed ? length : start;
    }

    const Utf8StreamEvents = getBuiltin("node:events");

    class Utf8Stream extends Utf8StreamEvents {
        constructor(options) {
            super();
            options = options && typeof options === "object" ? options : {};
            const fdOption = options.fd;
            this.file = options.file !== undefined
                ? toPath(options.file)
                : typeof fdOption === "string" ? toPath(fdOption) : null;
            this.fd = typeof fdOption === "number" ? fdOption : -1;
            this.mode = options.mode === undefined ? 0o666 : Number(options.mode);
            this.minLength = options.minLength === undefined ? 0 : Number(options.minLength);
            this.maxLength = options.maxLength === undefined ? 0 : Number(options.maxLength);
            this.writing = false;
            this.sync = Boolean(options.sync);
            this.fsync = Boolean(options.fsync);
            this.append = options.append !== false;
            this.periodicFlush = options.periodicFlush === undefined ? 0 : Number(options.periodicFlush);
            this.contentMode = options.contentMode === undefined ? 0o666 : Number(options.contentMode);
            this.mkdir = Boolean(options.mkdir);
            this._pending = BufferCtor.alloc(0);
            this._queue = [];
            this._closed = false;
            this._ownFd = this.fd < 0;
            this._timer = null;
            if (this._ownFd && this.file === null) {
                throw new TypeError('The "fd" argument must be one of type number or string');
            }
            if (this._ownFd && this.file !== null) {
                this._open();
            }
            if (this.periodicFlush > 0) {
                this._timer = setInterval(() => this.flushSync(), this.periodicFlush);
                if (typeof this._timer.unref === "function") this._timer.unref();
            }
        }

        _open() {
            if (this.mkdir) {
                fs.mkdirSync(dirnameOf(this.file), { recursive: true });
            }
            this.fd = fs.openSync(this.file, this.append ? "a" : "w", this.mode);
        }

        _writeBytesSync(bytes) {
            if (this.fd === 1) {
                process.stdout.write(BufferCtor.from(bytes));
                return;
            }
            if (this.fd === 2) {
                process.stderr.write(BufferCtor.from(bytes));
                return;
            }
            if (this.fd < 0) return;
            let written = 0;
            while (written < bytes.length) {
                written += fs.writeSync(
                    this.fd,
                    bytes,
                    written,
                    bytes.length - written,
                    null,
                );
            }
        }

        _flushPendingSync() {
            if (this._pending.length > 0) {
                this._writeBytesSync(this._pending);
                this._pending = BufferCtor.alloc(0);
            }
            if (this.fsync && this.fd > 2) fs.fsyncSync(this.fd);
        }

        _flushPendingAsync(callback) {
            try {
                this._flushPendingSync();
                callback();
            } catch (error) {
                callback(error);
            }
        }

        write(data) {
            if (this._closed) throw new Error("Utf8Stream is closed");
            const bytes = typeof data === "string"
                ? codec.encodeString(data, "utf8")
                : codec.bytesFrom(data);
            const combined = BufferCtor.concat([this._pending, BufferCtor.from(bytes)]);
            const completeLength = utf8CompleteLength(combined);
            this._pending = BufferCtor.from(combined.subarray(completeLength));
            const complete = combined.subarray(0, completeLength);
            if (this.maxLength > 0 && complete.length >= this.maxLength) {
                this._pending = BufferCtor.alloc(0);
                this._writeChunk(combined);
            } else if (complete.length > 0) {
                this._writeChunk(complete);
            }
            if (this._pending.length >= this.minLength && this.minLength > 0) {
                this.flush();
            }
            return true;
        }

        _writeChunk(bytes) {
            this.writing = true;
            try {
                this._writeBytesSync(bytes);
                if (this.fsync && this.fd > 2) fs.fsyncSync(this.fd);
            } finally {
                this.writing = false;
            }
        }

        flushSync() {
            this._flushPendingSync();
        }

        flush() {
            const self = this;
            return new Promise((resolve, reject) => {
                self._flushPendingAsync((error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }

        reopen() {
            if (!this._ownFd || this.file === null) return;
            if (this.fd >= 0) {
                try { fs.closeSync(this.fd); } catch (_) {}
            }
            this._open();
        }

        reopenSync() {
            this.reopen();
        }

        end() {
            if (this._closed) return;
            this._closed = true;
            if (this._timer !== null) clearInterval(this._timer);
            const finish = () => {
                if (this._ownFd && this.fd >= 0) {
                    try { fs.closeSync(this.fd); } catch (_) {}
                    this.fd = -1;
                }
                this.emit("finish");
                this.emit("close");
            };
            this._flushPendingAsync((error) => {
                if (error) this.emit("error", error);
                finish();
            });
        }

        destroy() {
            if (this._timer !== null) clearInterval(this._timer);
            this._closed = true;
            if (this._ownFd && this.fd >= 0) {
                try { fs.closeSync(this.fd); } catch (_) {}
                this.fd = -1;
            }
        }
    }

    fs.Utf8Stream = Utf8Stream;

    // -----------------------------------------------------------------------
    // Promise extension
    // -----------------------------------------------------------------------

    function nativePromise(name, ...args) {
        return new Promise((resolve, reject) => {
            nfs[name](...args, resolve, reject);
        });
    }

    function callbackResult(callback, error, ...values) {
        if (error) {
            process.nextTick(() => callback(error));
        } else if (values.length === 0) {
            process.nextTick(() => callback(null));
        } else if (values.length === 1) {
            process.nextTick(() => callback(null, values[0]));
        } else {
            process.nextTick(() => callback(null, ...values));
        }
    }

    function callbackify(promiseFactory) {
        return function callbackWrapper(...args) {
            const callback = typeof args[args.length - 1] === "function"
                ? args.pop()
                : null;
            if (callback === null) {
                throw new TypeError("The callback argument must be a function");
            }
            promiseFactory.apply(this, args).then(
                (value) => callbackResult(callback, null, value),
                (error) => callbackResult(callback, error),
            );
        };
    }

    if (hasAsync && promises) {
        promises.constants = constants;

        async function openPromise(file, flags = "r", mode = 0o666) {
            const fd = await openFd(file, flags, mode);
            return new FileHandle(fd, toPath(file));
        }

        promises.open = openPromise;

        promises.chmod = (file, mode) => nativePromise("_chmod", toPath(file), Number(mode) || 0);
        promises.chown = (file, uid, gid) =>
            nativePromise("_chown", toPath(file), Number(uid) || 0, Number(gid) || 0);
        promises.lchown = (file, uid, gid) =>
            nativePromise("_lchown", toPath(file), Number(uid) || 0, Number(gid) || 0);
        promises.truncate = (file, length = 0) =>
            nativePromise("_truncate", toPath(file), Number(length) || 0);
        promises.symlink = (target, path, type) => {
            if (type !== undefined && type !== null && type !== "file" && type !== "dir" && type !== "junction") {
                return Promise.reject(new TypeError("unsupported symlink type: " + type));
            }
            return nativePromise("_symlink", String(target), toPath(path));
        };
        promises.readlink = (file) => nativePromise("_readlink", toPath(file));
        promises.link = (existing, path) =>
            nativePromise("_link", toPath(existing), toPath(path));
        promises.mkdtemp = (prefix) => nativePromise("_mkdtemp", toPath(prefix));
        promises.access = (file, mode = 0) =>
            nativePromise("_accessMode", toPath(file), Number(mode) || 0);
        promises.stat = async (file) => {
            const data = await nfs.stat(toPath(file), true);
            return new PlatformStats(data);
        };
        promises.lstat = async (file) => {
            const data = await nfs.stat(toPath(file), false);
            return new PlatformStats(data);
        };
        promises.utimes = (file, atime, mtime) =>
            nativePromise("_utimes", toPath(file), toUnixTimestamp(toDate(atime)),
                toUnixTimestamp(toDate(mtime)));
        promises.lutimes = (file, atime, mtime) =>
            nativePromise("_lutimes", toPath(file), toUnixTimestamp(toDate(atime)),
                toUnixTimestamp(toDate(mtime)));
        promises.lchmod = (file, mode) =>
            nativePromise("_lchmod", toPath(file), Number(mode) || 0);
        promises.statfs = async (file, options) =>
            new StatFs(await nativePromise("_statfs", toPath(file)), options);
        promises.cp = async (src, dest, options) => {
            fs.cpSync(src, dest, options);
        };
        promises.glob = async function* glob(pattern, options) {
            if (typeof pattern !== "string") {
                throw new TypeError("The pattern argument must be a string");
            }
            for (const value of globCollect(pattern, options)) {
                yield value;
            }
        };
        promises.mkdtempDisposable = async (prefix) => {
            const path = await nativePromise("_mkdtemp", toPath(prefix));
            return disposableDirectory(path, async function remove() {
                await promises.rm(path, { recursive: true, force: true });
            });
        };
        promises.opendir = async (file, options) => {
            const path = toPath(file);
            const entries = await promises.readdir(path, { withFileTypes: true });
            return new Dir(path, entries);
        };
        promises.FileHandle = FileHandle;

        const originalReadFile = promises.readFile;
        const originalWriteFile = promises.writeFile;
        const originalAppendFile = promises.appendFile;

        promises.readFile = function readFile(file, options) {
            if (file instanceof FileHandle) return file.readFile(options);
            return originalReadFile.call(this, file, options);
        };
        promises.writeFile = function writeFile(file, data, options) {
            if (file instanceof FileHandle) return file.writeFile(data, options);
            return originalWriteFile.call(this, file, data, options);
        };
        promises.appendFile = function appendFile(file, data, options) {
            if (file instanceof FileHandle) return file.appendFile(data, options);
            return originalAppendFile.call(this, file, data, options);
        };

        fs.promises = promises;

        // Callback APIs mirror the promise surface.
        fs.readFile = callbackify(promises.readFile);
        fs.writeFile = callbackify(promises.writeFile);
        fs.appendFile = callbackify(promises.appendFile);
        fs.mkdir = callbackify(promises.mkdir);
        fs.rm = callbackify(promises.rm);
        fs.rmdir = callbackify(promises.rmdir);
        fs.unlink = callbackify(promises.unlink);
        fs.rename = callbackify(promises.rename);
        fs.copyFile = callbackify(promises.copyFile);
        fs.readdir = callbackify(promises.readdir);
        fs.stat = callbackify(promises.stat);
        fs.lstat = callbackify(promises.lstat);
        fs.realpath = callbackify(promises.realpath);
        fs.access = callbackify(promises.access);
        fs.chmod = callbackify(promises.chmod);
        fs.chown = callbackify(promises.chown);
        fs.lchown = callbackify(promises.lchown);
        fs.truncate = callbackify(promises.truncate);
        fs.symlink = callbackify(promises.symlink);
        fs.readlink = callbackify(promises.readlink);
        fs.link = callbackify(promises.link);
        fs.mkdtemp = callbackify(promises.mkdtemp);
        if (typeof fs.realpath === "function") {
            fs.realpath.native = fs.realpath;
        }
        if (typeof promises.realpath === "function") {
            promises.realpath.native = promises.realpath;
        }
        fs.utimes = callbackify(promises.utimes);
        fs.lutimes = callbackify(promises.lutimes);
        fs.lchmod = callbackify(promises.lchmod);
        fs.statfs = callbackify(promises.statfs);
        fs.cp = callbackify((src, dest, options) =>
            Promise.resolve().then(() => fs.cpSync(src, dest, options)));
        fs.futimes = function futimes(fd, atime, mtime, callback) {
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            nativePromise("_futimes", Number(fd), toUnixTimestamp(toDate(atime)),
                toUnixTimestamp(toDate(mtime))).then(
                    () => callbackResult(callback, null),
                    (error) => callbackResult(callback, error),
                );
        };
        fs.readv = function readv(fd, buffers, position, callback) {
            if (typeof position === "function") {
                callback = position;
                position = null;
            }
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            const views = asBufferList(buffers, "buffers");
            let offset = normalizeVectoredPosition(position);
            let index = 0;
            let total = 0;
            const finish = (error) => {
                if (error) callbackResult(callback, error);
                else callbackResult(callback, null, total, buffers);
            };
            const next = () => {
                while (index < views.length) {
                    const view = views[index];
                    if (view.length === 0) {
                        index += 1;
                        continue;
                    }
                    nativePromise("_read", Number(fd), view.length, offset === null ? -1 : offset).then(
                        (bytes) => {
                            if (bytes.length > 0) view.set(bytes, 0);
                            total += bytes.length;
                            index += 1;
                            if (offset !== null) offset += bytes.length;
                            if (bytes.length < view.length) finish();
                            else next();
                        },
                        (error) => finish(error),
                    );
                    return;
                }
                finish();
            };
            next();
        };
        fs.writev = function writev(fd, buffers, position, callback) {
            if (typeof position === "function") {
                callback = position;
                position = null;
            }
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            const views = asBufferList(buffers, "buffers");
            let offset = normalizeVectoredPosition(position);
            let index = 0;
            let total = 0;
            const finish = (error) => {
                if (error) callbackResult(callback, error);
                else callbackResult(callback, null, total, buffers);
            };
            const next = () => {
                while (index < views.length) {
                    const view = views[index];
                    if (view.length === 0) {
                        index += 1;
                        continue;
                    }
                    nativePromise("_write", Number(fd), view, offset === null ? -1 : offset).then(
                        (count) => {
                            total += count;
                            index += 1;
                            if (offset !== null) offset += count;
                            if (count < view.length) finish();
                            else next();
                        },
                        (error) => finish(error),
                    );
                    return;
                }
                finish();
            };
            next();
        };

        fs.open = function open(file, flags, mode, callback) {
            if (typeof flags === "function") {
                callback = flags;
                flags = "r";
                mode = 0o666;
            } else if (typeof mode === "function") {
                callback = mode;
                mode = 0o666;
            }
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            openPromise(file, flags, mode).then(
                (handle) => callbackResult(callback, null, handle.fd),
                (error) => callbackResult(callback, error),
            );
        };

        fs.close = function close(fd, callback) {
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            nativePromise("_close", Number(fd)).then(
                () => callbackResult(callback, null),
                (error) => callbackResult(callback, error),
            );
        };

        fs.read = function read(fd, buffer, offset, length, position, callback) {
            if (typeof offset === "function") {
                callback = offset;
                offset = 0;
                length = buffer.length;
                position = null;
            } else if (typeof length === "function") {
                callback = length;
                length = buffer.length - offset;
                position = null;
            } else if (typeof position === "function") {
                callback = position;
                position = null;
            }
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            const view = asView(buffer, "buffer");
            const bounds = normalizeOffset(offset, length, view.length);
            nativePromise("_read", Number(fd), bounds.length, normalizePosition(position)).then(
                (bytes) => {
                    if (bytes.length > 0) view.set(bytes, bounds.offset);
                    callbackResult(callback, null, bytes.length, buffer);
                },
                (error) => callbackResult(callback, error),
            );
        };

        fs.write = function write(fd, data, offset, length, position, callback) {
            if (typeof data === "string") {
                if (typeof offset === "string") {
                    callback = length;
                    length = offset;
                    offset = undefined;
                } else if (typeof offset === "function") {
                    callback = offset;
                    offset = undefined;
                    length = undefined;
                } else if (typeof length === "function") {
                    callback = length;
                    length = undefined;
                } else if (typeof position === "function") {
                    callback = position;
                    position = undefined;
                }
                if (typeof callback !== "function") {
                    throw new TypeError("The callback argument must be a function");
                }
                const bytes = codec.encodeString(data, length || "utf8");
                nativePromise("_write", Number(fd), bytes, normalizePosition(offset)).then(
                    (count) => callbackResult(callback, null, count, data),
                    (error) => callbackResult(callback, error),
                );
                return;
            }
            if (typeof offset === "function") {
                callback = offset;
                offset = 0;
                length = data.length;
                position = null;
            } else if (typeof length === "function") {
                callback = length;
                length = data.length - offset;
                position = null;
            } else if (typeof position === "function") {
                callback = position;
                position = null;
            }
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            const view = asView(data, "buffer");
            const bounds = normalizeOffset(offset, length, view.length);
            const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
            nativePromise("_write", Number(fd), slice, normalizePosition(position)).then(
                (count) => callbackResult(callback, null, count, data),
                (error) => callbackResult(callback, error),
            );
        };

        fs.fstat = function fstat(fd, options, callback) {
            if (typeof options === "function") callback = options;
            if (typeof callback !== "function") {
                throw new TypeError("The callback argument must be a function");
            }
            nativePromise("_fstat", Number(fd)).then(
                (data) => callbackResult(callback, null, new PlatformStats(data)),
                (error) => callbackResult(callback, error),
            );
        };

        fs.fsync = callbackify((fd) => nativePromise("_fsync", Number(fd)));
        fs.fdatasync = callbackify((fd) => nativePromise("_fdatasync", Number(fd)));
        fs.ftruncate = callbackify((fd, length) =>
            nativePromise("_ftruncate", Number(fd), Number(length) || 0));
        fs.fchmod = callbackify((fd, mode) =>
            nativePromise("_fchmod", Number(fd), Number(mode) || 0));
        fs.fchown = callbackify((fd, uid, gid) =>
            nativePromise("_fchown", Number(fd), Number(uid) || 0, Number(gid) || 0));

        // -------------------------------------------------------------------
        // File streams
        // -------------------------------------------------------------------

        let StreamModule = null;
        try {
            StreamModule = getBuiltin("node:stream");
        } catch (_) {
            StreamModule = null;
        }

        if (StreamModule && typeof StreamModule.Readable === "function" &&
            typeof StreamModule.Writable === "function") {
            const Readable = StreamModule.Readable;
            const Writable = StreamModule.Writable;

            class ReadStream extends Readable {
                constructor(options) {
                    super(options || {});
                    this.pending = true;
                }
            }

            class WriteStream extends Writable {
                constructor(options) {
                    super(options || {});
                    this.pending = true;
                }
            }

            fs.ReadStream = ReadStream;
            fs.WriteStream = WriteStream;
            fs.FileReadStream = ReadStream;
            fs.FileWriteStream = WriteStream;

            fs.createReadStream = function createReadStream(file, options = {}) {
                options = options || {};
                const path = toPath(file);
                const highWaterMark = Number(options.highWaterMark) > 0
                    ? Number(options.highWaterMark)
                    : 64 * 1024;
                const autoClose = options.autoClose !== false;
                const start = options.start === undefined ? null : Number(options.start);
                const end = options.end === undefined ? null : Number(options.end);
                let offset = start === null ? null : start;
                let pumping = false;
                let ended = false;
                let handle = null;
                let destroyed = false;

                const stream = new ReadStream({
                    highWaterMark,
                    read() {
                        pump();
                    },
                });
                stream.path = path;
                stream.fd = null;
                stream.pending = true;
                stream.bytesRead = 0;
                if (options.encoding) stream.setEncoding(options.encoding);

                const openPromise = promises.open(path, options.flags || "r", options.mode);
                openPromise.then(
                    (opened) => {
                        handle = opened;
                        stream.fd = opened.fd;
                        stream.pending = false;
                        if (destroyed) {
                            if (autoClose) opened.close().catch(() => {});
                            return;
                        }
                        stream.emit("open", opened.fd);
                        stream.emit("ready");
                        pump();
                    },
                    (error) => {
                        stream.pending = false;
                        stream.destroy(error);
                    },
                );

                async function pump() {
                    if (pumping || ended || destroyed || !handle) return;
                    pumping = true;
                    try {
                        for (;;) {
                            if (ended || destroyed) break;
                            let size = highWaterMark;
                            let position = null;
                            if (offset !== null) {
                                if (end !== null && offset > end) {
                                    ended = true;
                                    stream.push(null);
                                    break;
                                }
                                position = offset;
                                if (end !== null) size = Math.min(size, end - offset + 1);
                            }
                            const buffer = BufferCtor.allocUnsafe(size);
                            const result = await handle.read(buffer, 0, size, position);
                            if (result.bytesRead === 0) {
                                ended = true;
                                stream.push(null);
                                break;
                            }
                            if (offset !== null) offset += result.bytesRead;
                            stream.bytesRead += result.bytesRead;
                            const chunk = buffer.subarray(0, result.bytesRead);
                            if (!stream.push(chunk)) break;
                        }
                    } catch (error) {
                        stream.destroy(error);
                    } finally {
                        pumping = false;
                    }
                }

                stream._destroy = function destroy(error, callback) {
                    destroyed = true;
                    const finish = () => callback(error);
                    if (handle && autoClose) {
                        handle.close().then(finish, finish);
                    } else {
                        finish();
                    }
                };

                stream.on("close", () => {
                    destroyed = true;
                });

                return stream;
            };

            fs.createWriteStream = function createWriteStream(file, options = {}) {
                options = options || {};
                const path = toPath(file);
                const autoClose = options.autoClose !== false;
                let handle = null;
                let destroyed = false;

                const stream = new WriteStream({
                    decodeStrings: options.decodeStrings !== false,
                    write(chunk, encoding, callback) {
                        const writePromise = handle === null
                            ? openPromise.then((opened) => {
                                handle = opened;
                                return handle.write(chunk);
                            })
                            : handle.write(chunk);
                        writePromise.then(
                            (result) => {
                                stream.bytesWritten += result.bytesWritten;
                                callback();
                            },
                            (error) => callback(error),
                        );
                    },
                    final(callback) {
                        if (handle && autoClose) {
                            handle.close().then(() => callback(), callback);
                        } else {
                            callback();
                        }
                    },
                    destroy(error, callback) {
                        destroyed = true;
                        if (handle && autoClose) {
                            handle.close().then(() => callback(error), () => callback(error));
                        } else {
                            callback(error);
                        }
                    },
                });
                stream.path = path;
                stream.fd = null;
                stream.pending = true;
                stream.bytesWritten = 0;

                const openPromise = promises.open(path, options.flags || "w", options.mode);
                openPromise.then(
                    (opened) => {
                        handle = opened;
                        stream.fd = opened.fd;
                        stream.pending = false;
                        if (destroyed) {
                            if (autoClose) opened.close().catch(() => {});
                            return;
                        }
                        stream.emit("open", opened.fd);
                        stream.emit("ready");
                    },
                    (error) => {
                        stream.pending = false;
                        stream.destroy(error);
                    },
                );

                return stream;
            };
        }
    } else {
        fs.promises = undefined;
        delete fs.promises;
    }

    // -----------------------------------------------------------------------
    // process
    // -----------------------------------------------------------------------

    function installProcessExtensions() {
        if (process.__njs_platform_extended) return;
        process.__njs_platform_extended = true;

        const events = new Map();
        let maxListeners;

        function listenersFor(event) {
            let list = events.get(event);
            if (!list) {
                list = [];
                events.set(event, list);
            }
            return list;
        }

        const watchedSignals = new Set();

        function isSignalEvent(event) {
            return typeof event === "string" && /^SIG[A-Z0-9]+$/.test(event);
        }

        function watchSignal(event, refed) {
            if (
                !isSignalEvent(event) ||
                watchedSignals.has(event) ||
                typeof globalThis.__njs_signal_watch !== "function"
            ) {
                return;
            }
            try {
                globalThis.__njs_signal_watch(event, refed !== false);
                watchedSignals.add(event);
            } catch (_) {
                // Unsupported or platform-specific signal names are ignored
                // here; `process.kill` still reports the real error.
            }
        }

        function unwatchSignal(event) {
            if (!watchedSignals.has(event)) return;
            watchedSignals.delete(event);
            if (typeof globalThis.__njs_signal_unwatch === "function") {
                try {
                    globalThis.__njs_signal_unwatch(event);
                } catch (_) {
                    // The engine may already be shutting down.
                }
            }
        }

        function add(event, listener, once, prepend) {
            if (typeof listener !== "function") {
                throw new TypeError("The listener argument must be a function");
            }
            const record = { listener, once };
            const list = listenersFor(event);
            if (prepend) list.unshift(record);
            else list.push(record);
            if (isSignalEvent(event)) watchSignal(event, true);
            return process;
        }

        function remove(event, listener) {
            const list = events.get(event);
            if (!list) return process;
            for (let index = list.length - 1; index >= 0; index -= 1) {
                if (list[index].listener === listener) {
                    list.splice(index, 1);
                    break;
                }
            }
            if (list.length === 0) {
                events.delete(event);
                unwatchSignal(event);
            }
            return process;
        }

        function emit(event, ...args) {
            const list = events.get(event);
            if ((!list || list.length === 0) && event === "error") {
                const error = args[0] instanceof Error
                    ? args[0]
                    : new Error("Unhandled error. (" + String(args[0]) + ")");
                throw error;
            }
            if (!list || list.length === 0) return false;
            for (const record of list.slice()) {
                if (record.once) remove(event, record.listener);
                record.listener.apply(process, args);
            }
            return true;
        }

        process.on = process.addListener = (event, listener) =>
            add(event, listener, false, false);
        process.prependListener = (event, listener) =>
            add(event, listener, false, true);
        process.once = (event, listener) => add(event, listener, true, false);
        process.prependOnceListener = (event, listener) =>
            add(event, listener, true, true);
        process.off = process.removeListener = remove;
        process.removeAllListeners = (event) => {
            if (event === undefined) {
                events.clear();
                for (const name of Array.from(watchedSignals)) unwatchSignal(name);
            } else {
                events.delete(event);
                unwatchSignal(event);
            }
            return process;
        };
        process.emit = emit;
        process.listeners = (event) => {
            const list = events.get(event) || [];
            return list.map((record) => record.listener);
        };
        process.rawListeners = process.listeners;
        process.listenerCount = (event) => (events.get(event) || []).length;
        process.eventNames = () => Array.from(events.keys());
        process.setMaxListeners = (value) => {
            maxListeners = Number(value);
            process._maxListeners = maxListeners;
            return process;
        };
        process.getMaxListeners = () => (maxListeners === undefined ? 10 : maxListeners);
        process._maxListeners = undefined;
        Object.defineProperty(process, "_events", {
            configurable: true,
            enumerable: true,
            get() {
                const output = Object.create(null);
                for (const [event, list] of events) {
                    output[event] = list.map((record) => record.listener);
                }
                return output;
            },
        });
        Object.defineProperty(process, "_eventsCount", {
            configurable: true,
            enumerable: true,
            get() {
                return events.size;
            },
        });

        const nativeHrtime = process._hrtime;
        process.hrtime = function hrtime(previous) {
            const now = nativeHrtime();
            if (!previous) return now;
            let seconds = now[0] - previous[0];
            let nanoseconds = now[1] - previous[1];
            if (nanoseconds < 0) {
                nanoseconds += 1e9;
                seconds -= 1;
            }
            return [seconds, nanoseconds];
        };
        process.hrtime.bigint = function hrtimeBigInt() {
            const now = nativeHrtime();
            return BigInt(now[0]) * 1000000000n + BigInt(now[1]);
        };

        process.uptime = () => process._uptime();
        process.memoryUsage = () => process._memoryUsage();
        process.memoryUsage.rss = () => process._memoryUsage().rss;
        process.cpuUsage = function cpuUsage(previous) {
            const current = process._cpuUsage();
            if (!previous) return current;
            return {
                user: Math.max(0, current.user - (previous.user || 0)),
                system: Math.max(0, current.system - (previous.system || 0)),
            };
        };
        process.kill = (pid, signal = "SIGTERM") => process._kill(pid, signal);

        // -------------------------------------------------------------------
        // Process configuration, diagnostics, and identity.
        // -------------------------------------------------------------------

        process.argv0 = Array.isArray(process.argv) && process.argv.length > 0
            ? String(process.argv[0])
            : "";
        if (typeof process.execPath !== "string" || process.execPath.length === 0) {
            process.execPath = typeof process._execPath === "function"
                ? process._execPath()
                : process.argv0;
        }
        process.debugPort = 9229;
        process.domain = null;
        process.noProcessWarnings = false;
        process._exiting = false;
        process._preload_modules = [];
        process.moduleLoadList = [];

        process.availableMemory = () => process._availableMemory();
        process.constrainedMemory = () => {
            const bytes = process._constrainedMemory();
            return bytes > 0 ? bytes : undefined;
        };
        process.resourceUsage = () => process._resourceUsage();
        process.threadCpuUsage = () => process._threadCpuUsage();
        process.getgroups = () => {
            const groups = typeof process._getgroups === "function" ? process._getgroups() : [];
            return Array.from(groups, (group) => Number(group));
        };
        process.setgroups = (groups) => {
            if (!Array.isArray(groups)) {
                throw new TypeError("The 'groups' argument must be an array");
            }
            return process._setgroups(groups);
        };
        process.setuid = (uid) => process._setuid(uid);
        process.seteuid = (euid) => process._seteuid(euid);
        process.setgid = (gid) => process._setgid(gid);
        process.setegid = (egid) => process._setegid(egid);
        process.initgroups = (user, extraGroup) => process._initgroups(String(user), extraGroup);
        process.umask = (mask) => {
            if (mask === undefined) return process._umask();
            const value = typeof mask === "string" ? parseInt(mask, 8) : Number(mask);
            if (!Number.isFinite(value) || value < 0 || value > 0o777) {
                const error = new RangeError(
                    "The argument 'mask' must be an integer between 0 and 0o777",
                );
                error.code = "ERR_OUT_OF_RANGE";
                throw error;
            }
            return process._setUmask(Math.trunc(value));
        };
        process.execve = (file, args, env) => {
            if (typeof file !== "string" || file.length === 0) {
                const error = new TypeError("The 'file' argument must be a non-empty string");
                error.code = "ERR_INVALID_ARG_TYPE";
                throw error;
            }
            if (!Array.isArray(args)) {
                const error = new TypeError("The 'args' argument must be an array");
                error.code = "ERR_INVALID_ARG_TYPE";
                throw error;
            }
            let entries;
            if (env === undefined || env === null) {
                entries = Object.keys(process.env).map((key) => key + "=" + process.env[key]);
            } else if (typeof env === "object") {
                entries = Object.keys(env).map((key) => key + "=" + env[key]);
            } else {
                const error = new TypeError("The 'env' argument must be an object");
                error.code = "ERR_INVALID_ARG_TYPE";
                throw error;
            }
            return process._execve(file, args.map(String), entries);
        };
        process.abort = () => {
            process._exiting = true;
            return process._abort();
        };

        process._debugEnd = function _debugEnd() {};
        process._debugProcess = function _debugProcess() {};
        process._startProfilerIdleNotifier = function _startProfilerIdleNotifier() {};
        process._stopProfilerIdleNotifier = function _stopProfilerIdleNotifier() {};
        process._tickCallback = function _tickCallback() {};
        process._rawDebug = function _rawDebug(...args) {
            process.stderr.write(args.map(String).join(" ") + "\n");
        };
        process._getActiveHandles = function _getActiveHandles() {
            return [process.stdin, process.stdout, process.stderr].filter(
                (stream) => stream !== undefined && stream !== null && !stream.destroyed,
            );
        };
        process._getActiveRequests = function _getActiveRequests() {
            return [];
        };
        process.getActiveResourcesInfo = function getActiveResourcesInfo() {
            return [];
        };
        process._linkedBinding = function _linkedBinding(name) {
            const error = new Error("No such binding was linked: " + String(name));
            error.code = "ERR_INVALID_MODULE";
            throw error;
        };
        process.binding = function binding(name) {
            throw new Error("No such module: " + String(name));
        };
        process.dlopen = function dlopen() {
            throw new Error("process.dlopen() is not supported by nanojs");
        };

        let sourceMapsEnabled = false;
        Object.defineProperty(process, "sourceMapsEnabled", {
            configurable: true,
            enumerable: true,
            get() {
                return sourceMapsEnabled;
            },
        });
        process.setSourceMapsEnabled = function setSourceMapsEnabled(value) {
            sourceMapsEnabled = Boolean(value);
        };

        let uncaughtCapture = null;
        process.hasUncaughtExceptionCaptureCallback = function hasUncaughtExceptionCaptureCallback() {
            return uncaughtCapture !== null;
        };
        process.setUncaughtExceptionCaptureCallback = function setUncaughtExceptionCaptureCallback(
            callback,
        ) {
            if (callback !== null && typeof callback !== "function") {
                const error = new TypeError("The 'fn' argument must be a function or null");
                error.code = "ERR_INVALID_ARG_TYPE";
                throw error;
            }
            if (callback !== null && uncaughtCapture !== null) {
                const error = new Error(
                    "`setUncaughtExceptionCaptureCallback()` called more than once",
                );
                error.code = "ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET";
                throw error;
            }
            uncaughtCapture = callback;
        };
        process._fatalException = function _fatalException(error) {
            if (uncaughtCapture !== null) {
                uncaughtCapture(error);
                return true;
            }
            return process.emit("uncaughtException", error);
        };

        process.openStdin = function openStdin() {
            if (!process.stdin) {
                const error = new Error("process.stdin is not available in this build");
                error.code = "ERR_NANOJS_UNAVAILABLE";
                throw error;
            }
            return process.stdin;
        };
        process.ref = function ref() {
            return process;
        };
        process.unref = function unref() {
            return process;
        };

        process.features = {
            inspector: false,
            debug: false,
            uv: false,
            ipv6: true,
            tls_alpn: true,
            tls_sni: true,
            tls_ocsp: true,
            tls: true,
            openssl_is_boringssl: false,
            cached_builtins: false,
            require_module: true,
            quic: false,
            typescript: false,
        };

        process.config = {
            variables: {
                host_arch: process.arch,
                target_arch: process.arch,
                node_byteorder: njs.os.endianness() === "LE" ? "little" : "big",
                node_install_npm: false,
                node_install_corepack: false,
                node_shared: false,
                node_use_node_snapshot: false,
                node_use_node_code_cache: false,
                node_use_openssl: true,
                openssl_is_boringssl: false,
                node_use_sqlite: true,
                v8_enable_i18n_support: 0,
                napi_build_version: "0",
            },
            target_defaults: {
                include_dirs: [],
                libraries: [],
                defines: [],
                cflags: [],
                default_configuration: "Release",
                configurations: { Release: {}, Debug: {} },
            },
        };

        // Node exposes the flags accepted through NODE_OPTIONS. nanojs does not
        // consume them, but exposing the set keeps feature detection working.
        process.allowedNodeEnvironmentFlags = new Set([
            "--abort-on-uncaught-exception",
            "--allow-addons",
            "--allow-fs-read",
            "--allow-fs-write",
            "--enable-source-maps",
            "--experimental-json-modules",
            "--experimental-loader",
            "--experimental-specifier-resolution",
            "--experimental-vm-modules",
            "--experimental-wasm-modules",
            "--force-context-aware",
            "--inspect",
            "--inspect-brk",
            "--inspect-port",
            "--max-old-space-size",
            "--no-addons",
            "--no-deprecation",
            "--no-experimental-fetch",
            "--no-experimental-require-module",
            "--no-experimental-strip-types",
            "--no-force-async-hooks-checks",
            "--no-warnings",
            "--openssl-config",
            "--pending-deprecation",
            "--preserve-symlinks",
            "--preserve-symlinks-main",
            "--prof-process",
            "--redirect-warnings",
            "--report-compact",
            "--report-directory",
            "--report-filename",
            "--report-on-fatalerror",
            "--report-on-signal",
            "--report-signal",
            "--report-uncaught-exception",
            "--require",
            "--secure-heap",
            "--secure-heap-min",
            "--throw-deprecation",
            "--title",
            "--tls-cipher-list",
            "--trace-atomics-wait",
            "--trace-deprecation",
            "--trace-event-categories",
            "--trace-event-file-pattern",
            "--trace-events-enabled",
            "--trace-exit",
            "--trace-sigint",
            "--trace-sync-io",
            "--trace-tls",
            "--trace-uncaught",
            "--trace-warnings",
            "--track-heap-objects",
            "--unhandled-rejections",
            "--use-bundled-ca",
            "--use-largepages",
            "--use-openssl-ca",
            "--v8-pool-size",
            "--zero-fill-buffers",
        ]);

        const finalizationRegistry = typeof FinalizationRegistry === "function"
            ? new FinalizationRegistry(({ ref, callback }) => {
                try {
                    callback(ref);
                } catch (error) {
                    process.nextTick(() => {
                        throw error;
                    });
                }
            })
            : null;
        const finalizationTargets = new WeakMap();
        const beforeExitFinalizers = new Set();
        process.finalization = {
            register(target, ref, callback) {
                if ((typeof target !== "object" && typeof target !== "function") || target === null) {
                    throw new TypeError("The 'target' argument must be an object");
                }
                if (typeof callback !== "function") {
                    throw new TypeError("The 'callback' argument must be a function");
                }
                if (finalizationRegistry === null) return;
                finalizationTargets.set(target, true);
                finalizationRegistry.register(target, { ref, callback }, target);
            },
            registerBeforeExit(target, ref, callback) {
                if ((typeof target !== "object" && typeof target !== "function") || target === null) {
                    throw new TypeError("The 'target' argument must be an object");
                }
                if (typeof callback !== "function") {
                    throw new TypeError("The 'callback' argument must be a function");
                }
                beforeExitFinalizers.add({ target, ref, callback });
            },
            unregister(target) {
                if ((typeof target !== "object" && typeof target !== "function") || target === null) {
                    throw new TypeError("The 'target' argument must be an object");
                }
                const existed = finalizationTargets.has(target);
                if (existed) finalizationTargets.delete(target);
                if (finalizationRegistry === null) return existed;
                return finalizationRegistry.unregister(target) || existed;
            },
        };

        function emitWarning(warning, type, code, ctor) {
            let detail;
            if (type !== null && typeof type === "object") {
                const options = type;
                type = options.type;
                code = options.code;
                ctor = options.ctor;
                detail = options.detail;
            }
            let error;
            if (warning instanceof Error) {
                error = warning;
            } else {
                error = new Error(String(warning));
                error.name = typeof type === "string" && type.length > 0 ? type : "Warning";
            }
            if (code !== undefined && code !== null) error.code = String(code);
            if (detail !== undefined) error.detail = String(detail);
            if (
                ctor !== undefined &&
                typeof ctor === "function" &&
                !(warning instanceof Error) &&
                Object.getPrototypeOf(error) !== ctor.prototype
            ) {
                Object.setPrototypeOf(error, ctor.prototype);
            }
            if (process.noProcessWarnings || process.env.NODE_NO_WARNINGS === "1") return;
            if (process.listenerCount("warning") > 0) {
                process.emit("warning", error);
                return;
            }
            process.stderr.write(
                "(node:" + process.pid + ") " +
                (error.code ? "[" + error.code + "] " : "") +
                error.name + ": " + error.message + "\n" +
                (error.detail ? error.detail + "\n" : ""),
            );
        }
        process.emitWarning = emitWarning;

        function parseEnvFile(text) {
            const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
            const values = Object.create(null);
            for (let index = 0; index < lines.length; index += 1) {
                let line = lines[index].trim();
                if (line.length === 0 || line.startsWith("#")) continue;
                if (line.startsWith("export ")) line = line.slice(7).trimStart();
                const separator = line.indexOf("=");
                if (separator <= 0) continue;
                const key = line.slice(0, separator).trim();
                if (key.length === 0) continue;
                let value = line.slice(separator + 1).trim();
                const quote = value[0];
                if (quote === "'" || quote === '"' || quote === "`") {
                    value = value.slice(1);
                    let complete = false;
                    while (true) {
                        const end = value.indexOf(quote);
                        if (end !== -1) {
                            value = value.slice(0, end);
                            complete = true;
                            break;
                        }
                        if (index + 1 >= lines.length) break;
                        value += "\n" + lines[++index];
                    }
                    if (!complete) value = value.slice(0, -1);
                    if (quote === '"') {
                        value = value
                            .replace(/\\n/g, "\n")
                            .replace(/\\r/g, "\r")
                            .replace(/\\t/g, "\t")
                            .replace(/\\\\/g, "\\")
                            .replace(/\\"/g, '"');
                    }
                } else {
                    const comment = value.search(/\s#/);
                    if (comment !== -1) value = value.slice(0, comment).trimEnd();
                }
                values[key] = value;
            }
            return values;
        }

        process.loadEnvFile = function loadEnvFile(path) {
            const filename = path === undefined || path === null ? ".env" : String(path);
            let text;
            try {
                text = fs.readFileSync(filename, "utf8");
            } catch (cause) {
                const error = new Error(
                    "Failed to load environment file: " + filename + " (" + cause.message + ")",
                );
                error.code = cause.code || "ENOENT";
                error.path = filename;
                throw error;
            }
            const values = parseEnvFile(text);
            for (const key of Object.keys(values)) process.env[key] = values[key];
        };

        function buildReport(error) {
            const memory = process.memoryUsage();
            const usage = process.resourceUsage();
            const report = {
                header: {
                    reportVersion: 3,
                    event: "JavaScript API",
                    trigger: "GetReport",
                    filename: process.execPath,
                    dumpEventTime: new Date().toISOString(),
                    dumpEventTimeStamp: Date.now(),
                    processId: process.pid,
                    threadId: 0,
                    cwd: process.cwd(),
                    commandLine: process.argv.join(" "),
                    nodejsVersion: process.version,
                    glibcVersionRuntime: "",
                    glibcVersionCompiler: "",
                    wordSize: 64,
                    arch: process.arch,
                    platform: process.platform,
                },
                resourceUsage: usage,
                javascriptHeap: {
                    totalMemory: memory.heapTotal,
                    executableMemory: 0,
                    totalCommittedMemory: memory.heapTotal,
                    availableMemory: process.availableMemory(),
                    totalAvailableMemory: memory.heapTotal,
                    mallocedMemory: memory.external,
                    peakMallocedMemory: memory.external,
                    numberOfNativeContexts: 1,
                    numberOfDetachedContexts: 0,
                },
                javascriptStack: {
                    message: error && error.message ? String(error.message) : "",
                    stack: error && error.stack ? String(error.stack).split("\n") : [],
                },
                nativeStack: [],
                systemInfo: {
                    version: njs.os.release(),
                    machine: njs.os.arch(),
                },
                workers: [],
                sharedObjects: [],
                libuv: [],
                userLimits: {},
            };
            return report;
        }

        process.report = {
            directory: process.cwd(),
            filename: "report." + new Date().toISOString().replace(/[:.]/g, "-") +
                "." + process.pid + ".json",
            compact: false,
            excludeNetwork: false,
            excludeEnv: false,
            signal: "SIGUSR2",
            reportOnFatalError: false,
            reportOnSignal: false,
            reportOnUncaughtException: false,
            getReport(error) {
                return buildReport(error);
            },
            writeReport(filename, error) {
                if (
                    filename !== null &&
                    typeof filename === "object"
                ) {
                    error = filename;
                    filename = undefined;
                }
                let target;
                if (typeof filename === "string") {
                    target = filename;
                } else {
                    const directory = String(process.report.directory || ".");
                    const name = String(process.report.filename || "report.json");
                    const absolute = name.startsWith("/") || /^[A-Za-z]:[\\/]/.test(name);
                    target = absolute
                        ? name
                        : (directory.endsWith("/") ? directory + name : directory + "/" + name);
                }
                const report = buildReport(error);
                if (report.header) report.header.filename = target;
                const text = process.report.compact
                    ? JSON.stringify(report)
                    : JSON.stringify(report, null, 2) + "\n";
                fs.writeFileSync(target, text, "utf8");
                return target;
            },
        };

        if (typeof process._uid === "function") {
            process.getuid = () => process._uid();
            process.geteuid = () => process._euid();
            process.getgid = () => process._gid();
            process.getegid = () => process._egid();
            process.uid = process._uid();
            process.euid = process._euid();
            process.gid = process._gid();
            process.egid = process._egid();
        }

        const nativeExit = process.exit;
        let exiting = false;
        process.exit = function exit(code) {
            if (arguments.length !== 0) {
                process.exitCode = code;
            }
            if (!exiting) {
                exiting = true;
                process._exiting = true;
                try {
                    emit("exit", process.exitCode || 0);
                } catch (error) {
                    try {
                        process.stderr.write(String(error && error.stack || error) + "\n");
                    } catch (_) {
                        // stderr may already be gone; exit still proceeds.
                    }
                }
                for (const { ref, callback } of beforeExitFinalizers) {
                    try {
                        callback(ref);
                    } catch (_) {
                        // Finalizers must not prevent the process from exiting.
                    }
                }
            }
            // Resolve the effective status after listeners and finalizers run,
            // matching Node's reallyExit(process.exitCode || 0) call.
            return nativeExit();
        };
        process.reallyExit = function reallyExit(code) {
            process._exiting = true;
            // Raw native exit: no exit event and no exitCode assignment.
            return nativeExit(code | 0);
        };

    }

    installProcessExtensions();

    // The native event loop asks these hooks to deliver Node's process
    // lifecycle and rejection events on the JS-owning thread.
    globalThis.__njs_process_emit_event = function emitProcessEvent(name, arg) {
        return process.emit(name, arg);
    };
    globalThis.__njs_emit_unhandled_rejection = function emitUnhandledRejection(reason, promise) {
        if (arguments.length === 0) {
            return process.listenerCount("unhandledRejection") > 0;
        }
        return process.emit("unhandledRejection", reason, promise);
    };
    globalThis.__njs_on_signal = function onSignal(name) {
        if (name === "SIGWINCH") {
            for (const stream of [process.stdout, process.stderr]) {
                if (stream && typeof stream._refreshSize === "function") {
                    stream._refreshSize();
                }
            }
        }
        process.emit(name);
    };


    // -----------------------------------------------------------------------
    // os
    // -----------------------------------------------------------------------

    function netmaskPrefix(netmask, family) {
        let count = 0;
        if (family === "IPv6") {
            const parts = String(netmask).split("::");
            const head = parts[0] ? parts[0].split(":") : [];
            const tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
            const groups = head.slice();
            if (parts.length > 1) {
                const missing = Math.max(0, 8 - head.length - tail.length);
                for (let index = 0; index < missing; index += 1) groups.push("0");
            }
            groups.push(...tail);
            for (const group of groups) {
                const value = parseInt(group || "0", 16) || 0;
                for (let bit = 15; bit >= 0; bit -= 1) {
                    if ((value >> bit) & 1) count += 1;
                    else return count;
                }
            }
            return count;
        }
        for (const part of String(netmask).split(".")) {
            const value = Number(part);
            if (!Number.isFinite(value) || value < 0 || value > 255) return 0;
            for (let bit = 7; bit >= 0; bit -= 1) {
                if ((value >> bit) & 1) count += 1;
                else return count;
            }
        }
        return count;
    }

    function installOsExtensions() {
        const nativeOs = njs.os;
        for (const name of [
            "availableParallelism",
            "totalmem",
            "freemem",
            "uptime",
            "loadavg",
            "cpus",
            "userInfo",
            "machine",
            "version",
        ]) {
            if (typeof nativeOs[name] === "function") os[name] = nativeOs[name];
        }
        if (typeof nativeOs.networkInterfaces === "function") {
            os.networkInterfaces = () => {
                const interfaces = {};
                for (const entry of nativeOs.networkInterfaces()) {
                    const list = interfaces[entry.name] ||
                        (interfaces[entry.name] = []);
                    const item = {
                        address: entry.address,
                        netmask: entry.netmask,
                        family: entry.family,
                        mac: entry.mac,
                        internal: entry.internal,
                    };
                    item.cidr = entry.address + "/" + netmaskPrefix(entry.netmask, entry.family);
                    if (entry.family === "IPv6") item.scopeid = entry.scopeid;
                    list.push(item);
                }
                return interfaces;
            };
        } else {
            os.networkInterfaces = () => ({});
        }
        if (typeof nativeOs.getPriority === "function") {
            os.getPriority = (pid = 0) => nativeOs.getPriority(pid);
        }
        if (typeof nativeOs.setPriority === "function") {
            os.setPriority = (priority, pid = 0) => nativeOs.setPriority(priority, pid);
        }
        if (!os.constants || typeof os.constants !== "object") os.constants = {};
        const nativeConstants = globalThis.__njs_node_constants;
        os.constants.UV_UDP_REUSEADDR = 4;
        if (
            nativeConstants &&
            typeof nativeConstants === "object" &&
            nativeConstants.dlopen &&
            typeof nativeConstants.dlopen === "object"
        ) {
            os.constants.dlopen = { ...nativeConstants.dlopen };
        }
        if (
            nativeConstants &&
            typeof nativeConstants === "object" &&
            nativeConstants.errno &&
            typeof nativeConstants.errno === "object"
        ) {
            os.constants.errno = { ...nativeConstants.errno };
        }
        os.constants.signals = {
            SIGHUP: 1,
            SIGINT: 2,
            SIGQUIT: 3,
            SIGILL: 4,
            SIGTRAP: 5,
            SIGABRT: 6,
            SIGIOT: 6,
            SIGBUS: 7,
            SIGFPE: 8,
            SIGKILL: 9,
            SIGUSR1: 10,
            SIGSEGV: 11,
            SIGUSR2: 12,
            SIGPIPE: 13,
            SIGALRM: 14,
            SIGTERM: 15,
            SIGSTKFLT: 16,
            SIGCHLD: 17,
            SIGCONT: 18,
            SIGSTOP: 19,
            SIGTSTP: 20,
            SIGTTIN: 21,
            SIGTTOU: 22,
            SIGURG: 23,
            SIGXCPU: 24,
            SIGXFSZ: 25,
            SIGVTALRM: 26,
            SIGPROF: 27,
            SIGWINCH: 28,
            SIGIO: 29,
            SIGPOLL: 29,
            SIGPWR: 30,
            SIGSYS: 31,
        };
        os.constants.priority = {
            PRIORITY_LOW: 19,
            PRIORITY_BELOW_NORMAL: 10,
            PRIORITY_NORMAL: 0,
            PRIORITY_ABOVE_NORMAL: -7,
            PRIORITY_HIGH: -14,
            PRIORITY_HIGHEST: -20,
        };
    }

    installOsExtensions();

    // Keep the public FileHandle constructor reachable for tests and for
    // consumers that inspect promise results without importing internals.
    fs.FileHandle = FileHandle;
}

})();
