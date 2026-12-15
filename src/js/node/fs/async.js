import native from "njs:native/std";
import codec from "../../codec.js";
import { Buffer } from "../buffer.js";
import { process } from "../process.js";
import { Blob } from "../../blob.js";
import {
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
    Stats,
    StatFs,
    disposableDirectory,
    copyMode,
    Dirent,
    constants,
} from "./common.js";
import { FileHandle } from "./handle.js";
import { globCollect } from "./glob.js";
import { Dir } from "./directory.js";
import { copyAsync } from "./copy.js";
const { nativeFs } = native;
async function openFd(file, flags, mode) {
    const path = toPath(file);
    const resolved = flags === undefined || flags === null ? "r" : flags;
    const permissions = normalizeOpenMode(mode);

    return typeof resolved === "number"
        ? nativeFs._openNumeric(path, resolved, permissions)
        : nativeFs._open(path, String(resolved), permissions);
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
        const callback = typeof args[args.length - 1] === "function" ? args.pop() : null;
        if (callback === null) {
            throw new TypeError("The callback argument must be a function");
        }
        promiseFactory.apply(this, args).then(
            (value) => callbackResult(callback, null, value),
            (error) => callbackResult(callback, error)
        );
    };
}

export function asyncApis() {
    const fs = {};
    fs.openAsBlob = async function openAsBlob(file, options) {
        const bytes = await nativeFs._readFile(toPath(file));
        return new Blob([Buffer.from(bytes)], {
            type: options && options.type !== undefined ? String(options.type) : "",
        });
    };
    async function readFile(file, options) {
        if (file instanceof FileHandle) return file.readFile(options);
        const encoding = optionEncoding(options, null);
        const bytes = await nativeFs._readFile(toPath(file));
        if (!encoding || encoding === "buffer") return Buffer.from(bytes);
        return codec.decodeBytes(bytes, encoding);
    }
    async function writeFile(file, data, options) {
        if (file instanceof FileHandle) return file.writeFile(data, options);
        const encoding = optionEncoding(options, "utf8");
        const bytes =
            typeof data === "string" ? codec.encodeString(data, encoding) : codec.bytesFrom(data);
        if (options?.flag !== undefined || options?.mode !== undefined) {
            const handle = await promises.open(file, options.flag ?? "w", options.mode);
            try {
                await handle.writeFile(bytes);
            } finally {
                await handle.close();
            }
            return;
        }
        await nativeFs._writeFile(toPath(file), bytes);
    }
    async function appendFile(file, data, options) {
        if (file instanceof FileHandle) return file.appendFile(data, options);
        const encoding = optionEncoding(options, "utf8");
        const bytes =
            typeof data === "string" ? codec.encodeString(data, encoding) : codec.bytesFrom(data);
        await nativeFs._appendFile(toPath(file), bytes);
    }
    async function mkdir(file, options) {
        await nativeFs._mkdir(toPath(file), Boolean(options && options.recursive));
    }
    async function rm(file, options = {}) {
        await nativeFs._remove(toPath(file), Boolean(options.recursive), Boolean(options.force));
    }
    async function readdir(file, options = {}) {
        const entries = await nativeFs._readdir(toPath(file));
        if (options && options.withFileTypes) {
            return entries.map((entry) => new Dirent(toPath(file), entry));
        }
        return entries.map((entry) => entry.name);
    }
    const promises = {
        readFile,
        writeFile,
        appendFile,
        mkdir,
        rm,
        rename: (from, to) => nativeFs._rename(toPath(from), toPath(to)),
        async copyFile(from, to, mode) {
            await nativeFs._copyFile(toPath(from), toPath(to), copyMode(mode));
        },
        readdir,
        realpath: (file) => nativeFs._realpath(toPath(file)),
    };
    promises.constants = constants;

    async function openPromise(file, flags = "r", mode = 0o666) {
        const fd = await openFd(file, flags, mode);
        return new FileHandle(fd, toPath(file));
    }

    promises.open = openPromise;
    promises.rmdir = (file, options) =>
        nativeFs._removeEntry(toPath(file), true, Boolean(options?.recursive));
    promises.unlink = (file) => nativeFs._removeEntry(toPath(file), false, false);

    promises.chmod = (file, mode) => nativeFs._chmod(toPath(file), Number(mode) || 0);
    promises.chown = (file, uid, gid) =>
        nativeFs._chown(toPath(file), Number(uid) || 0, Number(gid) || 0);
    promises.lchown = (file, uid, gid) =>
        nativeFs._lchown(toPath(file), Number(uid) || 0, Number(gid) || 0);
    promises.truncate = (file, length = 0) => nativeFs._truncate(toPath(file), Number(length) || 0);
    promises.symlink = (target, path, type) => {
        if (
            type !== undefined &&
            type !== null &&
            type !== "file" &&
            type !== "dir" &&
            type !== "junction"
        ) {
            return Promise.reject(new TypeError("unsupported symlink type: " + type));
        }
        return nativeFs._symlink(String(target), toPath(path));
    };
    promises.readlink = (file) => nativeFs._readlink(toPath(file));
    promises.link = (existing, path) => nativeFs._link(toPath(existing), toPath(path));
    promises.mkdtemp = (prefix) => nativeFs._mkdtemp(toPath(prefix));
    promises.access = (file, mode = 0) => nativeFs._accessMode(toPath(file), Number(mode) || 0);
    promises.stat = async (file) => {
        const data = await nativeFs._stat(toPath(file), true);
        return new Stats(data);
    };
    promises.lstat = async (file) => {
        const data = await nativeFs._stat(toPath(file), false);
        return new Stats(data);
    };
    promises.utimes = (file, atime, mtime) =>
        nativeFs._utimes(
            toPath(file),
            toUnixTimestamp(toDate(atime)),
            toUnixTimestamp(toDate(mtime))
        );
    promises.lutimes = (file, atime, mtime) =>
        nativeFs._lutimes(
            toPath(file),
            toUnixTimestamp(toDate(atime)),
            toUnixTimestamp(toDate(mtime))
        );
    promises.lchmod = (file, mode) => nativeFs._lchmod(toPath(file), Number(mode) || 0);
    promises.statfs = async (file, options) =>
        new StatFs(await nativeFs._statfs(toPath(file)), options);
    promises.glob = async function* glob(pattern, options) {
        if (typeof pattern !== "string") {
            throw new TypeError("The pattern argument must be a string");
        }
        for (const value of globCollect(pattern, options)) {
            yield value;
        }
    };
    promises.mkdtempDisposable = async (prefix) => {
        const path = await nativeFs._mkdtemp(toPath(prefix));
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

    promises.cp = copyAsync(promises);
    fs.promises = promises;

    // These callback APIs have a direct promise counterpart.
    for (const name of [
        "cp",
        "readFile",
        "writeFile",
        "appendFile",
        "mkdir",
        "rm",
        "rmdir",
        "unlink",
        "rename",
        "copyFile",
        "readdir",
        "stat",
        "lstat",
        "realpath",
        "access",
        "chmod",
        "chown",
        "lchown",
        "truncate",
        "symlink",
        "readlink",
        "link",
        "mkdtemp",
        "utimes",
        "lutimes",
        "lchmod",
        "statfs",
    ]) {
        fs[name] = callbackify(promises[name]);
    }
    fs.realpath.native = fs.realpath;
    promises.realpath.native = promises.realpath;

    fs.futimes = function futimes(fd, atime, mtime, callback) {
        if (typeof callback !== "function") {
            throw new TypeError("The callback argument must be a function");
        }
        nativeFs
            ._futimes(Number(fd), toUnixTimestamp(toDate(atime)), toUnixTimestamp(toDate(mtime)))
            .then(
                () => callbackResult(callback, null),
                (error) => callbackResult(callback, error)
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
                nativeFs._read(Number(fd), view.length, offset === null ? -1 : offset).then(
                    (bytes) => {
                        if (bytes.length > 0) view.set(bytes, 0);
                        total += bytes.length;
                        index += 1;
                        if (offset !== null) offset += bytes.length;
                        if (bytes.length < view.length) finish();
                        else next();
                    },
                    (error) => finish(error)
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
                nativeFs._write(Number(fd), view, offset === null ? -1 : offset).then(
                    (count) => {
                        total += count;
                        index += 1;
                        if (offset !== null) offset += count;
                        if (count < view.length) finish();
                        else next();
                    },
                    (error) => finish(error)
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
            (error) => callbackResult(callback, error)
        );
    };

    fs.close = function close(fd, callback) {
        if (typeof callback !== "function") {
            throw new TypeError("The callback argument must be a function");
        }
        nativeFs._close(Number(fd)).then(
            () => callbackResult(callback, null),
            (error) => callbackResult(callback, error)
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
        nativeFs._read(Number(fd), bounds.length, normalizePosition(position)).then(
            (bytes) => {
                if (bytes.length > 0) view.set(bytes, bounds.offset);
                callbackResult(callback, null, bytes.length, buffer);
            },
            (error) => callbackResult(callback, error)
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
            nativeFs._write(Number(fd), bytes, normalizePosition(offset)).then(
                (count) => callbackResult(callback, null, count, data),
                (error) => callbackResult(callback, error)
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
        nativeFs._write(Number(fd), slice, normalizePosition(position)).then(
            (count) => callbackResult(callback, null, count, data),
            (error) => callbackResult(callback, error)
        );
    };

    fs.fstat = function fstat(fd, options, callback) {
        if (typeof options === "function") callback = options;
        if (typeof callback !== "function") {
            throw new TypeError("The callback argument must be a function");
        }
        nativeFs._fstat(Number(fd)).then(
            (data) => callbackResult(callback, null, new Stats(data)),
            (error) => callbackResult(callback, error)
        );
    };

    fs.fsync = callbackify((fd) => nativeFs._fsync(Number(fd)));
    fs.fdatasync = callbackify((fd) => nativeFs._fdatasync(Number(fd)));
    fs.ftruncate = callbackify((fd, length) =>
        nativeFs._ftruncate(Number(fd), Number(length) || 0)
    );
    fs.fchmod = callbackify((fd, mode) => nativeFs._fchmod(Number(fd), Number(mode) || 0));
    fs.fchown = callbackify((fd, uid, gid) =>
        nativeFs._fchown(Number(fd), Number(uid) || 0, Number(gid) || 0)
    );

    return fs;
}
