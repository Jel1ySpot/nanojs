// Adapted from Node.js v24.24.0 lib/internal/streams/iter/consumers.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "../stream/helpers.js";
import * as depErrors from "../stream/errors.js";
import * as depValidators from "../validators.js";
import depFrom from "./from.js";
import depUtils from "./utils.js";
import depTypes from "./types.js";
import { types as depUtilTypes } from "../util.js";

const {
    ArrayBufferIsView,
    ArrayBufferPrototypeGetByteLength,
    ArrayBufferPrototypeSlice,
    ArrayPrototypeMap,
    ArrayPrototypePush,
    ArrayPrototypeShift,
    ArrayPrototypeSlice,
    PromisePrototypeThen,
    SafePromiseAllReturnVoid,
    SafeSet,
    SymbolAsyncIterator,
    TypedArrayPrototypeGetBuffer,
    TypedArrayPrototypeGetByteLength,
    TypedArrayPrototypeGetByteOffset,
    TypedArrayPrototypeSet,
} = depPrimordials;

const {
    codes: { ERR_INVALID_ARG_VALUE, ERR_OUT_OF_RANGE },
} = depErrors;
const { TextDecoder } = depHelpers;
const { validateAbortSignal, validateFunction, validateInteger, validateObject, validateString } =
    depValidators;

const { markPromiseAsHandled } = depHelpers;

const { from, fromSync, isAsyncIterable, isSyncIterable } = depFrom;

const { concatBytes, createBatchEntry, validateBatchEntry, yieldAbortable } = depUtils;

const { drainableProtocol, toAsyncStreamable, toStreamable } = depTypes;

const { isAnyArrayBuffer, isSharedArrayBuffer } = depUtilTypes;

function isMergeOptions(value) {
    return (
        value !== null &&
        typeof value === "object" &&
        !ArrayBufferIsView(value) &&
        typeof value[toStreamable] !== "function" &&
        typeof value[toAsyncStreamable] !== "function" &&
        !isAsyncIterable(value) &&
        !isSyncIterable(value) &&
        !isAnyArrayBuffer(value)
    );
}

function flattenBatchEntries(entries) {
    const chunks = [];
    for (let i = 0; i < entries.length; i++) {
        const batch = validateBatchEntry(entries[i]);
        for (let j = 0; j < batch.length; j++) {
            ArrayPrototypePush(chunks, batch[j]);
        }
    }
    return chunks;
}

function collectSync(source, limit) {
    const normalized = fromSync(source);
    const entries = [];
    let totalBytes = 0;

    for (const batch of normalized) {
        const entry = createBatchEntry(batch);
        if (limit !== undefined) {
            for (let i = 0; i < entry.views.length; i++) {
                totalBytes += entry.views[i].byteLength;
                if (totalBytes > limit) {
                    throw new ERR_OUT_OF_RANGE("totalBytes", `<= ${limit}`, totalBytes);
                }
            }
        }
        ArrayPrototypePush(entries, entry);
    }

    return flattenBatchEntries(entries);
}

async function collectAsync(source, signal, limit) {
    signal?.throwIfAborted();

    const normalized = from(source);
    const entries = [];

    if (!signal && limit === undefined) {
        for await (const batch of normalized) {
            ArrayPrototypePush(entries, createBatchEntry(batch));
        }
        return flattenBatchEntries(entries);
    }

    let totalBytes = 0;
    const iterable = signal ? yieldAbortable(normalized, signal) : normalized;

    for await (const batch of iterable) {
        signal?.throwIfAborted();
        const entry = createBatchEntry(batch);
        if (limit !== undefined) {
            for (let i = 0; i < entry.views.length; i++) {
                totalBytes += entry.views[i].byteLength;
                if (totalBytes > limit) {
                    throw new ERR_OUT_OF_RANGE("totalBytes", `<= ${limit}`, totalBytes);
                }
            }
        }
        ArrayPrototypePush(entries, entry);
    }

    return flattenBatchEntries(entries);
}

