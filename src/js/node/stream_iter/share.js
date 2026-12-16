// Adapted from Node.js v24.24.0 lib/internal/streams/iter/share.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import depTypes from "./types.js";
import depFrom from "./from.js";
import depPull from "./pull.js";
import depUtils from "./utils.js";
import depRingbuffer from "./ringbuffer.js";
import * as depErrors from "../stream/errors.js";
import * as depValidators from "../validators.js";

const {
    ArrayPrototypePush,
    PromisePrototypeThen,
    PromiseResolve,
    PromiseWithResolvers,
    SafePromiseRace,
    SafeSet,
    SymbolAsyncIterator,
    SymbolDispose,
    SymbolIterator,
} = depPrimordials;

const { shareProtocol, shareSyncProtocol } = depTypes;

const { from, fromSync, isAsyncIterable, isSyncIterable } = depFrom;

const { pullSync: pullSyncWithTransforms, pullWithConsumerCleanup } = depPull;

const {
    kMultiConsumerDefaultBudget,
    createBatchEntry,
    getMinCursor,
    hasProtocol,
    onSignalAbort,
    wrapError,
    parsePullArgs,
    validateBackpressure,
    validateBatchEntry,
} = depUtils;

const { RingBuffer } = depRingbuffer;

const {
    codes: {
        ERR_INVALID_ARG_TYPE,
        ERR_INVALID_ARG_VALUE,
        ERR_INVALID_RETURN_VALUE,
        ERR_INVALID_STATE,
        ERR_OUT_OF_RANGE,
    },
} = depErrors;
const { validateAbortSignal, validateInteger, validateObject } = depValidators;

const kNoShareError = Symbol("kNoShareError");
const kShareCancelled = Symbol("kShareCancelled");
const kSetFactorySignal = Symbol("kSetFactorySignal");

class ShareImpl {
    #source;
    #options;
    #buffer = new RingBuffer();
    #bufferStart = 0;
    #consumers = new SafeSet();
    #sourceIterator = null;
    #sourceExhausted = false;
    #sourceError;
    #cancelled = false;
    #pulling = false;
    #pullWaiters = [];
    #cancelPromise;
    #resolveCancel;
    #cancelError = kNoShareError;
    #cachedMinCursor = 0;
    #cachedMinCursorConsumers = 0;
    #abortHandler;

    #bufferedBytes = 0;

    constructor(source, options) {
        this.#source = source;
        this.#options = options;
        const { promise, resolve } = PromiseWithResolvers();
        this.#cancelPromise = promise;
        this.#resolveCancel = resolve;
    }

    get consumerCount() {
        return this.#consumers.size;
    }

