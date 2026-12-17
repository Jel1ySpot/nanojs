import { remember, forget } from "./descriptors.js";
import { check as checkPermission } from "../permission.js";
import { pendingFs } from "../async_context.js";
import { listing, dirOptions } from "./listing.js";
import { tempPrefix, symlinkType, truncateLength } from "./inputs.js";
import {
    descriptor,
    owner,
    modeBits,
    mkdirOptions,
    mkdirResult,
    flagsFor,
    fileBytes,
    encodeName,
} from "./inputs.js";
import { getBuiltin } from "../../registry.js";
import { validateBoolean, validateAbortSignal } from "../validators.js";
import { methodNotImplemented } from "../errors.js";
import { validateFunction, validateInteger } from "../validators.js";
import { abortError } from "./handle.js";
import { copyOptions } from "./copy.js";
import { promisifyCustom } from "../util/functions.js";
import { initResource, deliverResource, destroyResource } from "../async_context.js";
import native from "njs:native/std";
import codec from "../../codec.js";
import { Buffer } from "../buffer.js";
import { process } from "../process.js";
import { fileBlob } from "../../blob.js";
import web from "../../web_platform.js";
import { path } from "../../core.js";
import {
    asView,
    normalizeOffset,
    normalizePosition,
    toUnixTimestamp,
    toDate,
    toPath,
    optionEncoding,
    Stats,
    StatFs,
    disposableDirectory,
    copyMode,
    constants,
} from "./common.js";
import { FileHandle, vectorIO } from "./handle.js";
import { globCollect } from "./glob.js";
import { Dir } from "./directory.js";
import { copyAsync } from "./copy.js";
const { nativeFs } = native;
async function openFd(file, flags, mode) {
    const path = toPath(file);
    const resolved = flagsFor(flags);
    const permissions = modeBits(mode, 0o666);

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

function validateArgs(name, args) {
    switch (name) {
        case "cp":
        case "copyFile":
            args[0] = toPath(args[0], "src");
            args[1] = toPath(args[1], "dest");
            if (name === "cp") args[2] = copyOptions(args[2]);
            else args[2] = copyMode(args[2]);
            return;
        case "rename":
            args[0] = toPath(args[0], "oldPath");
            args[1] = toPath(args[1], "newPath");
            return;
        case "link":
            args[0] = toPath(args[0], "existingPath");
            args[1] = toPath(args[1], "newPath");
            return;
        case "symlink":
            symlinkType(args[2]);
            args[0] = toPath(args[0], "target");
            args[1] = toPath(args[1]);
            return;
        case "mkdir":
            args[0] = toPath(args[0]);
            args[1] = mkdirOptions(args[1]);
            return;
        case "appendFile":
        case "writeFile":
        case "readFile": {
            const opts = args[name === "readFile" ? 1 : 2];
            const encoding = optionEncoding(opts, "utf8");
            validateAbortSignal(opts?.signal, "options.signal");
            if (name !== "readFile") {
                validateBoolean(opts?.flush ?? false, "options.flush");
                if (typeof args[1] !== "string") fileBytes(args[1], encoding);
            }
            if (typeof args[0] === "number") args[0] = new FileHandle(descriptor(args[0]));
            else args[0] = toPath(args[0]);
            if (opts?.flag !== undefined) flagsFor(opts.flag);
            return;
        }
        case "readdir":
        case "readlink":
        case "realpath":
        case "mkdtemp":
            optionEncoding(args[1], "utf8");
            break;
        case "chmod":
        case "lchmod":
            args[1] = modeBits(args[1]);
            break;
        case "chown":
        case "lchown":
            args[1] = owner(args[1], "uid");
            args[2] = owner(args[2], "gid");
            break;
    }
    args[0] = toPath(args[0], name === "mkdtemp" ? "prefix" : "path");
}
function callbackify(promiseFactory, name) {
    return function callbackWrapper(...args) {
        let callback = args.pop();
        validateFunction(callback, "cb");
        if (process.domain) callback = process.domain.bind(callback);
        if (name) validateArgs(name, args);
        if (["utimes", "lutimes", "chmod", "mkdir"].includes(name))
            checkPermission("fs.write", args[0]);
        promiseFactory.apply(this, args).then(
            (value) => callbackResult(callback, null, value),
            (error) => callbackResult(callback, error)
        );
    };
}

export function asyncApis() {
    const fs = {};
    fs.openAsBlob = function openAsBlob(file, options) {
        const name = path.resolve(toPath(file));
        checkPermission("fs.read", name);
        const initial = native.fs.statSync(name, true);
        const unreadable = () =>
            new web.DOMException("The blob could not be read", "NotReadableError");
        function read(offset, length) {
            checkPermission("fs.read", name);
            let fd;
            try {
                fd = nativeFs._openSync(name, "r", 0);
                const current = nativeFs._fstatSync(fd);
                if (
                    current.dev !== initial.dev ||
                    current.ino !== initial.ino ||
                    current.mtimeMs !== initial.mtimeMs ||
                    current.size !== initial.size
                )
                    throw unreadable();
                const data = nativeFs._readSync(fd, length, offset);
                if (data.length !== length) throw unreadable();
                return data;
            } catch (error) {
                if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) throw unreadable();
                throw error;
            } finally {
                if (fd !== undefined) nativeFs._closeSync(fd);
            }
        }
        return Promise.resolve(fileBlob(initial.size, options?.type, read));
    };
    async function readFile(file, options) {
        if (file instanceof FileHandle) return file.readFile(options);
        validateAbortSignal(options?.signal, "options.signal");
        if (options?.signal?.aborted) throw abortError(options.signal);
        if (options?.flag != null || options?.signal) {
            const handle = await openPromise(file, options.flag);
            try {
                return await handle.readFile(options);
            } finally {
                await handle.close();
            }
        }
        const encoding = optionEncoding(options, null);
        const path = toPath(file);
        const frame = initResource("FSREQPROMISE", {});
        let bytes;
        try {
            bytes = await nativeFs._readFile(path);
        } catch (error) {
            if (error.code === "ERR_FS_FILE_TOO_LARGE")
                throw Object.assign(new RangeError(error.message), { code: error.code });
            throw error;
        } finally {
            destroyResource(frame);
        }
        if (!encoding || encoding === "buffer") return Buffer.from(bytes);
        return codec.decodeBytes(bytes, encoding);
    }
    async function writeData(file, data, options, flag) {
        const flush = options?.flush ?? false;
        validateBoolean(flush, "options.flush");
        optionEncoding(options, "utf8");
        if (
            typeof data !== "string" &&
            !ArrayBuffer.isView(data) &&
            !data?.[Symbol.iterator] &&
            !data?.[Symbol.asyncIterator]
        )
            fileBytes(data);
        if (options?.signal?.aborted) throw abortError(options.signal);
        const owned = !(file instanceof FileHandle);
        const handle = owned ? await openPromise(file, options?.flag ?? flag, options?.mode) : file;
        try {
            await handle.writeFile(data, options);
            if (flush)
                await new Promise((resolve, reject) =>
                    getBuiltin("fs").fsync(handle.fd, (error) =>
                        error ? reject(error) : resolve()
                    )
                );
        } finally {
            if (owned) await handle.close();
        }
    }
    function writeFile(file, data, options) {
        return writeData(file, data, options, "w");
    }
    function appendFile(file, data, options) {
        return writeData(file, data, options, "a");
    }
    async function mkdir(file, options) {
        const { recursive, mode } = mkdirOptions(options);
        return mkdirResult(await nativeFs._mkdir(toPath(file), recursive, mode));
    }
    async function rm(file, options = {}) {
        await nativeFs._remove(toPath(file), Boolean(options.recursive), Boolean(options.force));
    }
    async function readdir(file, options) {
        const dirs = listing(file, options);
        let step = dirs.next();
        while (!step.done) step = dirs.next(await nativeFs._readdir(step.value));
        return step.value;
    }
    const promises = {
        readFile,
        writeFile,
        appendFile,
        mkdir,
        rm,
        rename: (from, to) => nativeFs._rename(toPath(from, "oldPath"), toPath(to, "newPath")),
        async copyFile(from, to, mode) {
            await nativeFs._copyFile(toPath(from, "src"), toPath(to, "dest"), copyMode(mode));
        },
        readdir,
        async realpath(file, options) {
            const encoding = optionEncoding(options, "utf8");
            return encodeName(await nativeFs._realpath(toPath(file)), encoding);
        },
    };
    promises.constants = constants;

    async function openPromise(file, flags = "r", mode = 0o666) {
        const fd = await openFd(file, flags, mode);
        return new FileHandle(fd, toPath(file));
    }

    promises.open = openPromise;
    promises.rmdir = async (file, options) =>
        nativeFs._removeEntry(toPath(file), true, Boolean(options?.recursive));
    promises.unlink = async (file) => nativeFs._removeEntry(toPath(file), false, false);

    promises.chmod = async (file, mode) => nativeFs._chmod(toPath(file), modeBits(mode));
    promises.chown = async (file, uid, gid) =>
        nativeFs._chown(toPath(file), owner(uid, "uid"), owner(gid, "gid"));
    promises.lchown = async (file, uid, gid) =>
        nativeFs._lchown(toPath(file), owner(uid, "uid"), owner(gid, "gid"));
    promises.truncate = async (file, length = 0) =>
        nativeFs._truncate(toPath(file), truncateLength(length));
    promises.symlink = async (target, path, type) => {
        symlinkType(type);
        return nativeFs._symlink(toPath(target, "target"), toPath(path), type);
    };
    promises.readlink = async (file, options) => {
        const encoding = optionEncoding(options, "utf8");
        return encodeName(await nativeFs._readlink(toPath(file)), encoding);
    };
    promises.link = async (existing, path) =>
        nativeFs._link(toPath(existing, "existingPath"), toPath(path, "newPath"));
    promises.mkdtemp = async (prefix, options) => {
        const encoding = optionEncoding(options, "utf8");
        return encodeName(await nativeFs._mkdtemp(tempPrefix(prefix)), encoding);
    };
    promises.access = async (file, mode = 0) => {
        validateInteger(mode, "mode", 0, 7);
        await nativeFs._accessMode(toPath(file), mode);
    };
    fs.access = function access(file, mode = 0, callback) {
        if (typeof mode === "function") {
            callback = mode;
            mode = 0;
        }
        validateFunction(callback, "cb");
        const path = toPath(file);
        validateInteger(mode, "mode", 0, 7);
        const frame = initResource("FSREQCALLBACK", { oncomplete: callback });
        nativeFs._accessCallback(path, mode, (error) => deliverResource(frame, callback, [error]));
    };
    async function readStats(file, options, follow) {
        if (options?.signal?.aborted) throw abortError(options.signal);
        try {
            return new Stats(await nativeFs._stat(toPath(file), follow), options);
        } catch (error) {
            if (
                options?.throwIfNoEntry === false &&
                (error.code === "ENOENT" || error.code === "ENOTDIR")
            )
                return undefined;
            throw error;
        }
    }
    promises.stat = (file, options) => readStats(file, options, true);
    promises.lstat = (file, options) => readStats(file, options, false);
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
    promises.lchmod = async (file, mode) => {
        if (process.platform !== "darwin") throw methodNotImplemented("lchmod()");
        return nativeFs._lchmod(toPath(file), modeBits(mode));
    };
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
        const path = await promises.mkdtemp(prefix);
        return disposableDirectory(
            path,
            (absolute) => promises.rm(absolute, { recursive: true, force: true }),
            true
        );
    };
    promises.opendir = async (file, options) => {
        const path = toPath(file);
        const entries = await promises.readdir(path, dirOptions(options));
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
        "chmod",
        "chown",
        "lchown",
        "symlink",
        "readlink",
        "link",
        "mkdtemp",
        "utimes",
        "lutimes",
        "lchmod",
        "statfs",
    ]) {
        fs[name] = callbackify(promises[name], name);
    }
    fs.realpath.native = fs.realpath;
    promises.realpath.native = promises.realpath;

    fs.futimes = function futimes(fd, atime, mtime, callback) {
        if (typeof callback !== "function") {
            validateFunction(callback, "cb");
        }
        nativeFs
            ._futimes(
                descriptor(fd),
                toUnixTimestamp(toDate(atime)),
                toUnixTimestamp(toDate(mtime))
            )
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
            validateFunction(callback, "cb");
        }
        vectorIO(descriptor(fd), buffers, position, false).then(
            (count) => callbackResult(callback, null, count, buffers),
            (error) => callbackResult(callback, error)
        );
    };
    fs.writev = function writev(fd, buffers, position, callback) {
        if (typeof position === "function") {
            callback = position;
            position = null;
        }
        if (typeof callback !== "function") {
            validateFunction(callback, "cb");
        }
        vectorIO(descriptor(fd), buffers, position, true).then(
            (count) => callbackResult(callback, null, count, buffers),
            (error) => callbackResult(callback, error)
        );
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
            validateFunction(callback, "cb");
        }
        file = toPath(file);
        flags = flagsFor(flags);
        mode = modeBits(mode, 0o666);
        pendingFs.count++;
        openFd(file, flags, mode).then(
            (fd) => {
                pendingFs.count--;
                callbackResult(callback, null, remember(fd));
            },
            (err) => {
                pendingFs.count--;
                callbackResult(callback, err);
            }
        );
    };

    fs.close = function close(fd, callback = () => {}) {
        descriptor(fd);
        if (typeof callback !== "function") {
            validateFunction(callback, "cb");
        }
        nativeFs._close(descriptor(fd)).then(
            () => {
                forget(fd);
                callbackResult(callback, null);
            },
            (error) => callbackResult(callback, error)
        );
    };

    fs.read = function read(fd, buffer, offset, length, position, callback) {
        descriptor(fd);
        if (typeof buffer === "function") {
            callback = buffer;
            buffer = undefined;
        }
        if (typeof offset === "function") {
            callback = offset;
            offset = undefined;
        } else if (typeof length === "function") {
            callback = length;
            length = undefined;
        } else if (callback === undefined && typeof position === "function") {
            callback = position;
            position = undefined;
        }
        if (buffer == null || (typeof buffer === "object" && !ArrayBuffer.isView(buffer))) {
            const options = buffer ?? {};
            buffer = options.buffer === undefined ? Buffer.allocUnsafe(16384) : options.buffer;
            ({ offset, length, position } = options);
        } else if (offset && typeof offset === "object") ({ offset, length, position } = offset);
        const view = asView(buffer, "buffer");
        validateFunction(callback, "cb");
        const bounds = normalizeOffset(offset, length, view.length, buffer);
        const pos = normalizePosition(position, bounds.length);
        if (!bounds.length) return callbackResult(callback, null, 0, buffer);
        nativeFs._read(fd, bounds.length, pos).then(
            (bytes) => {
                if (bytes.length) view.set(bytes, bounds.offset);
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
                validateFunction(callback, "cb");
            }
            const bytes = codec.encodeString(data, length || "utf8");
            nativeFs._write(descriptor(fd), bytes, normalizePosition(offset)).then(
                (count) => callbackResult(callback, null, count, data),
                (error) => callbackResult(callback, error)
            );
            return;
        }
        if (typeof offset === "function") {
            callback = offset;
            offset = 0;
            length = data?.byteLength;
            position = null;
        } else if (typeof length === "function") {
            callback = length;
            length = undefined;
            position = null;
        } else if (typeof position === "function") {
            callback = position;
            position = null;
        }
        if (typeof callback !== "function") {
            validateFunction(callback, "cb");
        }
        if (offset && typeof offset === "object") ({ offset, length, position } = offset);
        const view = fileBytes(data, undefined, "buffer");
        const bounds = normalizeOffset(offset, length, view.length);
        const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
        nativeFs._write(descriptor(fd), slice, normalizePosition(position)).then(
            (count) => callbackResult(callback, null, count, data),
            (error) => callbackResult(callback, error)
        );
    };

    fs.fstat = function fstat(fd, options, callback) {
        if (typeof options === "function") callback = options;
        if (typeof callback !== "function") {
            validateFunction(callback, "cb");
        }
        nativeFs._fstat(descriptor(fd)).then(
            (data) => callbackResult(callback, null, new Stats(data, options)),
            (error) => callbackResult(callback, error)
        );
    };

    fs.fsync = callbackify((fd) => nativeFs._fsync(descriptor(fd)));
    fs.fdatasync = callbackify((fd) => nativeFs._fdatasync(descriptor(fd)));
    function truncate(file, length, callback, byFd) {
        if (typeof length === "function") {
            callback = length;
            length = 0;
        }
        const len = truncateLength(length);
        validateFunction(callback, "cb");
        const result = byFd
            ? nativeFs._ftruncate(descriptor(file), len)
            : nativeFs._truncate(toPath(file), len);
        result.then(() => callback(null), callback);
    }
    fs.ftruncate = (fd, len, cb) => truncate(fd, len, cb, true);
    fs.truncate = (file, len, cb) => truncate(file, len, cb, false);
    fs.fchmod = function fchmod(fd, mode, callback) {
        descriptor(fd);
        mode = modeBits(mode);
        validateFunction(callback, "cb");
        nativeFs._fchmod(fd, mode).then(() => callback(null), callback);
    };
    fs.fchown = function fchown(fd, uid, gid, callback) {
        descriptor(fd);
        uid = owner(uid, "uid");
        gid = owner(gid, "gid");
        validateFunction(callback, "cb");
        nativeFs._fchown(fd, uid, gid).then(() => callback(null), callback);
    };

    for (const name of ["read", "readv", "write", "writev"]) {
        const count = name.startsWith("read") ? "bytesRead" : "bytesWritten";
        const key = name.endsWith("v") ? "buffers" : "buffer";
        const fn = fs[name];
        Object.defineProperty(fn, promisifyCustom, {
            configurable: true,
            value: (...args) =>
                new Promise((resolve, reject) =>
                    fn(...args, (err, n, value) =>
                        err ? reject(err) : resolve({ [count]: n, [key]: value })
                    )
                ),
        });
    }
    return fs;
}
