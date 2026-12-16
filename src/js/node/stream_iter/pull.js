// Adapted from Node.js v24.24.0 lib/internal/streams/iter/pull.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depErrors from "../stream/errors.js";
import * as depHelpers from "../stream/helpers.js";
import * as depValidators from "../validators.js";
import { types as depUtilTypes } from "../util.js";
import depFrom from "./from.js";
import depUtils from "./utils.js";
import depTypes from "./types.js";

const {
    ArrayBufferIsView,
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    FunctionPrototypeCall,
    PromisePrototypeThen,
    PromiseResolve,
    SymbolAsyncIterator,
    SymbolIterator,
} = depPrimordials;

const {
    codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE, ERR_INVALID_STATE, ERR_OUT_OF_RANGE },
} = depErrors;
const { lazyDOMException } = depHelpers;
const { validateAbortSignal } = depValidators;
const { isAnyArrayBuffer, isPromise, isUint8Array } = depUtilTypes;
const { AbortController, AbortSignal } = depHelpers;

const {
    arrayBufferViewToUint8Array,
    from,
    fromSync,
    isSyncIterable,
    isAsyncIterable,
    isUint8ArrayBatch,
} = depFrom;

const {
    createBatchEntry,
    isPullOptions,
    isTransform,
    isTransformObject,
    parsePullArgs,
    toUint8Array,
    validateBatchEntry,
    validateByteView,
    wrapError,
    yieldAbortable,
} = depUtils;

const { kValidatedTransform } = depTypes;

function hasMethod(value, name) {
    return typeof value?.[name] === "function";
}

function parsePipeToArgs(args, requiredMethod) {
    if (args.length === 0) {
        throw new ERR_INVALID_ARG_VALUE("args", args, "pipeTo requires a writer argument");
    }

    let options;
    let writerIndex = args.length - 1;

    const last = args[args.length - 1];
    if (isPullOptions(last) && !hasMethod(last, requiredMethod)) {
        options = last;
        writerIndex = args.length - 2;
    }

    if (writerIndex < 0) {
        throw new ERR_INVALID_ARG_VALUE("args", args, "pipeTo requires a writer argument");
    }

    const writer = args[writerIndex];
    if (!hasMethod(writer, requiredMethod)) {
        throw new ERR_INVALID_ARG_TYPE("writer", `object with a ${requiredMethod} method`, writer);
    }

    const transforms = ArrayPrototypeSlice(args, 0, writerIndex);
    for (let i = 0; i < transforms.length; i++) {
        if (!isTransform(transforms[i])) {
            throw new ERR_INVALID_ARG_TYPE(
                `transforms[${i}]`,
                ["Function", "Object with transform()"],
                transforms[i]
            );
        }
    }

    return {
        __proto__: null,
        transforms,
        writer,
        options,
    };
}

function* flattenTransformYieldSync(value) {
    if (isUint8Array(value)) {
        yield value;
        return;
    }
    if (typeof value === "string") {
        yield toUint8Array(value);
        return;
    }
    if (isAnyArrayBuffer(value)) {
        yield new Uint8Array(value);
        return;
    }
    if (ArrayBufferIsView(value)) {
        yield arrayBufferViewToUint8Array(value);
        return;
    }

    if (isSyncIterable(value)) {
        for (const item of value) {
            yield* flattenTransformYieldSync(item);
        }
        return;
    }
    throw new ERR_INVALID_ARG_TYPE(
        "value",
        ["Uint8Array", "string", "ArrayBuffer", "ArrayBufferView", "Iterable"],
        value
    );
}

async function* flattenTransformYieldAsync(value) {
    if (isUint8Array(value)) {
        yield value;
        return;
    }
    if (typeof value === "string") {
        yield toUint8Array(value);
        return;
    }
    if (isAnyArrayBuffer(value)) {
        yield new Uint8Array(value);
        return;
    }
    if (ArrayBufferIsView(value)) {
        yield arrayBufferViewToUint8Array(value);
        return;
    }

    if (isAsyncIterable(value)) {
        for await (const item of value) {
            yield* flattenTransformYieldAsync(item);
        }
        return;
    }

    if (isSyncIterable(value)) {
        for (const item of value) {
            yield* flattenTransformYieldSync(item);
        }
        return;
    }
    throw new ERR_INVALID_ARG_TYPE(
        "value",
        ["Uint8Array", "string", "ArrayBuffer", "ArrayBufferView", "Iterable", "AsyncIterable"],
        value
    );
}

