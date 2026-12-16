// Adapted from Node.js v24.24.0 lib/internal/streams/iter/from.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "../stream/helpers.js";
import * as depErrors from "../stream/errors.js";
import { types as depUtilTypes } from "../util.js";
import depTypes from "./types.js";
import depUtils from "./utils.js";

const {
    ArrayBufferIsView,
    ArrayIsArray,
    ArrayPrototypeEvery,
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    DataViewPrototypeGetBuffer,
    DataViewPrototypeGetByteLength,
    DataViewPrototypeGetByteOffset,
    FunctionPrototypeCall,
    PromisePrototypeThen,
    PromiseResolve,
    PromiseWithResolvers,
    SymbolAsyncIterator,
    SymbolIterator,
    TypedArrayPrototypeGetBuffer,
    TypedArrayPrototypeGetByteLength,
    TypedArrayPrototypeGetByteOffset,
} = depPrimordials;

const { markPromiseAsHandled } = depHelpers;

const {
    codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_RETURN_VALUE },
} = depErrors;
const { lazyDOMException } = depHelpers;

const { isAnyArrayBuffer, isPromise, isTypedArray, isUint8Array } = depUtilTypes;

const { kValidatedSource, toStreamable, toAsyncStreamable } = depTypes;

const { hasProtocol, kResolvedPromise, toUint8Array } = depUtils;

const FROM_BATCH_SIZE = 128;

function createNormalizationContext() {
    return {
        __proto__: null,
        cancelled: false,
        reason: undefined,
        resolve: null,
        suppressCleanup: false,
    };
}

function cancelNormalization(context, reason, suppressCleanup = false) {
    if (context.cancelled) return;
    context.cancelled = true;
    context.reason = reason;
    context.suppressCleanup = suppressCleanup;
    context.resolve?.();
}

function throwIfNormalizationCancelled(context) {
    if (context?.cancelled) throw context.reason;
}

function waitForNormalization(value, context) {
    if (context === undefined) return value;
    const { promise, resolve, reject } = PromiseWithResolvers();
    const onCancel = () => {
        if (context.resolve === onCancel) context.resolve = null;
        reject(context.reason);
    };
    PromisePrototypeThen(
        PromiseResolve(value),
        (result) => {
            if (context.resolve === onCancel) context.resolve = null;
            if (context.cancelled) {
                reject(context.reason);
            } else {
                resolve(result);
            }
        },
        (error) => {
            if (context.resolve === onCancel) context.resolve = null;
            reject(error);
        }
    );
    if (context.cancelled) {
        PromisePrototypeThen(kResolvedPromise, onCancel);
    } else {
        context.resolve = onCancel;
    }
    return promise;
}

function createNormalizationIterator(createIterator) {
    const context = createNormalizationContext();
    const iterator = createIterator(context);
    return {
        __proto__: null,
        next(value) {
            return FunctionPrototypeCall(iterator.next, iterator, value);
        },
        return(value) {
            cancelNormalization(context, lazyDOMException("Aborted", "AbortError"));
            return FunctionPrototypeCall(iterator.return, iterator, value);
        },
        throw(error) {
            cancelNormalization(context, error, true);
            return FunctionPrototypeCall(iterator.throw, iterator, error);
        },
        [SymbolAsyncIterator]() {
            return this;
        },
    };
}

function createNormalizationSource(createIterator) {
    return {
        __proto__: null,
        [SymbolAsyncIterator]() {
            return createNormalizationIterator(createIterator);
        },
    };
}

function isPrimitiveChunk(value) {
    return typeof value === "string" || isAnyArrayBuffer(value) || ArrayBufferIsView(value);
}

function isSyncIterable(value) {
    return typeof value !== "string" && typeof value?.[SymbolIterator] === "function";
}

function isAsyncIterable(value) {
    return typeof value?.[SymbolAsyncIterator] === "function";
}

function primitiveToUint8Array(chunk) {
    if (typeof chunk === "string") {
        return toUint8Array(chunk);
    }
    if (isAnyArrayBuffer(chunk)) {
        return new Uint8Array(chunk);
    }
    if (isUint8Array(chunk)) {
        return chunk;
    }

    return arrayBufferViewToUint8Array(chunk);
}

function arrayBufferViewToUint8Array(chunk) {
    if (isTypedArray(chunk)) {
        return new Uint8Array(
            TypedArrayPrototypeGetBuffer(chunk),
            TypedArrayPrototypeGetByteOffset(chunk),
            TypedArrayPrototypeGetByteLength(chunk)
        );
    }
    return new Uint8Array(
        DataViewPrototypeGetBuffer(chunk),
        DataViewPrototypeGetByteOffset(chunk),
        DataViewPrototypeGetByteLength(chunk)
    );
}

