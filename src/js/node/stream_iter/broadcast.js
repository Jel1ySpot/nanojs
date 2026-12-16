// Adapted from Node.js v24.24.0 lib/internal/streams/iter/broadcast.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "../stream/helpers.js";
import * as depErrors from "../stream/errors.js";
import * as depValidators from "../validators.js";
import depTypes from "./types.js";
import depFrom from "./from.js";
import depPull from "./pull.js";
import depUtils from "./utils.js";
import depRingbuffer from "./ringbuffer.js";

const {
    ArrayIsArray,
    ArrayPrototypePush,
    ArrayPrototypeShift,
    PromisePrototypeThen,
    PromiseReject,
    PromiseResolve,
    PromiseWithResolvers,
    SafePromisePrototypeFinally,
    SafePromiseRace,
    SafeSet,
    SymbolAsyncDispose,
    SymbolAsyncIterator,
    SymbolDispose,
} = depPrimordials;

const { lazyDOMException } = depHelpers;
const { AbortController } = depHelpers;

const {
    codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_RETURN_VALUE, ERR_INVALID_STATE },
} = depErrors;
const { validateAbortSignal, validateArray, validateInteger, validateObject } = depValidators;

const { broadcastProtocol, drainableProtocol } = depTypes;

const { from, isAsyncIterable, isSyncIterable } = depFrom;

const { pullWithConsumerCleanup } = depPull;

const {
    kMultiConsumerDefaultBudget,
    kResolvedPromise,
    convertChunks,
    createBatchEntry,
    getWriterSignal,
    getMinCursor,
    hasProtocol,
    onSignalAbort,
    parsePullArgs,
    wrapError,
    toUint8Array,
    validateBackpressure,
    validateBatchEntry,
    yieldAbortable,
} = depUtils;

const { RingBuffer } = depRingbuffer;

const kCancelWriter = Symbol("kCancelWriter");
const kWrite = Symbol("kWrite");
const kEnd = Symbol("kEnd");
const kAbort = Symbol("kAbort");
const kCanWrite = Symbol("kCanWrite");
const kOnBufferDrained = Symbol("kOnBufferDrained");
const kOnEndDrained = Symbol("kOnEndDrained");
const kOnCancel = Symbol("kOnCancel");
const kPendingWriteRemoved = Symbol("kPendingWriteRemoved");
const kSetFactorySignal = Symbol("kSetFactorySignal");

function raceEndWithSignal(promise, signal) {
    if (!signal) return promise;

    const { promise: aborted, reject } = PromiseWithResolvers();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { __proto__: null, once: true });
    if (signal.aborted) onAbort();

    return SafePromisePrototypeFinally(SafePromiseRace([promise, aborted]), () =>
        signal.removeEventListener("abort", onAbort)
    );
}

class BroadcastImpl {
    #buffer = new RingBuffer();
    #bufferStart = 0;
    #consumers = new SafeSet();
    #waiters = new SafeSet();

    #ended = false;
    #error;
    #cancelled = false;
    #options;
    #writer = null;
    #cachedMinCursor = 0;
    #cachedMinCursorConsumers = 0;
    #abortHandler;

    #bufferedBytes = 0;

    constructor(options) {
        this.#options = options;
        this[kOnBufferDrained] = null;
        this[kOnEndDrained] = null;
        this[kOnCancel] = null;
    }

    setWriter(writer) {
        this.#writer = writer;
    }

