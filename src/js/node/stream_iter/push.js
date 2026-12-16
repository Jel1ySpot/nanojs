// Adapted from Node.js v24.24.0 lib/internal/streams/iter/push.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depErrors from "../stream/errors.js";
import * as depHelpers from "../stream/helpers.js";
import * as depValidators from "../validators.js";
import depTypes from "./types.js";
import depUtils from "./utils.js";
import depPull from "./pull.js";
import depRingbuffer from "./ringbuffer.js";

const {
    ArrayPrototypePush,
    PromisePrototypeThen,
    PromiseReject,
    PromiseResolve,
    PromiseWithResolvers,
    SafeWeakSet,
    SymbolAsyncDispose,
    SymbolAsyncIterator,
    SymbolDispose,
} = depPrimordials;

const {
    codes: { ERR_INVALID_STATE },
} = depErrors;
const { lazyDOMException } = depHelpers;
const { validateAbortSignal, validateArray, validateInteger } = depValidators;

const { drainableProtocol } = depTypes;

const {
    kPushDefaultBudget,
    kResolvedPromise,
    createBatchEntry,
    onSignalAbort,
    toUint8Array,
    convertChunks,
    getWriterSignal,
    parsePullArgs,
    validateBackpressure,
    validateBatchEntry,
} = depUtils;

const { pullWithConsumerCleanup } = depPull;

const { RingBuffer } = depRingbuffer;

const kNoFailReason = Symbol("kNoFailReason");
const consumerReturnErrors = new SafeWeakSet();

function isConsumerReturnError(error) {
    return consumerReturnErrors.has(error);
}

function raceEndWithSignal(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return PromiseReject(signal.reason);

    const { promise: signaledPromise, resolve, reject } = PromiseWithResolvers();
    const onAbort = () => reject(signal.reason);

    signal.addEventListener("abort", onAbort, {
        __proto__: null,
        once: true,
    });
    PromisePrototypeThen(
        promise,
        (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
        },
        (reason) => {
            signal.removeEventListener("abort", onAbort);
            reject(reason);
        }
    );
    return signaledPromise;
}

class PushQueue {
    #slots = new RingBuffer();

    #pendingWrites = new RingBuffer();

    #pendingReads = new RingBuffer();

    #pendingDrains = [];

    #writerState = "open";

    #consumerState = "active";

    #error = null;

    #bytesWritten = 0;

    #pendingEnd = null;

    #budget;
    #backpressure;
    #signal;
    #abortHandler;

    #bufferedBytes = 0;