function* normalizeSyncValue(value) {
    if (isPrimitiveChunk(value)) {
        yield primitiveToUint8Array(value);
        return;
    }

    if (hasProtocol(value, toStreamable)) {
        const result = FunctionPrototypeCall(value[toStreamable], value);
        yield* normalizeSyncValue(result);
        return;
    }

    if (ArrayIsArray(value)) {
        for (let i = 0; i < value.length; i++) {
            yield* normalizeSyncValue(value[i]);
        }
        return;
    }

    if (isSyncIterable(value)) {
        for (const item of value) {
            yield* normalizeSyncValue(item);
        }
        return;
    }

    throw new ERR_INVALID_ARG_TYPE(
        "value",
        ["string", "ArrayBuffer", "ArrayBufferView", "Iterable", "toStreamable"],
        value
    );
}

function isUint8ArrayBatch(value) {
    if (!ArrayIsArray(value)) return false;
    const len = value.length;
    if (len === 0) return true;

    if (len === 1) return isUint8Array(value[0]);

    if (!isUint8Array(value[0]) || !isUint8Array(value[len - 1])) return false;
    if (len === 2) return true;
    for (let i = 1; i < len - 1; i++) {
        if (!isUint8Array(value[i])) return false;
    }
    return true;
}

function* yieldBoundedBatch(batch) {
    if (batch.length === 0) {
        return;
    }
    if (batch.length <= FROM_BATCH_SIZE) {
        yield batch;
        return;
    }
    for (let i = 0; i < batch.length; i += FROM_BATCH_SIZE) {
        yield ArrayPrototypeSlice(batch, i, i + FROM_BATCH_SIZE);
    }
}

function* normalizeSyncSource(source) {
    let batch = [];

    for (const value of source) {
        if (isUint8ArrayBatch(value)) {
            if (batch.length > 0) {
                yield batch;
                batch = [];
            }
            yield* yieldBoundedBatch(value);
            continue;
        }

        if (isUint8Array(value)) {
            ArrayPrototypePush(batch, value);
            if (batch.length === FROM_BATCH_SIZE) {
                yield batch;
                batch = [];
            }
            continue;
        }

        if (batch.length > 0) {
            yield batch;
            batch = [];
        }
        let valueBatch = [];
        for (const chunk of normalizeSyncValue(value)) {
            ArrayPrototypePush(valueBatch, chunk);
            if (valueBatch.length === FROM_BATCH_SIZE) {
                yield valueBatch;
                valueBatch = [];
            }
        }
        if (valueBatch.length > 0) {
            yield valueBatch;
        }
    }

    if (batch.length > 0) {
        yield batch;
    }
}

function yieldNormalizationAbortable(source, context) {
    if (context === undefined) return source;
    return {
        __proto__: null,
        [SymbolAsyncIterator]() {
            const iteratorMethod = source[SymbolAsyncIterator];
            const iterator = FunctionPrototypeCall(iteratorMethod, source);
            const nextMethod = iterator.next;
            let completed = false;
            let closed = false;
            let reading = false;

            async function closeSource(suppressError) {
                if (closed) return;
                closed = true;
                completed = true;

                if (suppressError) {
                    try {
                        const returnMethod = iterator.return;
                        if (typeof returnMethod === "function") {
                            const cleanup = PromisePrototypeThen(PromiseResolve(), () =>
                                FunctionPrototypeCall(returnMethod, iterator)
                            );
                            markPromiseAsHandled(cleanup);
                        }
                    } catch {}
                    return;
                }

                const returnMethod = iterator.return;
                if (typeof returnMethod === "function") {
                    const result = await FunctionPrototypeCall(returnMethod, iterator);
                    if (
                        (typeof result !== "object" && typeof result !== "function") ||
                        result === null
                    ) {
                        throw new ERR_INVALID_RETURN_VALUE(
                            "an object",
                            "iterator.return()",
                            result
                        );
                    }
                }
            }

            return {
                __proto__: null,
                async next() {
                    if (completed) {
                        return { __proto__: null, done: true, value: undefined };
                    }
                    throwIfNormalizationCancelled(context);
                    reading = true;

                    try {
                        const next = FunctionPrototypeCall(nextMethod, iterator);
                        const result = await waitForNormalization(next, context);
                        if (
                            (typeof result !== "object" && typeof result !== "function") ||
                            result === null
                        ) {
                            throw new ERR_INVALID_RETURN_VALUE(
                                "an object",
                                "iterator.next()",
                                result
                            );
                        }
                        if (result.done) {
                            reading = false;
                            throwIfNormalizationCancelled(context);
                            completed = true;
                            closed = true;
                            return { __proto__: null, done: true, value: result.value };
                        }
                        const value = result.value;
                        reading = false;
                        throwIfNormalizationCancelled(context);
                        return { __proto__: null, done: false, value };
                    } catch (error) {
                        if (context.cancelled) await closeSource(true);
                        reading = false;
                        throw error;
                    }
                },
                async return(value) {
                    await closeSource(context.suppressCleanup || (context.cancelled && reading));
                    return { __proto__: null, done: true, value };
                },
                async throw(error) {
                    await closeSource(context.suppressCleanup || (context.cancelled && reading));
                    throw error;
                },
                [SymbolAsyncIterator]() {
                    return this;
                },
            };
        },
    };
}

