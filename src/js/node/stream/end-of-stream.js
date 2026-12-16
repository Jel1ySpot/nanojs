// Adapted from Node.js v24.24.0 lib/internal/streams/end-of-stream.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depErrors from "./errors.js";
import * as depHelpers from "./helpers.js";
import * as depValidators from "../validators.js";
import depUtils from "./utils.js";
import depAsyncHooks from "../async_hooks.js";
import depEvents from "../events.js";

const { PromisePrototypeThen, ReflectApply, SymbolDispose } = depPrimordials;

const {
    AbortError,
    codes: { ERR_INVALID_ARG_TYPE, ERR_STREAM_PREMATURE_CLOSE },
} = depErrors;
const { kEmptyObject, once } = depHelpers;
const { validateAbortSignal, validateFunction, validateObject, validateBoolean } = depValidators;

const {
    isClosed,
    isReadable,
    isReadableNodeStream,
    isReadableStream,
    isReadableFinished,
    isReadableErrored,
    isWritable,
    isWritableNodeStream,
    isWritableStream,
    isWritableFinished,
    isWritableErrored,
    isNodeStream,
    willEmitClose: _willEmitClose,
    kIsClosedPromise,
} = depUtils;

let AsyncResource;
let addAbortListener;

function isRequest(stream) {
    return stream.setHeader && typeof stream.abort === "function";
}

const nop = () => {};

function bindAsyncResource(fn, type) {
    AsyncResource ??= depAsyncHooks.AsyncResource;
    const resource = new AsyncResource(type);
    return function (...args) {
        return resource.runInAsyncScope(fn, this, ...args);
    };
}

function getEosErrored(stream) {
    const errored = isWritableErrored(stream) || isReadableErrored(stream);
    return (typeof errored !== "boolean" && errored) || null;
}

function getEosOnCloseError(stream, readable, readableFinished, writable, writableFinished) {
    const errored = getEosErrored(stream);
    if (errored) {
        return errored;
    }

    if (readable && !readableFinished && isReadableNodeStream(stream, true)) {
        if (!isReadableFinished(stream, false)) {
            return new ERR_STREAM_PREMATURE_CLOSE();
        }
    }
    if (writable && !writableFinished) {
        if (!isWritableFinished(stream, false)) {
            return new ERR_STREAM_PREMATURE_CLOSE();
        }
    }

    return null;
}

const kEosNodeSynchronousCallback = Symbol("kEosNodeSynchronousCallback");

