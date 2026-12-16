import EventEmitter from "../events.js";
import { getBuiltin, isBuiltin } from "../../registry.js";
import { installIterators, isLocked } from "./iter.js";
import { markedUncloneable, fileTransfers } from "../../clone_state.js";
import { codedError, outOfRange, invalidArgType } from "../errors.js";
import { owner, modeBits } from "./inputs.js";
import { validateEncoding } from "../validators.js";
import native from "njs:native/std";
import codec from "../../codec.js";
import { Buffer } from "../buffer.js";
import {
    asView,
    asBufferList,
    normalizeVectoredPosition,
    toUnixTimestamp,
    normalizePosition,
    normalizeOffset,
    optionEncoding,
    platformError,
    Stats,
} from "./common.js";
const { nativeFs } = native;
// Share validation and partial I/O semantics with callback fs.readv/writev.
export function vectorIO(fd, buffers, position, write) {
    const views = asBufferList(buffers, "buffers");
    const offset = normalizeVectoredPosition(position);
    return transfer();

    async function transfer() {
        let total = 0;
        for (const view of views) {
            if (!view.length) continue;
            const pos = offset === null ? -1 : offset + total;
            let count;
            if (write) count = await nativeFs._write(fd, view, pos);
            else {
                const bytes = await nativeFs._read(fd, view.length, pos);
                view.set(bytes);
                count = bytes.length;
            }
            total += count;
            if (count < view.length) break;
        }
        return total;
    }
}

export function abortError(signal) {
    return Object.assign(codedError("ABORT_ERR", "The operation was aborted"), {
        name: "AbortError",
        cause: signal.reason,
    });
}

function timestamp(value, name) {
    if (typeof value === "string" && value.trim()) value = Number(value);
    if (value instanceof Date) return toUnixTimestamp(value);
    if (!Number.isFinite(value)) throw invalidArgType(name, "a Date or time in seconds", value);
    return value < 0 ? Date.now() / 1000 : value;
}

function checkAbort(signal) {
    if (signal !== undefined && typeof signal?.aborted !== "boolean")
        throw invalidArgType("options.signal", "an instance of AbortSignal", signal, "property");
    if (signal?.aborted) throw abortError(signal);
}

function bufferFromBytes(bytes) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const transferSymbol = Symbol("messaging_transfer_symbol");
class FileHandle extends EventEmitter {
    [transferSymbol]() {
        return { data: this._path, deserializeInfo: "internal/fs/promises:FileHandle" };
    }
    #closing;
    #pending = 0;
    #transferred = false;
    #drained;
    #webStreamUsed = false;
    #streamRefs = 0;
    #resource;
    static {
        if (isBuiltin("stream/iter"))
            installIterators(this, (handle) => {
                if (handle.#closing) return;
                if (handle.#pending) {
                    handle.close();
                    return;
                }
                nativeFs._closeSync(handle.fd);
                handle.fd = -1;
                handle.#closing = Promise.resolve();
                handle.#resource?.emitDestroy();
                handle.emit("close");
            });
    }

    constructor(fd, path) {
        super();
        this.fd = fd;
        this._path = path;
        markedUncloneable.add(this);
        fileTransfers.set(this, {
            describe: () => this[transferSymbol](),
            active: () =>
                this.fd >= 0 &&
                !this.#pending &&
                !this.#closing &&
                !this.#webStreamUsed &&
                !this.#streamRefs &&
                !isLocked(this),
            attach: () => this.#streamRefs++,
            detach: () => this.#streamRefs--,
            move: () => {
                nativeFs._closeSync(this.fd);
                this.#transferred = true;
                this.fd = -1;
                this.#closing = Promise.resolve();
                this.#resource?.emitDestroy();
            },
        });
    }

    getAsyncId() {
        if (!this.#resource) {
            const { AsyncResource } = getBuiltin("node:async_hooks");
            this.#resource = new AsyncResource("FILEHANDLE");
            if (this.#closing) this.#resource.emitDestroy();
        }
        return this.#resource.asyncId();
    }

    async #use(syscall, operation) {
        if (this.#transferred)
            throw Object.assign(codedError("EBADF", "The FileHandle has been transferred"), {
                syscall,
            });
        if (this.#closing || this.fd < 0)
            throw platformError("EBADF", "file handle is closed", syscall);
        this.#pending++;
        try {
            return await operation(this.fd);
        } finally {
            if (--this.#pending === 0) this.#drained?.();
        }
    }

    close() {
        if (this.#closing) return this.#closing;
        const fd = this.fd;
        this.fd = -1;
        const drained = this.#pending
            ? new Promise((resolve) => {
                  this.#drained = resolve;
              })
            : Promise.resolve();
        this.#closing = drained
            .then(() => nativeFs._close(fd))
            .finally(() => this.#resource?.emitDestroy());
        this.emit("close");
        return this.#closing;
    }

    readv(buffers, position) {
        return this.#use("readv", async (fd) => ({
            bytesRead: await vectorIO(fd, buffers, position, false),
            buffers,
        }));
    }

    writev(buffers, position) {
        return this.#use("writev", async (fd) => ({
            bytesWritten: await vectorIO(fd, buffers, position, true),
            buffers,
        }));
    }

