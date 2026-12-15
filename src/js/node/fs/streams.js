import { FileHandle, abortError } from "./handle.js";
import { outOfRange, codedError } from "../errors.js";
import { validateInteger } from "../validators.js";
import * as fs from "./sync.js";
import { process } from "../process.js";
import codec from "../../codec.js";
import { Buffer } from "../buffer.js";
import EventEmitter from "../events.js";
import { getBuiltin } from "../../registry.js";
import { toPath } from "./common.js";
function dirnameOf(path) {
    const normalized = String(path).replace(/\/+$/, "");
    const index = normalized.lastIndexOf("/");
    if (index < 0) return ".";
    if (index === 0) return "/";
    return normalized.slice(0, index);
}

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

export class Utf8Stream extends EventEmitter {
    constructor(options) {
        super();
        options = options && typeof options === "object" ? options : {};
        const fdOption = options.fd;
        this.file =
            options.file !== undefined
                ? toPath(options.file)
                : typeof fdOption === "string"
                  ? toPath(fdOption)
                  : null;
        this.fd = typeof fdOption === "number" ? fdOption : -1;
        this.mode = options.mode === undefined ? 0o666 : Number(options.mode);
        this.minLength = options.minLength === undefined ? 0 : Number(options.minLength);
        this.maxLength = options.maxLength === undefined ? 0 : Number(options.maxLength);
        this.writing = false;
        this.sync = Boolean(options.sync);
        this.fsync = Boolean(options.fsync);
        this.append = options.append !== false;
        this.periodicFlush =
            options.periodicFlush === undefined ? 0 : Number(options.periodicFlush);
        this.contentMode = options.contentMode === undefined ? 0o666 : Number(options.contentMode);
        this.mkdir = Boolean(options.mkdir);
        this._pending = Buffer.alloc(0);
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
            process.stdout.write(Buffer.from(bytes));
            return;
        }
        if (this.fd === 2) {
            process.stderr.write(Buffer.from(bytes));
            return;
        }
        if (this.fd < 0) return;
        let written = 0;
        while (written < bytes.length) {
            written += fs.writeSync(this.fd, bytes, written, bytes.length - written, null);
        }
    }

    _flushPendingSync() {
        if (this._pending.length > 0) {
            this._writeBytesSync(this._pending);
            this._pending = Buffer.alloc(0);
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
        const bytes =
            typeof data === "string" ? codec.encodeString(data, "utf8") : codec.bytesFrom(data);
        const combined = Buffer.concat([this._pending, Buffer.from(bytes)]);
        const completeLength = utf8CompleteLength(combined);
        this._pending = Buffer.from(combined.subarray(completeLength));
        const complete = combined.subarray(0, completeLength);
        if (this.maxLength > 0 && complete.length >= this.maxLength) {
            this._pending = Buffer.alloc(0);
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
            try {
                fs.closeSync(this.fd);
            } catch (_) {}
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
                try {
                    fs.closeSync(this.fd);
                } catch (_) {}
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
            try {
                fs.closeSync(this.fd);
            } catch (_) {}
            this.fd = -1;
        }
    }
}