function toArrayBuffer(data) {
    const byteOffset = TypedArrayPrototypeGetByteOffset(data);
    const byteLength = TypedArrayPrototypeGetByteLength(data);
    const buffer = TypedArrayPrototypeGetBuffer(data);
    if (isSharedArrayBuffer(buffer)) {
        const copy = new Uint8Array(byteLength);
        TypedArrayPrototypeSet(copy, data);
        return TypedArrayPrototypeGetBuffer(copy);
    }
    if (byteOffset === 0 && byteLength === ArrayBufferPrototypeGetByteLength(buffer)) {
        return buffer;
    }
    return ArrayBufferPrototypeSlice(buffer, byteOffset, byteOffset + byteLength);
}

function validateBaseConsumerOptions(options) {
    validateObject(options, "options");
    if (options.limit !== undefined) {
        validateInteger(options.limit, "options.limit", 0);
    }
    if (options.encoding !== undefined) {
        validateString(options.encoding, "options.encoding");
        try {
            new TextDecoder(options.encoding);
        } catch {
            throw new ERR_INVALID_ARG_VALUE.RangeError("options.encoding", options.encoding);
        }
    }
}

function validateConsumerOptions(options) {
    validateBaseConsumerOptions(options);
    if (options.signal !== undefined) {
        validateAbortSignal(options.signal, "options.signal");
    }
}

function validateSyncConsumerOptions(options) {
    validateBaseConsumerOptions(options);
}

const kNullPrototype = { __proto__: null };

function bytesSync(source, options = kNullPrototype) {
    validateSyncConsumerOptions(options);
    return concatBytes(collectSync(source, options.limit));
}

function textSync(source, options = kNullPrototype) {
    validateSyncConsumerOptions(options);
    const data = concatBytes(collectSync(source, options.limit));
    const decoder = new TextDecoder(options.encoding ?? "utf-8", {
        __proto__: null,
        fatal: true,
    });
    return decoder.decode(data);
}

function arrayBufferSync(source, options = kNullPrototype) {
    validateSyncConsumerOptions(options);
    return toArrayBuffer(concatBytes(collectSync(source, options.limit)));
}

function arraySync(source, options = kNullPrototype) {
    validateSyncConsumerOptions(options);
    return collectSync(source, options.limit);
}

async function bytes(source, options = kNullPrototype) {
    validateConsumerOptions(options);
    const chunks = await collectAsync(source, options.signal, options.limit);
    return concatBytes(chunks);
}

async function text(source, options = kNullPrototype) {
    validateConsumerOptions(options);
    const chunks = await collectAsync(source, options.signal, options.limit);
    const data = concatBytes(chunks);
    const decoder = new TextDecoder(options.encoding ?? "utf-8", {
        __proto__: null,
        fatal: true,
    });
    return decoder.decode(data);
}

async function arrayBuffer(source, options = kNullPrototype) {
    validateConsumerOptions(options);
    const chunks = await collectAsync(source, options.signal, options.limit);
    return toArrayBuffer(concatBytes(chunks));
}

async function array(source, options = kNullPrototype) {
    validateConsumerOptions(options);
    return collectAsync(source, options.signal, options.limit);
}

function tap(callback) {
    validateFunction(callback, "callback");
    return async (chunks, options) => {
        await callback(chunks, options);
        return chunks;
    };
}

function tapSync(callback) {
    validateFunction(callback, "callback");
    return (chunks) => {
        callback(chunks);
        return chunks;
    };
}

function ondrain(drainable) {
    if (drainable === null || drainable === undefined || typeof drainable !== "object") {
        return null;
    }

    if (!(drainableProtocol in drainable) || typeof drainable[drainableProtocol] !== "function") {
        return null;
    }

    return drainable[drainableProtocol]();
}

const kNoMergeError = Symbol("kNoMergeError");

