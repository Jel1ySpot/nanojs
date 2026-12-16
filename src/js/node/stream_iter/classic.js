// Adapted from Node.js v24.24.0 lib/internal/streams/iter/classic.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depErrors from "../stream/errors.js";
import * as depValidators from "../validators.js";
import depEndOfStream from "../stream/end-of-stream.js";
import * as depAddAbortSignal from "../stream/add-abort-signal.js";
import * as depHelpers from "../stream/helpers.js";
import depTypes from "./types.js";
import depUtils from "./utils.js";
import depBuffer from "../buffer.js";
import depDestroy from "../stream/destroy.js";
import depReadable from "../stream/readable.js";
import depWritable from "../stream/writable.js";
import depFrom from "./from.js";
import { types as depUtilTypes } from "../util.js";

const {
    ArrayPrototypePush,
    NumberMAX_SAFE_INTEGER,
    PromisePrototypeThen,
    PromiseReject,
    PromiseResolve,
    PromiseWithResolvers,
    SafeMap,
    SafeWeakMap,
    SymbolAsyncDispose,
    SymbolAsyncIterator,
    SymbolDispose,
    SymbolIterator,
    TypedArrayPrototypeGetByteLength,
} = depPrimordials;

const {
    AbortError,
    aggregateTwoErrors,
    codes: {
        ERR_INVALID_ARG_TYPE,
        ERR_INVALID_ARG_VALUE,
        ERR_INVALID_STATE,
        ERR_STREAM_WRITE_AFTER_END,
    },
} = depErrors;

const { validateArray, validateInteger, validateObject } = depValidators;

const { eos } = depEndOfStream;
const { addAbortSignal: addAbortSignalNoValidate } = depAddAbortSignal;
const { queueMicrotask } = depHelpers;

const { toAsyncStreamable: kToAsyncStreamable, kValidatedSource, drainableProtocol } = depTypes;

const { getWriterSignal, validateBackpressure, toUint8Array } = depUtils;

const { Buffer } = depBuffer;
const destroyImpl = depDestroy;

let Readable;
let Writable;

function lazyReadable() {
    if (Readable === undefined) {
        Readable = depReadable;
    }
    return Readable;
}

function lazyWritable() {
    if (Writable === undefined) {
        Writable = depWritable;
    }
    return Writable;
}

const fromReadableCache = new SafeWeakMap();

const MAX_DRAIN_BATCH = 128;

const { normalizeAsyncValue } = depFrom;
const { isUint8Array } = depUtilTypes;

async function normalizeBatch(raw) {
    const batch = [];
    for (let i = 0; i < raw.length; i++) {
        const value = raw[i];
        if (isUint8Array(value)) {
            ArrayPrototypePush(batch, value);
        } else {
            for await (const normalized of normalizeAsyncValue(value)) {
                ArrayPrototypePush(batch, normalized);
            }
        }
    }
    return batch.length > 0 ? batch : null;
}

const nop = () => {};

async function* createBatchedAsyncIterator(stream, normalize) {
    let callback = nop;

    function next(resolve) {
        if (this === stream) {
            callback();
            callback = nop;
        } else {
            callback = resolve;
        }
    }

    stream.on("readable", next);

    let error;
    const cleanup = eos(stream, { writable: false }, (err) => {
        error = err ? aggregateTwoErrors(error, err) : null;
        callback();
        callback = nop;
    });

    try {
        while (true) {
            const chunk = stream.destroyed ? null : stream.read();
            if (chunk !== null) {
                const batch = [chunk];
                while (batch.length < MAX_DRAIN_BATCH && stream._readableState?.length > 0) {
                    const c = stream.read();
                    if (c === null) break;
                    ArrayPrototypePush(batch, c);
                }
                if (normalize !== null) {
                    const result = await normalize(batch);
                    if (result !== null) {
                        yield result;
                    }
                } else {
                    yield batch;
                }
            } else if (error) {
                throw error;
            } else if (error === null) {
                return;
            } else {
                await new Promise(next);
            }
        }
    } catch (err) {
        error = aggregateTwoErrors(error, err);
        throw error;
    } finally {
        if (error === undefined || stream._readableState?.autoDestroy) {
            destroyImpl.destroyer(stream, null);
        } else {
            stream.off("readable", next);
            cleanup();
        }
    }
}