async function* normalizeAsyncValue(value, allowNestedAsyncStreamables = true, context) {
    throwIfNormalizationCancelled(context);

    if (isPromise(value)) {
        const resolved = await waitForNormalization(value, context);
        yield* normalizeAsyncValue(resolved, allowNestedAsyncStreamables, context);
        return;
    }

    if (isPrimitiveChunk(value)) {
        yield primitiveToUint8Array(value);
        return;
    }

    if (
        !allowNestedAsyncStreamables &&
        (isAsyncIterable(value) || hasProtocol(value, toAsyncStreamable))
    ) {
        throw new ERR_INVALID_ARG_TYPE(
            "value",
            ["string", "ArrayBuffer", "ArrayBufferView", "Iterable", "toStreamable"],
            value
        );
    }

    if (hasProtocol(value, toAsyncStreamable)) {
        const result = FunctionPrototypeCall(value[toAsyncStreamable], value);
        if (isPromise(result)) {
            yield* normalizeAsyncValue(
                await waitForNormalization(result, context),
                allowNestedAsyncStreamables,
                context
            );
        } else {
            yield* normalizeAsyncValue(result, allowNestedAsyncStreamables, context);
        }
        return;
    }

    if (hasProtocol(value, toStreamable)) {
        const result = FunctionPrototypeCall(value[toStreamable], value);
        yield* normalizeAsyncValue(result, allowNestedAsyncStreamables, context);
        return;
    }

    if (ArrayIsArray(value)) {
        for (let i = 0; i < value.length; i++) {
            yield* normalizeAsyncValue(value[i], allowNestedAsyncStreamables, context);
        }
        return;
    }

    if (isAsyncIterable(value)) {
        const iterable = yieldNormalizationAbortable(value, context);
        for await (const item of iterable) {
            yield* normalizeAsyncValue(item, allowNestedAsyncStreamables, context);
        }
        return;
    }

    if (isSyncIterable(value)) {
        for (const item of value) {
            yield* normalizeAsyncValue(item, allowNestedAsyncStreamables, context);
        }
        return;
    }

    throw new ERR_INVALID_ARG_TYPE(
        "value",
        [
            "string",
            "ArrayBuffer",
            "ArrayBufferView",
            "Iterable",
            "AsyncIterable",
            "toStreamable",
            "toAsyncStreamable",
        ],
        value
    );
}

async function* normalizeAsyncSource(source, context) {
    throwIfNormalizationCancelled(context);

    if (isAsyncIterable(source)) {
        const iterable = yieldNormalizationAbortable(source, context);
        for await (const value of iterable) {
            if (isUint8ArrayBatch(value)) {
                yield* yieldBoundedBatch(value);
                continue;
            }

            if (isUint8Array(value)) {
                yield [value];
                continue;
            }

            let batch = [];
            for await (const chunk of normalizeAsyncValue(value, true, context)) {
                ArrayPrototypePush(batch, chunk);
                if (batch.length === FROM_BATCH_SIZE) {
                    yield batch;
                    batch = [];
                }
            }
            if (batch.length > 0) {
                yield batch;
            }
        }
        return;
    }

    if (isSyncIterable(source)) {
        let batch = [];

        for (const value of source) {
            throwIfNormalizationCancelled(context);

            if (isUint8ArrayBatch(value)) {
                if (batch.length > 0) {
                    yield batch;
                    batch = [];
                }
                yield* yieldBoundedBatch(value);
                continue;
            }

            if (isUint8Array(value)) {
                ArrayPrototypePush(batch, value);
                if (batch.length === FROM_BATCH_SIZE) {
                    yield batch;
                    batch = [];
                }
                continue;
            }

            if (batch.length > 0) {
                yield batch;
                batch = [];
            }
            let asyncBatch = [];
            for await (const chunk of normalizeAsyncValue(value, false, context)) {
                ArrayPrototypePush(asyncBatch, chunk);
                if (asyncBatch.length === FROM_BATCH_SIZE) {
                    yield asyncBatch;
                    asyncBatch = [];
                }
            }
            if (asyncBatch.length > 0) {
                yield asyncBatch;
            }
        }

        if (batch.length > 0) {
            yield batch;
        }
        return;
    }

    throw new ERR_INVALID_ARG_TYPE("source", ["Iterable", "AsyncIterable"], source);
}

