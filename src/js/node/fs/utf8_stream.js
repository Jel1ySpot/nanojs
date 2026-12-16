// Adapted from Node.js v24.24.0 lib/internal/streams/fast-utf8-stream.js (MIT; see ../LICENSE.node).
// Derived from SonicBoom, copyright (c) 2017 Matteo Collina.
import { getBuiltin } from "../../registry.js";
import { path } from "../../core.js";
import { Buffer } from "../buffer.js";
import EventEmitter from "../events.js";
import { codes } from "../stream/errors.js";
import { ArrayPrototypePush, MathMax, SymbolDispose } from "../../streams/intrinsics.js";
import {
    validateBoolean,
    validateFunction,
    validateObject,
    validateOneOf,
    validateString,
    validateUint32,
} from "../validators.js";
const { ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE, ERR_INVALID_STATE, ERR_OPERATION_FAILED } =
    codes;
const kEmptyObject = Object.freeze(Object.create(null));
const ArrayPrototypeUnshift = Function.prototype.call.bind(Array.prototype.unshift);
const isArrayBufferView = ArrayBuffer.isView;
import runtime from "njs:native/runtime";
const { sleep } = runtime;
const BUSY_WRITE_TIMEOUT = 100;
const kEmptyBuffer = Buffer.allocUnsafe(0);

const kMaxWrite = 16 * 1024;
const kContentModeBuffer = "buffer";
const kContentModeUtf8 = "utf8";
const kNullPrototype = { __proto__: null };
const kFlush = Symbol("kFlush");

const kFlushSyncIdle = 0;

const kFlushSyncRetry = 1;

const kFlushSyncInWriteEvent = 2;

const kFlushSyncInFlight = 3;

function isIgnorableFsyncError(err) {
    switch (err?.code) {
        case "EBADF":
        case "EINVAL":
        case "ENOTSUP":
        case "EOPNOTSUPP":
        case "EROFS":
            return true;
        default:
            return false;
    }
}

export class Utf8Stream extends EventEmitter {
    #len = 0;
    #fd = -1;
    #bufs = [];
    #lens = [];
    #writing = false;
    #ending = false;
    #reopening = false;
    #asyncDrainScheduled = false;
    #flushPending = 0;
    #flushInProgress = 0;
    #emittingFlush = false;
    #emittingWrite = false;
    #retryTimer = null;
    #hwm = 16387;
    #file = null;
    #destroyed = false;
    #minLength = 0;
    #maxLength = 0;
    #maxWrite = kMaxWrite;
    #opening = false;
    #periodicFlush = 0;
    #periodicFlushTimer = undefined;
    #sync = false;
    #fsync = false;
    #append = true;
    #mode = 0o666;
    #retryEAGAIN = () => true;
    #mkdir = false;
    #maxWriteRetries = 0;
    #writeRetries = 0;
    #writingBuf = "";
    #write;
    #flush;
    #flushSync;
    #actualWrite;
    #fsWriteSync;
    #fsWrite;
    #fs;