    utimes(atime, mtime) {
        return this.#use("futimes", (fd) =>
            nativeFs._futimes(fd, timestamp(atime, "atime"), timestamp(mtime, "mtime"))
        );
    }

    createReadStream(options) {
        if (this.fd < 0) throw outOfRange("fd", ">= 0", this.fd);
        return getBuiltin("node:fs").createReadStream(null, { ...options, fd: this });
    }

    createWriteStream(options) {
        if (this.fd < 0) throw outOfRange("fd", ">= 0", this.fd);
        return getBuiltin("node:fs").createWriteStream(null, { ...options, fd: this });
    }

    readLines(options) {
        return getBuiltin("node:readline").createInterface({
            input: this.createReadStream(options),
            crlfDelay: Infinity,
        });
    }

    readableWebStream(options = {}) {
        if (this.fd < 0 || this.#webStreamUsed)
            throw codedError("ERR_INVALID_STATE", "FileHandle is closed or already in use");
        if (options.type !== undefined && options.type !== "bytes") {
            process.emitWarning(
                'A non-"bytes" options.type has no effect. A byte-oriented steam is always created.',
                "ExperimentalWarning"
            );
        }
        const { ReadableStream } = getBuiltin("node:stream/web");
        const handle = this;
        const autoClose = options.autoClose === true;
        let done = false;
        function finish(controller) {
            if (done) return;
            done = true;
            handle.off("close", onClose);
            if (controller) {
                const request = controller.byobRequest;
                controller.close();
                request?.respond(0);
            }
        }
        let onClose;
        const stream = new ReadableStream({
            type: "bytes",
            autoAllocateChunkSize: 16384,
            start(controller) {
                onClose = () => finish(controller);
                handle.once("close", onClose);
            },
            async pull(controller) {
                const request = controller.byobRequest;
                try {
                    const { bytesRead } = await handle.read(request.view);
                    if (done) return;
                    if (bytesRead) request.respond(bytesRead);
                    else {
                        if (autoClose) await handle.close();
                        finish(controller);
                    }
                } catch (error) {
                    finish();
                    if (autoClose) await handle.close();
                    throw error;
                }
            },
            cancel() {
                finish();
                if (autoClose) return handle.close();
            },
        });
        this.#webStreamUsed = true;
        return stream;
    }

    read(buffer, offset, length, position) {
        return this.#use("read", async (fd) => {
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
            }
            if (offset && typeof offset === "object") ({ offset, length, position } = offset);
            const view = asView(buffer, "buffer");
            const bounds = normalizeOffset(offset, length, view.length, buffer);
            const bytesRead = await nativeFs._read(
                fd,
                bounds.length,
                normalizePosition(position, bounds.length)
            );
            if (bytesRead.length > 0) view.set(bytesRead, bounds.offset);
            return { bytesRead: bytesRead.length, buffer };
        });
    }

    write(data, offset, length, position) {
        return this.#use("write", async (fd) => {
            if (typeof data === "string") {
                if (typeof offset === "string") {
                    length = offset;
                    offset = undefined;
                }
                validateEncoding(data, length);
                const bytes = codec.encodeString(
                    data,
                    typeof length === "string" ? length : "utf8"
                );
                const bytesWritten = await nativeFs._write(fd, bytes, normalizePosition(offset));
                return { bytesWritten, buffer: data };
            }
            if (offset && typeof offset === "object") ({ offset, length, position } = offset);
            if (!ArrayBuffer.isView(data))
                throw invalidArgType("buffer", "a string or an ArrayBuffer view", data);
            const view = asView(data, "buffer");
            const bounds = normalizeOffset(offset, length, view.length);
            const slice = view.subarray(bounds.offset, bounds.offset + bounds.length);
            const bytesWritten = await nativeFs._write(fd, slice, normalizePosition(position));
            return { bytesWritten, buffer: data };
        });
    }

    stat(options) {
        if (!(this instanceof FileHandle))
            return Promise.reject(
                codedError("ERR_INTERNAL_ASSERTION", "handle must be an instance of FileHandle")
            );
        return this.#use("fstat", async (fd) => {
            const data = await nativeFs._fstat(fd);
            return new Stats(data, options);
        });
    }

    sync() {
        return this.#use("fsync", async (fd) => {
            await nativeFs._fsync(fd);
        });
    }

    datasync() {
        return this.#use("fdatasync", async (fd) => {
            await nativeFs._fdatasync(fd);
        });
    }

    truncate(length = 0) {
        return this.#use("ftruncate", async (fd) => {
            await nativeFs._ftruncate(fd, Number(length) || 0);
        });
    }

    chmod(mode) {
        return this.#use("fchmod", async (fd) => {
            await nativeFs._fchmod(fd, modeBits(mode));
        });
    }

    chown(uid, gid) {
        return this.#use("fchown", async (fd) => {
            await nativeFs._fchown(fd, owner(uid, "uid"), owner(gid, "gid"));
        });
    }

    readFile(options) {
        return this.#use("readFile", async (fd) => {
            const encoding = optionEncoding(options, null);
            checkAbort(options?.signal);
            const stat = await nativeFs._fstat(fd);
            if (stat.size > 0x7fffffff)
                throw codedError("ERR_FS_FILE_TOO_LARGE", "File size exceeds 2 GiB", RangeError);
            checkAbort(options?.signal);
            const chunks = [];
            let total = 0;
            for (;;) {
                const bytes = await nativeFs._read(fd, 64 * 1024, -1);
                checkAbort(options?.signal);
                if (bytes.length === 0) break;
                const chunk = bufferFromBytes(bytes);
                chunks.push(chunk);
                total += chunk.length;
            }
            const output = Buffer.concat(chunks, total);
            if (!encoding || encoding === "buffer") return output;
            return codec.decodeBytes(output, encoding);
        });
    }

    writeFile(data, options) {
        return this.#use("writeFile", async (fd) => {
            const encoding = optionEncoding(options, "utf8");
            const signal = options?.signal;
            const path = this._path;
            checkAbort(signal);
            async function writeChunk(chunk) {
                if (typeof chunk !== "string" && !ArrayBuffer.isView(chunk))
                    throw invalidArgType("data", "a string or an ArrayBuffer view", chunk);
                const bytes =
                    typeof chunk === "string"
                        ? codec.encodeString(chunk, encoding)
                        : asView(chunk, "data");
                let written = 0;
                while (written < bytes.length) {
                    checkAbort(signal);
                    const count = await nativeFs._write(
                        fd,
                        bytes.subarray(written, written + 512 * 1024),
                        -1
                    );
                    if (!count)
                        throw platformError("EIO", "write returned zero bytes", "write", path);
                    written += count;
                    checkAbort(signal);
                }
            }
            if (
                typeof data !== "string" &&
                !ArrayBuffer.isView(data) &&
                (data?.[Symbol.iterator] || data?.[Symbol.asyncIterator])
            ) {
                for await (const chunk of data) await writeChunk(chunk);
            } else await writeChunk(data);
        });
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