function eos(stream, options, callback) {
    if (arguments.length === 2) {
        callback = options;
        options = kEmptyObject;
    } else if (options == null) {
        options = kEmptyObject;
    } else {
        validateObject(options, "options");
    }
    validateFunction(callback, "callback");
    validateAbortSignal(options.signal, "options.signal");

    if (isReadableStream(stream) || isWritableStream(stream)) {
        return eosWeb(stream, options, callback);
    }

    if (!isNodeStream(stream)) {
        throw new ERR_INVALID_ARG_TYPE(
            "stream",
            ["ReadableStream", "WritableStream", "Stream"],
            stream
        );
    }

    const readable = options.readable ?? isReadableNodeStream(stream);
    const writable = options.writable ?? isWritableNodeStream(stream);

    let willEmitClose =
        _willEmitClose(stream) &&
        isReadableNodeStream(stream) === readable &&
        isWritableNodeStream(stream) === writable;
    let writableFinished = isWritableFinished(stream, false);
    let readableFinished = isReadableFinished(stream, false);

    const wState = stream._writableState;
    const rState = stream._readableState;

    let immediateResult;
    if (isClosed(stream)) {
        immediateResult = getEosOnCloseError(
            stream,
            readable,
            readableFinished,
            writable,
            writableFinished
        );
    } else if (wState?.errorEmitted || rState?.errorEmitted) {
        if (!willEmitClose) {
            immediateResult = getEosErrored(stream);
        }
    } else if (
        !readable &&
        (!willEmitClose || isReadable(stream)) &&
        (writableFinished || isWritable(stream) === false) &&
        (wState == null || wState.pendingcb === undefined || wState.pendingcb === 0)
    ) {
        immediateResult = getEosErrored(stream);
    } else if (
        !writable &&
        (!willEmitClose || isWritable(stream)) &&
        (readableFinished || isReadable(stream) === false)
    ) {
        immediateResult = getEosErrored(stream);
    } else if (rState && stream.req && stream.aborted) {
        immediateResult = getEosErrored(stream);
    }
    let cleanup = () => {
        callback = nop;
    };
    if (immediateResult !== undefined) {
        if (options.error !== false) {
            stream.on("error", nop);
            cleanup = () => {
                callback = nop;
                stream.removeListener("error", nop);
            };
        }
    } else if (options.signal?.aborted) {
        immediateResult = new AbortError(undefined, { cause: options.signal.reason });
    }
    if (immediateResult !== undefined && options[kEosNodeSynchronousCallback]) {
        ReflectApply(callback, stream, immediateResult === null ? [] : [immediateResult]);
        return cleanup;
    }

    callback = bindAsyncResource(callback, "STREAM_END_OF_STREAM");

    if (immediateResult !== undefined) {
        process.nextTick(() =>
            ReflectApply(callback, stream, immediateResult === null ? [] : [immediateResult])
        );
        return cleanup;
    }

    callback = once(callback);

    const onlegacyfinish = () => {
        if (!stream.writable) {
            onfinish();
        }
    };

    const onfinish = () => {
        writableFinished = true;

        if (stream.destroyed) {
            willEmitClose = false;
        }

        if (willEmitClose && (!stream.readable || readable)) {
            return;
        }

        if (!readable || readableFinished) {
            callback.call(stream);
        }
    };

    const onend = () => {
        readableFinished = true;

        if (stream.destroyed) {
            willEmitClose = false;
        }

        if (willEmitClose && (!stream.writable || writable)) {
            return;
        }

        if (!writable || writableFinished) {
            callback.call(stream);
        }
    };

    const onerror = (err) => {
        callback.call(stream, err);
    };

    const onclose = () => {
        const error = getEosOnCloseError(
            stream,
            readable,
            readableFinished,
            writable,
            writableFinished
        );
        if (error === null) {
            callback.call(stream);
        } else {
            callback.call(stream, error);
        }
    };

    const onrequest = () => {
        stream.req.on("finish", onfinish);
    };

    if (isRequest(stream)) {
        stream.on("complete", onfinish);
        if (!willEmitClose) {
            stream.on("abort", onclose);
        }
        if (stream.req) {
            onrequest();
        } else {
            stream.on("request", onrequest);
        }
    } else if (writable && !wState) {
        stream.on("end", onlegacyfinish);
        stream.on("close", onlegacyfinish);
    }

    if (!willEmitClose && typeof stream.aborted === "boolean") {
        stream.on("aborted", onclose);
    }

    stream.on("end", onend);
    stream.on("finish", onfinish);
    if (options.error !== false) {
        stream.on("error", onerror);
    }
    stream.on("close", onclose);

    cleanup = () => {
        callback = nop;
        stream.removeListener("aborted", onclose);
        stream.removeListener("complete", onfinish);
        stream.removeListener("abort", onclose);
        stream.removeListener("request", onrequest);
        if (stream.req) stream.req.removeListener("finish", onfinish);
        stream.removeListener("end", onlegacyfinish);
        stream.removeListener("close", onlegacyfinish);
        stream.removeListener("finish", onfinish);
        stream.removeListener("end", onend);
        stream.removeListener("error", onerror);
        stream.removeListener("close", onclose);
    };

    if (options.signal) {
        const abort = () => {
            const endCallback = callback;
            cleanup();
            endCallback.call(stream, new AbortError(undefined, { cause: options.signal.reason }));
        };
        addAbortListener ??= depEvents.addAbortListener;
        const disposable = addAbortListener(options.signal, abort);
        const originalCallback = callback;
        callback = once((...args) => {
            disposable[SymbolDispose]();
            ReflectApply(originalCallback, stream, args);
        });
    }

    return cleanup;
}

function eosWeb(stream, options, callback) {
    callback = once(bindAsyncResource(callback, "STREAM_END_OF_STREAM"));

    let isAborted = false;
    let abort = nop;
    if (options.signal) {
        abort = () => {
            isAborted = true;
            callback.call(stream, new AbortError(undefined, { cause: options.signal.reason }));
        };
        if (options.signal.aborted) {
            process.nextTick(abort);
        } else {
            addAbortListener ??= depEvents.addAbortListener;
            const disposable = addAbortListener(options.signal, abort);
            const originalCallback = callback;
            callback = once((...args) => {
                disposable[SymbolDispose]();
                originalCallback.apply(stream, args);
            });
        }
    }
    const resolverFn = (...args) => {
        if (!isAborted) {
            process.nextTick(() => callback.apply(stream, args));
        }
    };
    PromisePrototypeThen(stream[kIsClosedPromise].promise, resolverFn, resolverFn);
    return nop;
}

function finished(stream, opts) {
    let autoCleanup = false;
    if (opts === null) {
        opts = kEmptyObject;
    }
    if (opts?.cleanup) {
        validateBoolean(opts.cleanup, "cleanup");
        autoCleanup = opts.cleanup;
    }
    return new Promise((resolve, reject) => {
        const cleanup = eos(stream, opts, (err) => {
            if (autoCleanup) {
                cleanup();
            }
            if (err) {
                reject(err);
            } else {
                resolve();
            }
        });
    });
}

export default {
    eos,
    finished,
    kEosNodeSynchronousCallback,
};
