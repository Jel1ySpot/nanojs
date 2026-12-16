// Adapted from Node.js v24.24.0 lib/internal/webstreams/writablestream.js (MIT; see ../LICENSE.node).
import {
    FunctionPrototypeBind,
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
import symbols from "../stream/utils.js";
import {
    kInspect,
    kEmptyObject,
    kEnumerableProperty,
    kValidateObjectAllowObjects,
    kValidateObjectAllowObjectsAndNull,
    assert,
} from "./helpers.js";
import { validateFunction, validateObject } from "../validators.js";
import {
    Queue,
    createRawCallback2Params,
    customInspect,
    defaultSizeAlgorithm,
    dequeueValue,
    enqueueValueWithSize,
    extractHighWaterMark,
    extractSizeAlgorithm,
    getNonWritablePropertyDescriptor,
    isBrandCheck,
    isPromisePending,
    kDeferredStart,
    kEmptyQueue,
    kState,
    kType,
    nonOpCallback,
    peekQueueValue,
    promiseCall1Param,
    promiseCallNoParams,
    rejectedHandledRecord,
    resetQueue,
    resolvedRecord,
    setPromiseHandled,
    thenAlgorithmResult,
} from "./util.js";
import { AbortController } from "../stream/helpers.js";
import { queueMicrotask } from "../stream/helpers.js";

const {
    ERR_ILLEGAL_CONSTRUCTOR,
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_STATE,
    ERR_INVALID_THIS,
} = errors;

const { kIsClosedPromise, kIsErrored, kIsWritable, kControllerErrorFunction } = symbols;

const kAbort = Symbol("kAbort");
const kCloseSentinel = Symbol("kCloseSentinel");
const kError = Symbol("kError");
const kSkipThrow = Symbol("kSkipThrow");

const kNilRequest = ObjectSetPrototypeOf(
    {
        promise: undefined,
        resolve: undefined,
        reject: undefined,
    },
    null
);
const kNilPendingAbortRequest = ObjectSetPrototypeOf(
    {
        abort: kNilRequest,
        reason: undefined,
        wasAlreadyErroring: false,
    },
    null
);

let releasedError;

function lazyWritableReleasedError() {
    if (releasedError) {
        return releasedError;
    }

    releasedError = new ERR_INVALID_STATE.TypeError("Writer has been released");

    return releasedError;
}

class WritableStream {
    [kType] = "WritableStream";

    constructor(sink = kEmptyObject, strategy = kEmptyObject) {
        if (sink === kSkipThrow) {
            this[kState] = createWritableStreamState();
            return;
        }
        validateObject(sink, "sink", kValidateObjectAllowObjects);
        validateObject(strategy, "strategy", kValidateObjectAllowObjectsAndNull);
        const type = sink?.type;
        if (type !== undefined) throw new ERR_INVALID_ARG_VALUE.RangeError("type", type);

        this[kState] = createWritableStreamState();

        const size = extractSizeAlgorithm(strategy?.size);
        const highWaterMark = extractHighWaterMark(strategy?.highWaterMark, 1);

        setupWritableStreamDefaultControllerFromSink(this, sink, highWaterMark, size);
    }

    get [kIsErrored]() {
        return this[kState].state === "errored";
    }

    get [kIsWritable]() {
        return this[kState].state === "writable";
    }

    [kControllerErrorFunction](error) {
        this[kState].controller.error(error);
    }

    get [kIsClosedPromise]() {
        let cache = this[kState].closedPromise;
        if (cache === undefined) {
            switch (this[kState].state) {
                case "writable":
                case "erroring":
                    cache = PromiseWithResolvers();
                    break;
                case "closed":
                    cache = resolvedRecord();
                    break;
                default:
                    cache = rejectedHandledRecord(this[kState].storedError);
            }
            this[kState].closedPromise = cache;
        }
        return cache;
    }

    get locked() {
        if (!isWritableStream(this)) throw new ERR_INVALID_THIS("WritableStream");
        return isWritableStreamLocked(this);
    }

    abort(reason = undefined) {
        if (!isWritableStream(this)) return PromiseReject(new ERR_INVALID_THIS("WritableStream"));
        if (isWritableStreamLocked(this)) {
            return PromiseReject(new ERR_INVALID_STATE.TypeError("WritableStream is locked"));
        }
        return writableStreamAbort(this, reason);
    }

    close() {
        if (!isWritableStream(this)) return PromiseReject(new ERR_INVALID_THIS("WritableStream"));
        if (isWritableStreamLocked(this)) {
            return PromiseReject(new ERR_INVALID_STATE.TypeError("WritableStream is locked"));
        }
        if (writableStreamCloseQueuedOrInFlight(this)) {
            return PromiseReject(new ERR_INVALID_STATE.TypeError("Failure closing WritableStream"));
        }
        return writableStreamClose(this);
    }

    getWriter() {
        if (!isWritableStream(this)) throw new ERR_INVALID_THIS("WritableStream");

        return new WritableStreamDefaultWriter(this);
    }

    [kInspect](depth, options) {
        return customInspect(depth, options, this[kType], {
            locked: this.locked,
            state: this[kState].state,
        });
    }
}

ObjectDefineProperties(WritableStream.prototype, {
    locked: kEnumerableProperty,
    abort: kEnumerableProperty,
    close: kEnumerableProperty,
    getWriter: kEnumerableProperty,
    [SymbolToStringTag]: getNonWritablePropertyDescriptor(WritableStream.name),
});

class WritableStreamDefaultWriter {
    [kType] = "WritableStreamDefaultWriter";

    constructor(stream) {
        if (!isWritableStream(stream))
            throw new ERR_INVALID_ARG_TYPE("stream", "WritableStream", stream);
        this[kState] = {
            stream: undefined,

            close: undefined,
            ready: undefined,
        };
        setupWritableStreamDefaultWriter(this, stream);
    }

    get closed() {
        if (!isWritableStreamDefaultWriter(this))
            return PromiseReject(new ERR_INVALID_THIS("WritableStreamDefaultWriter"));
        return writerClosedPromise(this).promise;
    }

    get desiredSize() {
        if (!isWritableStreamDefaultWriter(this))
            throw new ERR_INVALID_THIS("WritableStreamDefaultWriter");
        if (this[kState].stream === undefined) {
            throw new ERR_INVALID_STATE.TypeError("Writer is not bound to a WritableStream");
        }
        return writableStreamDefaultWriterGetDesiredSize(this);
    }

    get ready() {
        if (!isWritableStreamDefaultWriter(this))
            return PromiseReject(new ERR_INVALID_THIS("WritableStreamDefaultWriter"));
        return writerReadyPromise(this).promise;
    }

    abort(reason = undefined) {
        if (!isWritableStreamDefaultWriter(this))
            return PromiseReject(new ERR_INVALID_THIS("WritableStreamDefaultWriter"));
        if (this[kState].stream === undefined) {
            return PromiseReject(
                new ERR_INVALID_STATE.TypeError("Writer is not bound to a WritableStream")
            );
        }
        return writableStreamDefaultWriterAbort(this, reason);
    }

    close() {
        if (!isWritableStreamDefaultWriter(this))
            return PromiseReject(new ERR_INVALID_THIS("WritableStreamDefaultWriter"));
        const { stream } = this[kState];
        if (stream === undefined) {
            return PromiseReject(
                new ERR_INVALID_STATE.TypeError("Writer is not bound to a WritableStream")
            );
        }
        if (writableStreamCloseQueuedOrInFlight(stream)) {
            return PromiseReject(
                new ERR_INVALID_STATE.TypeError("Failure to close WritableStream")
            );
        }
        return writableStreamDefaultWriterClose(this);
    }

    releaseLock() {
        if (!isWritableStreamDefaultWriter(this))
            throw new ERR_INVALID_THIS("WritableStreamDefaultWriter");
        const { stream } = this[kState];
        if (stream === undefined) return;
        assert(stream[kState].writer !== undefined);
        writableStreamDefaultWriterRelease(this);
    }

    write(chunk = undefined) {
        if (!isWritableStreamDefaultWriter(this))
            return PromiseReject(new ERR_INVALID_THIS("WritableStreamDefaultWriter"));
        if (this[kState].stream === undefined) {
            return PromiseReject(
                new ERR_INVALID_STATE.TypeError("Writer is not bound to a WritableStream")
            );
        }
        return writableStreamDefaultWriterWrite(this, chunk);
    }

    [kInspect](depth, options) {
        return customInspect(depth, options, this[kType], {
            stream: this[kState].stream,
            close: writerClosedPromise(this).promise,
            ready: writerReadyPromise(this).promise,
            desiredSize: this.desiredSize,
        });
    }
}

ObjectDefineProperties(WritableStreamDefaultWriter.prototype, {
    closed: kEnumerableProperty,
    ready: kEnumerableProperty,
    desiredSize: kEnumerableProperty,
    abort: kEnumerableProperty,
    close: kEnumerableProperty,
    releaseLock: kEnumerableProperty,
    write: kEnumerableProperty,
    [SymbolToStringTag]: getNonWritablePropertyDescriptor(WritableStreamDefaultWriter.name),
});

class WritableStreamDefaultController {
    [kType] = "WritableStreamDefaultController";
    [kState];

    constructor(skipThrowSymbol = undefined) {
        if (skipThrowSymbol !== kSkipThrow) {
            throw new ERR_ILLEGAL_CONSTRUCTOR();
        }
    }

    [kAbort](reason) {
        const { abortAlgorithm, underlyingSink } = this[kState];
        const result =
            underlyingSink === undefined
                ? abortAlgorithm(reason, this)
                : promiseCall1Param(abortAlgorithm, underlyingSink, reason);
        writableStreamDefaultControllerClearAlgorithms(this);
        return result;
    }

    [kError]() {
        resetQueue(this);
    }

    get signal() {
        if (!isWritableStreamDefaultController(this))
            throw new ERR_INVALID_THIS("WritableStreamDefaultController");
        return this[kState].abortController.signal;
    }

    error(error = undefined) {
        if (!isWritableStreamDefaultController(this))
            throw new ERR_INVALID_THIS("WritableStreamDefaultController");
        if (this[kState].stream[kState].state !== "writable") return;
        writableStreamDefaultControllerError(this, error);
    }

    [kInspect](depth, options) {
        return customInspect(depth, options, this[kType], {
            stream: this[kState].stream,
        });
    }
}

ObjectDefineProperties(WritableStreamDefaultController.prototype, {
    signal: kEnumerableProperty,
    error: kEnumerableProperty,
    [SymbolToStringTag]: getNonWritablePropertyDescriptor(WritableStreamDefaultController.name),
});

function createWritableStream(
    start,
    write,
    close,
    abort,
    highWaterMark = 1,
    size = defaultSizeAlgorithm
) {
    const stream = new WritableStream(kSkipThrow);
    setupWritableStreamDefaultController(
        stream,
        new WritableStreamDefaultController(kSkipThrow),
        start,
        write,
        close,
        abort,
        highWaterMark,
        size,
        undefined
    );
    return stream;
}

const isWritableStream = isBrandCheck("WritableStream");
const isWritableStreamDefaultWriter = isBrandCheck("WritableStreamDefaultWriter");
const isWritableStreamDefaultController = isBrandCheck("WritableStreamDefaultController");

class WritableStreamState {
    closedPromise = undefined;
    closeRequest = kNilRequest;

    closeQueuedOrInFlight = false;
    inFlightWriteRequest = kNilRequest;
    inFlightCloseRequest = kNilRequest;
    pendingAbortRequest = kNilPendingAbortRequest;
    backpressure = false;
    controller = undefined;
    state = "writable";
    storedError = undefined;

    writeRequests = kEmptyQueue;
    writer = undefined;
}
ObjectSetPrototypeOf(WritableStreamState.prototype, null);

function createWritableStreamState() {
    return new WritableStreamState();
}

function isWritableStreamLocked(stream) {
    return stream[kState].writer !== undefined;
}

function setupWritableStreamDefaultWriter(writer, stream) {
    if (isWritableStreamLocked(stream))
        throw new ERR_INVALID_STATE.TypeError("WritableStream is locked");
    writer[kState].stream = stream;
    stream[kState].writer = writer;
}

function writerClosedPromise(writer) {
    let close = writer[kState].close;
    if (close === undefined) {
        const stream = writer[kState].stream;
        if (stream === undefined) {
            close = rejectedHandledRecord(lazyWritableReleasedError());
        } else {
            switch (stream[kState].state) {
                case "writable":
                case "erroring":
                    close = PromiseWithResolvers();
                    break;
                case "closed":
                    close = resolvedRecord();
                    break;
                default:
                    close = rejectedHandledRecord(stream[kState].storedError);
            }
        }
        writer[kState].close = close;
    }
    return close;
}

function writerReadyPromise(writer) {
    let ready = writer[kState].ready;
    if (ready === undefined) {
        const stream = writer[kState].stream;
        if (stream === undefined) {
            ready = rejectedHandledRecord(lazyWritableReleasedError());
        } else {
            switch (stream[kState].state) {
                case "writable":
                    ready =
                        !writableStreamCloseQueuedOrInFlight(stream) && stream[kState].backpressure
                            ? PromiseWithResolvers()
                            : resolvedRecord();
                    break;
                case "closed":
                    ready = resolvedRecord();
                    break;
                default:
                    ready = rejectedHandledRecord(stream[kState].storedError);
            }
        }
        writer[kState].ready = ready;
    }
    return ready;
}

function writableStreamAbort(stream, reason) {
    const { controller } = stream[kState];

    let state = stream[kState].state;
    if (state === "closed" || state === "errored") return PromiseResolve();

    controller[kState].abortController.abort(reason);

    state = stream[kState].state;
    if (state === "closed" || state === "errored") return PromiseResolve();

    if (stream[kState].pendingAbortRequest.abort.promise !== undefined)
        return stream[kState].pendingAbortRequest.abort.promise;

    assert(state === "writable" || state === "erroring");

    let wasAlreadyErroring = false;
    if (state === "erroring") {
        wasAlreadyErroring = true;
        reason = undefined;
    }

    const abort = PromiseWithResolvers();

    stream[kState].pendingAbortRequest = {
        abort,
        reason,
        wasAlreadyErroring,
    };

    if (!wasAlreadyErroring) writableStreamStartErroring(stream, reason);

    return abort.promise;
}

function writableStreamClose(stream) {
    const { state, writer, backpressure, controller } = stream[kState];
    if (state === "closed" || state === "errored") {
        return PromiseReject(new ERR_INVALID_STATE.TypeError("WritableStream is closed"));
    }
    assert(state === "writable" || state === "erroring");
    assert(!writableStreamCloseQueuedOrInFlight(stream));
    stream[kState].closeRequest = PromiseWithResolvers();
    stream[kState].closeQueuedOrInFlight = true;
    const { promise } = stream[kState].closeRequest;
    if (writer !== undefined && backpressure && state === "writable")
        writer[kState].ready?.resolve();
    writableStreamDefaultControllerClose(controller);
    return promise;
}

function writableStreamUpdateBackpressure(controller, streamState) {
    const controllerState = controller[kState];
    const backpressure = controllerState.highWaterMark - controllerState.queueTotalSize <= 0;
    const writer = streamState.writer;
    const changed = streamState.backpressure !== backpressure;

    streamState.backpressure = backpressure;
    if (writer !== undefined && changed) {
        if (backpressure) {
            writer[kState].ready = undefined;
        } else {
            writer[kState].ready?.resolve();
        }
    }
}

function writableStreamStartErroring(stream, reason) {
    assert(stream[kState].storedError === undefined);
    assert(stream[kState].state === "writable");
    const { controller, writer } = stream[kState];
    assert(controller !== undefined);
    stream[kState].state = "erroring";
    stream[kState].storedError = reason;
    if (writer !== undefined) {
        writableStreamDefaultWriterEnsureReadyPromiseRejected(writer, reason);
    }
    if (!writableStreamHasOperationMarkedInFlight(stream) && controller[kState].started) {
        writableStreamFinishErroring(stream);
    }
}

function writableStreamRejectCloseAndClosedPromiseIfNeeded(stream) {
    assert(stream[kState].state === "errored");
    if (stream[kState].closeRequest.promise !== undefined) {
        assert(stream[kState].inFlightCloseRequest.promise === undefined);
        stream[kState].closeRequest.reject(stream[kState].storedError);
        stream[kState].closeRequest = kNilRequest;
        stream[kState].closeQueuedOrInFlight = false;
    }

    const closedPromiseCache = stream[kState].closedPromise;
    if (closedPromiseCache !== undefined && isPromisePending(closedPromiseCache.promise)) {
        setPromiseHandled(closedPromiseCache.promise);
        closedPromiseCache.reject(stream[kState].storedError);
    }

    const { writer } = stream[kState];
    if (writer !== undefined) {
        const closeCache = writer[kState].close;
        if (closeCache !== undefined && isPromisePending(closeCache.promise)) {
            setPromiseHandled(closeCache.promise);
            closeCache.reject(stream[kState].storedError);
        }
    }
}

function writableStreamMarkFirstWriteRequestInFlight(stream) {
    assert(stream[kState].inFlightWriteRequest.promise === undefined);
    assert(stream[kState].writeRequests.length);
    const writeRequest = stream[kState].writeRequests.shift();
    stream[kState].inFlightWriteRequest = writeRequest;
}

function writableStreamMarkCloseRequestInFlight(stream) {
    assert(stream[kState].inFlightWriteRequest.promise === undefined);
    assert(stream[kState].closeRequest.promise !== undefined);
    stream[kState].inFlightCloseRequest = stream[kState].closeRequest;
    stream[kState].closeRequest = kNilRequest;
}

function writableStreamHasOperationMarkedInFlight(stream) {
    const { inFlightWriteRequest, inFlightCloseRequest } = stream[kState];
    if (inFlightWriteRequest.promise === undefined && inFlightCloseRequest.promise === undefined) {
        return false;
    }
    return true;
}

function writableStreamFinishInFlightWriteWithError(stream, error) {
    assert(stream[kState].inFlightWriteRequest.promise !== undefined);
    stream[kState].inFlightWriteRequest.reject(error);
    stream[kState].inFlightWriteRequest = kNilRequest;
    assert(stream[kState].state === "writable" || stream[kState].state === "erroring");
    writableStreamDealWithRejection(stream, error);
}

function writableStreamFinishInFlightWrite(stream) {
    assert(stream[kState].inFlightWriteRequest.promise !== undefined);
    stream[kState].inFlightWriteRequest.resolve();
    stream[kState].inFlightWriteRequest = kNilRequest;
}

function writableStreamFinishInFlightCloseWithError(stream, error) {
    assert(stream[kState].inFlightCloseRequest.promise !== undefined);
    stream[kState].inFlightCloseRequest.reject(error);
    stream[kState].inFlightCloseRequest = kNilRequest;
    stream[kState].closeQueuedOrInFlight = false;
    assert(stream[kState].state === "writable" || stream[kState].state === "erroring");
    if (stream[kState].pendingAbortRequest.abort.promise !== undefined) {
        stream[kState].pendingAbortRequest.abort.reject(error);
        stream[kState].pendingAbortRequest = kNilPendingAbortRequest;
    }
    writableStreamDealWithRejection(stream, error);
}

function writableStreamFinishInFlightClose(stream) {
    assert(stream[kState].inFlightCloseRequest.promise !== undefined);
    stream[kState].inFlightCloseRequest.resolve();
    stream[kState].inFlightCloseRequest = kNilRequest;
    stream[kState].closeQueuedOrInFlight = false;
    if (stream[kState].state === "erroring") {
        stream[kState].storedError = undefined;
        if (stream[kState].pendingAbortRequest.abort.promise !== undefined) {
            stream[kState].pendingAbortRequest.abort.resolve();
            stream[kState].pendingAbortRequest = kNilPendingAbortRequest;
        }
    }
    stream[kState].state = "closed";
    if (stream[kState].writer !== undefined) stream[kState].writer[kState].close?.resolve();
    stream[kState].closedPromise?.resolve();
    assert(stream[kState].pendingAbortRequest.abort.promise === undefined);
    assert(stream[kState].storedError === undefined);
}

function writableStreamFinishErroring(stream) {
    assert(stream[kState].state === "erroring");
    assert(!writableStreamHasOperationMarkedInFlight(stream));
    stream[kState].state = "errored";
    stream[kState].controller[kError]();
    const storedError = stream[kState].storedError;
    const writeRequests = stream[kState].writeRequests;
    while (writeRequests.length) writeRequests.shift().reject(storedError);

    if (stream[kState].pendingAbortRequest.abort.promise === undefined) {
        writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
        return;
    }

    const abortRequest = stream[kState].pendingAbortRequest;
    stream[kState].pendingAbortRequest = kNilPendingAbortRequest;
    if (abortRequest.wasAlreadyErroring) {
        abortRequest.abort.reject(storedError);
        writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
        return;
    }

    stream[kState].closedPromise ??= PromiseWithResolvers();
    const writer = stream[kState].writer;
    if (writer !== undefined) writer[kState].close ??= PromiseWithResolvers();
    PromisePrototypeThen(
        stream[kState].controller[kAbort](abortRequest.reason),
        () => {
            abortRequest.abort.resolve();
            writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
        },
        (error) => {
            abortRequest.abort.reject(error);
            writableStreamRejectCloseAndClosedPromiseIfNeeded(stream);
        }
    );
}

function writableStreamDealWithRejection(stream, error) {
    const { state } = stream[kState];
    if (state === "writable") {
        writableStreamStartErroring(stream, error);
        return;
    }

    assert(state === "erroring");
    writableStreamFinishErroring(stream);
}

function writableStreamCloseQueuedOrInFlight(stream) {
    return stream[kState].closeQueuedOrInFlight;
}

function writableStreamAddWriteRequest(stream) {
    assert(isWritableStreamLocked(stream));
    assert(stream[kState].state === "writable");

    const writeRequest = PromiseWithResolvers();
    const streamState = stream[kState];
    let writeRequests = streamState.writeRequests;
    if (writeRequests === kEmptyQueue) writeRequests = streamState.writeRequests = new Queue();
    writeRequests.push(writeRequest);
    return writeRequest.promise;
}

function writableStreamDefaultWriterWrite(writer, chunk) {
    const writerState = writer[kState];
    const stream = writerState.stream;
    assert(stream !== undefined);
    const streamState = stream[kState];
    const { controller } = streamState;
    const chunkSize = writableStreamDefaultControllerGetChunkSize(controller, chunk);
    if (stream !== writerState.stream) {
        return PromiseReject(new ERR_INVALID_STATE.TypeError("Mismatched WritableStreams"));
    }
    const { state } = streamState;

    if (state === "errored") return PromiseReject(streamState.storedError);

    if (streamState.closeQueuedOrInFlight || state === "closed") {
        return PromiseReject(new ERR_INVALID_STATE.TypeError("WritableStream is closed"));
    }

    if (state === "erroring") return PromiseReject(streamState.storedError);

    assert(state === "writable");

    const promise = writableStreamAddWriteRequest(stream);
    writableStreamDefaultControllerWrite(controller, chunk, chunkSize);
    return promise;
}

function writableStreamDefaultWriterIsStarted(writer) {
    const stream = writer[kState].stream;
    return stream === undefined || stream[kState].controller[kState].started;
}

function writableStreamDefaultWriterWriteFailure(writer) {
    const streamState = writer[kState].stream[kState];
    const { state } = streamState;
    if (state === "errored" || state === "erroring") return streamState.storedError;
    if (streamState.closeQueuedOrInFlight || state === "closed")
        return new ERR_INVALID_STATE.TypeError("WritableStream is closed");
}

function writableStreamDefaultWriterWriteWithRequest(writer, chunk, request) {
    const writerState = writer[kState];
    const stream = writerState.stream;
    assert(stream !== undefined);
    const streamState = stream[kState];
    const { controller } = streamState;
    const chunkSize = writableStreamDefaultControllerGetChunkSize(controller, chunk);
    if (stream !== writerState.stream) {
        request.failed = true;
        request.failure = new ERR_INVALID_STATE.TypeError("Mismatched WritableStreams");
        return;
    }
    const { state } = streamState;

    if (state === "errored") {
        request.failed = true;
        request.failure = streamState.storedError;
        return;
    }

    if (streamState.closeQueuedOrInFlight || state === "closed") {
        request.failed = true;
        request.failure = new ERR_INVALID_STATE.TypeError("WritableStream is closed");
        return;
    }

    if (state === "erroring") {
        request.failed = true;
        request.failure = streamState.storedError;
        return;
    }

    assert(state === "writable");

    let writeRequests = streamState.writeRequests;
    if (writeRequests === kEmptyQueue) writeRequests = streamState.writeRequests = new Queue();
    writeRequests.push(request);
    request.pending++;
    writableStreamDefaultControllerWrite(controller, chunk, chunkSize);
}

function writableStreamDefaultWriterRelease(writer) {
    const { stream } = writer[kState];
    assert(stream !== undefined);
    assert(stream[kState].writer === writer);
    const releasedStateError = lazyWritableReleasedError();
    writableStreamDefaultWriterEnsureReadyPromiseRejected(writer, releasedStateError);
    writableStreamDefaultWriterEnsureClosedPromiseRejected(writer, releasedStateError);
    stream[kState].writer = undefined;
    writer[kState].stream = undefined;
}

function writableStreamDefaultWriterGetDesiredSize(writer) {
    const { stream } = writer[kState];
    switch (stream[kState].state) {
        case "errored":

        case "erroring":
            return null;
        case "closed":
            return 0;
    }
    return writableStreamDefaultControllerGetDesiredSize(stream[kState].controller);
}

function writableStreamDefaultWriterEnsureReadyPromiseRejected(writer, error) {
    const ready = writer[kState].ready;
    if (ready !== undefined && isPromisePending(ready.promise)) {
        ready.reject(error);
        setPromiseHandled(ready.promise);
    } else {
        writer[kState].ready = undefined;
    }
}

function writableStreamDefaultWriterEnsureClosedPromiseRejected(writer, error) {
    const close = writer[kState].close;
    if (close !== undefined && isPromisePending(close.promise)) {
        close.reject(error);
        setPromiseHandled(close.promise);
    } else {
        writer[kState].close = undefined;
    }
}

function writableStreamDefaultWriterCloseWithErrorPropagation(writer) {
    const { stream } = writer[kState];
    assert(stream !== undefined);
    const { state } = stream[kState];
    if (writableStreamCloseQueuedOrInFlight(stream) || state === "closed") return PromiseResolve();

    if (state === "errored") return PromiseReject(stream[kState].storedError);

    assert(state === "writable" || state === "erroring");

    return writableStreamDefaultWriterClose(writer);
}

function writableStreamDefaultWriterClose(writer) {
    const { stream } = writer[kState];
    assert(stream !== undefined);
    return writableStreamClose(stream);
}

function writableStreamDefaultWriterAbort(writer, reason) {
    const { stream } = writer[kState];
    assert(stream !== undefined);
    return writableStreamAbort(stream, reason);
}

function writableStreamDefaultControllerWrite(controller, chunk, chunkSize) {
    try {
        enqueueValueWithSize(controller, chunk, chunkSize);
    } catch (error) {
        writableStreamDefaultControllerErrorIfNeeded(controller, error);
        return;
    }
    const { stream } = controller[kState];
    const streamState = stream[kState];
    if (!streamState.closeQueuedOrInFlight && streamState.state === "writable") {
        writableStreamUpdateBackpressure(controller, streamState);
    }
    writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
}

function writableStreamDefaultControllerProcessWrite(controller, chunk) {
    const { stream, writeAlgorithm } = controller[kState];
    writableStreamMarkFirstWriteRequestInFlight(stream);

    if (controller[kState].writeFulfilled === undefined) {
        controller[kState].writeFulfilled = () => {
            writableStreamFinishInFlightWrite(stream);
            const streamState = stream[kState];
            const { state } = streamState;
            assert(state === "writable" || state === "erroring");
            dequeueValue(controller);
            if (!streamState.closeQueuedOrInFlight && state === "writable") {
                writableStreamUpdateBackpressure(controller, streamState);
            }
            writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
        };
        controller[kState].writeRejected = (error) => {
            if (stream[kState].state === "writable")
                writableStreamDefaultControllerClearAlgorithms(controller);
            writableStreamFinishInFlightWriteWithError(stream, error);
        };
    }

    let result;
    try {
        result = writeAlgorithm(chunk, controller);
    } catch (error) {
        result = PromiseReject(error);
    }
    thenAlgorithmResult(
        result,
        controller[kState].writeFulfilled,
        controller[kState].writeRejected
    );
}

function writableStreamDefaultControllerProcessClose(controller) {
    const { closeAlgorithm, queue, stream, underlyingSink } = controller[kState];
    writableStreamMarkCloseRequestInFlight(stream);
    dequeueValue(controller);
    assert(!queue.length);
    const sinkClosePromise =
        underlyingSink === undefined
            ? closeAlgorithm(controller)
            : promiseCallNoParams(closeAlgorithm, underlyingSink);
    writableStreamDefaultControllerClearAlgorithms(controller);
    PromisePrototypeThen(
        sinkClosePromise,
        () => writableStreamFinishInFlightClose(stream),
        (error) => writableStreamFinishInFlightCloseWithError(stream, error)
    );
}

function writableStreamDefaultControllerGetDesiredSize(controller) {
    const { highWaterMark, queueTotalSize } = controller[kState];
    return highWaterMark - queueTotalSize;
}

function writableStreamDefaultControllerGetChunkSize(controller, chunk) {
    const { stream, sizeAlgorithm } = controller[kState];
    if (sizeAlgorithm === undefined) {
        assert(stream[kState].state !== "writable" || stream[kState].closeQueuedOrInFlight);
        return 1;
    }

    if (sizeAlgorithm === defaultSizeAlgorithm) return 1;

    try {
        return FunctionPrototypeCall(sizeAlgorithm, undefined, chunk);
    } catch (error) {
        writableStreamDefaultControllerErrorIfNeeded(controller, error);
        return 1;
    }
}

function writableStreamDefaultControllerErrorIfNeeded(controller, error) {
    const { stream } = controller[kState];
    if (stream[kState].state === "writable")
        writableStreamDefaultControllerError(controller, error);
}

function writableStreamDefaultControllerError(controller, error) {
    const { stream } = controller[kState];
    assert(stream[kState].state === "writable");
    writableStreamDefaultControllerClearAlgorithms(controller);
    writableStreamStartErroring(stream, error);
}

function writableStreamDefaultControllerClose(controller) {
    enqueueValueWithSize(controller, kCloseSentinel, 0);
    writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
}

function writableStreamDefaultControllerClearAlgorithms(controller) {
    controller[kState].writeAlgorithm = undefined;
    controller[kState].closeAlgorithm = undefined;
    controller[kState].abortAlgorithm = undefined;
    controller[kState].sizeAlgorithm = undefined;
    controller[kState].underlyingSink = undefined;
}

function writableStreamDefaultControllerAdvanceQueueIfNeeded(controller) {
    const { queue, started, stream } = controller[kState];
    if (!started || stream[kState].inFlightWriteRequest.promise !== undefined) return;

    if (stream[kState].state === "erroring") {
        writableStreamFinishErroring(stream);
        return;
    }

    if (!queue.length) return;

    const value = peekQueueValue(controller);
    if (value === kCloseSentinel) writableStreamDefaultControllerProcessClose(controller);
    else writableStreamDefaultControllerProcessWrite(controller, value);
}

function setupWritableStreamDefaultControllerFromSink(stream, sink, highWaterMark, sizeAlgorithm) {
    const controller = new WritableStreamDefaultController(kSkipThrow);
    const start = sink?.start;
    const write = sink?.write;
    const close = sink?.close;
    const abort = sink?.abort;
    const startAlgorithm = start ? FunctionPrototypeBind(start, sink, controller) : nonOpCallback;
    const writeAlgorithm = write
        ? createRawCallback2Params("sink.write", write, sink)
        : nonOpCallback;
    if (close) validateFunction(close, "sink.close");
    if (abort) validateFunction(abort, "sink.abort");
    setupWritableStreamDefaultController(
        stream,
        controller,
        startAlgorithm,
        writeAlgorithm,
        close || nonOpCallback,
        abort || nonOpCallback,
        highWaterMark,
        sizeAlgorithm,
        sink ?? null
    );
}

function setupWritableStreamDefaultController(
    stream,
    controller,
    startAlgorithm,
    writeAlgorithm,
    closeAlgorithm,
    abortAlgorithm,
    highWaterMark,
    sizeAlgorithm,
    underlyingSink
) {
    assert(isWritableStream(stream));
    assert(stream[kState].controller === undefined);
    controller[kState] = {
        abortAlgorithm,
        closeAlgorithm,
        highWaterMark,
        queue: kEmptyQueue,
        queueTotalSize: 0,
        abortController: new AbortController(),
        sizeAlgorithm,
        started: false,
        stream,

        transformStream: undefined,

        underlyingSink,
        writeAlgorithm,
        writeFulfilled: undefined,
        writeRejected: undefined,
    };
    stream[kState].controller = controller;

    writableStreamUpdateBackpressure(controller, stream[kState]);

    const startResult = startAlgorithm();
    if (startResult === kDeferredStart) return;

    const started = () => writableStreamDefaultControllerStarted(controller);

    if (
        startResult === null ||
        (typeof startResult !== "object" && typeof startResult !== "function")
    ) {
        queueMicrotask(started);
        return;
    }

    PromisePrototypeThen(new Promise((r) => r(startResult)), started, (error) =>
        writableStreamDefaultControllerStartFailed(controller, error)
    );
}

function writableStreamDefaultControllerStarted(controller) {
    const { stream } = controller[kState];
    assert(stream[kState].state === "writable" || stream[kState].state === "erroring");
    controller[kState].started = true;
    writableStreamDefaultControllerAdvanceQueueIfNeeded(controller);
}

function writableStreamDefaultControllerStartFailed(controller, error) {
    const { stream } = controller[kState];
    assert(stream[kState].state === "writable" || stream[kState].state === "erroring");
    controller[kState].started = true;
    writableStreamDealWithRejection(stream, error);
}
export {
    WritableStreamDefaultWriter,
    isWritableStream,
    isWritableStreamLocked,
    isWritableStreamDefaultController,
    isWritableStreamDefaultWriter,
    writableStreamAbort,
    writableStreamCloseQueuedOrInFlight,
    writableStreamDefaultWriterCloseWithErrorPropagation,
    writableStreamDefaultWriterRelease,
    writableStreamDefaultWriterWriteWithRequest,
    createWritableStream,
    writableStreamDefaultControllerErrorIfNeeded,
    writableStreamDefaultControllerStarted,
    writableStreamDefaultControllerStartFailed,
    WritableStream,
    WritableStreamDefaultController,
};
