import { remember, forget } from "./descriptors.js";
import { listing } from "./listing.js";
import { tempPrefix, symlinkType, truncateLength } from "./inputs.js";
import { validateObject, validateUint32 } from "../validators.js";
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
import { validateBoolean, validateInt32 } from "../validators.js";
import { validateFunction } from "../validators.js";
import runtime from "njs:native/runtime";
import native from "njs:native/std";
import codec from "../../codec.js";
import { Buffer } from "../buffer.js";
import { process } from "../process.js";
import { check as checkPermission } from "../permission.js";
import { path } from "../../core.js";
import {
    asView,
    asBufferList,
    normalizeOffset,
    normalizePosition,
    normalizeVectoredPosition,
    toUnixTimestamp,
    toDate,
    toPath,
    optionEncoding,
    Stats,
    StatFs,
    disposableDirectory,
    copyMode,
} from "./common.js";
const { fs: nfs, nativeFs } = native;
function readFileSync(file, options) {
    runtime.traceSyncIo?.();
    const encoding = optionEncoding(options, null);
    const byFd = typeof file === "number";
    const flag = flagsFor(options?.flag);
    if (!byFd && flag === "r") {
        let bytes;
        try {
            bytes = nfs.readFileSync(toPath(file));
        } catch (error) {
            if (error.code === "ERR_FS_FILE_TOO_LARGE")
                throw Object.assign(new RangeError(error.message), { code: error.code });
            throw error;
        }
        return !encoding || encoding === "buffer"
            ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : codec.decodeBytes(bytes, encoding);
    }
    const fd = byFd ? descriptor(file) : openSync(file, flag);
    try {
        const chunks = [];
        let total = 0;
        for (;;) {
            const data = nativeFs._readSync(fd, 65536, -1);
            if (!data.length) break;
            chunks.push(data);
            total += data.length;
        }
        const output = Buffer.concat(chunks, total);
        return !encoding || encoding === "buffer" ? output : output.toString(encoding);
    } finally {
        if (!byFd) closeSync(fd);
    }
}
function writeFileSync(file, data, options) {
    runtime.traceSyncIo?.();
    return writeFileData(file, data, options, "w");
}
function appendFileSync(file, data, options) {
    runtime.traceSyncIo?.();
    return writeFileData(file, data, options, "a");
}
function writeFileData(file, data, options, defaultFlag) {
    const encoding = optionEncoding(options, "utf8");
    const flush = options?.flush ?? false;
    validateBoolean(flush, "options.flush");
    const bytes = fileBytes(data, encoding);
    const owned = typeof file !== "number";
    const fd = owned
        ? openSync(file, options?.flag ?? defaultFlag, options?.mode)
        : descriptor(file);
    try {
        let offset = 0;
        while (offset < bytes.length) {
            const count = writeSync(fd, bytes, offset, bytes.length - offset);
            if (!count)
                throw Object.assign(new Error("write returned zero bytes"), { code: "EIO" });
            offset += count;
        }
        if (flush) getBuiltin("fs").fsyncSync(fd);
    } finally {
        if (owned) closeSync(fd);
    }
}

function existsSync(file) {
    runtime.traceSyncIo?.();
    try {
        if (file instanceof Uint8Array && nativeFs._existsBytesSync)
            return !file.includes(0) && nativeFs._existsBytesSync(file);
        nfs.statSync(toPath(file), true);
        return true;
    } catch (error) {
        if (error.code === "ERR_ACCESS_DENIED") throw error;
        return false;
    }
}

function mkdirSync(file, options) {
    runtime.traceSyncIo?.();
    const { recursive, mode } = mkdirOptions(options);
    return mkdirResult(nfs.mkdirSync(toPath(file), recursive, mode));
}

function rmSync(file, options = {}) {
    runtime.traceSyncIo?.();
    const { maxRetries = 0, retryDelay = 100 } = options;
    validateUint32(maxRetries, "options.maxRetries");
    validateUint32(retryDelay, "options.retryDelay");
    nfs.removeSync(
        toPath(file),
        Boolean(options.recursive),
        Boolean(options.force),
        maxRetries,
        retryDelay
    );
}

function readdirSync(file, options) {
    runtime.traceSyncIo?.();
    const dirs = listing(file, options);
    let step = dirs.next();
    while (!step.done) step = dirs.next(nfs.readdirSync(step.value));
    return step.value;
}

function resolveRealpath(file, options, nativePath) {
    runtime.traceSyncIo?.();
    const encoding = optionEncoding(options, "utf8");
    const name = toPath(file);
    // The JS facade reports the absolute input. The native variant reports
    // the system path from the shared permission check at the binding.
    if (!nativePath && process.permission && typeof name === "string")
        checkPermission("fs.read", name, path.resolve(name));
    return encodeName(nfs.realpathSync(name), encoding);
}
function realpathSync(file, options) {
    return resolveRealpath(file, options, false);
}

