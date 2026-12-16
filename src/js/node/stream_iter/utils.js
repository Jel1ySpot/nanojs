// Adapted from Node.js v24.24.0 lib/internal/streams/iter/utils.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "../stream/helpers.js";
import * as depErrors from "../stream/errors.js";
import { types as depUtilTypes } from "../util.js";
import * as depValidators from "../validators.js";

const {
    ArrayBufferPrototypeGetByteLength,
    ArrayBufferPrototypeGetDetached,
    ArrayPrototypeSlice,
    PromiseResolve,
    PromiseWithResolvers,
    SafePromisePrototypeFinally,
    SafePromiseRace,
    SymbolAsyncIterator,
    TypedArrayPrototypeGetBuffer,
    TypedArrayPrototypeGetByteLength,
    TypedArrayPrototypeGetByteOffset,
    TypedArrayPrototypeSet,
} = depPrimordials;

const { markPromiseAsHandled } = depHelpers;

const { TextEncoder } = depHelpers;
const {
    codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_STATE, ERR_OPERATION_FAILED },
} = depErrors;
const { isError } = depHelpers;

const { isSharedArrayBuffer, isUint8Array } = depUtilTypes;

const { validateAbortSignal, validateOneOf } = depValidators;

const kResolvedPromise = PromiseResolve();

const encoder = new TextEncoder();

const kPushDefaultBudget = 16384;

const kMultiConsumerDefaultBudget = 65536;

function onSignalAbort(signal, handler) {
    if (signal.aborted) {
        handler();
    } else {
        signal.addEventListener("abort", handler, { __proto__: null, once: true });
    }
}

function getOnAbort(reject, signal) {
    return () => reject(signal.reason);
}

function abortableNext(iterator, signal) {
    if (signal === undefined) {
        return iterator.next();
    }

    signal.throwIfAborted();

    const next = iterator.next();
    const { promise, reject } = PromiseWithResolvers();
    const onAbort = getOnAbort(reject, signal);
    signal.addEventListener("abort", onAbort, { __proto__: null, once: true });
    if (signal.aborted) {
        onAbort();
    }

    return SafePromisePrototypeFinally(SafePromiseRace([next, promise]), () => {
        signal.removeEventListener("abort", onAbort);
    });
}

function yieldAbortable(source, signal) {
    if (signal === undefined) {
        return source;
    }

    return {
        __proto__: null,
        async *[SymbolAsyncIterator]() {
            const iterator = source[SymbolAsyncIterator]();
            let completed = false;
            let aborted = false;

            try {
                while (true) {
                    const { done, value } = await abortableNext(iterator, signal);
                    if (done) {
                        completed = true;
                        return;
                    }
                    signal.throwIfAborted();
                    yield value;
                }
            } catch (error) {
                aborted = signal.aborted;
                throw error;
            } finally {
                if (!completed && typeof iterator.return === "function") {
                    const result = iterator.return();
                    if (aborted) {
                        markPromiseAsHandled(PromiseResolve(result));
                    } else {
                        await result;
                    }
                }
            }
        },
    };
}

function getMinCursor(consumers, fallback) {
    let minCursor = fallback;
    let minCursorConsumers = 0;
    for (const consumer of consumers) {
        if (consumer.cursor < minCursor) {
            minCursor = consumer.cursor;
            minCursorConsumers = 1;
        } else if (consumer.cursor === minCursor) {
            minCursorConsumers++;
        }
    }
    return { __proto__: null, minCursor, minCursorConsumers };
}

function toUint8Array(chunk) {
    if (typeof chunk === "string") {
        return encoder.encode(chunk);
    }
    if (!isUint8Array(chunk)) {
        throw new ERR_INVALID_ARG_TYPE("chunk", ["string", "Uint8Array"], chunk);
    }
    return chunk;
}

function snapshotByteView(value) {
    const buffer = TypedArrayPrototypeGetBuffer(value);
    const sharedBufferView = isSharedArrayBuffer(buffer) ? new Uint8Array(buffer) : undefined;
    return {
        __proto__: null,
        value,
        buffer,
        bufferByteLength:
            sharedBufferView === undefined
                ? ArrayBufferPrototypeGetByteLength(buffer)
                : TypedArrayPrototypeGetByteLength(sharedBufferView),
        byteLength: TypedArrayPrototypeGetByteLength(value),
        byteOffset: TypedArrayPrototypeGetByteOffset(value),
        detached: sharedBufferView === undefined && ArrayBufferPrototypeGetDetached(buffer),
        sharedBufferView,
    };
}