    constructor(options = kNullPrototype) {
        validateObject(options, "options");
        let { fd } = options;
        const {
            dest,
            minLength,
            maxLength,
            maxWrite,
            periodicFlush,
            sync,
            append = true,
            mkdir,
            retryEAGAIN,
            maxWriteRetries,
            fsync,
            contentMode = kContentModeUtf8,
            mode,

            fs: overrideFs = kEmptyObject,
        } = options;

        super();

        fd ??= dest;

        validateObject(overrideFs, "options.fs");
        this.#fs = { ...getBuiltin("node:fs"), ...overrideFs };
        validateFunction(this.#fs.write, "options.fs.write");
        validateFunction(this.#fs.writeSync, "options.fs.writeSync");
        validateFunction(this.#fs.fsync, "options.fs.fsync");
        validateFunction(this.#fs.fsyncSync, "options.fs.fsyncSync");
        validateFunction(this.#fs.close, "options.fs.close");
        validateFunction(this.#fs.open, "options.fs.open");
        validateFunction(this.#fs.mkdir, "options.fs.mkdir");
        validateFunction(this.#fs.mkdirSync, "options.fs.mkdirSync");

        this.#hwm = MathMax(minLength || 0, this.#hwm);
        this.#minLength = minLength || 0;
        this.#maxLength = maxLength || 0;
        this.#maxWrite = maxWrite || kMaxWrite;
        this.#periodicFlush = periodicFlush || 0;
        this.#sync = sync || false;
        this.#fsync = fsync || false;
        this.#append = append || false;
        this.#mode = mode;
        this.#retryEAGAIN = retryEAGAIN || (() => true);
        this.#mkdir = mkdir || false;
        this.#maxWriteRetries = maxWriteRetries || 0;

        validateUint32(this.#hwm, "options.hwm");
        validateUint32(this.#minLength, "options.minLength");
        validateUint32(this.#maxLength, "options.maxLength");
        validateUint32(this.#maxWrite, "options.maxWrite");
        validateUint32(this.#periodicFlush, "options.periodicFlush");
        validateUint32(this.#maxWriteRetries, "options.maxWriteRetries");
        validateBoolean(this.#sync, "options.sync");
        validateBoolean(this.#fsync, "options.fsync");
        validateBoolean(this.#append, "options.append");
        validateBoolean(this.#mkdir, "options.mkdir");
        validateFunction(this.#retryEAGAIN, "options.retryEAGAIN");
        validateOneOf(contentMode, "options.contentMode", [kContentModeBuffer, kContentModeUtf8]);

        if (contentMode === kContentModeBuffer) {
            this.#writingBuf = kEmptyBuffer;
            this.#write = (...args) => this.#writeBuffer(...args);
            this.#flush = (...args) => this.#flushBuffer(...args);
            this.#flushSync = (...args) => this.#flushBufferSync(...args);
            this.#actualWrite = (...args) => this.#actualWriteBuffer(...args);
            this.#fsWriteSync = () => this.#fs.writeSync(this.#fd, this.#writingBuf);
            this.#fsWrite = () =>
                this.#fs.write(this.#fd, this.#writingBuf, (...args) => {
                    return this.#release(...args);
                });
        } else {
            this.#writingBuf = "";
            this.#write = (...args) => this.#writeUtf8(...args);
            this.#flush = (...args) => this.#flushUtf8(...args);
            this.#flushSync = (...args) => this.#flushSyncUtf8(...args);
            this.#actualWrite = (...args) => this.#actualWriteUtf8(...args);
            this.#fsWriteSync = () => this.#fs.writeSync(this.#fd, this.#writingBuf, "utf8");
            this.#fsWrite = () =>
                this.#fs.write(this.#fd, this.#writingBuf, "utf8", (...args) => {
                    return this.#release(...args);
                });
        }

        if (typeof fd === "number") {
            this.#fd = fd;
            process.nextTick(() => this.emit("ready"));
        } else if (typeof fd === "string") {
            this.#openFile(fd);
        } else {
            throw new ERR_INVALID_ARG_TYPE("fd", ["number", "string"], fd);
        }
        if (this.#minLength >= this.#maxWrite) {
            throw new ERR_INVALID_ARG_VALUE.RangeError(
                "minLength",
                this.#minLength,
                `should be smaller than maxWrite (${this.#maxWrite})`
            );
        }

        this.on("newListener", (name) => {
            if (name === "drain") {
                this.#asyncDrainScheduled = false;
            }
        });

        if (this.#periodicFlush !== 0) {
            this.#periodicFlushTimer = setInterval(() => {
                if (this.#flushPending === 0 && this.#flushInProgress === 0) {
                    this.flush();
                }
            }, this.#periodicFlush);
            this.#periodicFlushTimer.unref();
        }
    }

    write(data) {
        return this.#write(data);
    }

    flush(cb = function (_err) {}) {
        this.#flush(cb);
    }

    flushSync() {
        return this.#flushSync();
    }

    reopen(file) {
        if (this.#destroyed) {
            throw new ERR_INVALID_STATE("Utf8Stream is destroyed");
        }

        if (this.#opening) {
            this.once("ready", () => {
                if (!this.#destroyed) this.reopen(file);
            });
            return;
        }

        if (this.#ending) {
            return;
        }

        if (!this.#file) {
            throw new ERR_OPERATION_FAILED(
                "Unable to reopen a file descriptor, you must pass a file to SonicBoom"
            );
        }

        if (file) {
            this.#file = file;
        }
        this.#reopening = true;

        if (this.#writing) {
            return;
        }

        const fd = this.#fd;
        this.once("ready", () => {
            if (fd !== this.#fd) {
                this.#fs.close(fd, (err) => {
                    if (err) {
                        return this.emit("error", err);
                    }
                });
            }
        });

        this.#openFile(this.#file);
    }

    end() {
        if (this.#destroyed) {
            throw new ERR_INVALID_STATE("Utf8Stream is destroyed");
        }

        if (this.#opening) {
            this.once("ready", () => {
                if (!this.#destroyed) this.end();
            });
            return;
        }

        if (this.#ending) {
            return;
        }

        this.#ending = true;

        if (this.#writing) {
            return;
        }

        if (this.#len > 0 && this.#fd >= 0) {
            this.#actualWrite();
        } else {
            this.#finishEnding();
        }
    }

    destroy() {
        if (this.#destroyed) {
            return;
        }
        const opening = this.#opening;
        this.#actualClose();
        if (opening && this.#flushPending > 0) {
            this.emit("error", new ERR_INVALID_STATE("Utf8Stream is destroyed"));
        }
    }

    get mode() {
        return this.#mode;
    }

    get file() {
        return this.#file;
    }

    get fd() {
        return this.#fd;
    }

    get minLength() {
        return this.#minLength;
    }

    get maxLength() {
        return this.#maxLength;
    }

    get writing() {
        return this.#writing;
    }

    get sync() {
        return this.#sync;
    }

    get fsync() {
        return this.#fsync;
    }

    get append() {
        return this.#append;
    }

    get periodicFlush() {
        return this.#periodicFlush;
    }

    get contentMode() {
        return this.#writingBuf instanceof Buffer ? kContentModeBuffer : kContentModeUtf8;
    }

    get mkdir() {
        return this.#mkdir;
    }

    [SymbolDispose]() {
        this.destroy();
    }

    #release(err, n) {
        if (err) {
            const isRetryableErr = err.code === "EAGAIN" || err.code === "EBUSY";
            if (isRetryableErr) {
                this.#writeRetries++;
            }
            const retriesExhausted =
                this.#maxWriteRetries > 0 && this.#writeRetries > this.#maxWriteRetries;

            if (
                isRetryableErr &&
                !retriesExhausted &&
                this.#retryEAGAIN(err, this.#writingBuf.length, this.#len - this.#writingBuf.length)
            ) {
                if (this.#sync) {
                    try {
                        sleep(BUSY_WRITE_TIMEOUT);
                        this.#release(undefined, 0);
                    } catch (err) {
                        this.#release(err);
                    }
                } else {
                    this.#retryTimer = setTimeout(() => {
                        this.#retryTimer = null;
                        this.#fsWrite();
                    }, BUSY_WRITE_TIMEOUT);
                }
            } else {
                this.#writing = false;

                this.emit("error", err);
            }
            return;
        }

        if (n > 0) {
            this.#writeRetries = 0;
        }

        const releasedBufObj = releaseWritingBuf(this.#writingBuf, this.#len, n);
        this.#len = releasedBufObj.len;
        this.#writingBuf = releasedBufObj.writingBuf;

        this.#emittingWrite = true;
        try {
            this.emit("write", n);
        } finally {
            this.#emittingWrite = false;
        }

        if (this.#writingBuf.length) {
            if (!this.#sync) {
                this.#fsWrite();
                return;
            }

            try {
                do {
                    const n = this.#fsWriteSync();
                    const releasedBufObj = releaseWritingBuf(this.#writingBuf, this.#len, n);
                    this.#len = releasedBufObj.len;
                    this.#writingBuf = releasedBufObj.writingBuf;
                } while (this.#writingBuf.length);
            } catch (err) {
                this.#release(err);
                return;
            }
        }

        if (this.#destroyed) {
            this.#writing = false;
            if (this.#flushPending > 0) {
                if (this.#len === 0) {
                    this.#scheduleDrain();
                } else {
                    this.emit("error", new ERR_INVALID_STATE("Utf8Stream is destroyed"));
                }
            }
            return;
        }

        if (this.#fsync) {
            this.#fs.fsyncSync(this.#fd);
        }

        const len = this.#len;
        if (this.#reopening) {
            this.#writing = false;
            this.#reopening = false;
            this.reopen();
        } else if (len > 0 && (len > this.#minLength || this.#flushPending)) {
            this.#actualWrite();
        } else if (this.#ending) {
            if (len > 0) {
                this.#actualWrite();
            } else {
                this.#writing = false;
                this.#finishEnding();
            }
        } else {
            this.#writing = false;
            this.#scheduleDrain();
        }
    }

    #openFile(file) {
        this.#opening = true;
        this.#writing = true;
        this.#asyncDrainScheduled = false;

        const fileOpened = (err, fd) => {
            if (err) {
                this.#reopening = false;
                this.#writing = false;
                this.#opening = false;

                if (this.#sync) {
                    process.nextTick(() => {
                        if (this.listenerCount("error") > 0) {
                            this.emit("error", err);
                        }
                    });
                } else {
                    this.emit("error", err);
                }
                return;
            }

            const reopening = this.#reopening;

            this.#fd = fd;
            this.#file = file;
            this.#reopening = false;
            this.#opening = false;
            this.#writing = false;

            if (this.#sync) {
                process.nextTick(() => this.emit("ready"));
            } else {
                this.emit("ready");
            }

            if (this.#destroyed) {
                return;
            }

            if (!this.#writing && (this.#len > this.#minLength || this.#flushPending)) {
                this.#actualWrite();
            } else if (reopening && !this.#writing) {
                process.nextTick(() => this.#emitDrain());
            }
        };

        const flags = this.#append ? "a" : "w";
        const mode = this.#mode;

        if (this.#sync) {
            try {
                if (this.#mkdir) this.#fs.mkdirSync(path.dirname(file), { recursive: true });
                const fd = this.#fs.openSync(file, flags, mode);
                fileOpened(null, fd);
            } catch (err) {
                fileOpened(err);
                throw err;
            }
        } else if (this.#mkdir) {
            this.#fs.mkdir(path.dirname(file), { recursive: true }, (err) => {
                if (err) return fileOpened(err);
                this.#fs.open(file, flags, mode, fileOpened);
            });
        } else {
            this.#fs.open(file, flags, mode, fileOpened);
        }
    }

    #scheduleDrain() {
        if (this.#sync) {
            if (!this.#asyncDrainScheduled) {
                this.#asyncDrainScheduled = true;
                process.nextTick(() => this.#emitDrain());
            }
        } else {
            this.#emitDrain();
        }
    }

    #emitDrain() {
        this.#asyncDrainScheduled = false;
        if (this.#writing) return;
        this.#emitFlush();
        if (this.#writing || this.#destroyed) return;
        const hasListeners = this.listenerCount("drain") > 0;
        if (!hasListeners) return;
        this.emit("drain");
    }

    #finishEnding() {
        if (!this.#ending || this.#writing || this.#destroyed) return;
        if (this.#len > 0) {
            this.#actualWrite();
            return;
        }
        if (this.#flushPending > 0) this.#emitFlush();
        if (
            this.#flushPending === 0 &&
            this.#flushInProgress === 0 &&
            !this.#writing &&
            this.#len === 0
        ) {
            this.#actualClose();
        }
    }

    #emitFlush() {
        if (this.#emittingFlush) return;
        this.#emittingFlush = true;
        try {
            this.emit(kFlush);
        } finally {
            this.#emittingFlush = false;
        }
    }

    #actualClose() {
        if (this.#destroyed) return;

        if (this.#fd === -1) {
            this.#destroyed = true;
            this.once("ready", () => {
                this.#destroyed = false;
                this.#actualClose();
            });
            return;
        }

        if (this.#periodicFlushTimer !== undefined) {
            clearInterval(this.#periodicFlushTimer);
        }

        this.#destroyed = true;
        this.#bufs = [];
        this.#lens = [];

        const done = (err) => {
            if (err) {
                this.emit("error", err);
                return;
            }

            if (this.#ending && !this.#writing) {
                this.emit("finish");
            }
            this.emit("close");
        };

        const closeWrapped = () => {
            if (this.#fd !== 1 && this.#fd !== 2) {
                this.#fs.close(this.#fd, done);
            } else {
                done();
            }
        };

        try {
            this.#fs.fsync(this.#fd, closeWrapped);
        } catch {}
    }

    #actualWriteBuffer() {
        this.#writing = true;
        this.#writingBuf = this.#writingBuf.length
            ? this.#writingBuf
            : mergeBuf(this.#bufs.shift(), this.#lens.shift());

        if (this.#sync) {
            try {
                const written = this.#fs.writeSync(this.#fd, this.#writingBuf);
                this.#release(null, written);
            } catch (err) {
                this.#release(err);
            }
        } else {
            this.#writingBuf = Buffer.from(this.#writingBuf);
            this.#fs.write(this.#fd, this.#writingBuf, (...args) => this.#release(...args));
        }
    }

    #actualWriteUtf8() {
        this.#writing = true;
        this.#writingBuf ||= this.#bufs.shift() || "";

        if (this.#sync) {
            try {
                const written = this.#fs.writeSync(this.#fd, this.#writingBuf, "utf8");
                this.#release(null, written);
            } catch (err) {
                this.#release(err);
            }
        } else {
            this.#fs.write(this.#fd, this.#writingBuf, "utf8", (...args) => this.#release(...args));
        }
    }

    #beginFlushSync() {
        if (this.#destroyed) {
            throw new ERR_INVALID_STATE("Utf8Stream is destroyed");
        }

        if (this.#fd < 0) {
            throw new ERR_INVALID_STATE("Invalid file descriptor");
        }

        if (!this.#writing || this.#opening) {
            return kFlushSyncIdle;
        }

        if (this.#retryTimer !== null) {
            clearTimeout(this.#retryTimer);
            this.#retryTimer = null;
            return kFlushSyncRetry;
        }

        if (this.#emittingWrite) {
            return kFlushSyncInWriteEvent;
        }

        return kFlushSyncInFlight;
    }

    #endFlushSyncRetry() {
        this.#writing = false;
        process.nextTick(() => {
            if (this.#destroyed || this.#writing) return;
            if (this.#reopening) {
                this.#reopening = false;
                this.reopen();
            } else if (this.#ending) {
                this.#finishEnding();
            } else if (this.#len > 0 && (this.#len > this.#minLength || this.#flushPending)) {
                this.#actualWrite();
            } else {
                this.#emitDrain();
            }
        });
    }

    #flushBufferSync() {
        const state = this.#beginFlushSync();

        if (state !== kFlushSyncInFlight && this.#writingBuf.length > 0) {
            ArrayPrototypeUnshift(this.#bufs, [this.#writingBuf]);
            ArrayPrototypeUnshift(this.#lens, this.#writingBuf.length);
            this.#writingBuf = kEmptyBuffer;
        }

        try {
            let buf = kEmptyBuffer;
            while (this.#bufs.length || buf.length) {
                if (buf.length <= 0) {
                    buf = mergeBuf(this.#bufs[0], this.#lens[0]);
                }
                try {
                    const n = this.#fs.writeSync(this.#fd, buf);
                    this.#writeRetries = 0;
                    buf = buf.subarray(n);
                    this.#len = MathMax(this.#len - n, 0);
                    if (buf.length <= 0) {
                        this.#bufs.shift();
                        this.#lens.shift();
                    }
                } catch (err) {
                    const shouldRetry = err.code === "EAGAIN" || err.code === "EBUSY";
                    if (shouldRetry) {
                        this.#writeRetries++;
                    }
                    const retriesExhausted =
                        this.#maxWriteRetries > 0 && this.#writeRetries > this.#maxWriteRetries;
                    if (
                        !shouldRetry ||
                        retriesExhausted ||
                        !this.#retryEAGAIN(err, buf.length, this.#len - buf.length)
                    ) {
                        throw err;
                    }

                    sleep(BUSY_WRITE_TIMEOUT);
                }
            }
        } finally {
            if (state === kFlushSyncRetry) this.#endFlushSyncRetry();
        }
    }

    #flushSyncUtf8() {
        const state = this.#beginFlushSync();

        try {
            this.#flushSyncUtf8Bufs(state);
        } finally {
            if (state === kFlushSyncRetry) this.#endFlushSyncRetry();
        }

        try {
            this.#fs.fsyncSync(this.#fd);
        } catch {}
    }

    #flushSyncUtf8Bufs(state) {
        if (state !== kFlushSyncInFlight && this.#writingBuf.length > 0) {
            ArrayPrototypeUnshift(this.#bufs, this.#writingBuf);
            this.#writingBuf = "";
        }

        let buf = "";
        while (this.#bufs.length || buf) {
            if (buf.length <= 0) {
                buf = this.#bufs[0];
            }
            try {
                const n = this.#fs.writeSync(this.#fd, buf, "utf8");
                this.#writeRetries = 0;
                const releasedBufObj = releaseWritingBuf(buf, this.#len, n);
                buf = releasedBufObj.writingBuf;
                this.#len = releasedBufObj.len;
                if (buf.length <= 0) {
                    this.#bufs.shift();
                }
            } catch (err) {
                const shouldRetry = err.code === "EAGAIN" || err.code === "EBUSY";
                if (shouldRetry) {
                    this.#writeRetries++;
                }
                const retriesExhausted =
                    this.#maxWriteRetries > 0 && this.#writeRetries > this.#maxWriteRetries;
                if (
                    !shouldRetry ||
                    retriesExhausted ||
                    !this.#retryEAGAIN(err, buf.length, this.#len - buf.length)
                ) {
                    throw err;
                }

                sleep(BUSY_WRITE_TIMEOUT);
            }
        }
    }

    #callFlushCallbackOnDrain(cb) {
        this.#flushPending++;
        let waiting = true;
        let completed = false;
        let flushing = false;
        const stopWaiting = () => {
            if (!waiting) return false;
            waiting = false;
            this.off(kFlush, onDrain);
            this.off("error", onError);
            return true;
        };
        const complete = (err, finish = true) => {
            if (completed) return;
            completed = true;
            if (flushing) this.#flushInProgress--;
            try {
                cb(err);
            } finally {
                if (finish) this.#finishEnding();
            }
        };
        const onDrain = () => {
            if (!stopWaiting()) return;
            this.#flushPending--;
            this.#flushInProgress++;
            flushing = true;

            if (!this.#fsync && !this.#destroyed) {
                try {
                    this.#fs.fsync(this.#fd, (err) => {
                        if (isIgnorableFsyncError(err)) {
                            complete();
                            return;
                        }
                        complete(err);
                    });
                } catch (err) {
                    complete(err);
                }
            } else {
                complete();
            }
        };
        const onError = (err) => {
            if (!stopWaiting()) return;
            this.#flushPending--;
            complete(err, false);
        };

        this.once(kFlush, onDrain);
        this.once("error", onError);
    }

    #flushBuffer(cb) {
        validateFunction(cb, "cb");

        if (this.#destroyed) {
            const error = new ERR_INVALID_STATE("Utf8Stream is destroyed");
            if (cb) {
                cb(error);
                return;
            }

            throw error;
        }

        if (this.#minLength <= 0 && !this.#writing && this.#len === 0) {
            cb?.();
            return;
        }

        if (cb) {
            this.#callFlushCallbackOnDrain(cb);
        }

        if (this.#writing) {
            return;
        }

        if (this.#bufs.length === 0) {
            ArrayPrototypePush(this.#bufs, []);
            ArrayPrototypePush(this.#lens, 0);
        }

        this.#actualWrite();
    }

    #flushUtf8(cb) {
        validateFunction(cb, "cb");

        if (this.#destroyed) {
            const error = new ERR_INVALID_STATE("Utf8Stream is destroyed");
            if (cb) {
                cb(error);
                return;
            }

            throw error;
        }

        if (this.#minLength <= 0 && !this.#writing && this.#len === 0) {
            cb?.();
            return;
        }

        if (cb) {
            this.#callFlushCallbackOnDrain(cb);
        }

        if (this.#writing) {
            return;
        }

        if (this.#bufs.length === 0) {
            ArrayPrototypePush(this.#bufs, "");
        }

        this.#actualWrite();
    }

    #writeBuffer(data) {
        if (this.#destroyed) {
            throw new ERR_INVALID_STATE("Utf8Stream is destroyed");
        }

        if (!isArrayBufferView(data)) {
            throw new ERR_INVALID_ARG_TYPE("data", ["Buffer", "TypedArray", "DataView"], data);
        }
        if (!Buffer.isBuffer(data)) {
            data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        }

        const len = this.#len + data.length;
        const bufs = this.#bufs;
        const lens = this.#lens;

        if (this.#maxLength && len > this.#maxLength) {
            this.emit("drop", data);
            return this.#len < this.#hwm;
        }

        if (bufs.length === 0 || lens[lens.length - 1] + data.length > this.#maxWrite) {
            ArrayPrototypePush(bufs, [data]);
            ArrayPrototypePush(lens, data.length);
        } else {
            ArrayPrototypePush(bufs[bufs.length - 1], data);
            lens[lens.length - 1] += data.length;
        }

        this.#len = len;

        if (!this.#writing && this.#len >= this.#minLength) {
            this.#actualWrite();
        }

        return this.#len < this.#hwm;
    }

    #writeUtf8(data) {
        if (this.#destroyed) {
            throw new ERR_INVALID_STATE("Utf8Stream is destroyed");
        }
        validateString(data, "data");

        const len = this.#len + data.length;
        const bufs = this.#bufs;

        if (this.#maxLength && len > this.#maxLength) {
            this.emit("drop", data);
            return this.#len < this.#hwm;
        }

        if (bufs.length === 0 || bufs[bufs.length - 1].length + data.length > this.#maxWrite) {
            ArrayPrototypePush(bufs, "" + data);
        } else {
            bufs[bufs.length - 1] += data;
        }

        this.#len = len;

        if (!this.#writing && this.#len >= this.#minLength) {
            this.#actualWrite();
        }

        return this.#len < this.#hwm;
    }
}

function releaseWritingBuf(writingBuf, len, n) {
    if (typeof writingBuf === "string") {
        const byteLength = Buffer.byteLength(writingBuf);

        if (byteLength === n) {
            n = writingBuf.length;
        } else {
            const buf = Buffer.from(writingBuf);

            while (n > 0 && (buf[n] & 0xc0) === 0x80) {
                n--;
            }

            n = buf.subarray(0, n).toString().length;
        }
    }
    len = MathMax(len - n, 0);
    writingBuf = writingBuf.slice(n);
    return { writingBuf, len };
}

function mergeBuf(bufs, len) {
    if (bufs.length === 0) {
        return kEmptyBuffer;
    }

    if (bufs.length === 1) {
        return bufs[0];
    }

    return Buffer.concat(bufs, len);
}