    [kSetFactorySignal](signal) {
        this.#abortHandler = () => this.cancel(signal.reason);
        onSignalAbort(signal, this.#abortHandler);
    }

    pull(...args) {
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
            detached: false,
            error: kNoShareError,
            pendingNext: PromiseResolve(),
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

        return {
            __proto__: null,
            [SymbolAsyncIterator]() {
                const getNext = async () => {
                    for (;;) {
                        if (state.detached) {
                            if (state.error !== kNoShareError) throw state.error;
                            return { __proto__: null, done: true, value: undefined };
                        }

                        if (self.#cancelled) {
                            state.detached = true;
                            state.error = self.#cancelError;
                            self.#deleteConsumer(state);
                            if (state.error !== kNoShareError) throw state.error;
                            return { __proto__: null, done: true, value: undefined };
                        }

                        const bufferIndex = state.cursor - self.#bufferStart;
                        if (bufferIndex < self.#buffer.length) {
                            const chunk = self.#readEntry(self.#buffer.get(bufferIndex));
                            const cursor = state.cursor;
                            state.cursor++;
                            if (
                                cursor === self.#cachedMinCursor &&
                                --self.#cachedMinCursorConsumers === 0
                            ) {
                                self.#tryTrimBuffer();
                            }
                            return { __proto__: null, done: false, value: chunk };
                        }

                        if (self.#sourceExhausted) {
                            state.detached = true;
                            self.#deleteConsumer(state);
                            if (self.#sourceError !== undefined) {
                                state.error = self.#sourceError;
                                throw state.error;
                            }
                            return { __proto__: null, done: true, value: undefined };
                        }

                        let shouldBuffer;
                        try {
                            shouldBuffer = await self.#waitForBufferSpace();
                        } catch (error) {
                            state.detached = true;
                            if (self.#deleteConsumer(state)) {
                                self.#tryTrimBuffer();
                            }
                            throw error;
                        }
                        if (shouldBuffer === null) {
                            state.detached = true;
                            state.error = self.#cancelError;
                            self.#deleteConsumer(state);
                            if (state.error !== kNoShareError) throw state.error;
                            return { __proto__: null, done: true, value: undefined };
                        }

                        await self.#pullFromSource(!shouldBuffer);
                        if (!shouldBuffer) {
                            await self.#waitForBufferSpaceAfterDrop();
                        }
                    }
                };

                return {
                    __proto__: null,
                    next() {
                        const next = PromisePrototypeThen(state.pendingNext, getNext, getNext);
                        state.pendingNext = PromisePrototypeThen(next, undefined, () => {});
                        return next;
                    },

                    async return() {
                        state.detached = true;
                        state.resolve = null;
                        state.reject = null;
                        if (self.#deleteConsumer(state)) {
                            self.#tryTrimBuffer();
                        }
                        return { __proto__: null, done: true, value: undefined };
                    },

                    async throw() {
                        state.detached = true;
                        state.resolve = null;
                        state.reject = null;
                        if (self.#deleteConsumer(state)) {
                            self.#tryTrimBuffer();
                        }
                        return { __proto__: null, done: true, value: undefined };
                    },
                };
            },
        };
    }

    cancel(reason) {
        if (this.#cancelled) return;
        this.#cancelled = true;

        if (reason !== undefined) {
            this.#cancelError = reason;
        }

        this.#resolveCancel(kShareCancelled);
        this.#resolveCancel = null;

        if (this.#sourceIterator?.return) {
            try {
                PromisePrototypeThen(
                    PromiseResolve(this.#sourceIterator.return()),
                    undefined,
                    () => {}
                );
            } catch {}
        }

        for (const consumer of this.#consumers) {
            consumer.error = this.#cancelError;
            if (consumer.resolve) {
                if (reason !== undefined) {
                    consumer.reject?.(reason);
                } else {
                    consumer.resolve({ __proto__: null, done: true, value: undefined });
                }
                consumer.resolve = null;
                consumer.reject = null;
            }
            consumer.detached = true;
        }
        this.#consumers.clear();
        this.#buffer.clear();
        this.#bufferedBytes = 0;
        this.#cleanupFactorySignal();

        for (let i = 0; i < this.#pullWaiters.length; i++) {
            this.#pullWaiters[i]();
        }
        this.#pullWaiters = [];
    }

    [SymbolDispose]() {
        this.cancel();
    }

    async #waitForBufferSpace() {
        while (this.#bufferedBytes >= this.#options.budget) {
            if (this.#cancelled || this.#sourceError !== undefined || this.#sourceExhausted) {
                return this.#cancelled ? null : true;
            }

            switch (this.#options.backpressure) {
                case "strict":
                    throw new ERR_OUT_OF_RANGE(
                        "buffered bytes",
                        `< ${this.#options.budget}`,
                        this.#bufferedBytes
                    );
                case "unbounded": {
                    const { promise, resolve } = PromiseWithResolvers();
                    ArrayPrototypePush(this.#pullWaiters, resolve);
                    await promise;
                    break;
                }
                case "drop-oldest":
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
                    return true;
                case "drop-newest":
                    return false;
            }
        }
        return true;
    }

    async #waitForBufferSpaceAfterDrop() {
        while (
            this.#bufferedBytes >= this.#options.budget &&
            !this.#cancelled &&
            this.#sourceError === undefined &&
            !this.#sourceExhausted
        ) {
            const { promise, resolve } = PromiseWithResolvers();
            ArrayPrototypePush(this.#pullWaiters, resolve);
            await promise;
        }
    }

    #pullFromSource(discard = false) {
        if (this.#sourceExhausted || this.#cancelled) {
            return PromiseResolve();
        }

        if (this.#pulling) {
            const { promise, resolve } = PromiseWithResolvers();
            ArrayPrototypePush(this.#pullWaiters, resolve);
            return promise;
        }

        this.#pulling = true;

        return (async () => {
            try {
                if (!this.#sourceIterator) {
                    if (isAsyncIterable(this.#source)) {
                        this.#sourceIterator = this.#source[SymbolAsyncIterator]();
                    } else if (isSyncIterable(this.#source)) {
                        const syncIterator = this.#source[SymbolIterator]();
                        this.#sourceIterator = {
                            __proto__: null,
                            async next() {
                                return syncIterator.next();
                            },
                            async return() {
                                return (
                                    syncIterator.return?.() ?? {
                                        __proto__: null,
                                        done: true,
                                        value: undefined,
                                    }
                                );
                            },
                        };
                    } else {
                        throw new ERR_INVALID_ARG_TYPE(
                            "source",
                            ["AsyncIterable", "Iterable"],
                            this.#source
                        );
                    }
                }

                const result = await SafePromiseRace([
                    this.#sourceIterator.next(),
                    this.#cancelPromise,
                ]);

                if (this.#cancelled || result === kShareCancelled) return;

                if (result.done) {
                    this.#sourceExhausted = true;
                } else if (!discard) {
                    const entry = createBatchEntry(result.value);
                    this.#buffer.push(entry);
                    this.#bufferedBytes += entry.byteLength;
                }
            } catch (error) {
                this.#sourceError = wrapError(error);
                this.#sourceExhausted = true;
            } finally {
                if (this.#sourceExhausted && this.#consumers.size === 0) {
                    this.#cleanupFactorySignal();
                }
                this.#pulling = false;
                for (let i = 0; i < this.#pullWaiters.length; i++) {
                    this.#pullWaiters[i]();
                }
                this.#pullWaiters = [];
            }
        })();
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
            for (let i = 0; i < this.#pullWaiters.length; i++) {
                this.#pullWaiters[i]();
            }
            this.#pullWaiters = [];
        }
    }

    #readEntry(entry) {
        try {
            return validateBatchEntry(entry);
        } catch (error) {
            this.cancel(error);
            this.#buffer.clear();
            this.#bufferedBytes = 0;
            throw error;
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

    #cleanupFactorySignal() {
        if (this.#abortHandler !== undefined) {
            this.#options.signal.removeEventListener("abort", this.#abortHandler);
            this.#abortHandler = undefined;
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
            const shouldTrimBuffer = this.#deleteConsumerFromMin(consumer);
            if (this.#sourceExhausted && this.#consumers.size === 0) {
                this.#cleanupFactorySignal();
            }
            return shouldTrimBuffer;
        }
        return false;
    }
}

class SyncShareImpl {
    #source;
    #options;
    #buffer = new RingBuffer();
    #bufferStart = 0;
    #consumers = new SafeSet();
    #sourceIterator = null;
    #sourceExhausted = false;
    #sourceError;
    #cancelled = false;
    #pulling = false;
    #cachedMinCursor = 0;
    #cachedMinCursorConsumers = 0;

    #bufferedBytes = 0;

    constructor(source, options) {
        this.#source = source;
        this.#options = options;
    }

    get consumerCount() {
        return this.#consumers.size;
    }

    pull(...transforms) {
        const rawConsumer = this.#createRawConsumer();

        if (transforms.length > 0) {
            return pullSyncWithTransforms(rawConsumer, ...transforms);
        }
        return rawConsumer;
    }

    #createRawConsumer() {
        const state = {
            __proto__: null,
            cursor: this.#bufferStart,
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

        return {
            __proto__: null,
            [SymbolIterator]() {
                return {
                    __proto__: null,
                    next() {
                        if (self.#sourceError !== undefined) {
                            state.detached = true;
                            self.#deleteConsumer(state);
                            throw self.#sourceError;
                        }
                        if (state.detached) {
                            return { __proto__: null, done: true, value: undefined };
                        }
                        if (self.#cancelled) {
                            state.detached = true;
                            self.#deleteConsumer(state);
                            return { __proto__: null, done: true, value: undefined };
                        }

                        const bufferIndex = state.cursor - self.#bufferStart;
                        if (bufferIndex < self.#buffer.length) {
                            const chunk = self.#readEntry(self.#buffer.get(bufferIndex));
                            const cursor = state.cursor;
                            state.cursor++;
                            if (
                                cursor === self.#cachedMinCursor &&
                                --self.#cachedMinCursorConsumers === 0
                            ) {
                                self.#tryTrimBuffer();
                            }
                            return { __proto__: null, done: false, value: chunk };
                        }

                        if (self.#sourceExhausted) {
                            state.detached = true;
                            self.#deleteConsumer(state);
                            return { __proto__: null, done: true, value: undefined };
                        }

                        if (self.#bufferedBytes >= self.#options.budget) {
                            switch (self.#options.backpressure) {
                                case "strict": {
                                    const error = new ERR_OUT_OF_RANGE(
                                        "buffered bytes",
                                        `< ${self.#options.budget}`,
                                        self.#bufferedBytes
                                    );

                                    state.detached = true;
                                    if (self.#deleteConsumer(state)) {
                                        self.#tryTrimBuffer();
                                    }
                                    throw error;
                                }
                                case "drop-oldest":
                                    while (
                                        self.#bufferedBytes >= self.#options.budget &&
                                        self.#buffer.length > 0
                                    ) {
                                        const evicted = self.#buffer.shift();
                                        self.#bufferedBytes -= evicted.byteLength;
                                        self.#bufferStart++;
                                    }
                                    for (const consumer of self.#consumers) {
                                        if (consumer.cursor < self.#bufferStart) {
                                            self.#deleteConsumerFromMin(consumer);
                                            consumer.cursor = self.#bufferStart;
                                        }
                                    }
                                    self.#recomputeMinCursor();
                                    break;
                            }
                        }

                        self.#pullFromSource();

                        if (self.#sourceError !== undefined) {
                            state.detached = true;
                            self.#deleteConsumer(state);
                            throw self.#sourceError;
                        }

                        const newBufferIndex = state.cursor - self.#bufferStart;
                        if (newBufferIndex < self.#buffer.length) {
                            const chunk = self.#readEntry(self.#buffer.get(newBufferIndex));
                            const cursor = state.cursor;
                            state.cursor++;
                            if (
                                cursor === self.#cachedMinCursor &&
                                --self.#cachedMinCursorConsumers === 0
                            ) {
                                self.#tryTrimBuffer();
                            }
                            return { __proto__: null, done: false, value: chunk };
                        }

                        if (self.#sourceExhausted) {
                            state.detached = true;
                            self.#deleteConsumer(state);
                            return { __proto__: null, done: true, value: undefined };
                        }

                        return { __proto__: null, done: true, value: undefined };
                    },

                    return() {
                        state.detached = true;
                        if (self.#deleteConsumer(state)) {
                            self.#tryTrimBuffer();
                        }
                        return { __proto__: null, done: true, value: undefined };
                    },

                    throw() {
                        state.detached = true;
                        if (self.#deleteConsumer(state)) {
                            self.#tryTrimBuffer();
                        }
                        return { __proto__: null, done: true, value: undefined };
                    },
                };
            },
        };
    }

    cancel(reason) {
        if (this.#cancelled) return;
        this.#cancelled = true;

        if (reason !== undefined) {
            this.#sourceError = reason;
        }

        if (this.#sourceIterator?.return) {
            this.#sourceIterator.return();
        }

        for (const consumer of this.#consumers) {
            consumer.detached = true;
        }
        this.#consumers.clear();
    }

    [SymbolDispose]() {
        this.cancel();
    }

    #pullFromSource() {
        if (this.#sourceExhausted || this.#cancelled) return;

        if (this.#pulling) {
            throw new ERR_INVALID_STATE(
                "shareSync() source cannot be read while it is producing a value"
            );
        }

        this.#pulling = true;
        try {
            this.#sourceIterator ||= this.#source[SymbolIterator]();

            const result = this.#sourceIterator.next();

            if (result.done) {
                this.#sourceExhausted = true;
            } else {
                const entry = createBatchEntry(result.value);
                this.#buffer.push(entry);
                this.#bufferedBytes += entry.byteLength;
            }
        } catch (error) {
            this.#sourceError = wrapError(error);
            this.#sourceExhausted = true;
        } finally {
            this.#pulling = false;
        }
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
        }
    }

    #readEntry(entry) {
        try {
            return validateBatchEntry(entry);
        } catch (error) {
            this.cancel(error);
            this.#buffer.clear();
            this.#bufferedBytes = 0;
            throw error;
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
}

function share(source, options = { __proto__: null }) {
    const normalized = from(source);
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

    const shareImpl = new ShareImpl(normalized, opts);

    if (signal) {
        shareImpl[kSetFactorySignal](signal);
    }

    return shareImpl;
}

function shareSync(source, options = { __proto__: null }) {
    const normalized = fromSync(source);
    validateObject(options, "options");
    const { budget = kMultiConsumerDefaultBudget, backpressure = "strict" } = options;
    validateInteger(budget, "options.budget", 16384);
    validateBackpressure(backpressure);

    if (backpressure === "unbounded" || backpressure === "drop-newest") {
        throw new ERR_INVALID_ARG_VALUE(
            "options.backpressure",
            backpressure,
            `${backpressure} is not supported by shareSync()`
        );
    }

    const opts = {
        __proto__: null,
        budget,
        backpressure,
    };

    return new SyncShareImpl(normalized, opts);
}

function isShareable(value) {
    return hasProtocol(value, shareProtocol);
}

function isSyncShareable(value) {
    return hasProtocol(value, shareSyncProtocol);
}

const Share = {
    __proto__: null,
    from(input, options) {
        if (isShareable(input)) {
            const result = input[shareProtocol](options);
            if (result === null || typeof result !== "object") {
                throw new ERR_INVALID_RETURN_VALUE(
                    "an object",
                    "[Symbol.for('Stream.shareProtocol')]",
                    result
                );
            }
            return result;
        }
        if (isAsyncIterable(input) || isSyncIterable(input)) {
            return share(input, options);
        }
        throw new ERR_INVALID_ARG_TYPE("input", ["Shareable", "AsyncIterable", "Iterable"], input);
    },
};

const SyncShare = {
    __proto__: null,
    fromSync(input, options) {
        if (isSyncShareable(input)) {
            const result = input[shareSyncProtocol](options);
            if (result === null || typeof result !== "object") {
                throw new ERR_INVALID_RETURN_VALUE(
                    "an object",
                    "[Symbol.for('Stream.shareSyncProtocol')]",
                    result
                );
            }
            return result;
        }
        if (isSyncIterable(input)) {
            return shareSync(input, options);
        }
        throw new ERR_INVALID_ARG_TYPE("input", ["SyncShareable", "Iterable"], input);
    },
};

export default {
    Share,
    SyncShare,
    share,
    shareSync,
};