function fromReadable(readable) {
    if (readable == null || typeof readable !== "object") {
        throw new ERR_INVALID_ARG_TYPE("readable", "Readable", readable);
    }

    const cached = fromReadableCache.get(readable);
    if (cached !== undefined) return cached;

    if (typeof readable[kToAsyncStreamable] === "function") {
        const result = readable[kToAsyncStreamable]();
        fromReadableCache.set(readable, result);
        return result;
    }

    if (typeof readable.read !== "function" || typeof readable.on !== "function") {
        throw new ERR_INVALID_ARG_TYPE("readable", "Readable", readable);
    }

    const state = readable._readableState;
    const normalize = state && (state.objectMode || state.encoding) ? normalizeBatch : null;

    const iter = createBatchedAsyncIterator(readable, normalize);
    iter[kValidatedSource] = true;
    iter.stream = readable;

    fromReadableCache.set(readable, iter);
    return iter;
}

const kNullPrototype = { __proto__: null };

function toReadable(source, options = kNullPrototype) {
    if (typeof source?.[SymbolAsyncIterator] !== "function") {
        throw new ERR_INVALID_ARG_TYPE("source", "AsyncIterable", source);
    }

    validateObject(options, "options");
    const { highWaterMark = 64 * 1024, signal } = options;
    validateInteger(highWaterMark, "options.highWaterMark", 0);

    const ReadableCtor = lazyReadable();
    const iterator = source[SymbolAsyncIterator]();
    let backpressure;
    let pumping = false;
    let done = false;

    const readable = new ReadableCtor({
        __proto__: null,
        highWaterMark,
        read() {
            if (backpressure) {
                const { resolve } = backpressure;
                backpressure = null;
                resolve();
            } else if (!pumping && !done) {
                pumping = true;
                pump();
            }
        },
        destroy(err, cb) {
            done = true;

            if (backpressure) {
                backpressure.resolve();
                backpressure = null;
            }
            if (typeof iterator.return === "function") {
                PromisePrototypeThen(
                    iterator.return(),
                    () => cb(err),
                    (e) => cb(e || err)
                );
            } else {
                cb(err);
            }
        },
    });

    if (signal) {
        addAbortSignalNoValidate(signal, readable);
    }

    async function pump() {
        try {
            while (!done) {
                const { value: batch, done: iterDone } = await iterator.next();
                if (iterDone) {
                    done = true;
                    readable.push(null);
                    return;
                }
                for (let i = 0; i < batch.length; i++) {
                    if (!readable.push(batch[i])) {
                        backpressure = PromiseWithResolvers();
                        await backpressure.promise;
                        if (done) return;
                    }
                }
            }
        } catch (err) {
            done = true;
            readable.destroy(err);
        }
    }

    return readable;
}

function toReadableSync(source, options = kNullPrototype) {
    if (typeof source?.[SymbolIterator] !== "function") {
        throw new ERR_INVALID_ARG_TYPE("source", "Iterable", source);
    }

    validateObject(options, "options");
    const { highWaterMark = 64 * 1024 } = options;
    validateInteger(highWaterMark, "options.highWaterMark", 0);

    const ReadableCtor = lazyReadable();
    const iterator = source[SymbolIterator]();
    let hasBatch = false;
    let batch;
    let batchIndex = 0;

    return new ReadableCtor({
        __proto__: null,
        highWaterMark,
        read() {
            for (;;) {
                if (hasBatch) {
                    while (batchIndex < batch.length) {
                        if (!this.push(batch[batchIndex++])) return;
                    }
                    batch = undefined;
                    hasBatch = false;
                    batchIndex = 0;
                }

                const result = iterator.next();
                const { done } = result;
                if (done) {
                    this.push(null);
                    return;
                }
                batch = result.value;
                hasBatch = true;
            }
        },
        destroy(err, cb) {
            batch = undefined;
            hasBatch = false;
            if (typeof iterator.return === "function") iterator.return();
            cb(err);
        },
    });
}

const fromWritableCache = new SafeWeakMap();