export function fileStreams(promises) {
    const { Readable, Writable, addAbortSignal } = getBuiltin("node:stream");
    function attach(stream, options, handle) {
        if (handle && options.fs)
            throw codedError(
                "ERR_METHOD_NOT_IMPLEMENTED",
                "The FileHandle with fs method is not implemented"
            );
        if (options.signal !== undefined)
            addAbortSignal(options.signal, stream, { error: () => abortError(options.signal) });
        if (handle) {
            const stop = () => stream.destroy();
            handle.once("close", stop);
            stream.once("close", () => handle.off("close", stop));
            return () => handle.off("close", stop);
        }
    }

    function createReadStream(file, options) {
        return new ReadStream(file, options);
    }
    function createWriteStream(file, options) {
        return new WriteStream(file, options);
    }

    function ReadStream(file, options = {}) {
        if (!(this instanceof ReadStream)) return new ReadStream(file, options);
        options = options || {};
        const supplied = options.fd instanceof FileHandle;
        const path = supplied ? undefined : toPath(file);
        const highWaterMark =
            Number(options.highWaterMark) > 0 ? Number(options.highWaterMark) : 64 * 1024;
        const autoClose = options.autoClose !== false;
        const start = options.start === undefined ? null : Number(options.start);
        const end = options.end === undefined ? null : Number(options.end);
        if (start !== null) validateInteger(options.start, "start", 0);
        if (end !== null && end !== Infinity) validateInteger(options.end, "end", 0);
        if (start !== null && end !== null && start > end)
            throw outOfRange("start", "<= end", start);
        let offset = start;
        let pumping = false;
        let ended = false;
        let handle = supplied ? options.fd : null;
        let destroyed = false;
        let detach;

        const stream = this;
        Readable.call(stream, {
            emitClose: options.emitClose,
            highWaterMark,
            read() {
                pump();
            },
        });
        stream.path = path;
        stream.fd = handle?.fd ?? null;
        stream.pending = !supplied;
        stream.bytesRead = 0;
        if (options.encoding) stream.setEncoding(options.encoding);

        detach = attach(stream, options, handle);
        const openPromise = supplied
            ? Promise.resolve(handle)
            : promises.open(path, options.flags || "r", options.mode);
        openPromise.then(
            (opened) => {
                handle = opened;
                stream.fd = opened.fd;
                stream.pending = false;
                if (destroyed) {
                    if (autoClose) opened.close().catch(() => {});
                    return;
                }
                if (!supplied) {
                    stream.emit("open", opened.fd);
                    stream.emit("ready");
                }
                pump();
            },
            (error) => {
                stream.pending = false;
                stream.destroy(error);
            }
        );

        async function pump() {
            if (pumping || ended || destroyed || !handle) return;
            pumping = true;
            try {
                for (;;) {
                    if (ended || destroyed) break;
                    const position = offset;
                    const remaining =
                        end === null ? Infinity : end - (offset ?? stream.bytesRead) + 1;
                    if (remaining <= 0) {
                        ended = true;
                        stream.push(null);
                        break;
                    }
                    const size = Math.min(highWaterMark, remaining);
                    const buffer = Buffer.allocUnsafe(size);
                    const result = await handle.read(buffer, 0, size, position);
                    if (destroyed) break;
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
            detach?.();
            const finish = () => callback(error);
            if (handle && autoClose) {
                handle.close().then(finish, (err) => callback(error || err));
            } else {
                finish();
            }
        };

        stream.on("close", () => {
            destroyed = true;
        });

        return stream;
    }

    function WriteStream(file, options = {}) {
        if (!(this instanceof WriteStream)) return new WriteStream(file, options);
        options = options || {};
        const supplied = options.fd instanceof FileHandle;
        const path = supplied ? undefined : toPath(file);
        const autoClose = options.autoClose !== false;
        let handle = supplied ? options.fd : null;
        let destroyed = false;
        let detach;
        let position = options.start ?? null;
        if (position !== null) validateInteger(position, "start", 0);
        const stream = this;
        Writable.call(stream, {
            emitClose: options.emitClose,
            highWaterMark: options.highWaterMark,
            decodeStrings: options.decodeStrings !== false,
            write(chunk, encoding, callback) {
                async function writeAll() {
                    const opened = handle || (await openPromise);
                    const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
                    let written = 0;
                    while (written < bytes.byteLength) {
                        const result = await opened.write(
                            bytes,
                            written,
                            bytes.byteLength - written,
                            position
                        );
                        if (!result.bytesWritten) throw new Error("write returned zero bytes");
                        written += result.bytesWritten;
                        stream.bytesWritten += result.bytesWritten;
                        if (position !== null) position += result.bytesWritten;
                    }
                }
                writeAll().then(() => callback(), callback);
            },
            final(callback) {
                if (autoClose) {
                    detach?.();
                    openPromise.then((opened) => opened.close()).then(() => callback(), callback);
                } else {
                    callback();
                }
            },
            destroy(error, callback) {
                destroyed = true;
                detach?.();
                if (handle && autoClose) {
                    handle.close().then(
                        () => callback(error),
                        () => callback(error)
                    );
                } else {
                    callback(error);
                }
            },
        });
        stream.path = path;
        stream.fd = handle?.fd ?? null;
        stream.pending = !supplied;
        stream.bytesWritten = 0;

        detach = attach(stream, options, handle);
        const openPromise = supplied
            ? Promise.resolve(handle)
            : promises.open(path, options.flags || "w", options.mode);
        openPromise.then(
            (opened) => {
                handle = opened;
                stream.fd = opened.fd;
                stream.pending = false;
                if (destroyed) {
                    if (autoClose) opened.close().catch(() => {});
                    return;
                }
                if (!supplied) {
                    stream.emit("open", opened.fd);
                    stream.emit("ready");
                }
            },
            (error) => {
                stream.pending = false;
                stream.destroy(error);
            }
        );

        return stream;
    }

    for (const [Type, Base] of [
        [ReadStream, Readable],
        [WriteStream, Writable],
    ]) {
        Object.setPrototypeOf(Type.prototype, Base.prototype);
        Object.setPrototypeOf(Type, Base);
        Type.prototype.close = function close(callback) {
            if (callback) this.once("close", callback);
            if (Type === WriteStream) this.end();
            else this.destroy();
        };
    }

    return {
        ReadStream,
        WriteStream,
        FileReadStream: ReadStream,
        FileWriteStream: WriteStream,
        createReadStream,
        createWriteStream,
    };
}
