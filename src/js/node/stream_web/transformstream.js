// Adapted from Node.js v24.24.0 lib/internal/webstreams/transformstream.js (MIT; see ../LICENSE.node).
import {
    FunctionPrototypeCall,
    ObjectDefineProperties,
    ObjectSetPrototypeOf,
    PromisePrototypeThen,
    PromiseReject,
    PromiseResolve,
    PromiseWithResolvers,
    SymbolToStringTag,
} from "../stream/primordials.js";
import * as errors from "./errors.js";
import {
    kInspect,
    kEmptyObject,
    kEnumerableProperty,
    kValidateObjectAllowObjects,
    kValidateObjectAllowObjectsAndNull,
    AsyncContextFrame,
    assert,
} from "./helpers.js";
import { enabledHooksExist } from "../async_hooks.js";
import { validateFunction, validateObject } from "../validators.js";
import {
    createRawCallback2Params,
    customInspect,
    deferredStartAlgorithm,
    extractHighWaterMark,
    extractSizeAlgorithm,
    getNonWritablePropertyDescriptor,
    isBrandCheck,
    kParkedAlgorithmResult,
    kResolvedPromise,
    kState,
    kType,
    nonOpCallback,
    promiseCall1Param,
} from "./util.js";
import {
    createReadableStream,
    readableStreamDefaultControllerCanCloseOrEnqueue,
    readableStreamDefaultControllerClose,
    readableStreamDefaultControllerEnqueue,
    readableStreamDefaultControllerError,
    readableStreamDefaultControllerGetDesiredSize,
    readableStreamDefaultControllerHasBackpressure,
    readableStreamDefaultControllerStarted,
} from "./readablestream.js";
import {
    createWritableStream,
    writableStreamDefaultControllerErrorIfNeeded,
    writableStreamDefaultControllerStarted,
    writableStreamDefaultControllerStartFailed,
} from "./writablestream.js";

const { ERR_ILLEGAL_CONSTRUCTOR, ERR_INVALID_ARG_VALUE, ERR_INVALID_STATE, ERR_INVALID_THIS } =
    errors;

const kSkipThrow = Symbol("kSkipThrow");

class TransformStream {
    [kType] = "TransformStream";

    constructor(
        transformer = kEmptyObject,
        writableStrategy = kEmptyObject,
        readableStrategy = kEmptyObject
    ) {
        validateObject(transformer, "transformer", kValidateObjectAllowObjects);
        validateObject(writableStrategy, "writableStrategy", kValidateObjectAllowObjectsAndNull);
        validateObject(readableStrategy, "readableStrategy", kValidateObjectAllowObjectsAndNull);
        const readableType = transformer?.readableType;
        const writableType = transformer?.writableType;
        const start = transformer?.start;

        if (readableType !== undefined) {
            throw new ERR_INVALID_ARG_VALUE.RangeError("transformer.readableType", readableType);
        }
        if (writableType !== undefined) {
            throw new ERR_INVALID_ARG_VALUE.RangeError("transformer.writableType", writableType);
        }

        const readableHighWaterMark = readableStrategy?.highWaterMark;
        const readableSize = readableStrategy?.size;

        const writableHighWaterMark = writableStrategy?.highWaterMark;
        const writableSize = writableStrategy?.size;

        const actualReadableHighWaterMark = extractHighWaterMark(readableHighWaterMark, 0);
        const actualReadableSize = extractSizeAlgorithm(readableSize);

        const actualWritableHighWaterMark = extractHighWaterMark(writableHighWaterMark, 1);
        const actualWritableSize = extractSizeAlgorithm(writableSize);

        initializeTransformStream(
            this,
            actualWritableHighWaterMark,
            actualWritableSize,
            actualReadableHighWaterMark,
            actualReadableSize
        );

        setupTransformStreamDefaultControllerFromTransformer(this, transformer);

        transformStreamStart(
            this,
            start === undefined
                ? undefined
                : FunctionPrototypeCall(start, transformer, this[kState].controller)
        );
    }

