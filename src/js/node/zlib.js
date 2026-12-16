import { codedError, invalidArgType, outOfRange } from "./errors.js";
import { validateFunction } from "./validators.js";
import { resolveOptions, number } from "./zlib/options.js";
import { constants, codes } from "./zlib/constants.js";
import native from "njs:native/zlib";
import { Buffer, bufferModule } from "./buffer.js";
const { kMaxLength } = bufferModule;
import { Transform } from "./stream/index.js";
const empty = new Uint8Array();
const flushFlag = Symbol("flush");
function normalizeError(error) {
    if (Object.prototype.propertyIsEnumerable.call(error, "message"))
        Object.defineProperty(error, "message", { enumerable: false });
    const Type =
        error.code === "ERR_BUFFER_TOO_LARGE"
            ? RangeError
            : error.code === "ERR_TRAILING_JUNK_AFTER_STREAM_END"
              ? TypeError
              : Error;
    if (error instanceof Type) return error;
    return Object.assign(new Type(error.message), error);
}
function bytesFrom(data, options) {
    if (typeof data === "string")
        return Buffer.from(data, options?.encoding === "buffer" ? undefined : options?.encoding);
    if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer)
        return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
        if (data.byteOffset + data.byteLength > data.buffer.byteLength)
            throw outOfRange("length", "within the input buffer", data.byteLength);
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    throw invalidArgType(
        "buffer",
        ["string", "Buffer", "TypedArray", "DataView", "ArrayBuffer"],
        data
    );
}
function selected(data) {
    return data[0] === 31 && data[1] === 139 ? "gzip" : "deflate";
}
function asBuffer(bytes) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function checkTrailing(handle, config) {
    if (config.rejectGarbageAfterEnd && handle.hasTrailingData())
        throw codedError(
            "ERR_TRAILING_JUNK_AFTER_STREAM_END",
            "Trailing junk found after the end of the compressed stream",
            TypeError
        );
}
function makeStreamClass(codec, operation, className) {
    function StreamClass(options) {
        if (!(this instanceof StreamClass)) return new StreamClass(options);
        const config = resolveOptions(codec, operation, options, kMaxLength);
        Transform.call(this, {
            highWaterMark: options?.highWaterMark,
            readableHighWaterMark: options?.readableHighWaterMark,
            writableHighWaterMark: options?.writableHighWaterMark,
        });
        this._config = config;
        this._level = config.level;
        this._strategy = config.strategy;
        this._chunkSize = config.chunkSize;
        this._outOffset = 0;
        this._native = codec === "auto" ? null : native.streamCreate(codec, operation, config);
        this._handle = { reset: () => this.reset() };
        this._prefix = null;
        this._pending = null;
        this._writing = false;
        this._emitted = false;
        this._closed = false;
        this.bytesWritten = 0;
    }
    class Methods extends Transform {
        _process(bytes, kind, finish) {
            if (!this._native) {
                if (this._prefix) {
                    bytes = Buffer.concat([this._prefix, bytes]);
                    this._prefix = null;
                }
                if (bytes.length < 2 && !finish) {
                    this._prefix = bytes;
                    return [];
                }
                this._native = native.streamCreate(selected(bytes), operation, this._config);
            }
            const handle = this._native;
            const chunks = finish ? handle.finish(kind) : handle.process(bytes, kind);
            this.bytesWritten = handle.bytesWritten();
            checkTrailing(handle, this._config);
            return chunks;
        }
        _processChunk(input, kind) {
            if (this._outOffset > this._chunkSize)
                throw outOfRange("offset", "<= " + this._chunkSize, this._outOffset);
            const bytes = bytesFrom(input);
            const chunks = [];
            try {
                chunks.push(...this._process(bytes, 0, false));
                while (this._native?.hasPendingOutput())
                    chunks.push(...this._process(empty, 0, false));
                if (this._prefix) {
                    const prefix = this._prefix;
                    this._prefix = null;
                    this._native = native.streamCreate(selected(prefix), operation, this._config);
                    chunks.push(...this._process(prefix, 0, false));
                }
                chunks.push(...this._process(empty, kind, true));
                return Buffer.concat(chunks);
            } catch (error) {
                throw normalizeError(error);
            } finally {
                this._closeHandle();
            }
        }
        _read(size) {
            if (this._pending) this._drain();
            else super._read(size);
        }
        _drain() {
            const pending = this._pending;
            if (!pending || pending.draining) return;
            pending.draining = true;
            try {
                while (!this.destroyed) {
                    while (pending.index < pending.chunks.length) {
                        const bytes = pending.chunks[pending.index++];
                        this._emitted = true;
                        if (!this.push(asBuffer(bytes)) || this.destroyed) return;
                    }
                    if (!this._native?.hasPendingOutput()) break;
                    pending.chunks = this._process(empty, 0, false);
                    pending.index = 0;
                }
                if (
                    !this.destroyed &&
                    this._native?.hasTrailingData() &&
                    codec !== "gzip" &&
                    codec !== "auto" &&
                    codec !== "zstd"
                )
                    this.push(null);
            } catch (error) {
                this._pending = null;
                pending.callback(normalizeError(error));
                return;
            } finally {
                pending.draining = false;
            }
            this._pending = null;
            pending.callback();
        }
        _work(bytes, kind, finish, callback) {
            this._writing = true;
            process.nextTick(() => {
                this._writing = false;
                if (this.destroyed) {
                    callback(
                        codedError(
                            "ERR_STREAM_DESTROYED",
                            "Cannot call write after a stream was destroyed"
                        )
                    );
                    return;
                }
                let chunks;
                try {
                    if (finish && this._prefix) {
                        const prefix = this._prefix;
                        this._prefix = null;
                        this._native = native.streamCreate(
                            selected(prefix),
                            operation,
                            this._config
                        );
                        this._process(prefix, 0, false);
                    }
                    chunks = this._process(bytes, kind, finish);
                } catch (error) {
                    callback(normalizeError(error));
                    return;
                }
                this._pending = { chunks, index: 0, callback };
                this._drain();
            });
        }
        _transform(chunk, encoding, callback) {
            let kind = chunk[flushFlag] ?? this._config.flush;
            if (
                operation === "compress" &&
                this.writableEnded &&
                this.writableLength === chunk.byteLength &&
                this._config.maxFlush === 5 &&
                this._config.finishFlush === constants.Z_FINISH
            )
                kind = constants.Z_FINISH;
            this._work(chunk, kind, false, callback);
        }
        _flush(callback) {
            this._work(empty, this._config.finishFlush, true, callback);
        }
        flush(kind, callback) {
            if (typeof kind === "function") {
                callback = kind;
                kind = undefined;
            }
            if (callback !== undefined) validateFunction(callback, "callback");
            const flag = number(
                kind,
                "kind",
                0,
                this._config.maxFlush,
                this._config.maxFlush === 5 ? 3 : 1
            );
            if (this.writableFinished) {
                if (callback) process.nextTick(callback);
                return;
            }
            if (this.writableEnded) {
                if (callback) this.once("end", callback);
                return;
            }
            const chunk = Buffer.alloc(0);
            chunk[flushFlag] = flag;
            this.write(chunk, callback);
        }
        params(level, strategy, callback) {
            number(level, "level", -1, 9);
            number(strategy, "strategy", 0, 4);
            validateFunction(callback, "callback");
            if (level === this._level && strategy === this._strategy)
                return process.nextTick(callback);
            this.flush(constants.Z_SYNC_FLUSH, (error) => {
                if (error || this.destroyed)
                    return callback(
                        error ??
                            codedError(
                                "ERR_STREAM_DESTROYED",
                                "Cannot call params after a stream was destroyed"
                            )
                    );
                try {
                    if (operation === "compress") this._native.params(level, strategy);
                    this._level = level;
                    this._strategy = strategy;
                } catch (error) {
                    callback(error);
                    return;
                }
                callback();
            });
        }
        reset() {
            if (this._writing || this._pending)
                throw new Error("Cannot reset zlib stream while a write is in progress");
            if (this._closed) throw codedError("ERR_INVALID_STATE", "zlib binding closed");
            if (
                this._emitted &&
                operation === "compress" &&
                (codec === "gzip" || codec === "zstd") &&
                !this._native.ended()
            ) {
                this.destroy(
                    codedError(
                        "ERR_ZLIB_INCOMPLETE_FRAME",
                        "Cannot reset an incomplete compressed frame"
                    )
                );
                return;
            }
            this._native?.close();
            this._native =
                codec === "auto" ? null : native.streamCreate(codec, operation, this._config);
            this._prefix = null;
            this._emitted = false;
            this.bytesWritten = 0;
        }
        close(callback) {
            if (typeof callback === "function") {
                if (this.closed) process.nextTick(callback);
                else this.once("close", callback);
            }
            this.destroy();
        }
        _closeHandle() {
            this._native?.close();
            this._native = null;
            this._handle = null;
            this._closed = true;
        }
        _destroy(error, callback) {
            this._closeHandle();
            this._pending = null;
            callback(error);
        }
    }
    StreamClass.prototype = Methods.prototype;
    StreamClass.prototype.constructor = StreamClass;
    Object.setPrototypeOf(StreamClass, Transform);
    Object.defineProperty(StreamClass, "name", { value: className });
    return StreamClass;
}
function crc32(data, value = 0) {
    if (!Number.isInteger(value)) throw invalidArgType("value", "an integer", value);
    return native.crc32(bytesFrom(data), value >>> 0);
}
const zlib = { crc32 };
Object.defineProperties(zlib, {
    constants: { value: Object.freeze(constants), enumerable: true },
    codes: { value: Object.freeze(codes), enumerable: true },
});
for (const [name, codec, operation] of [
    ["Deflate", "deflate", "compress"],
    ["DeflateRaw", "raw", "compress"],
    ["Gzip", "gzip", "compress"],
    ["Inflate", "deflate", "decompress"],
    ["InflateRaw", "raw", "decompress"],
    ["Gunzip", "gzip", "decompress"],
    ["Unzip", "auto", "decompress"],
    ["BrotliCompress", "brotli", "compress"],
    ["BrotliDecompress", "brotli", "decompress"],
    ["ZstdCompress", "zstd", "compress"],
    ["ZstdDecompress", "zstd", "decompress"],
]) {
    const Type = makeStreamClass(codec, operation, name);
    zlib[name] = Type;
    const method = name[0].toLowerCase() + name.slice(1);
    zlib["create" + name] = (options) => new Type(options);
    zlib[method + "Sync"] = (input, options) => {
        const data = bytesFrom(input, options);
        const engine = new Type(options);
        const buffer = engine._processChunk(data, engine._config.finishFlush);
        return options?.info ? { buffer, engine } : buffer;
    };
    zlib[method] = (input, options, callback) => {
        if (typeof options === "function") {
            callback = options;
            options = undefined;
        }
        validateFunction(callback, "callback");
        const data = bytesFrom(input, options);
        const config = resolveOptions(codec, operation, options, kMaxLength);
        if (!native.processAsync || options?.info) {
            const engine = new Type(options);
            process.nextTick(() => {
                let buffer;
                try {
                    buffer = engine._processChunk(data, config.finishFlush);
                } catch (error) {
                    callback(error);
                    return;
                }
                callback(null, options?.info ? { buffer, engine } : buffer);
            });
            return;
        }
        native
            .processAsync(codec === "auto" ? selected(data) : codec, operation, config, data)
            .then(
                (bytes) => callback(null, asBuffer(bytes)),
                (err) => callback(normalizeError(err))
            );
    };
}
// Node exposes the zlib and zstd constants as own properties of the module as
// well as through `zlib.constants`; Brotli constants stay constants-only.
for (const name of Object.keys(constants)) {
    if (name.startsWith("BROTLI_")) continue;
    if (!(name in zlib)) Object.defineProperty(zlib, name, { value: constants[name] });
}

export default zlib;