function* processTransformResultSync(result) {
    if (result === null) {
        return;
    }

    if (isUint8Array(result)) {
        yield [result];
        return;
    }

    if (typeof result === "string") {
        yield [toUint8Array(result)];
        return;
    }

    if (isAnyArrayBuffer(result)) {
        yield [new Uint8Array(result)];
        return;
    }
    if (ArrayBufferIsView(result)) {
        yield [arrayBufferViewToUint8Array(result)];
        return;
    }

    if (isUint8ArrayBatch(result)) {
        if (result.length > 0) {
            yield result;
        }
        return;
    }

    if (isSyncIterable(result)) {
        const batch = [];
        for (const item of result) {
            for (const chunk of flattenTransformYieldSync(item)) {
                ArrayPrototypePush(batch, chunk);
            }
        }
        if (batch.length > 0) {
            yield batch;
        }
        return;
    }
    throw new ERR_INVALID_ARG_TYPE(
        "result",
        ["null", "Uint8Array", "string", "ArrayBuffer", "ArrayBufferView", "Array", "Iterable"],
        result
    );
}

function appendTransformResultSync(target, result) {
    if (result === null) {
        return;
    }
    if (isUint8ArrayBatch(result)) {
        if (result.length > 0) {
            ArrayPrototypePush(target, result);
        }
        return;
    }
    if (isUint8Array(result)) {
        ArrayPrototypePush(target, [result]);
        return;
    }
    if (typeof result === "string") {
        ArrayPrototypePush(target, [toUint8Array(result)]);
        return;
    }
    if (isAnyArrayBuffer(result)) {
        ArrayPrototypePush(target, [new Uint8Array(result)]);
        return;
    }
    if (ArrayBufferIsView(result)) {
        ArrayPrototypePush(target, [arrayBufferViewToUint8Array(result)]);
        return;
    }
    for (const batch of processTransformResultSync(result)) {
        ArrayPrototypePush(target, batch);
    }
}

async function* processTransformResultAsync(result) {
    if (isPromise(result)) {
        const resolved = await result;
        yield* processTransformResultAsync(resolved);
        return;
    }
    if (result === null) {
        return;
    }

    if (isUint8Array(result)) {
        yield [result];
        return;
    }

    if (typeof result === "string") {
        yield [toUint8Array(result)];
        return;
    }

    if (isAnyArrayBuffer(result)) {
        yield [new Uint8Array(result)];
        return;
    }
    if (ArrayBufferIsView(result)) {
        yield [arrayBufferViewToUint8Array(result)];
        return;
    }

    if (isUint8ArrayBatch(result)) {
        if (result.length > 0) {
            yield result;
        }
        return;
    }

    if (isAsyncIterable(result)) {
        const batch = [];
        for await (const item of result) {
            if (isUint8Array(item)) {
                ArrayPrototypePush(batch, item);
                continue;
            }
            for await (const chunk of flattenTransformYieldAsync(item)) {
                ArrayPrototypePush(batch, chunk);
            }
        }
        if (batch.length > 0) {
            yield batch;
        }
        return;
    }

    if (isSyncIterable(result)) {
        const batch = [];
        for (const item of result) {
            if (isUint8Array(item)) {
                ArrayPrototypePush(batch, item);
                continue;
            }

            for (const chunk of flattenTransformYieldSync(item)) {
                ArrayPrototypePush(batch, chunk);
            }
        }
        if (batch.length > 0) {
            yield batch;
        }
        return;
    }
    throw new ERR_INVALID_ARG_TYPE(
        "result",
        [
            "null",
            "Uint8Array",
            "string",
            "ArrayBuffer",
            "ArrayBufferView",
            "Array",
            "Iterable",
            "AsyncIterable",
            "Promise",
        ],
        result
    );
}

function appendTransformResultAsync(target, result) {
    if (result === null) {
        return;
    }
    if (isUint8ArrayBatch(result)) {
        if (result.length > 0) {
            ArrayPrototypePush(target, result);
        }
        return;
    }
    if (isUint8Array(result)) {
        ArrayPrototypePush(target, [result]);
        return;
    }
    if (typeof result === "string") {
        ArrayPrototypePush(target, [toUint8Array(result)]);
        return;
    }
    if (isAnyArrayBuffer(result)) {
        ArrayPrototypePush(target, [new Uint8Array(result)]);
        return;
    }
    if (ArrayBufferIsView(result)) {
        ArrayPrototypePush(target, [arrayBufferViewToUint8Array(result)]);
        return;
    }
    return appendTransformResultAsyncSlow(target, result);
}