async function* normalizeAsyncStreamableResult(result, context) {
    const resolved = await waitForNormalization(result, context);
    const source = resolved?.[kValidatedSource] ? resolved : from(resolved);
    yield* yieldNormalizationAbortable(source, context);
}

function fromSync(input) {
    if (input == null) {
        throw new ERR_INVALID_ARG_TYPE("input", "a non-null value", input);
    }

    if (isPrimitiveChunk(input)) {
        const chunk = primitiveToUint8Array(input);
        return {
            __proto__: null,
            *[SymbolIterator]() {
                yield [chunk];
            },
        };
    }

    if (ArrayIsArray(input)) {
        if (input.length === 0) {
            return {
                __proto__: null,
                *[SymbolIterator]() {},
            };
        }

        if (isUint8Array(input[0])) {
            const allUint8 = ArrayPrototypeEvery(input, isUint8Array);
            if (allUint8) {
                const batch = input;
                return {
                    __proto__: null,
                    *[SymbolIterator]() {
                        if (batch.length <= FROM_BATCH_SIZE) {
                            yield batch;
                        } else {
                            for (let i = 0; i < batch.length; i += FROM_BATCH_SIZE) {
                                yield ArrayPrototypeSlice(batch, i, i + FROM_BATCH_SIZE);
                            }
                        }
                    },
                };
            }
        }
    }

    if (typeof input[toStreamable] === "function") {
        return fromSync(input[toStreamable]());
    }

    const isIterable = isSyncIterable(input);

    if (!isIterable && isAsyncIterable(input)) {
        throw new ERR_INVALID_ARG_TYPE(
            "input",
            "a synchronous input, not an async iterable",
            input
        );
    }
    if (
        !isIterable &&
        typeof input === "object" &&
        input !== null &&
        typeof input.then === "function"
    ) {
        throw new ERR_INVALID_ARG_TYPE("input", "a synchronous input, not a promise", input);
    }

    if (!isIterable) {
        throw new ERR_INVALID_ARG_TYPE(
            "input",
            ["string", "ArrayBuffer", "ArrayBufferView", "Iterable", "toStreamable"],
            input
        );
    }

    return {
        __proto__: null,
        *[SymbolIterator]() {
            yield* normalizeSyncSource(input);
        },
    };
}

function from(input) {
    if (input == null) {
        throw new ERR_INVALID_ARG_TYPE("input", "a non-null value", input);
    }

    if (input[kValidatedSource]) {
        return input;
    }

    if (isPrimitiveChunk(input)) {
        const chunk = primitiveToUint8Array(input);
        return {
            __proto__: null,
            async *[SymbolAsyncIterator]() {
                yield [chunk];
            },
        };
    }

    if (ArrayIsArray(input)) {
        if (input.length === 0) {
            return {
                __proto__: null,
                async *[SymbolAsyncIterator]() {},
            };
        }
        if (isUint8Array(input[0])) {
            const allUint8 = ArrayPrototypeEvery(input, isUint8Array);
            if (allUint8) {
                const batch = input;
                return {
                    __proto__: null,
                    async *[SymbolAsyncIterator]() {
                        if (batch.length <= FROM_BATCH_SIZE) {
                            yield batch;
                        } else {
                            for (let i = 0; i < batch.length; i += FROM_BATCH_SIZE) {
                                yield ArrayPrototypeSlice(batch, i, i + FROM_BATCH_SIZE);
                            }
                        }
                    },
                };
            }
        }
    }

    if (typeof input[toAsyncStreamable] === "function") {
        let result = input[toAsyncStreamable]();
        if (isPromise(result)) {
            result = PromisePrototypeThen(result, undefined, undefined);
            markPromiseAsHandled(result);
        }

        if (result?.[kValidatedSource]) {
            return result;
        }
        return createNormalizationSource((context) =>
            normalizeAsyncStreamableResult(result, context)
        );
    }

    if (typeof input[toStreamable] === "function") {
        return from(input[toStreamable]());
    }

    if (!isSyncIterable(input) && !isAsyncIterable(input)) {
        throw new ERR_INVALID_ARG_TYPE(
            "input",
            [
                "string",
                "ArrayBuffer",
                "ArrayBufferView",
                "Iterable",
                "AsyncIterable",
                "toStreamable",
                "toAsyncStreamable",
            ],
            input
        );
    }

    return createNormalizationIterator((context) => normalizeAsyncSource(input, context));
}

export default {
    arrayBufferViewToUint8Array,
    from,
    fromSync,
    isAsyncIterable,
    isPrimitiveChunk,
    isSyncIterable,
    isUint8ArrayBatch,
    normalizeAsyncSource,
    normalizeAsyncValue,
    normalizeSyncSource,
    normalizeSyncValue,
    primitiveToUint8Array,
};