function validateByteView(snapshot) {
    const { value, buffer, bufferByteLength, byteLength, byteOffset, detached, sharedBufferView } =
        snapshot;
    const currentBufferByteLength =
        sharedBufferView === undefined
            ? ArrayBufferPrototypeGetByteLength(buffer)
            : TypedArrayPrototypeGetByteLength(sharedBufferView);
    const currentDetached =
        sharedBufferView === undefined && ArrayBufferPrototypeGetDetached(buffer);

    if (
        TypedArrayPrototypeGetBuffer(value) !== buffer ||
        currentBufferByteLength !== bufferByteLength ||
        TypedArrayPrototypeGetByteLength(value) !== byteLength ||
        TypedArrayPrototypeGetByteOffset(value) !== byteOffset ||
        currentDetached !== detached
    ) {
        throw new ERR_INVALID_STATE.TypeError(
            "Byte view was resized or detached after being accepted"
        );
    }
    return value;
}

function createBatchEntry(chunks) {
    const views = new Array(chunks.length);
    let byteLength = 0;
    for (let i = 0; i < chunks.length; i++) {
        const view = snapshotByteView(chunks[i]);
        views[i] = view;
        byteLength += view.byteLength;
    }
    return { __proto__: null, views, byteLength };
}

function validateBatchEntry(entry) {
    const chunks = new Array(entry.views.length);
    for (let i = 0; i < entry.views.length; i++) {
        chunks[i] = validateByteView(entry.views[i]);
    }
    return chunks;
}

function copyBytes(chunk) {
    const copy = new Uint8Array(TypedArrayPrototypeGetByteLength(chunk));
    TypedArrayPrototypeSet(copy, chunk);
    return copy;
}

function concatBytes(chunks) {
    if (chunks.length === 0) {
        return new Uint8Array(0);
    }

    if (chunks.length === 1) {
        const chunk = chunks[0];

        if (TypedArrayPrototypeGetByteOffset(chunk) === 0) {
            const buf = TypedArrayPrototypeGetBuffer(chunk);
            if (
                !isSharedArrayBuffer(buf) &&
                TypedArrayPrototypeGetByteLength(chunk) === ArrayBufferPrototypeGetByteLength(buf)
            ) {
                return chunk;
            }
        }
        return copyBytes(chunk);
    }

    let totalByteLength = 0;
    for (let i = 0; i < chunks.length; i++) {
        totalByteLength += TypedArrayPrototypeGetByteLength(chunks[i]);
    }
    const concatenated = new Uint8Array(totalByteLength);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
        TypedArrayPrototypeSet(concatenated, chunks[i], offset);
        offset += TypedArrayPrototypeGetByteLength(chunks[i]);
    }
    return concatenated;
}

function convertChunks(chunks) {
    const len = chunks.length;
    const result = new Array(len);
    for (let i = 0; i < len; i++) {
        result[i] = toUint8Array(chunks[i]);
    }
    return result;
}

function getWriterSignal(options) {
    const signal = options?.signal;
    validateAbortSignal(signal, "options.signal");
    return signal;
}

function wrapError(error) {
    return isError(error) ? error : new ERR_OPERATION_FAILED(String(error));
}

function hasProtocol(value, symbol) {
    return (
        value !== null &&
        typeof value === "object" &&
        symbol in value &&
        typeof value[symbol] === "function"
    );
}

function isPullOptions(value) {
    return (
        value !== null &&
        typeof value === "object" &&
        !("transform" in value) &&
        !("write" in value)
    );
}

function isTransformObject(value) {
    return typeof value?.transform === "function";
}

function isTransform(value) {
    return typeof value === "function" || isTransformObject(value);
}

function parsePullArgs(args) {
    if (args.length === 0) {
        return { __proto__: null, transforms: [], options: undefined };
    }

    let transforms;
    let options;
    const last = args[args.length - 1];
    if (isPullOptions(last)) {
        transforms = ArrayPrototypeSlice(args, 0, -1);
        options = last;
    } else {
        transforms = args;
        options = undefined;
    }

    for (let i = 0; i < transforms.length; i++) {
        if (!isTransform(transforms[i])) {
            throw new ERR_INVALID_ARG_TYPE(
                `transforms[${i}]`,
                ["Function", "Object with transform()"],
                transforms[i]
            );
        }
    }

    return { __proto__: null, transforms, options };
}

function validateBackpressure(value) {
    validateOneOf(value, "options.backpressure", [
        "strict",
        "unbounded",
        "drop-oldest",
        "drop-newest",
    ]);
}

export default {
    kMultiConsumerDefaultBudget,
    kPushDefaultBudget,
    kResolvedPromise,
    concatBytes,
    convertChunks,
    createBatchEntry,
    getWriterSignal,
    getMinCursor,
    hasProtocol,
    isPullOptions,
    isTransform,
    isTransformObject,
    onSignalAbort,
    parsePullArgs,
    toUint8Array,
    validateBackpressure,
    validateBatchEntry,
    validateByteView,
    wrapError,
    yieldAbortable,
};