    [kSetFactorySignal](signal) {
        this.#abortHandler = () => this.cancel(signal.reason);
        onSignalAbort(signal, this.#abortHandler);
    }

    get backpressurePolicy() {
        return this.#options.backpressure;
    }

    get consumerCount() {
        return this.#consumers.size;
    }

    push(...args) {
        const { transforms, options } = parsePullArgs(args);
        const signal = options?.signal;
        validateAbortSignal(signal, "options.signal");

        if (signal?.aborted) {
            return {
                __proto__: null,

                async *[SymbolAsyncIterator]() {
                    throw signal.reason;
                },
            };
        }

        const rawConsumer = this.#createRawConsumer();

        if (transforms.length > 0 || signal) {
            return pullWithConsumerCleanup(rawConsumer, transforms, signal);
        }
        return rawConsumer;
    }

    #createRawConsumer() {
        const state = {
            __proto__: null,

            cursor: this.#bufferStart,
            resolve: null,
            reject: null,
            pending: [],
            detached: false,
        };

        this.#consumers.add(state);
        if (this.#consumers.size === 1) {
            this.#cachedMinCursor = state.cursor;
            this.#cachedMinCursorConsumers = 1;
        } else if (state.cursor === this.#cachedMinCursor) {
            this.#cachedMinCursorConsumers++;
        } else {
            this.#recomputeMinCursor();
        }
        const self = this;

        const kDone = PromiseResolve({ __proto__: null, done: true, value: undefined });

        function detach() {
            state.detached = true;
            self.#waiters.delete(state);
            if (state.resolve) {
                state.resolve({ __proto__: null, done: true, value: undefined });
            }
            self.#resolvePendingDone(state);
            if (self.#deleteConsumer(state)) {
                self.#tryTrimBuffer();
            }
            self.#notifyEndDrained();
        }

        return {
            __proto__: null,
            [SymbolAsyncIterator]() {
                return {
                    __proto__: null,
                    next() {
                        if (state.detached) {
                            if (self.#error !== undefined) {
                                return PromiseReject(self.#error);
                            }
                            return kDone;
                        }

                        const bufferIndex = state.cursor - self.#bufferStart;
                        if (bufferIndex < self.#buffer.length) {
                            const chunk = self.#readEntry(self.#buffer.get(bufferIndex));
                            if (chunk === null) return PromiseReject(self.#error);
                            const cursor = state.cursor;
                            state.cursor++;
                            if (
                                cursor === self.#cachedMinCursor &&
                                --self.#cachedMinCursorConsumers === 0
                            ) {
                                self.#tryTrimBuffer();
                            }
                            return PromiseResolve({ __proto__: null, done: false, value: chunk });
                        }

                        if (self.#error !== undefined) {
                            state.detached = true;
                            self.#deleteConsumer(state);
                            return PromiseReject(self.#error);
                        }

                        if (self.#ended || self.#cancelled) {
                            detach();
                            return kDone;
                        }

                        if (state.resolve) {
                            const { promise, resolve, reject } = PromiseWithResolvers();
                            ArrayPrototypePush(state.pending, { __proto__: null, resolve, reject });
                            return promise;
                        }

                        const { promise, resolve, reject } = PromiseWithResolvers();
                        state.resolve = resolve;
                        state.reject = reject;
                        self.#waiters.add(state);
                        return promise;
                    },

                    return() {
                        detach();
                        return kDone;
                    },

                    throw() {
                        detach();
                        return kDone;
                    },
                };
            },
        };
    }

    cancel(reason) {
        if (this.#cancelled) return;
        this.#cancelled = true;
        this.#ended = true;

        if (reason !== undefined) {
            this.#error = reason;
        }

        this.#writer?.[kCancelWriter]();

        for (const consumer of this.#consumers) {
            if (consumer.resolve) {
                if (reason !== undefined) {
                    consumer.reject?.(reason);
                } else {
                    consumer.resolve({ __proto__: null, done: true, value: undefined });
                }
                consumer.resolve = null;
                consumer.reject = null;
            }
            if (reason !== undefined) {
                this.#rejectPending(consumer, reason);
            } else {
                this.#resolvePendingDone(consumer);
            }
            consumer.detached = true;
        }
        this.#consumers.clear();
        this.#waiters.clear();
        this.#cachedMinCursorConsumers = 0;
        this.#cleanupFactorySignal();
        const onCancel = this[kOnCancel];
        this[kOnCancel] = null;
        onCancel?.(reason);
    }

    [SymbolDispose]() {
        this.cancel();
    }

    [kWrite](entry) {
        if (this.#ended || this.#cancelled) return false;

        const batchSize = entry.byteLength;
        let droppedOldest = false;

        if (batchSize === 0) return true;

        if (this.#bufferedBytes >= this.#options.budget) {
            switch (this.#options.backpressure) {
                case "strict":
                case "unbounded":
                    return false;
                case "drop-oldest":
                    droppedOldest = true;
                    while (this.#bufferedBytes >= this.#options.budget && this.#buffer.length > 0) {
                        const evicted = this.#buffer.shift();
                        this.#bufferedBytes -= evicted.byteLength;
                        this.#bufferStart++;
                    }
                    for (const consumer of this.#consumers) {
                        if (consumer.cursor < this.#bufferStart) {
                            this.#deleteConsumerFromMin(consumer);
                            consumer.cursor = this.#bufferStart;
                        }
                    }
                    this.#recomputeMinCursor();
                    break;
                case "drop-newest":
                    return true;
            }
        }

        this.#buffer.push(entry);
        this.#bufferedBytes += batchSize;
        this.#notifyConsumers();
        if (droppedOldest && this.#bufferedBytes < this.#options.budget) {
            this[kOnBufferDrained]?.();
        }
        return true;
    }

    [kEnd]() {
        if (this.#ended) return;
        this.#ended = true;

        for (const consumer of this.#consumers) {
            while (consumer.resolve) {
                const bufferIndex = consumer.cursor - this.#bufferStart;
                if (bufferIndex < this.#buffer.length) {
                    const chunk = this.#readEntry(this.#buffer.get(bufferIndex));
                    if (chunk === null) return;
                    const cursor = consumer.cursor;
                    consumer.cursor++;
                    if (
                        cursor === this.#cachedMinCursor &&
                        --this.#cachedMinCursorConsumers === 0
                    ) {
                        this.#tryTrimBuffer();
                    }
                    consumer.resolve({ __proto__: null, done: false, value: chunk });
                } else {
                    consumer.resolve({ __proto__: null, done: true, value: undefined });
                    this.#resolvePendingDone(consumer);
                    consumer.detached = true;
                }
                consumer.resolve = null;
                consumer.reject = null;
                if (consumer.detached && this.#deleteConsumer(consumer)) {
                    this.#tryTrimBuffer();
                    break;
                }
            }
        }
        this.#waiters.clear();
        this.#notifyEndDrained();
    }

    [kAbort](reason) {
        if (this.#error !== undefined) return;
        this.#error = reason;
        this.#ended = true;

        for (const consumer of this.#consumers) {
            if (consumer.reject) {
                consumer.reject(reason);
                consumer.resolve = null;
                consumer.reject = null;
            }
            this.#rejectPending(consumer, reason);
            consumer.detached = true;
        }
        this.#consumers.clear();
        this.#waiters.clear();
        this.#cachedMinCursorConsumers = 0;
        this.#cleanupFactorySignal();
    }

    [kCanWrite]() {
        if (this.#ended || this.#cancelled) return null;
        if (this.#bufferedBytes >= this.#options.budget) {
            return false;
        }
        return true;
    }

    #notifyEndDrained() {
        if (this.#ended && this.#consumers.size === 0) {
            this.#cleanupFactorySignal();
            this[kOnEndDrained]?.();
        }
    }

    #cleanupFactorySignal() {
        if (this.#abortHandler !== undefined) {
            this.#options.signal.removeEventListener("abort", this.#abortHandler);
            this.#abortHandler = undefined;
        }
    }

    #recomputeMinCursor() {
        const { minCursor, minCursorConsumers } = getMinCursor(
            this.#consumers,
            this.#bufferStart + this.#buffer.length
        );
        this.#cachedMinCursor = minCursor;
        this.#cachedMinCursorConsumers = minCursorConsumers;
    }

    #tryTrimBuffer() {
        if (this.#consumers.size === 0) return;
        if (this.#cachedMinCursorConsumers === 0) {
            this.#recomputeMinCursor();
        }
        const trimCount = this.#cachedMinCursor - this.#bufferStart;
        if (trimCount > 0) {
            for (let i = 0; i < trimCount; i++) {
                const evicted = this.#buffer.get(i);
                this.#bufferedBytes -= evicted.byteLength;
            }
            this.#buffer.trimFront(trimCount);
            this.#bufferStart = this.#cachedMinCursor;

            if (this[kOnBufferDrained] && this.#bufferedBytes < this.#options.budget) {
                this[kOnBufferDrained]();
            }
        }
    }

    #readEntry(entry) {
        try {
            return validateBatchEntry(entry);
        } catch (error) {
            this.#writer.fail(error);
            if (this.#error === undefined) this[kAbort](error);
            this.#buffer.clear();
            this.#bufferedBytes = 0;
            return null;
        }
    }

    #notifyConsumers() {
        const waiters = this.#waiters;
        if (waiters.size === 0) return;

        this.#waiters = new SafeSet();
        for (const consumer of waiters) {
            if (consumer.resolve) {
                const bufferIndex = consumer.cursor - this.#bufferStart;
                if (bufferIndex < this.#buffer.length) {
                    const chunk = this.#readEntry(this.#buffer.get(bufferIndex));
                    if (chunk === null) return;
                    const cursor = consumer.cursor;
                    consumer.cursor++;
                    if (
                        cursor === this.#cachedMinCursor &&
                        --this.#cachedMinCursorConsumers === 0
                    ) {
                        this.#tryTrimBuffer();
                    }
                    const resolve = consumer.resolve;
                    consumer.resolve = null;
                    consumer.reject = null;
                    resolve({ __proto__: null, done: false, value: chunk });
                    if (consumer.detached && this.#deleteConsumer(consumer)) {
                        this.#tryTrimBuffer();
                    } else if (this.#promotePending(consumer)) {
                        this.#waiters.add(consumer);
                    }
                } else {
                    this.#waiters.add(consumer);
                }
            }
        }
    }

    #deleteConsumerFromMin(consumer) {
        if (consumer.cursor === this.#cachedMinCursor) {
            this.#cachedMinCursorConsumers--;
            return this.#cachedMinCursorConsumers === 0;
        }
        return false;
    }

    #deleteConsumer(consumer) {
        if (this.#consumers.delete(consumer)) {
            return this.#deleteConsumerFromMin(consumer);
        }
        return false;
    }

    #promotePending(consumer) {
        const next = ArrayPrototypeShift(consumer.pending);
        if (next === undefined) return false;
        consumer.resolve = next.resolve;
        consumer.reject = next.reject;
        return true;
    }

    #resolvePendingDone(consumer) {
        if (consumer.resolve) {
            consumer.resolve = null;
            consumer.reject = null;
        }
        while (consumer.pending.length > 0) {
            ArrayPrototypeShift(consumer.pending).resolve({
                __proto__: null,
                done: true,
                value: undefined,
            });
        }
    }