async function appendTransformResultAsyncSlow(target, result) {
    for await (const batch of processTransformResultAsync(result)) {
        ArrayPrototypePush(target, batch);
    }
}

function normalizeTransformResultFast(result) {
    if (isUint8ArrayBatch(result)) {
        return result.length === 0 ? null : result;
    }
    if (isUint8Array(result)) return [result];
    if (typeof result === "string") return [toUint8Array(result)];
    if (isAnyArrayBuffer(result)) return [new Uint8Array(result)];
    if (ArrayBufferIsView(result)) return [arrayBufferViewToUint8Array(result)];
}

function* applyFusedStatelessSyncTransforms(source, run) {
    for (const chunks of source) {
        let current = chunks;
        for (let i = 0; i < run.length; i++) {
            const result = run[i](current);
            if (result === null) {
                current = null;
                break;
            }
            if (i === run.length - 1) {
                current = result;
                continue;
            }
            current = normalizeTransformResultFast(result);
            if (current === undefined) {
                const normalized = [];
                appendTransformResultSync(normalized, result);
                current = normalized.length === 0 ? null : normalized[0];
            }
            if (current === null) break;
        }
        if (current === null) continue;

        if (isUint8ArrayBatch(current)) {
            if (current.length > 0) yield current;
        } else if (isUint8Array(current)) {
            yield [current];
        } else if (typeof current === "string") {
            yield [toUint8Array(current)];
        } else if (isAnyArrayBuffer(current)) {
            yield [new Uint8Array(current)];
        } else if (ArrayBufferIsView(current)) {
            yield [arrayBufferViewToUint8Array(current)];
        } else {
            yield* processTransformResultSync(current);
        }
    }

    let pending = [];
    for (let i = 0; i < run.length; i++) {
        const next = [];
        for (let j = 0; j < pending.length; j++) {
            appendTransformResultSync(next, run[i](pending[j]));
        }
        appendTransformResultSync(next, run[i](null));
        pending = next;
    }
    for (let i = 0; i < pending.length; i++) {
        yield pending[i];
    }
}

function* withFlushSync(source) {
    yield* source;
    yield null;
}

function* applyStatefulSyncTransform(source, transform, receiver) {
    const output = FunctionPrototypeCall(transform, receiver, withFlushSync(source));
    for (const item of output) {
        if (item === null) continue;
        const batch = [];
        for (const chunk of flattenTransformYieldSync(item)) {
            ArrayPrototypePush(batch, chunk);
        }
        if (batch.length > 0) {
            yield batch;
        }
    }
}

function* createSyncPipeline(source, transforms) {
    let current = source;

    let statelessRun = [];

    for (let i = 0; i < transforms.length; i++) {
        const transform = transforms[i];
        if (isTransformObject(transform)) {
            if (statelessRun.length > 0) {
                current = applyFusedStatelessSyncTransforms(current, statelessRun);
                statelessRun = [];
            }
            current = applyStatefulSyncTransform(current, transform.transform, transform);
        } else {
            ArrayPrototypePush(statelessRun, transform);
        }
    }
    if (statelessRun.length > 0) {
        current = applyFusedStatelessSyncTransforms(current, statelessRun);
    }

    yield* current;
}

