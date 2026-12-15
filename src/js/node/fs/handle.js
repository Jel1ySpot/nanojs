import native from "njs:native/std";
import codec from "../../codec.js";
import { Buffer } from "../buffer.js";
import {
    asView,
    normalizePosition,
    normalizeOffset,
    optionEncoding,
    platformError,
    Stats,
} from "./common.js";
const { nativeFs } = native;
function closedError() {
    return platformError("EBADF", "file handle is closed", "read");
}

function bufferFromBytes(bytes) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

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
            buffer = Buffer.allocUnsafe(16384);
            offset = 0;
            length = buffer.length;
        }
        const view = asView(buffer, "buffer");
        const bounds = normalizeOffset(offset, length, view.length);
        const bytesRead = await nativeFs._read(this.fd, bounds.length, normalizePosition(position));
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
            const bytesWritten = await nativeFs._write(this.fd, bytes, normalizePosition(offset));
            return { bytesWritten, buffer: data };
        }
        const view = asView(data, "buffer");
        const bounds = normalizeOffset(offset, length, view.length);
        const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
        const bytesWritten = await nativeFs._write(this.fd, slice, normalizePosition(position));
        return { bytesWritten, buffer: data };
    }

    async stat() {
        this._requireOpen();
        const data = await nativeFs._fstat(this.fd);
        return new Stats(data);
    }

    async close() {
        if (this._closed) return;
        const fd = this.fd;
        await nativeFs._close(fd);
        this._closed = true;
        this.fd = -1;
    }

    async sync() {
        this._requireOpen();
        await nativeFs._fsync(this.fd);
    }

    async datasync() {
        this._requireOpen();
        await nativeFs._fdatasync(this.fd);
    }

    async truncate(length = 0) {
        this._requireOpen();
        await nativeFs._ftruncate(this.fd, Number(length) || 0);
    }

    async chmod(mode) {
        this._requireOpen();
        await nativeFs._fchmod(this.fd, Number(mode) || 0);
    }

    async chown(uid, gid) {
        this._requireOpen();
        await nativeFs._fchown(this.fd, Number(uid) || 0, Number(gid) || 0);
    }

    async readFile(options) {
        this._requireOpen();
        const encoding = optionEncoding(options, null);
        const chunks = [];
        let total = 0;
        for (;;) {
            const bytes = await nativeFs._read(this.fd, 64 * 1024, -1);
            if (bytes.length === 0) break;
            const chunk = bufferFromBytes(bytes);
            chunks.push(chunk);
            total += chunk.length;
        }
        const output = Buffer.concat(chunks, total);
        if (!encoding || encoding === "buffer") return output;
        return codec.decodeBytes(output, encoding);
    }

    async writeFile(data, options) {
        this._requireOpen();
        const encoding = optionEncoding(options, "utf8");
        const bytes =
            typeof data === "string" ? codec.encodeString(data, encoding) : codec.bytesFrom(data);
        let written = 0;
        while (written < bytes.length) {
            const slice = bytes.subarray(written);
            const count = await nativeFs._write(this.fd, slice, -1);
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

export { FileHandle };
