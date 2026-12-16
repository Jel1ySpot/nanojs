// Adapted from Node.js v24.24.0 lib/internal/streams/add-abort-signal.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depErrors from "./errors.js";
import depUtils from "./utils.js";
import depEndOfStream from "./end-of-stream.js";
import depEvents from "../events.js";

const { SymbolDispose } = depPrimordials;

const {
    AbortError,
    codes: { ERR_INVALID_ARG_TYPE },
} = depErrors;

const { isNodeStream, isWebStream, kControllerErrorFunction } = depUtils;

const { eos } = depEndOfStream;
let addAbortListener;

const validateAbortSignal = (signal, name) => {
    if (typeof signal !== "object" || !("aborted" in signal)) {
        throw new ERR_INVALID_ARG_TYPE(name, "AbortSignal", signal);
    }
};

export function addAbortSignal(signal, stream) {
    validateAbortSignal(signal, "signal");
    if (!isNodeStream(stream) && !isWebStream(stream)) {
        throw new ERR_INVALID_ARG_TYPE(
            "stream",
            ["ReadableStream", "WritableStream", "Stream"],
            stream
        );
    }
    return addAbortSignalNoValidate(signal, stream);
}

export function addAbortSignalNoValidate(signal, stream) {
    if (typeof signal !== "object" || !("aborted" in signal)) {
        return stream;
    }
    const onAbort = isNodeStream(stream)
        ? () => {
              stream.destroy(new AbortError(undefined, { cause: signal.reason }));
          }
        : () => {
              stream[kControllerErrorFunction](new AbortError(undefined, { cause: signal.reason }));
          };
    if (signal.aborted) {
        onAbort();
    } else {
        addAbortListener ??= depEvents.addAbortListener;
        const disposable = addAbortListener(signal, onAbort);
        eos(stream, disposable[SymbolDispose]);
    }
    return stream;
}