    get readable() {
        if (!isTransformStream(this)) throw new ERR_INVALID_THIS("TransformStream");
        return this[kState].readable;
    }

    get writable() {
        if (!isTransformStream(this)) throw new ERR_INVALID_THIS("TransformStream");
        return this[kState].writable;
    }

    [kInspect](depth, options) {
        return customInspect(depth, options, this[kType], {
            readable: this.readable,
            writable: this.writable,
            backpressure: this[kState].backpressure,
        });
    }
}

ObjectDefineProperties(TransformStream.prototype, {
    readable: kEnumerableProperty,
    writable: kEnumerableProperty,
    [SymbolToStringTag]: getNonWritablePropertyDescriptor(TransformStream.name),
});

class TransformStreamState {
    readable = undefined;
    writable = undefined;
    controller = undefined;
    backpressure = undefined;

    pullPending = false;
    pendingWriteParked = false;
    pendingWriteChunk = undefined;
    pendingWriteContextFrame = undefined;
    pendingWriteResolve = undefined;
    writeContinuation = undefined;
}
ObjectSetPrototypeOf(TransformStreamState.prototype, null);

class TransformStreamControllerState {
    stream = undefined;

    transformer = undefined;
    transformAlgorithm = undefined;
    flushAlgorithm = undefined;
    cancelAlgorithm = undefined;
    performTransformRejected = undefined;
    finishPromise = undefined;
}
ObjectSetPrototypeOf(TransformStreamControllerState.prototype, null);

class TransformStreamDefaultController {
    [kType] = "TransformStreamDefaultController";
    [kState];

    constructor(skipThrowSymbol = undefined) {
        if (skipThrowSymbol !== kSkipThrow) {
            throw new ERR_ILLEGAL_CONSTRUCTOR();
        }
    }

    get desiredSize() {
        if (!isTransformStreamDefaultController(this))
            throw new ERR_INVALID_THIS("TransformStreamDefaultController");
        const { stream } = this[kState];
        const { readable } = stream[kState];
        const { controller: readableController } = readable[kState];
        return readableStreamDefaultControllerGetDesiredSize(readableController);
    }

    enqueue(chunk = undefined) {
        if (!isTransformStreamDefaultController(this))
            throw new ERR_INVALID_THIS("TransformStreamDefaultController");
        transformStreamDefaultControllerEnqueue(this, chunk);
    }

    error(reason = undefined) {
        if (!isTransformStreamDefaultController(this))
            throw new ERR_INVALID_THIS("TransformStreamDefaultController");
        transformStreamDefaultControllerError(this, reason);
    }

    terminate() {
        if (!isTransformStreamDefaultController(this))
            throw new ERR_INVALID_THIS("TransformStreamDefaultController");
        transformStreamDefaultControllerTerminate(this);
    }

    [kInspect](depth, options) {
        return customInspect(depth, options, this[kType], {
            stream: this[kState].stream,
        });
    }
}

ObjectDefineProperties(TransformStreamDefaultController.prototype, {
    desiredSize: kEnumerableProperty,
    enqueue: kEnumerableProperty,
    error: kEnumerableProperty,
    terminate: kEnumerableProperty,
    [SymbolToStringTag]: getNonWritablePropertyDescriptor(TransformStreamDefaultController.name),
});

const isTransformStream = isBrandCheck("TransformStream");
const isTransformStreamDefaultController = isBrandCheck("TransformStreamDefaultController");

function defaultTransformAlgorithm(chunk, controller) {
    transformStreamDefaultControllerEnqueue(controller, chunk);
}