async function* applyFusedStatelessAsyncTransforms(source, run, signal) {
    for await (const chunks of source) {
        let current = chunks;
        for (let i = 0; i < run.length; i++) {
            let result = run[i](current, { __proto__: null, signal });
            if (isPromise(result)) result = await result;
            if (result === null) {
                current = null;
                break;
            }
            if (i === run.length - 1) {
                current = result;
                continue;
            }
            current = normalizeTransformResultFast(result);
            if (current === undefined) {
                const normalized = [];
                const pendingResult = appendTransformResultAsync(normalized, result);
                if (pendingResult !== undefined) await pendingResult;
                current = normalized.length === 0 ? null : normalized[0];
            }
            if (current === null) break;
        }
        if (current === null) continue;

        if (isUint8ArrayBatch(current)) {
            if (current.length > 0) yield current;
        } else if (isUint8Array(current)) {
            yield [current];
        } else if (typeof current === "string") {
            yield [toUint8Array(current)];
        } else if (isAnyArrayBuffer(current)) {
            yield [new Uint8Array(current)];
        } else if (ArrayBufferIsView(current)) {
            yield [arrayBufferViewToUint8Array(current)];
        } else {
            yield* processTransformResultAsync(current);
        }
    }

    let pending = [];
    for (let i = 0; i < run.length; i++) {
        const next = [];
        for (let j = 0; j < pending.length; j++) {
            const pendingResult = appendTransformResultAsync(
                next,
                run[i](pending[j], { __proto__: null, signal })
            );
            if (pendingResult !== undefined) {
                await pendingResult;
            }
        }
        const flushResult = appendTransformResultAsync(
            next,
            run[i](null, { __proto__: null, signal })
        );
        if (flushResult !== undefined) {
            await flushResult;
        }
        pending = next;
    }
    for (let i = 0; i < pending.length; i++) {
        yield pending[i];
    }
}

async function* withFlushAsync(source) {
    yield* source;
    yield null;
}

async function* applyStatefulAsyncTransform(source, transform, receiver, options) {
    const output = FunctionPrototypeCall(transform, receiver, withFlushAsync(source), options);
    for await (const item of output) {
        if (item === null) continue;

        if (isUint8ArrayBatch(item)) {
            if (item.length > 0) {
                yield item;
            }
            continue;
        }

        if (isUint8Array(item)) {
            yield [item];
            continue;
        }

        const batch = [];
        for await (const chunk of flattenTransformYieldAsync(item)) {
            ArrayPrototypePush(batch, chunk);
        }
        if (batch.length > 0) {
            yield batch;
        }
    }
}

async function* applyValidatedStatefulAsyncTransform(source, transform, receiver, options) {
    const output = FunctionPrototypeCall(transform, receiver, source, options);
    for await (const batch of output) {
        if (batch.length > 0) {
            yield batch;
        }
    }

    options.signal?.throwIfAborted();
}