    #rejectPending(consumer, reason) {
        while (consumer.pending.length > 0) {
            ArrayPrototypeShift(consumer.pending).reject(reason);
        }
    }
}

let getBroadcastPendingWrites;

class BroadcastWriter {
    #broadcast;
    #totalBytes = 0;
    #state = "open";
    #error;
    #pendingEnd;
    #pendingWrites = new RingBuffer();
    #pendingDrains = [];

    static {
        getBroadcastPendingWrites = (obj) => obj.#pendingWrites;
    }

    constructor(broadcastImpl) {
        this.#broadcast = broadcastImpl;

        this.#broadcast[kOnBufferDrained] = () => {
            this.#resolvePendingWrites();
            if (this.#state === "open") {
                this.#resolvePendingDrains(true);
            }
        };
        this.#broadcast[kOnEndDrained] = () => this.#endDrained();
    }

    [drainableProtocol]() {
        const canWrite = this.canWrite;
        if (canWrite === null) return null;
        if (canWrite) return PromiseResolve(true);
        const { promise, resolve, reject } = PromiseWithResolvers();
        ArrayPrototypePush(this.#pendingDrains, { __proto__: null, resolve, reject });
        return promise;
    }

    get canWrite() {
        return this.#state === "open" ? this.#broadcast[kCanWrite]() : null;
    }

    #canUseWriteFastPath(signal) {
        return !signal && this.#state === "open" && this.#broadcast[kCanWrite]();
    }

    write(chunk, options) {
        const signal = getWriterSignal(options);

        if (this.#canUseWriteFastPath(signal)) {
            const converted = toUint8Array(chunk);
            const batch = createBatchEntry([converted]);
            this.#broadcast[kWrite](batch);
            this.#totalBytes += batch.byteLength;
            return kResolvedPromise;
        }
        return this.#writevSlow([chunk], signal);
    }

    writev(chunks, options) {
        validateArray(chunks, "chunks");
        const signal = getWriterSignal(options);

        if (this.#canUseWriteFastPath(signal)) {
            const converted = convertChunks(chunks);
            const batch = createBatchEntry(converted);
            if (this.#state === "open" && this.#broadcast[kWrite](batch)) {
                this.#totalBytes += batch.byteLength;
                return kResolvedPromise;
            }
            return this.#writeBatchSlow(batch, signal);
        }
        return this.#writevSlow(chunks, signal);
    }

    async #writevSlow(chunks, signal) {
        if (this.#state === "errored") {
            throw this.#error;
        }
        if (this.#state !== "open") {
            throw new ERR_INVALID_STATE.TypeError("Writer is closed");
        }

        signal?.throwIfAborted();

        const batch = createBatchEntry(convertChunks(chunks));

        return this.#writeBatchSlow(batch, signal);
    }

    async #writeBatchSlow(batch, signal) {
        if (this.#state === "errored") {
            throw this.#error;
        }
        if (this.#state !== "open") {
            throw new ERR_INVALID_STATE.TypeError("Writer is closed");
        }

        signal?.throwIfAborted();

        if (this.#broadcast[kWrite](batch)) {
            this.#totalBytes += batch.byteLength;
            return;
        }

        const policy = this.#broadcast.backpressurePolicy;

        if (policy === "strict") {
            if (this.#pendingWrites.length >= 1) {
                throw new ERR_INVALID_STATE.RangeError(
                    "Backpressure violation: too many pending writes. " +
                        "Await each write() call to respect backpressure."
                );
            }
            return this.#createPendingWrite(batch, signal);
        }

        return this.#createPendingWrite(batch, signal);
    }

    writeSync(chunk) {
        if (this.#state !== "open") return false;
        const converted = toUint8Array(chunk);
        const batch = createBatchEntry([converted]);
        if (this.#broadcast[kWrite](batch)) {
            this.#totalBytes += batch.byteLength;
            return true;
        }
        return false;
    }

    writevSync(chunks) {
        validateArray(chunks, "chunks");
        if (this.#state !== "open") return false;
        const converted = convertChunks(chunks);
        const batch = createBatchEntry(converted);
        if (this.#broadcast[kWrite](batch)) {
            this.#totalBytes += batch.byteLength;
            return true;
        }
        return false;
    }

    end(options) {
        const signal = getWriterSignal(options);
        if (this.#state === "errored") return PromiseReject(this.#error);
        if (this.#state === "closed") return PromiseResolve(this.#totalBytes);
        if (signal?.aborted) return PromiseReject(signal.reason);

        const endPromise = this.#getEndPromise();
        if (this.#state === "open") {
            this.#state = "closing";
            this.#resolvePendingDrains(false);
            this.#finishEndIfReady();
        }

        return raceEndWithSignal(endPromise, signal);
    }

    endSync() {
        if (this.#state === "closed") return this.#totalBytes;
        if (this.#state === "errored" || this.#state === "closing") return -1;

        this.#state = "closing";
        this.#resolvePendingDrains(false);
        this.#finishEndIfReady();
        return this.#state === "closed" ? this.#totalBytes : -1;
    }

    fail(reason) {
        if (this.#state === "errored" || this.#state === "closed") return;
        this.#state = "errored";
        const error = reason ?? new ERR_INVALID_STATE.TypeError("Failed");
        this.#error = error;
        this.#rejectPendingWrites(error);
        this.#rejectPendingDrains(error);
        this.#pendingEnd?.reject(error);
        this.#broadcast[kAbort](error);
    }

    [SymbolAsyncDispose]() {
        if (this.#state === "closing") return this.#getEndPromise();
        this.fail();
        return PromiseResolve();
    }

    [SymbolDispose]() {
        this.fail();
    }

    [kCancelWriter]() {
        if (this.#state === "closed" || this.#state === "errored") return;
        this.#state = "closed";
        this.#rejectPendingWrites(lazyDOMException("Broadcast cancelled", "AbortError"));
        this.#resolvePendingDrains(false);
        this.#pendingEnd?.resolve(this.#totalBytes);
    }

    #getEndPromise() {
        this.#pendingEnd ??= PromiseWithResolvers();
        return this.#pendingEnd.promise;
    }

    #finishEndIfReady() {
        if (this.#state === "closing" && this.#pendingWrites.length === 0) {
            this.#broadcast[kEnd]();
        }
    }

    #endDrained() {
        if (this.#state !== "closing") return;
        this.#state = "closed";
        this.#pendingEnd?.resolve(this.#totalBytes);
    }

    [kPendingWriteRemoved]() {
        this.#finishEndIfReady();
    }

    #createPendingWrite(batch, signal) {
        const { promise, resolve, reject } = PromiseWithResolvers();
        const entry = { __proto__: null, batch, resolve, reject };
        this.#pendingWrites.push(entry);
        if (signal) {
            wireBroadcastWriteSignal(entry, signal, resolve, reject, this);
        }
        return promise;
    }

    #resolvePendingWrites() {
        while (this.#pendingWrites.length > 0 && this.#broadcast[kCanWrite]()) {
            const pending = this.#pendingWrites.shift();
            try {
                validateBatchEntry(pending.batch);
                if (this.#broadcast[kWrite](pending.batch)) {
                    this.#totalBytes += pending.batch.byteLength;
                    pending.resolve();
                } else {
                    this.#pendingWrites.unshift(pending);
                    break;
                }
            } catch (error) {
                pending.reject(error);
            }
        }
        this.#finishEndIfReady();
    }

    #rejectPendingWrites(error) {
        while (this.#pendingWrites.length > 0) {
            this.#pendingWrites.shift().reject(error);
        }
    }

    #resolvePendingDrains(canWrite) {
        const drains = this.#pendingDrains;
        this.#pendingDrains = [];
        for (let i = 0; i < drains.length; i++) {
            drains[i].resolve(canWrite);
        }
    }

    #rejectPendingDrains(error) {
        const drains = this.#pendingDrains;
        this.#pendingDrains = [];
        for (let i = 0; i < drains.length; i++) {
            drains[i].reject(error);
        }
    }
}

function wireBroadcastWriteSignal(entry, signal, resolve, reject, self) {
    const onAbort = () => {
        const pendingWrites = getBroadcastPendingWrites(self);
        const idx = pendingWrites.indexOf(entry);
        if (idx !== -1) pendingWrites.removeAt(idx);
        entry.batch = null;
        reject(signal.reason ?? lazyDOMException("Aborted", "AbortError"));
        if (idx !== -1) self[kPendingWriteRemoved]();
    };
    entry.resolve = function () {
        signal.removeEventListener("abort", onAbort);
        entry.batch = null;
        resolve();
    };
    entry.reject = function (reason) {
        signal.removeEventListener("abort", onAbort);
        entry.batch = null;
        reject(reason);
    };
    signal.addEventListener("abort", onAbort, { __proto__: null, once: true });
}

function broadcast(options = { __proto__: null }) {
    validateObject(options, "options");
    const { budget = kMultiConsumerDefaultBudget, backpressure = "strict", signal } = options;
    validateInteger(budget, "options.budget", 16384);
    validateBackpressure(backpressure);
    if (signal !== undefined) {
        validateAbortSignal(signal, "options.signal");
    }

    const opts = {
        __proto__: null,
        budget,
        backpressure,
        signal,
    };

    const broadcastImpl = new BroadcastImpl(opts);
    const writer = new BroadcastWriter(broadcastImpl);
    broadcastImpl.setWriter(writer);

    if (signal) {
        broadcastImpl[kSetFactorySignal](signal);
    }

    return { __proto__: null, writer, broadcast: broadcastImpl };
}

function isBroadcastable(value) {
    return hasProtocol(value, broadcastProtocol);
}

const Broadcast = {
    __proto__: null,
    from(input, options) {
        if (isBroadcastable(input)) {
            const bc = input[broadcastProtocol](options);
            if (bc === null || typeof bc !== "object") {
                throw new ERR_INVALID_RETURN_VALUE(
                    "an object",
                    "[Symbol.for('Stream.broadcastProtocol')]",
                    bc
                );
            }
            return bc;
        }

        const source = from(input);

        if (!isAsyncIterable(source) && !isSyncIterable(source)) {
            throw new ERR_INVALID_ARG_TYPE(
                "input",
                ["Broadcastable", "AsyncIterable", "Iterable"],
                input
            );
        }

        const result = broadcast(options);
        const signal = options?.signal;
        const controller = new AbortController();
        if (signal?.aborted) {
            controller.abort(signal.reason);
        }
        const onCancel = (reason) => {
            if (!controller.signal.aborted) {
                controller.abort(reason);
            }
        };
        result.broadcast[kOnCancel] = onCancel;

        const pump = async () => {
            const w = result.writer;
            try {
                if (isAsyncIterable(source)) {
                    for await (const chunks of yieldAbortable(source, controller.signal)) {
                        controller.signal.throwIfAborted();
                        if (ArrayIsArray(chunks)) {
                            if (!w.writevSync(chunks)) {
                                await w.writev(chunks, signal ? { signal } : undefined);
                            }
                        } else if (!w.writeSync(chunks)) {
                            await w.write(chunks, signal ? { signal } : undefined);
                        }
                    }
                } else if (isSyncIterable(source)) {
                    for (const chunks of source) {
                        controller.signal.throwIfAborted();
                        if (ArrayIsArray(chunks)) {
                            if (!w.writevSync(chunks)) {
                                await w.writev(chunks, signal ? { signal } : undefined);
                            }
                        } else if (!w.writeSync(chunks)) {
                            await w.write(chunks, signal ? { signal } : undefined);
                        }
                    }
                }
                if (w.endSync() < 0) {
                    await w.end(signal ? { signal } : undefined);
                }
            } catch (error) {
                if (!controller.signal.aborted) {
                    w.fail(wrapError(error));
                }
            } finally {
                if (result.broadcast[kOnCancel] === onCancel) {
                    result.broadcast[kOnCancel] = null;
                }
            }
        };
        PromisePrototypeThen(pump(), undefined, () => {});

        return result;
    },
};

export default {
    Broadcast,
    broadcast,
};