function initializeTransformStream(
    stream,
    writableHighWaterMark,
    writableSizeAlgorithm,
    readableHighWaterMark,
    readableSizeAlgorithm
) {
    const writable = createWritableStream(
        deferredStartAlgorithm,
        transformStreamDefaultSinkWriteAlgorithm,
        transformStreamDefaultSinkCloseAlgorithm,
        transformStreamDefaultSinkAbortAlgorithm,
        writableHighWaterMark,
        writableSizeAlgorithm
    );
    writable[kState].controller[kState].transformStream = stream;

    const readable = createReadableStream(
        deferredStartAlgorithm,
        transformStreamDefaultSourcePullAlgorithm,
        transformStreamDefaultSourceCancelAlgorithm,
        readableHighWaterMark,
        readableSizeAlgorithm
    );
    readable[kState].controller[kState].transformStream = stream;

    const state = new TransformStreamState();
    state.readable = readable;
    state.writable = writable;
    stream[kState] = state;

    transformStreamSetBackpressure(stream, true);
}

function transformStreamStart(stream, startResult) {
    const state = stream[kState];
    const started = () => {
        writableStreamDefaultControllerStarted(state.writable[kState].controller);
        readableStreamDefaultControllerStarted(state.readable[kState].controller);
    };
    if (
        startResult === null ||
        (typeof startResult !== "object" && typeof startResult !== "function")
    ) {
        PromisePrototypeThen(
            PromisePrototypeThen(
                PromisePrototypeThen(kResolvedPromise, undefined, undefined),
                undefined,
                undefined
            ),
            started
        );
        return;
    }
    const startPromise = new Promise((resolve) => resolve(startResult));
    PromisePrototypeThen(
        PromisePrototypeThen(startPromise, undefined, undefined),
        started,
        (error) => {
            writableStreamDefaultControllerStartFailed(state.writable[kState].controller, error);
            readableStreamDefaultControllerError(state.readable[kState].controller, error);
        }
    );
}

function transformStreamError(stream, error) {
    const { readable } = stream[kState];
    const { controller } = readable[kState];
    readableStreamDefaultControllerError(controller, error);
    transformStreamErrorWritableAndUnblockWrite(stream, error);
}

function transformStreamErrorWritableAndUnblockWrite(stream, error) {
    const { controller, writable } = stream[kState];
    transformStreamDefaultControllerClearAlgorithms(controller);
    writableStreamDefaultControllerErrorIfNeeded(writable[kState].controller, error);
    transformStreamUnblockWrite(stream);
}

function transformStreamUnblockWrite(stream) {
    if (stream[kState].backpressure) transformStreamSetBackpressure(stream, false);
}

function transformStreamSetBackpressure(stream, backpressure) {
    const state = stream[kState];
    assert(state.backpressure !== backpressure);
    state.backpressure = backpressure;
    if (backpressure) {
        if (state.pullPending) {
            state.pullPending = false;

            PromisePrototypeThen(
                kResolvedPromise,
                state.readable[kState].controller[kState].pullFulfilled
            );
        }
    } else if (state.pendingWriteParked) {
        const resolve = state.pendingWriteResolve;
        if (resolve !== undefined) {
            state.pendingWriteResolve = undefined;
            resolve();
        } else {
            PromisePrototypeThen(kResolvedPromise, state.writeContinuation);
        }
    }
}

function setupTransformStreamDefaultController(
    stream,
    controller,
    transformAlgorithm,
    flushAlgorithm,
    cancelAlgorithm,
    transformer
) {
    assert(isTransformStream(stream));
    assert(stream[kState].controller === undefined);
    const controllerState = new TransformStreamControllerState();
    controllerState.stream = stream;
    controllerState.transformer = transformer;
    controllerState.transformAlgorithm = transformAlgorithm;
    controllerState.flushAlgorithm = flushAlgorithm;
    controllerState.cancelAlgorithm = cancelAlgorithm;
    controller[kState] = controllerState;
    stream[kState].controller = controller;
}