function makeSyncStats(file, follow, options) {
    try {
        return new Stats(nfs.statSync(toPath(file), follow), options);
    } catch (error) {
        if (
            options?.throwIfNoEntry === false &&
            (error.code === "ENOENT" || error.code === "ENOTDIR")
        )
            return undefined;
        throw error;
    }
}

function openFdSync(file, flags, mode) {
    runtime.traceSyncIo?.();
    const path = toPath(file);
    const resolved = flagsFor(flags);
    const permissions = modeBits(mode, 0o666);
    if (file instanceof Uint8Array && nativeFs._openBytesSync)
        return nativeFs._openBytesSync(file, resolved, permissions);
    if (typeof resolved === "number") {
        return nativeFs._openNumericSync(path, resolved, permissions);
    }
    return nativeFs._openSync(path, String(resolved), permissions);
}

export {
    readFileSync,
    writeFileSync,
    appendFileSync,
    existsSync,
    mkdirSync,
    rmSync,
    readdirSync,
    realpathSync,
    toUnixTimestamp as _toUnixTimestamp,
};
realpathSync.native = (file, options) => resolveRealpath(file, options, true);
Object.defineProperty(exists, Symbol.for("nodejs.util.promisify.custom"), {
    value: async function exists(file) {
        return existsSync(file);
    },
    configurable: true,
});
export function renameSync(from, to) {
    runtime.traceSyncIo?.();
    nfs.renameSync(toPath(from, "oldPath"), toPath(to, "newPath"));
}
export function copyFileSync(from, to, mode) {
    runtime.traceSyncIo?.();
    nfs.copyFileSync(toPath(from, "src"), toPath(to, "dest"), copyMode(mode));
}
export function openSync(file, flags = "r", mode = 0o666) {
    runtime.traceSyncIo?.();
    return remember(openFdSync(file, flags, mode));
}

export const rmdirSync = (file, options) =>
    nativeFs._removeEntrySync(toPath(file), true, Boolean(options?.recursive));
export const unlinkSync = (file) => nativeFs._removeEntrySync(toPath(file), false, false);

export function closeSync(fd) {
    runtime.traceSyncIo?.();
    nativeFs._closeSync(descriptor(fd));
    forget(fd);
}

export function readSync(fd, buffer, offset, length, position) {
    runtime.traceSyncIo?.();
    descriptor(fd);
    const view = asView(buffer, "buffer");
    if (
        arguments.length <= 3 &&
        offset != null &&
        (typeof offset !== "number" || !Number.isFinite(offset))
    )
        validateObject(offset, "options");
    if (offset !== null && typeof offset === "object") {
        const options = offset;
        offset = options.offset;
        length = options.length;
        position = options.position;
    }
    const bounds = normalizeOffset(offset, length, view.length, buffer);
    const pos = normalizePosition(position, bounds.length);
    if (bounds.length === 0) return 0;
    const bytes = nativeFs._readSync(fd, bounds.length, pos);
    view.set(bytes, bounds.offset);
    return bytes.length;
}

export function writeSync(fd, data, offset, length, position) {
    runtime.traceSyncIo?.();
    if (typeof data === "string") {
        if (typeof offset === "string") {
            length = offset;
            offset = undefined;
        }
        const bytes = codec.encodeString(data, length || "utf8");
        return nativeFs._writeSync(descriptor(fd), bytes, normalizePosition(offset));
    }
    if (offset && typeof offset === "object") ({ offset, length, position } = offset);
    const view = fileBytes(data, undefined, "buffer");
    const bounds = normalizeOffset(offset, length, view.length);
    const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
    return nativeFs._writeSync(descriptor(fd), slice, normalizePosition(position));
}

export function fstatSync(fd, options) {
    runtime.traceSyncIo?.();
    return new Stats(nativeFs._fstatSync(descriptor(fd)), options);
}

export function fsyncSync(fd) {
    runtime.traceSyncIo?.();
    nativeFs._fsyncSync(descriptor(fd));
}

export function fdatasyncSync(fd) {
    runtime.traceSyncIo?.();
    nativeFs._fdatasyncSync(descriptor(fd));
}

export function ftruncateSync(fd, length = 0) {
    runtime.traceSyncIo?.();
    nativeFs._ftruncateSync(descriptor(fd), truncateLength(length));
}

export function fchmodSync(fd, mode) {
    runtime.traceSyncIo?.();
    nativeFs._fchmodSync(descriptor(fd), modeBits(mode));
}