function fromWritable(writable, options = kNullPrototype) {
    if (
        writable == null ||
        typeof writable.write !== "function" ||
        typeof writable.on !== "function"
    ) {
        throw new ERR_INVALID_ARG_TYPE("writable", "Writable", writable);
    }

    validateObject(options, "options");
    const { backpressure = "strict" } = options;
    validateBackpressure(backpressure);

    if (writable.writableObjectMode) {
        throw new ERR_INVALID_STATE(
            "Cannot create a stream/iter Writer from an object-mode Writable"
        );
    }

    if (backpressure === "drop-oldest") {
        throw new ERR_INVALID_ARG_VALUE(
            "options.backpressure",
            backpressure,
            "drop-oldest is not supported for classic stream.Writable"
        );
    }

    let cachedByBackpressure = fromWritableCache.get(writable);
    if (cachedByBackpressure !== undefined) {
        const cached = cachedByBackpressure.get(backpressure);
        if (cached !== undefined) return cached;
    } else {
        cachedByBackpressure = new SafeMap();
        fromWritableCache.set(writable, cachedByBackpressure);
    }

    const hwm = writable.writableHighWaterMark ?? 16384;
    let totalBytes = 0;

    let waiters = [];
    let listenersInstalled = false;
    let onDrain;
    let onError;

    function installListeners() {
        if (listenersInstalled) return;
        listenersInstalled = true;
        onDrain = () => {
            const pending = waiters;
            waiters = [];
            for (let i = 0; i < pending.length; i++) {
                pending[i].resolve();
            }
        };
        onError = (err) => {
            const pending = waiters;
            waiters = [];
            for (let i = 0; i < pending.length; i++) {
                pending[i].reject(err);
            }
        };
        writable.on("drain", onDrain);
        writable.on("error", onError);
    }

    function cleanup(err) {
        const pending = waiters;
        waiters = [];
        for (let i = 0; i < pending.length; i++) {
            pending[i].reject(err ?? new AbortError());
        }
        if (!listenersInstalled) return;
        listenersInstalled = false;
        writable.removeListener("drain", onDrain);
        writable.removeListener("error", onError);
    }

    function waitForDrain() {
        const { promise, resolve, reject } = PromiseWithResolvers();
        ArrayPrototypePush(waiters, { __proto__: null, resolve, reject });
        installListeners();
        return promise;
    }

    function isWritable() {
        return (
            !(writable.destroyed ?? false) &&
            !(writable.writableFinished ?? false) &&
            !(writable.writableEnded ?? false)
        );
    }

    function isFull() {
        return (writable.writableLength ?? 0) >= hwm;
    }

    function writeChunks(chunks) {
        let ok = true;
        for (let i = 0; i < chunks.length; i++) {
            const bytes = toUint8Array(chunks[i]);
            totalBytes += TypedArrayPrototypeGetByteLength(bytes);
            ok = writable.write(bytes);
        }
        return ok;
    }

    const writer = {
        __proto__: null,

        get canWrite() {
            if (!isWritable()) return null;
            return (writable.writableLength ?? 0) < hwm;
        },

        writeSync(chunk) {
            return false;
        },

        writevSync(chunks) {
            return false;
        },

        write(chunk, options) {
            getWriterSignal(options);
            if (!isWritable()) {
                return PromiseReject(new ERR_STREAM_WRITE_AFTER_END());
            }

            let bytes;
            try {
                bytes = toUint8Array(chunk);
            } catch (err) {
                return PromiseReject(err);
            }

            if (backpressure === "strict" && isFull()) {
                return PromiseReject(
                    new ERR_INVALID_STATE.RangeError(
                        "Backpressure violation: buffer is full. " +
                            "Await each write() call to respect backpressure."
                    )
                );
            }

            if (backpressure === "drop-newest" && isFull()) {
                totalBytes += TypedArrayPrototypeGetByteLength(bytes);
                return PromiseResolve();
            }

            totalBytes += TypedArrayPrototypeGetByteLength(bytes);
            const ok = writable.write(bytes);
            if (ok) return PromiseResolve();

            if (backpressure === "unbounded") {
                return waitForDrain();
            }

            return PromiseResolve();
        },

        writev(chunks, options) {
            validateArray(chunks, "chunks");
            getWriterSignal(options);
            if (!isWritable()) {
                return PromiseReject(new ERR_STREAM_WRITE_AFTER_END());
            }

            if (backpressure === "strict" && isFull()) {
                return PromiseReject(
                    new ERR_INVALID_STATE.RangeError(
                        "Backpressure violation: buffer is full. " +
                            "Await each write() call to respect backpressure."
                    )
                );
            }

            if (backpressure === "drop-newest" && isFull()) {
                for (let i = 0; i < chunks.length; i++) {
                    totalBytes += TypedArrayPrototypeGetByteLength(toUint8Array(chunks[i]));
                }
                return PromiseResolve();
            }

            let ok = true;
            if (typeof writable.cork === "function" && typeof writable.uncork === "function") {
                writable.cork();
                try {
                    ok = writeChunks(chunks);
                } finally {
                    writable.uncork();
                }
            } else {
                ok = writeChunks(chunks);
            }

            if (ok) return PromiseResolve();

            if (backpressure === "unbounded") {
                return waitForDrain();
            }

            return PromiseResolve();
        },

        endSync() {
            return -1;
        },

        end(options) {
            getWriterSignal(options);
            if ((writable.writableFinished ?? false) || (writable.destroyed ?? false)) {
                cleanup();
                return PromiseResolve(totalBytes);
            }

            const { promise, resolve, reject } = PromiseWithResolvers();

            if (!(writable.writableEnded ?? false)) {
                writable.end();
            }

            eos(writable, { writable: true, readable: false }, (err) => {
                cleanup(err);
                if (err) reject(err);
                else resolve(totalBytes);
            });

            return promise;
        },

        fail(reason) {
            cleanup(reason);
            if (typeof writable.destroy === "function") {
                writable.destroy(reason);
            }
        },

        [SymbolAsyncDispose]() {
            if (isWritable()) {
                cleanup();
                if (typeof writable.destroy === "function") {
                    writable.destroy();
                }
            }
            return PromiseResolve();
        },

        [SymbolDispose]() {
            if (isWritable()) {
                cleanup();
                if (typeof writable.destroy === "function") {
                    writable.destroy();
                }
            }
        },
    };

    writer[drainableProtocol] = function () {
        if (!isWritable()) return null;
        if ((writable.writableLength ?? 0) < hwm) {
            return PromiseResolve(true);
        }
        const { promise, resolve } = PromiseWithResolvers();
        ArrayPrototypePush(waiters, {
            __proto__: null,
            resolve() {
                resolve(true);
            },
            reject() {
                resolve(false);
            },
        });
        installListeners();
        return promise;
    };

    cachedByBackpressure.set(backpressure, writer);
    return writer;
}