function setupTransformStreamDefaultControllerFromTransformer(stream, transformer) {
    const controller = new TransformStreamDefaultController(kSkipThrow);
    const transform = transformer?.transform;
    const flush = transformer?.flush;
    const cancel = transformer?.cancel;
    const transformAlgorithm = transform
        ? createRawCallback2Params("transformer.transform", transform, transformer)
        : defaultTransformAlgorithm;
    if (flush) validateFunction(flush, "transformer.flush");
    if (cancel) validateFunction(cancel, "transformer.cancel");

    setupTransformStreamDefaultController(
        stream,
        controller,
        transformAlgorithm,
        flush || nonOpCallback,
        cancel || nonOpCallback,
        transformer
    );
}

function transformStreamDefaultControllerClearAlgorithms(controller) {
    controller[kState].transformAlgorithm = undefined;
    controller[kState].flushAlgorithm = undefined;
    controller[kState].cancelAlgorithm = undefined;
    controller[kState].transformer = undefined;
}

function transformStreamDefaultControllerEnqueue(controller, chunk) {
    const { stream } = controller[kState];
    const { readable } = stream[kState];
    const { controller: readableController } = readable[kState];
    if (!readableStreamDefaultControllerCanCloseOrEnqueue(readableController))
        throw new ERR_INVALID_STATE.TypeError("Unable to enqueue");
    try {
        readableStreamDefaultControllerEnqueue(readableController, chunk);
    } catch (error) {
        transformStreamErrorWritableAndUnblockWrite(stream, error);
        throw readable[kState].storedError;
    }
    const backpressure = readableStreamDefaultControllerHasBackpressure(readableController);
    if (backpressure !== stream[kState].backpressure) {
        assert(backpressure);
        transformStreamSetBackpressure(stream, true);
    }
}

function transformStreamDefaultControllerError(controller, error) {
    transformStreamError(controller[kState].stream, error);
}

function transformStreamDefaultControllerPerformTransform(controller, chunk) {
    const controllerState = controller[kState];
    const transformAlgorithm = controllerState.transformAlgorithm;
    if (transformAlgorithm === undefined) {
        return kResolvedPromise;
    }
    let result;
    try {
        result = transformAlgorithm(chunk, controller);
    } catch (error) {
        result = PromiseReject(error);
    }
    if (result === null || (typeof result !== "object" && typeof result !== "function")) {
        result = kResolvedPromise;
    } else {
        result = PromiseResolve(result);
    }
    controllerState.performTransformRejected ??= (error) => {
        transformStreamError(controller[kState].stream, error);
        throw error;
    };
    return PromisePrototypeThen(result, undefined, controllerState.performTransformRejected);
}

function transformStreamDefaultControllerTerminate(controller) {
    const { stream } = controller[kState];
    const { readable } = stream[kState];
    assert(readable !== undefined);
    const { controller: readableController } = readable[kState];
    readableStreamDefaultControllerClose(readableController);
    transformStreamErrorWritableAndUnblockWrite(
        stream,
        new ERR_INVALID_STATE.TypeError("TransformStream has been terminated")
    );
}

function transformStreamDefaultSinkWriteAlgorithm(chunk, writableController) {
    const stream = writableController[kState].transformStream;
    const state = stream[kState];
    const { writable, controller } = state;
    assert(writable[kState].state === "writable");
    if (state.backpressure) {
        assert(!state.pendingWriteParked);
        state.pendingWriteParked = true;
        state.pendingWriteChunk = chunk;
        state.pendingWriteContextFrame = AsyncContextFrame.current();
        state.writeContinuation ??= () => {
            const pendingChunk = state.pendingWriteChunk;
            const prior = AsyncContextFrame.exchange(state.pendingWriteContextFrame);
            state.pendingWriteParked = false;
            state.pendingWriteChunk = undefined;
            state.pendingWriteContextFrame = undefined;
            try {
                const writableState = state.writable[kState];
                const writableControllerState = writableState.controller[kState];
                if (writableState.state === "erroring") {
                    const error = writableState.storedError;
                    PromisePrototypeThen(kResolvedPromise, () =>
                        writableControllerState.writeRejected(error)
                    );
                    return;
                }
                assert(writableState.state === "writable");
                PromisePrototypeThen(
                    transformStreamDefaultControllerPerformTransform(controller, pendingChunk),
                    writableControllerState.writeFulfilled,
                    writableControllerState.writeRejected
                );
            } finally {
                AsyncContextFrame.set(prior);
            }
        };
        if (enabledHooksExist()) {
            const { promise, resolve } = PromiseWithResolvers();
            state.pendingWriteResolve = resolve;
            PromisePrototypeThen(promise, state.writeContinuation);
        }
        return kParkedAlgorithmResult;
    }
    return transformStreamDefaultControllerPerformTransform(controller, chunk);
}