export function fchownSync(fd, uid, gid) {
    runtime.traceSyncIo?.();
    nativeFs._fchownSync(descriptor(fd), owner(uid, "uid"), owner(gid, "gid"));
}

export function truncateSync(file, length = 0) {
    runtime.traceSyncIo?.();
    nativeFs.truncateSync(toPath(file), truncateLength(length));
}

export function chmodSync(file, mode) {
    runtime.traceSyncIo?.();
    nativeFs.chmodSync(toPath(file), modeBits(mode));
}

export function chownSync(file, uid, gid) {
    runtime.traceSyncIo?.();
    nativeFs.chownSync(toPath(file), owner(uid, "uid"), owner(gid, "gid"));
}

export function lchownSync(file, uid, gid) {
    runtime.traceSyncIo?.();
    nativeFs.lchownSync(toPath(file), owner(uid, "uid"), owner(gid, "gid"));
}

export function symlinkSync(target, path, type) {
    runtime.traceSyncIo?.();
    symlinkType(type);
    nativeFs.symlinkSync(toPath(target, "target"), toPath(path), type);
}

export function readlinkSync(file, options) {
    runtime.traceSyncIo?.();
    const encoding = optionEncoding(options, "utf8");
    return encodeName(nativeFs.readlinkSync(toPath(file)), encoding);
}

export function linkSync(existing, path) {
    runtime.traceSyncIo?.();
    nativeFs.linkSync(toPath(existing, "existingPath"), toPath(path, "newPath"));
}

export function mkdtempSync(prefix, options) {
    runtime.traceSyncIo?.();
    const encoding = optionEncoding(options, "utf8");
    return encodeName(nativeFs.mkdtempSync(tempPrefix(prefix)), encoding);
}

export function accessSync(file, mode = 0) {
    runtime.traceSyncIo?.();
    validateInt32(mode ?? 0, "mode", 0, 7);
    nativeFs.accessModeSync(toPath(file), mode ?? 0);
}

export function statSync(file, options) {
    runtime.traceSyncIo?.();
    return makeSyncStats(file, true, options);
}

export function lstatSync(file, options) {
    runtime.traceSyncIo?.();
    return makeSyncStats(file, false, options);
}

export function utimesSync(file, atime, mtime) {
    runtime.traceSyncIo?.();
    nativeFs.utimesSync(
        toPath(file),
        toUnixTimestamp(toDate(atime)),
        toUnixTimestamp(toDate(mtime))
    );
}

export function lutimesSync(file, atime, mtime) {
    runtime.traceSyncIo?.();
    nativeFs.lutimesSync(
        toPath(file),
        toUnixTimestamp(toDate(atime)),
        toUnixTimestamp(toDate(mtime))
    );
}

export function futimesSync(fd, atime, mtime) {
    runtime.traceSyncIo?.();
    nativeFs.futimesSync(
        descriptor(fd),
        toUnixTimestamp(toDate(atime)),
        toUnixTimestamp(toDate(mtime))
    );
}

export function lchmodSync(file, mode) {
    runtime.traceSyncIo?.();
    nativeFs.lchmodSync(toPath(file), modeBits(mode));
}

export function statfsSync(file, options) {
    runtime.traceSyncIo?.();
    return new StatFs(nativeFs.statfsSync(toPath(file)), options);
}

export function exists(file, callback) {
    if (typeof callback !== "function") {
        validateFunction(callback, "cb");
    }
    let value = false;
    try {
        nfs.statSync(toPath(file), true);
        value = true;
    } catch (_) {
        value = false;
    }
    process.nextTick(() => callback(value));
}

export function readvSync(fd, buffers, position) {
    runtime.traceSyncIo?.();
    const views = asBufferList(buffers, "buffers");
    let offset = normalizeVectoredPosition(position);
    let total = 0;
    for (const view of views) {
        if (view.length === 0) continue;
        const count = readSync(fd, view, 0, view.length, offset);
        total += count;
        if (offset !== null) offset += count;
        if (count < view.length) break;
    }
    return total;
}

export function writevSync(fd, buffers, position) {
    runtime.traceSyncIo?.();
    const views = asBufferList(buffers, "buffers");
    let offset = normalizeVectoredPosition(position);
    let total = 0;
    for (const view of views) {
        if (view.length === 0) continue;
        const count = writeSync(fd, view, 0, view.length, offset);
        total += count;
        if (offset !== null) offset += count;
        if (count < view.length) break;
    }
    return total;
}

export function mkdtempDisposableSync(prefix) {
    runtime.traceSyncIo?.();
    const path = mkdtempSync(prefix);
    return disposableDirectory(path, (absolute) =>
        rmSync(absolute, { recursive: true, force: true })
    );
}