function toWritable(writer) {
    if (typeof writer?.write !== "function") {
        throw new ERR_INVALID_ARG_TYPE("writer", "Writer", writer);
    }

    const WritableCtor = lazyWritable();

    const hasWriteSync = typeof writer.writeSync === "function";
    const hasWritev = typeof writer.writev === "function";
    const hasWritevSync = hasWritev && typeof writer.writevSync === "function";
    const hasEnd = typeof writer.end === "function";
    const hasEndSync = hasEnd && typeof writer.endSync === "function";
    const hasFail = typeof writer.fail === "function";

    function _write(chunk, encoding, cb) {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
        if (hasWriteSync) {
            try {
                if (writer.writeSync(bytes)) {
                    queueMicrotask(cb);
                    return;
                }
            } catch (err) {
                cb(err);
                return;
            }
        }
        try {
            PromisePrototypeThen(writer.write(bytes), () => cb(), cb);
        } catch (err) {
            cb(err);
        }
    }

    function _writev(entries, cb) {
        const chunks = [];
        for (let i = 0; i < entries.length; i++) {
            const { chunk, encoding } = entries[i];
            chunks[i] = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
        }
        if (hasWritevSync) {
            try {
                if (writer.writevSync(chunks)) {
                    queueMicrotask(cb);
                    return;
                }
            } catch (err) {
                cb(err);
                return;
            }
        }
        try {
            PromisePrototypeThen(writer.writev(chunks), () => cb(), cb);
        } catch (err) {
            cb(err);
        }
    }

    function _final(cb) {
        if (!hasEnd) {
            queueMicrotask(cb);
            return;
        }
        if (hasEndSync) {
            try {
                const result = writer.endSync();
                if (result >= 0) {
                    queueMicrotask(cb);
                    return;
                }
            } catch (err) {
                cb(err);
                return;
            }
        }
        try {
            PromisePrototypeThen(writer.end(), () => cb(), cb);
        } catch (err) {
            cb(err);
        }
    }

    function _destroy(err, cb) {
        if (err && hasFail) {
            writer.fail(err);
        }
        cb();
    }

    const writableOptions = {
        __proto__: null,

        highWaterMark: NumberMAX_SAFE_INTEGER,
        write: _write,
        final: _final,
        destroy: _destroy,
    };

    if (hasWritev) {
        writableOptions.writev = _writev;
    }

    return new WritableCtor(writableOptions);
}

export default {
    createBatchedAsyncIterator,
    normalizeBatch,

    fromReadable,
    fromWritable,
    toReadable,
    toReadableSync,
    toWritable,
};
