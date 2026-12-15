import native from "njs:native/std";
import codec from "../../codec.js";
import { Buffer } from "../buffer.js";
import { process } from "../process.js";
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
} from "./common.js";
const { fs: nfs, nativeFs } = native;
function readFileSync(file, options) {
    const encoding = optionEncoding(options, null);
    const bytes = nfs.readFileSync(toPath(file));
    if (!encoding || encoding === "buffer") return Buffer.from(bytes);
    return codec.decodeBytes(bytes, encoding);
}

function writeFileSync(file, data, options) {
    const encoding = optionEncoding(options, "utf8");
    const bytes =
        typeof data === "string" ? codec.encodeString(data, encoding) : codec.bytesFrom(data);
    if (options?.flag !== undefined || options?.mode !== undefined) {
        const fd = openSync(file, options.flag ?? "w", options.mode);
        try {
            let offset = 0;
            while (offset < bytes.length) {
                const count = writeSync(fd, bytes, offset, bytes.length - offset);
                if (!count)
                    throw Object.assign(new Error("write returned zero bytes"), { code: "EIO" });
                offset += count;
            }
        } finally {
            closeSync(fd);
        }
        return;
    }
    nfs.writeFileSync(toPath(file), bytes);
}

function appendFileSync(file, data, options) {
    const encoding = optionEncoding(options, "utf8");
    const bytes =
        typeof data === "string" ? codec.encodeString(data, encoding) : codec.bytesFrom(data);
    nfs.appendFileSync(toPath(file), bytes);
}

function existsSync(file) {
    try {
        nfs.statSync(toPath(file), true);
        return true;
    } catch (_) {
        return false;
    }
}

function mkdirSync(file, options) {
    const recursive = Boolean(options && typeof options === "object" && options.recursive);
    nfs.mkdirSync(toPath(file), recursive);
}

function rmSync(file, options = {}) {
    nfs.removeSync(toPath(file), Boolean(options.recursive), Boolean(options.force));
}

function readdirSync(file, options = {}) {
    const entries = nfs.readdirSync(toPath(file));
    const withFileTypes = Boolean(options && options.withFileTypes);
    const encoding = optionEncoding(options, "utf8");
    if (withFileTypes) {
        return entries.map((entry) => new Dirent(toPath(file), entry));
    }
    if (encoding === "buffer") {
        return entries.map((entry) => Buffer.from(entry.name, "utf8"));
    }
    return entries.map((entry) => entry.name);
}

function realpathSync(file) {
    return nfs.realpathSync(toPath(file));
}

function makeSyncStats(file, follow) {
    return new Stats(nfs.statSync(toPath(file), follow));
}