async function transformStreamDefaultSinkAbortAlgorithm(reason, writableController) {
    const stream = writableController[kState].transformStream;
    const { controller, readable } = stream[kState];

    if (controller[kState].finishPromise !== undefined) {
        return controller[kState].finishPromise;
    }

    const { promise, resolve, reject } = PromiseWithResolvers();
    controller[kState].finishPromise = promise;
    const cancelPromise = promiseCall1Param(
        controller[kState].cancelAlgorithm,
        controller[kState].transformer,
        reason
    );
    transformStreamDefaultControllerClearAlgorithms(controller);

    PromisePrototypeThen(
        cancelPromise,
        () => {
            if (readable[kState].state === "errored") reject(readable[kState].storedError);
            else {
                readableStreamDefaultControllerError(readable[kState].controller, reason);
                resolve();
            }
        },
        (error) => {
            readableStreamDefaultControllerError(readable[kState].controller, error);
            reject(error);
        }
    );

    return controller[kState].finishPromise;
}

function transformStreamDefaultSinkCloseAlgorithm(writableController) {
    const stream = writableController[kState].transformStream;
    const { readable, controller } = stream[kState];

    if (controller[kState].finishPromise !== undefined) {
        return controller[kState].finishPromise;
    }
    const { promise, resolve, reject } = PromiseWithResolvers();
    controller[kState].finishPromise = promise;
    const flushPromise = promiseCall1Param(
        controller[kState].flushAlgorithm,
        controller[kState].transformer,
        controller
    );
    transformStreamDefaultControllerClearAlgorithms(controller);
    PromisePrototypeThen(
        flushPromise,
        () => {
            if (readable[kState].state === "errored") reject(readable[kState].storedError);
            else {
                readableStreamDefaultControllerClose(readable[kState].controller);
                resolve();
            }
        },
        (error) => {
            readableStreamDefaultControllerError(readable[kState].controller, error);
            reject(error);
        }
    );
    return controller[kState].finishPromise;
}

function transformStreamDefaultSourcePullAlgorithm(readableController) {
    const stream = readableController[kState].transformStream;
    const state = stream[kState];
    assert(state.backpressure);
    transformStreamSetBackpressure(stream, false);

    state.pullPending = true;
    return kParkedAlgorithmResult;
}

function transformStreamDefaultSourceCancelAlgorithm(reason, readableController) {
    const stream = readableController[kState].transformStream;
    const { controller, writable } = stream[kState];

    if (controller[kState].finishPromise !== undefined) {
        return controller[kState].finishPromise;
    }

    const { promise, resolve, reject } = PromiseWithResolvers();
    controller[kState].finishPromise = promise;
    const cancelPromise = promiseCall1Param(
        controller[kState].cancelAlgorithm,
        controller[kState].transformer,
        reason
    );
    transformStreamDefaultControllerClearAlgorithms(controller);

    PromisePrototypeThen(
        cancelPromise,
        () => {
            if (writable[kState].state === "errored") reject(writable[kState].storedError);
            else {
                writableStreamDefaultControllerErrorIfNeeded(writable[kState].controller, reason);
                transformStreamUnblockWrite(stream);
                resolve();
            }
        },
        (error) => {
            writableStreamDefaultControllerErrorIfNeeded(writable[kState].controller, error);
            transformStreamUnblockWrite(stream);
            reject(error);
        }
    );

    return controller[kState].finishPromise;
}
export { TransformStream, TransformStreamDefaultController };