    constructor(options = { __proto__: null }) {
        const { budget = kPushDefaultBudget, backpressure = "strict", signal } = options;
        validateInteger(budget, "options.budget", 16384);
        validateBackpressure(backpressure);
        if (signal !== undefined) {
            validateAbortSignal(signal, "options.signal");
        }
        this.#budget = budget;
        this.#backpressure = backpressure;
        this.#signal = signal;
        this.#abortHandler = undefined;

        if (this.#signal) {
            this.#abortHandler = () => {
                this.fail(this.#signal.reason);
            };
            onSignalAbort(this.#signal, this.#abortHandler);
        }
    }

    get canWrite() {
        if (this.#writerState !== "open" || this.#consumerState !== "active") {
            return null;
        }
        if (this.#bufferedBytes >= this.#budget) {
            return false;
        }
        return true;
    }

    canWriteSync() {
        if (this.#writerState !== "open") return false;
        if (this.#consumerState !== "active") return false;
        if (
            (this.#backpressure === "strict" || this.#backpressure === "unbounded") &&
            this.#bufferedBytes >= this.#budget
        ) {
            return false;
        }
        return true;
    }

    writeSync(chunks) {
        if (this.#writerState !== "open") return false;
        if (this.#consumerState !== "active") return false;

        return this.#writeEntry(createBatchEntry(chunks));
    }

    #writeEntry(entry) {
        const batchSize = entry.byteLength;

        if (batchSize === 0) return true;

        if (this.#bufferedBytes >= this.#budget) {
            switch (this.#backpressure) {
                case "strict":
                    return false;
                case "unbounded":
                    return false;
                case "drop-oldest":
                    while (this.#bufferedBytes >= this.#budget && this.#slots.length > 0) {
                        const evicted = this.#slots.shift();
                        this.#bufferedBytes -= evicted.byteLength;
                    }
                    break;
                case "drop-newest":
                    this.#bytesWritten += batchSize;
                    return true;
            }
        }

        this.#slots.push(entry);
        this.#bufferedBytes += batchSize;
        this.#bytesWritten += batchSize;

        this.#resolvePendingReads();

        if (this.#bufferedBytes < this.#budget) {
            this.#resolvePendingDrains(true);
        }
        return true;
    }

    async writeAsync(chunks, signal) {
        if (this.#writerState === "closed") {
            throw new ERR_INVALID_STATE.TypeError("Writer is closed");
        }
        if (this.#writerState === "closing") {
            throw new ERR_INVALID_STATE.TypeError("Writer is closing");
        }
        if (this.#writerState === "errored") {
            throw this.#error;
        }
        if (this.#consumerState !== "active") {
            throw this.#consumerState === "thrown" && this.#error
                ? this.#error
                : new ERR_INVALID_STATE.TypeError("Stream closed by consumer");
        }

        signal?.throwIfAborted();

        const entry = createBatchEntry(chunks);
        if (this.#writeEntry(entry)) {
            return;
        }

        switch (this.#backpressure) {
            case "strict":
                if (this.#pendingWrites.length >= 1) {
                    throw new ERR_INVALID_STATE.RangeError(
                        "Backpressure violation: too many pending writes. " +
                            "Await each write() call to respect backpressure."
                    );
                }
                return this.#createPendingWrite(entry, signal);
            case "unbounded":
                return this.#createPendingWrite(entry, signal);
            default:
                throw new ERR_INVALID_STATE(
                    "Unexpected: writeSync should have handled non-strict policy"
                );
        }
    }

    #createPendingWrite(batch, signal) {
        const { promise, resolve, reject } = PromiseWithResolvers();
        const entry = { __proto__: null, batch, resolve, reject };
        this.#pendingWrites.push(entry);

        if (signal) {
            const onAbort = () => {
                const idx = this.#pendingWrites.indexOf(entry);
                if (idx !== -1) {
                    this.#pendingWrites.removeAt(idx);
                    this.#resolvePendingReads();
                }
                reject(signal.reason ?? lazyDOMException("Aborted", "AbortError"));
            };

            entry.resolve = function () {
                signal.removeEventListener("abort", onAbort);
                resolve();
            };
            entry.reject = function (reason) {
                signal.removeEventListener("abort", onAbort);
                reject(reason);
            };

            signal.addEventListener("abort", onAbort, { __proto__: null, once: true });
        }

        return promise;
    }

    end() {
        if (this.#writerState === "errored") {
            return -2;
        }
        if (this.#writerState === "closing") {
            return -3;
        }
        if (this.#writerState === "closed") {
            return this.#bytesWritten;
        }

        this.#resolvePendingDrains(false);

        if (this.#slots.length === 0 && this.#pendingWrites.length === 0) {
            this.#writerState = "closed";
            this.#cleanup();
            this.#resolvePendingReads();
            return this.#bytesWritten;
        }

        this.#writerState = "closing";
        return -3;
    }

    endDrained() {
        if (
            this.#writerState !== "closing" ||
            this.#slots.length > 0 ||
            this.#pendingWrites.length > 0
        ) {
            return;
        }
        this.#writerState = "closed";
        this.#cleanup();
        if (this.#pendingEnd) {
            this.#pendingEnd.resolve(this.#bytesWritten);
            this.#pendingEnd = null;
        }
    }

    fail(reason = kNoFailReason) {
        if (this.#writerState === "errored" || this.#writerState === "closed") {
            return;
        }

        const wasClosing = this.#writerState === "closing";
        this.#writerState = "errored";
        this.#error = reason === kNoFailReason ? new ERR_INVALID_STATE("Failed") : reason;
        this.#cleanup();
        this.#rejectPendingReads(this.#error);
        this.#rejectPendingDrains(this.#error);
        this.#rejectPendingWrites(this.#error);

        if (wasClosing) {
            if (this.#pendingEnd) {
                this.#pendingEnd.reject(this.#error);
                this.#pendingEnd = null;
            }
        }
    }

    get totalBytesWritten() {
        return this.#bytesWritten;
    }

    get error() {
        return this.#error;
    }

    get backpressurePolicy() {
        return this.#backpressure;
    }

    get writerState() {
        return this.#writerState;
    }

    getPendingEndPromise() {
        if (this.#pendingEnd === null) {
            const { promise, resolve, reject } = PromiseWithResolvers();
            this.#pendingEnd = { __proto__: null, promise, resolve, reject };
        }
        return this.#pendingEnd.promise;
    }

    waitForDrain() {
        const { promise, resolve, reject } = PromiseWithResolvers();
        ArrayPrototypePush(this.#pendingDrains, { __proto__: null, resolve, reject });
        return promise;
    }

    async read() {
        if (this.#consumerState === "returned") {
            return { __proto__: null, done: true, value: undefined };
        }
        if (this.#consumerState === "thrown") {
            throw this.#error;
        }

        if (this.#slots.length > 0) {
            const result = this.#drain();
            this.#resolvePendingWrites();
            return { __proto__: null, done: false, value: result };
        }

        if (this.#writerState === "closing") {
            this.endDrained();
            return { __proto__: null, value: undefined, done: true };
        }

        if (this.#writerState === "closed") {
            return { __proto__: null, value: undefined, done: true };
        }

        if (this.#writerState === "errored") {
            throw this.#error;
        }

        const { promise, resolve, reject } = PromiseWithResolvers();
        this.#pendingReads.push({ __proto__: null, resolve, reject });
        return promise;
    }

    consumerReturn() {
        if (this.#consumerState !== "active") return;
        this.#consumerState = "returned";
        const error = new ERR_INVALID_STATE.TypeError("Stream closed by consumer");
        consumerReturnErrors.add(error);
        this.#terminateWriterFromConsumer(error);
        this.#resolvePendingReads();

        this.#resolvePendingDrains(false);
    }

    consumerThrow(error) {
        if (this.#consumerState !== "active") return;
        this.#consumerState = "thrown";
        this.#error = error;
        this.#terminateWriterFromConsumer(error);
        this.#rejectPendingReads(error);

        this.#rejectPendingDrains(error);
    }

    #drain() {
        try {
            if (this.#slots.length === 1) {
                const result = validateBatchEntry(this.#slots.shift());
                this.#bufferedBytes = 0;
                return result;
            }

            const result = [];
            for (let i = 0; i < this.#slots.length; i++) {
                const batch = validateBatchEntry(this.#slots.get(i));
                for (let j = 0; j < batch.length; j++) {
                    ArrayPrototypePush(result, batch[j]);
                }
            }
            this.#slots.clear();
            this.#bufferedBytes = 0;
            return result;
        } catch (error) {
            this.#slots.clear();
            this.#bufferedBytes = 0;
            this.fail(error);
            throw error;
        }
    }

    #terminateWriterFromConsumer(error) {
        this.#slots.clear();
        this.#bufferedBytes = 0;
        if (this.#writerState === "open" || this.#writerState === "closing") {
            this.#writerState = "errored";
            this.#error = error;
        }
        this.#cleanup();
        this.#rejectPendingWrites(error);
        if (this.#pendingEnd) {
            this.#pendingEnd.reject(error);
            this.#pendingEnd = null;
        }
    }

    #resolvePendingReads() {
        while (this.#pendingReads.length > 0) {
            if (this.#consumerState === "returned") {
                const pending = this.#pendingReads.shift();
                pending.resolve({ __proto__: null, done: true, value: undefined });
            } else if (this.#consumerState === "thrown") {
                const pending = this.#pendingReads.shift();
                pending.reject(this.#error);
            } else if (this.#slots.length > 0) {
                const pending = this.#pendingReads.shift();
                try {
                    const result = this.#drain();
                    this.#resolvePendingWrites();
                    pending.resolve({ __proto__: null, done: false, value: result });
                } catch (error) {
                    pending.reject(error);
                }
            } else if (
                this.#writerState === "closing" &&
                this.#slots.length === 0 &&
                this.#pendingWrites.length === 0
            ) {
                this.endDrained();
                const pending = this.#pendingReads.shift();
                pending.resolve({ __proto__: null, value: undefined, done: true });
            } else if (this.#writerState === "closed") {
                const pending = this.#pendingReads.shift();
                pending.resolve({ __proto__: null, value: undefined, done: true });
            } else if (this.#writerState === "errored") {
                const pending = this.#pendingReads.shift();
                pending.reject(this.#error);
            } else {
                break;
            }
        }
    }

    #resolvePendingWrites() {
        while (this.#pendingWrites.length > 0 && this.#bufferedBytes < this.#budget) {
            const pending = this.#pendingWrites.shift();
            try {
                validateBatchEntry(pending.batch);
                this.#slots.push(pending.batch);
                this.#bufferedBytes += pending.batch.byteLength;
                this.#bytesWritten += pending.batch.byteLength;
                pending.resolve();
            } catch (error) {
                pending.reject(error);
            }
        }

        if (this.#bufferedBytes < this.#budget) {
            this.#resolvePendingDrains(true);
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

    #rejectPendingReads(error) {
        while (this.#pendingReads.length > 0) {
            this.#pendingReads.shift().reject(error);
        }
    }

    #rejectPendingWrites(error) {
        while (this.#pendingWrites.length > 0) {
            this.#pendingWrites.shift().reject(error);
        }
    }

    #cleanup() {
        if (this.#signal && this.#abortHandler) {
            this.#signal.removeEventListener("abort", this.#abortHandler);
            this.#abortHandler = undefined;
        }
    }
}

class PushWriter {
    #queue;

    constructor(queue) {
        this.#queue = queue;
    }

    [drainableProtocol]() {
        const canWrite = this.canWrite;
        if (canWrite === null) return null;
        if (canWrite) return PromiseResolve(true);
        return this.#queue.waitForDrain();
    }

    get canWrite() {
        return this.#queue.canWrite;
    }

    write(chunk, options) {
        const signal = getWriterSignal(options);
        if (!signal && this.#queue.canWriteSync()) {
            const bytes = toUint8Array(chunk);
            this.#queue.writeSync([bytes]);
            return kResolvedPromise;
        }
        const bytes = toUint8Array(chunk);
        return this.#queue.writeAsync([bytes], signal);
    }

    writev(chunks, options) {
        validateArray(chunks, "chunks");
        const signal = getWriterSignal(options);
        const bytes = convertChunks(chunks);
        if (!signal && this.#queue.writeSync(bytes)) {
            return kResolvedPromise;
        }
        return this.#queue.writeAsync(bytes, signal);
    }

    writeSync(chunk) {
        const bytes = toUint8Array(chunk);
        return this.#queue.writeSync([bytes]);
    }

    writevSync(chunks) {
        validateArray(chunks, "chunks");
        const bytes = convertChunks(chunks);
        return this.#queue.writeSync(bytes);
    }

    end(options) {
        const signal = getWriterSignal(options);
        if (signal?.aborted) return PromiseReject(signal.reason);

        const result = this.#queue.end();
        if (result === -2) {
            return PromiseReject(this.#queue.error);
        }
        if (result === -3) {
            return raceEndWithSignal(this.#queue.getPendingEndPromise(), signal);
        }

        return PromiseResolve(result);
    }

    endSync() {
        const result = this.#queue.end();
        if (result === -2) return -1;

        if (result === -3) return -1;

        return result;
    }

    fail(reason) {
        this.#queue.fail(arguments.length === 0 ? kNoFailReason : reason);
    }

    [SymbolAsyncDispose]() {
        const state = this.#queue.writerState;
        if (state === "closing") {
            return this.#queue.getPendingEndPromise();
        }
        if (state === "open") {
            this.fail();
        }
        return PromiseResolve();
    }

    [SymbolDispose]() {
        this.fail();
    }
}

function createReadable(queue) {
    return {
        __proto__: null,
        [SymbolAsyncIterator]() {
            return {
                __proto__: null,
                async next() {
                    return queue.read();
                },
                async return() {
                    queue.consumerReturn();
                    return { __proto__: null, value: undefined, done: true };
                },
                async throw(error) {
                    queue.consumerThrow(error);
                    throw error;
                },
            };
        },
    };
}

function parseArgs(args) {
    const result = parsePullArgs(args);

    if (result.options === undefined) {
        result.options = { __proto__: null };
    }
    return result;
}

function push(...args) {
    const { transforms, options } = parseArgs(args);

    const queue = new PushQueue(options);
    const writer = new PushWriter(queue);
    const rawReadable = createReadable(queue);

    let readable;
    if (transforms.length > 0) {
        readable = pullWithConsumerCleanup(rawReadable, transforms, options.signal);
    } else {
        readable = rawReadable;
    }

    return { __proto__: null, writer, readable };
}

export default {
    isConsumerReturnError,
    push,
};