function merge(...args) {
    let sources;
    let options;

    if (args.length > 0 && isMergeOptions(args[args.length - 1])) {
        options = args[args.length - 1];
        sources = ArrayPrototypeSlice(args, 0, -1);
    } else {
        sources = args;
    }

    if (options?.signal !== undefined) {
        validateAbortSignal(options.signal, "options.signal");
    }

    const normalized = ArrayPrototypeMap(sources, (source) => from(source));

    return {
        __proto__: null,
        async *[SymbolAsyncIterator]() {
            const signal = options?.signal;

            signal?.throwIfAborted();

            if (normalized.length === 0) return;

            if (normalized.length === 1) {
                const source =
                    signal !== undefined && isAsyncIterable(sources[0])
                        ? from(yieldAbortable(sources[0], signal))
                        : yieldAbortable(normalized[0], signal);
                for await (const batch of source) {
                    yield batch;
                }
                return;
            }

            const ready = [];
            const pendingPulls = new SafeSet();
            let activeCount = normalized.length;
            let waitResolve = null;
            let onAbort;
            let stopped = false;

            if (signal) {
                onAbort = () => {
                    if (waitResolve) {
                        waitResolve();
                        waitResolve = null;
                    }
                };
                signal.addEventListener("abort", onAbort, {
                    __proto__: null,
                    once: true,
                });
            }

            const onSettled = (iterator, result) => {
                pendingPulls.delete(iterator);
                if (stopped) return;
                if (result.done) {
                    activeCount--;
                } else {
                    ArrayPrototypePush(ready, {
                        __proto__: null,
                        kind: "value",
                        iterator,
                        value: result.value,
                    });
                }
                if (waitResolve) {
                    waitResolve();
                    waitResolve = null;
                }
            };

            const onRejected = (iterator, reason) => {
                pendingPulls.delete(iterator);
                if (stopped) return;
                ArrayPrototypePush(ready, {
                    __proto__: null,
                    kind: "error",
                    reason,
                });
                if (waitResolve) {
                    waitResolve();
                    waitResolve = null;
                }
            };

            const iterators = [];
            for (let i = 0; i < normalized.length; i++) {
                const iterator = normalized[i][SymbolAsyncIterator]();
                ArrayPrototypePush(iterators, iterator);
                pendingPulls.add(iterator);
                PromisePrototypeThen(
                    iterator.next(),
                    (r) => onSettled(iterator, r),
                    (reason) => onRejected(iterator, reason)
                );
            }

            let primaryError = kNoMergeError;
            try {
                while (activeCount > 0 || ready.length > 0) {
                    signal?.throwIfAborted();

                    while (ready.length > 0) {
                        const item = ArrayPrototypeShift(ready);
                        if (item.kind === "error") {
                            throw item.reason;
                        }
                        yield item.value;
                        pendingPulls.add(item.iterator);
                        PromisePrototypeThen(
                            item.iterator.next(),
                            (r) => onSettled(item.iterator, r),
                            (reason) => onRejected(item.iterator, reason)
                        );
                    }

                    if (activeCount > 0) {
                        await new Promise((resolve) => {
                            waitResolve = resolve;
                            if (signal?.aborted) {
                                waitResolve = null;
                                resolve();
                            }
                        });
                    }
                }
            } catch (err) {
                primaryError = err;
            } finally {
                stopped = true;
                if (onAbort !== undefined) {
                    signal.removeEventListener("abort", onAbort);
                }

                await cleanupIterators(iterators, primaryError, pendingPulls);
            }
        },
    };
}

async function cleanupIterators(iterators, primaryError, pendingPulls) {
    let cleanupError = kNoMergeError;
    await SafePromiseAllReturnVoid(iterators, async (iterator) => {
        if (iterator.return) {
            try {
                const result = iterator.return();
                if (pendingPulls.has(iterator)) {
                    markPromiseAsHandled(result);
                } else {
                    await result;
                }
            } catch (err) {
                if (cleanupError === kNoMergeError) cleanupError = err;
            }
        }
    });
    if (cleanupError !== kNoMergeError) {
        if (primaryError !== kNoMergeError) {
            throw new SuppressedError(primaryError, cleanupError);
        }

        throw cleanupError;
    }
    if (primaryError !== kNoMergeError) {
        throw primaryError;
    }
}

export default {
    array,
    arrayBuffer,
    arrayBufferSync,
    arraySync,
    bytes,
    bytesSync,
    merge,
    ondrain,
    tap,
    tapSync,
    text,
    textSync,
};