function openFdSync(file, flags, mode) {
    const path = toPath(file);
    const resolved = flags === undefined || flags === null ? "r" : flags;
    const permissions = normalizeOpenMode(mode);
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
realpathSync.native = realpathSync;
export function renameSync(from, to) {
    nfs.renameSync(toPath(from), toPath(to));
}
export function copyFileSync(from, to, mode) {
    nfs.copyFileSync(toPath(from), toPath(to), copyMode(mode));
}
export function openSync(file, flags = "r", mode = 0o666) {
    return openFdSync(file, flags, mode);
}

export const rmdirSync = (file, options) =>
    nativeFs._removeEntrySync(toPath(file), true, Boolean(options?.recursive));
export const unlinkSync = (file) => nativeFs._removeEntrySync(toPath(file), false, false);

export function closeSync(fd) {
    nativeFs._closeSync(Number(fd));
}

export function readSync(fd, buffer, offset, length, position) {
    const view = asView(buffer, "buffer");
    if (offset !== null && typeof offset === "object") {
        const options = offset;
        offset = options.offset;
        length = options.length;
        position = options.position;
    }
    const bounds = normalizeOffset(offset, length, view.length);
    if (bounds.length === 0) return 0;
    const bytes = nativeFs._readSync(Number(fd), bounds.length, normalizePosition(position));
    view.set(bytes, bounds.offset);
    return bytes.length;
}

export function writeSync(fd, data, offset, length, position) {
    if (typeof data === "string") {
        const bytes = codec.encodeString(data, length || "utf8");
        return nativeFs._writeSync(Number(fd), bytes, normalizePosition(offset));
    }
    const view = asView(data, "buffer");
    const bounds = normalizeOffset(offset, length, view.length);
    const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
    return nativeFs._writeSync(Number(fd), slice, normalizePosition(position));
}

export function fstatSync(fd) {
    return new Stats(nativeFs._fstatSync(Number(fd)));
}

export function fsyncSync(fd) {
    nativeFs._fsyncSync(Number(fd));
}

export function fdatasyncSync(fd) {
    nativeFs._fdatasyncSync(Number(fd));
}

export function ftruncateSync(fd, length = 0) {
    nativeFs._ftruncateSync(Number(fd), Number(length) || 0);
}

export function fchmodSync(fd, mode) {
    nativeFs._fchmodSync(Number(fd), Number(mode) || 0);
}

export function fchownSync(fd, uid, gid) {
    nativeFs._fchownSync(Number(fd), Number(uid) || 0, Number(gid) || 0);
}

export function truncateSync(file, length = 0) {
    nativeFs.truncateSync(toPath(file), Number(length) || 0);
}

export function chmodSync(file, mode) {
    nativeFs.chmodSync(toPath(file), Number(mode) || 0);
}

export function chownSync(file, uid, gid) {
    nativeFs.chownSync(toPath(file), Number(uid) || 0, Number(gid) || 0);
}

export function lchownSync(file, uid, gid) {
    nativeFs.lchownSync(toPath(file), Number(uid) || 0, Number(gid) || 0);
}

export function symlinkSync(target, path, type) {
    if (
        type !== undefined &&
        type !== null &&
        type !== "file" &&
        type !== "dir" &&
        type !== "junction"
    ) {
        throw new TypeError("unsupported symlink type: " + type);
    }
    nativeFs.symlinkSync(String(target), toPath(path));
}

export function readlinkSync(file) {
    return nativeFs.readlinkSync(toPath(file));
}

export function linkSync(existing, path) {
    nativeFs.linkSync(toPath(existing), toPath(path));
}

export function mkdtempSync(prefix) {
    return nativeFs.mkdtempSync(toPath(prefix));
}

export function accessSync(file, mode = 0) {
    nativeFs.accessModeSync(toPath(file), Number(mode) || 0);
}

export function statSync(file) {
    return makeSyncStats(file, true);
}

export function lstatSync(file) {
    return makeSyncStats(file, false);
}

export function utimesSync(file, atime, mtime) {
    nativeFs.utimesSync(
        toPath(file),
        toUnixTimestamp(toDate(atime)),
        toUnixTimestamp(toDate(mtime))
    );
}

export function lutimesSync(file, atime, mtime) {
    nativeFs.lutimesSync(
        toPath(file),
        toUnixTimestamp(toDate(atime)),
        toUnixTimestamp(toDate(mtime))
    );
}

export function futimesSync(fd, atime, mtime) {
    nativeFs.futimesSync(
        Number(fd),
        toUnixTimestamp(toDate(atime)),
        toUnixTimestamp(toDate(mtime))
    );
}

export function lchmodSync(file, mode) {
    nativeFs.lchmodSync(toPath(file), Number(mode) || 0);
}

export function statfsSync(file, options) {
    return new StatFs(nativeFs.statfsSync(toPath(file)), options);
}

export function exists(file, callback) {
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
}

export function readvSync(fd, buffers, position) {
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
    const path = nativeFs.mkdtempSync(toPath(prefix));
    return disposableDirectory(path, function remove() {
        rmSync(path, { recursive: true, force: true });
    });
}