async function* createAsyncPipeline(source, transforms, signal) {
    signal?.throwIfAborted();

    if (transforms.length === 0) {
        yield* yieldAbortable(source, signal);
        return;
    }

    const normalized = yieldAbortable(source, signal);

    const controller = new AbortController();
    let abortHandler;
    if (signal) {
        abortHandler = () => {
            controller.abort(signal.reason ?? lazyDOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", abortHandler, { __proto__: null, once: true });
    }

    let current = normalized;
    const transformSignal = controller.signal;
    let statelessRun = [];

    for (let i = 0; i < transforms.length; i++) {
        const transform = transforms[i];
        if (isTransformObject(transform)) {
            if (statelessRun.length > 0) {
                current = applyFusedStatelessAsyncTransforms(
                    current,
                    statelessRun,
                    transformSignal
                );
                statelessRun = [];
            }
            const opts = { __proto__: null, signal: transformSignal };
            if (transform[kValidatedTransform]) {
                current = applyValidatedStatefulAsyncTransform(
                    current,
                    transform.transform,
                    transform,
                    opts
                );
            } else {
                current = applyStatefulAsyncTransform(
                    current,
                    transform.transform,
                    transform,
                    opts
                );
            }
        } else {
            ArrayPrototypePush(statelessRun, transform);
        }
    }

    if (statelessRun.length > 0) {
        current = applyFusedStatelessAsyncTransforms(current, statelessRun, transformSignal);
    }

    let completed = false;
    try {
        for await (const batch of current) {
            controller.signal.throwIfAborted();
            yield batch;
        }

        controller.signal.throwIfAborted();
        completed = true;
    } catch (error) {
        if (!controller.signal.aborted) {
            controller.abort(wrapError(error));
        }
        throw error;
    } finally {
        if (!completed && !controller.signal.aborted) {
            controller.abort(lazyDOMException("Aborted", "AbortError"));
        }

        if (signal && abortHandler) {
            signal.removeEventListener("abort", abortHandler);
        }
    }
}

function pullSync(source, ...transforms) {
    const normalized = fromSync(source);
    for (let i = 0; i < transforms.length; i++) {
        if (!isTransform(transforms[i])) {
            throw new ERR_INVALID_ARG_TYPE(
                `transforms[${i}]`,
                ["Function", "Object with transform()"],
                transforms[i]
            );
        }
    }
    return {
        __proto__: null,
        *[SymbolIterator]() {
            yield* createSyncPipeline(normalized, transforms);
        },
    };
}

function pull(source, ...args) {
    const { transforms, options } = parsePullArgs(args);
    const signal = options?.signal;
    if (signal !== undefined) {
        validateAbortSignal(signal, "options.signal");
    }
    const normalized = from(source);
    signal?.throwIfAborted();

    return {
        __proto__: null,
        [SymbolAsyncIterator]() {
            const controller = new AbortController();
            const iteratorSignal =
                signal === undefined
                    ? controller.signal
                    : AbortSignal.any([signal, controller.signal]);

            async function* pipeline() {
                yield* createAsyncPipeline(normalized, transforms, iteratorSignal);
            }
            const iterator = pipeline();

            return {
                __proto__: null,
                next(value) {
                    return iterator.next(value);
                },
                return(value) {
                    controller.abort(lazyDOMException("Aborted", "AbortError"));
                    return iterator.return(value);
                },
                throw(error) {
                    controller.abort(error);
                    return iterator.throw(error);
                },
                [SymbolAsyncIterator]() {
                    return this;
                },
            };
        },
    };
}

function pullWithConsumerCleanup(source, transforms, signal) {
    const sourceIterator = source[SymbolAsyncIterator]();
    const pipelineSource = {
        __proto__: null,
        [SymbolAsyncIterator]() {
            return sourceIterator;
        },
    };
    let sourceClosed = false;
    let abortHandler;

    function closeSource(method, value) {
        if (sourceClosed) return;
        sourceClosed = true;
        if (abortHandler !== undefined) {
            signal.removeEventListener("abort", abortHandler);
        }
        const close = sourceIterator[method] ?? sourceIterator.return;
        if (typeof close === "function") {
            const result = FunctionPrototypeCall(close, sourceIterator, value);
            PromisePrototypeThen(PromiseResolve(result), undefined, () => {});
        }
    }

    if (signal?.aborted) {
        closeSource("throw", signal.reason);
        return {
            __proto__: null,

            async *[SymbolAsyncIterator]() {
                throw signal.reason;
            },
        };
    }

    const pipeline =
        signal === undefined
            ? pull(pipelineSource, ...transforms)
            : pull(pipelineSource, ...transforms, { __proto__: null, signal });

    if (signal !== undefined) {
        abortHandler = () => closeSource("throw", signal.reason);
        signal.addEventListener("abort", abortHandler, { __proto__: null, once: true });
        if (signal.aborted) abortHandler();
    }

    return {
        __proto__: null,
        [SymbolAsyncIterator]() {
            const iterator = pipeline[SymbolAsyncIterator]();
            return {
                __proto__: null,
                next(value) {
                    return PromisePrototypeThen(
                        iterator.next(value),
                        (result) => {
                            if (result.done) closeSource("return");
                            return result;
                        },
                        (error) => {
                            closeSource("throw", error);
                            throw error;
                        }
                    );
                },
                return(value) {
                    closeSource("return", value);
                    return iterator.return(value);
                },
                throw(error) {
                    closeSource("throw", error);
                    return iterator.throw(error);
                },
                [SymbolAsyncIterator]() {
                    return this;
                },
            };
        },
    };
}

function pipeToSync(source, ...args) {
    const { transforms, writer, options } = parsePipeToArgs(args, "writeSync");
    const hasWritevSync = typeof writer.writevSync === "function";
    const endSync = writer.endSync;

    if (!options?.preventClose && typeof endSync !== "function") {
        throw new ERR_INVALID_ARG_TYPE("writer.endSync", "Function", endSync);
    }

    const normalized = fromSync(source);
    const pipeline =
        transforms.length > 0 ? createSyncPipeline(normalized, transforms) : normalized;

    let totalBytes = 0;

    try {
        for (const batch of pipeline) {
            const entry = createBatchEntry(batch);
            if (hasWritevSync && batch.length > 1) {
                const accepted = writer.writevSync(validateBatchEntry(entry));
                validateBatchEntry(entry);
                if (accepted === false) {
                    throw new ERR_OUT_OF_RANGE("write", "within byte budget", "budget exhausted");
                }
                totalBytes += entry.byteLength;
            } else {
                for (let i = 0; i < entry.views.length; i++) {
                    const view = entry.views[i];
                    const chunk = validateByteView(view);
                    const accepted = writer.writeSync(chunk);
                    validateByteView(view);
                    if (accepted === false) {
                        throw new ERR_OUT_OF_RANGE(
                            "write",
                            "within byte budget",
                            "budget exhausted"
                        );
                    }
                    totalBytes += view.byteLength;
                }
            }
        }

        if (!options?.preventClose) {
            if (FunctionPrototypeCall(endSync, writer) < 0) {
                throw new ERR_INVALID_STATE("Writer could not be closed synchronously");
            }
        }
    } catch (error) {
        if (!options?.preventFail) {
            writer.fail?.(wrapError(error));
        }
        throw error;
    }

    return totalBytes;
}

async function pipeTo(source, ...args) {
    const { transforms, writer, options } = parsePipeToArgs(args, "write");
    if (options?.signal !== undefined) {
        validateAbortSignal(options.signal, "options.signal");
    }

    const signal = options?.signal;

    function failWriter(error) {
        if (!options?.preventFail) {
            writer.fail?.(wrapError(error));
        }
    }

    try {
        signal?.throwIfAborted();
    } catch (error) {
        failWriter(error);
        throw error;
    }

    const hasWriteSync = typeof writer.writeSync === "function";
    const normalized = from(source);

    let totalBytes = 0;
    const hasWritev = typeof writer.writev === "function";
    const hasWritevSync = typeof writer.writevSync === "function";
    const hasEndSync = typeof writer.endSync === "function";

    async function writeBatchAsyncFallback(entry, startIndex) {
        for (let i = startIndex; i < entry.views.length; i++) {
            const view = entry.views[i];
            if (hasWriteSync) {
                const chunk = validateByteView(view);
                if (writer.writeSync(chunk)) {
                    validateByteView(view);
                    totalBytes += view.byteLength;
                    continue;
                }
                validateByteView(view);
            }
            const result = writer.write(
                validateByteView(view),
                signal ? { __proto__: null, signal } : undefined
            );
            if (result !== undefined) {
                await result;
            }
            validateByteView(view);
            totalBytes += view.byteLength;
        }
    }

    function writeBatch(batch) {
        const entry = createBatchEntry(batch);
        if (hasWritev && batch.length > 1) {
            if (!hasWritevSync || !writer.writevSync(validateBatchEntry(entry))) {
                validateBatchEntry(entry);
                const opts = signal ? { __proto__: null, signal } : undefined;
                const writevResult = writer.writev(validateBatchEntry(entry), opts);
                if (writevResult === undefined) {
                    validateBatchEntry(entry);
                    totalBytes += entry.byteLength;
                    return;
                }
                return PromisePrototypeThen(PromiseResolve(writevResult), () => {
                    validateBatchEntry(entry);
                    totalBytes += entry.byteLength;
                });
            }
            validateBatchEntry(entry);
            totalBytes += entry.byteLength;
            return;
        }
        for (let i = 0; i < entry.views.length; i++) {
            const view = entry.views[i];
            const chunk = validateByteView(view);
            if (!hasWriteSync || !writer.writeSync(chunk)) {
                if (hasWriteSync) validateByteView(view);

                return writeBatchAsyncFallback(entry, i);
            }
            validateByteView(view);
            totalBytes += view.byteLength;
        }
    }

    try {
        if (transforms.length === 0) {
            if (signal) {
                for await (const batch of yieldAbortable(normalized, signal)) {
                    signal.throwIfAborted();
                    const p = writeBatch(batch);
                    if (p) await p;
                }
            } else {
                for await (const batch of normalized) {
                    const p = writeBatch(batch);
                    if (p) await p;
                }
            }
        } else {
            const pipeline = createAsyncPipeline(normalized, transforms, signal);

            if (signal) {
                for await (const batch of pipeline) {
                    signal.throwIfAborted();
                    const p = writeBatch(batch);
                    if (p) await p;
                }
            } else {
                for await (const batch of pipeline) {
                    const p = writeBatch(batch);
                    if (p) await p;
                }
            }
        }

        if (!options?.preventClose) {
            if (!hasEndSync || writer.endSync() < 0) {
                await writer.end?.(signal ? { __proto__: null, signal } : undefined);
            }
        }
    } catch (error) {
        failWriter(error);
        throw error;
    }

    return totalBytes;
}

export default {
    pipeTo,
    pipeToSync,
    pull,
    pullSync,
    pullWithConsumerCleanup,
};
