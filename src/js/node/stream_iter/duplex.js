// Adapted from Node.js v24.24.0 lib/internal/streams/iter/duplex.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import depPush from "./push.js";
import * as depValidators from "../validators.js";

const { SafePromiseAllReturnVoid, SymbolAsyncDispose, SymbolAsyncIterator } = depPrimordials;

const { isConsumerReturnError, push } = depPush;
const { validateAbortSignal, validateObject } = depValidators;

function duplex(options = { __proto__: null }) {
    validateObject(options, "options");
    const { budget, backpressure, signal, a, b } = options;
    if (a !== undefined) {
        validateObject(a, "options.a");
    }
    if (b !== undefined) {
        validateObject(b, "options.b");
    }
    if (signal !== undefined) {
        validateAbortSignal(signal, "options.signal");
    }

    const { writer: aWriter, readable: bReadable } = push({
        budget: a?.budget ?? budget,
        backpressure: a?.backpressure ?? backpressure,
    });

    const { writer: bWriter, readable: aReadable } = push({
        budget: b?.budget ?? budget,
        backpressure: b?.backpressure ?? backpressure,
    });

    let cleanupSignal;
    const onClose = () => cleanupSignal?.();
    const channelA = createDuplexChannel(aWriter, aReadable, onClose);
    const channelB = createDuplexChannel(bWriter, bReadable, onClose);

    if (signal) {
        const abortBoth = () => {
            const reason = signal.reason;
            aWriter.fail(reason);
            bWriter.fail(reason);
            cleanupSignal?.();
        };
        cleanupSignal = () => {
            signal.removeEventListener("abort", abortBoth);
            cleanupSignal = undefined;
        };
        if (signal.aborted) {
            abortBoth();
        } else {
            signal.addEventListener("abort", abortBoth, { __proto__: null, once: true });
        }
    }

    return [channelA, channelB];
}

function createDuplexChannel(writer, readable, onClose) {
    const closeIterator = readable[SymbolAsyncIterator]();
    let closePromise;

    return {
        __proto__: null,
        get writer() {
            return writer;
        },
        get readable() {
            return readable;
        },
        close() {
            closePromise ??= closeDuplexChannel(writer, closeIterator, onClose);
            return closePromise;
        },
        [SymbolAsyncDispose]() {
            return this.close();
        },
    };
}

async function closeDuplexChannel(writer, closeIterator, onClose) {
    try {
        const result = writer.endSync();
        const endPromise = result < 0 ? writer.end() : undefined;
        const returnPromise = closeIterator.return();

        if (endPromise !== undefined) {
            try {
                await SafePromiseAllReturnVoid([endPromise, returnPromise]);
            } catch (error) {
                if (!isConsumerReturnError(error)) throw error;
            }
        } else {
            await returnPromise;
        }
    } finally {
        onClose();
    }
}

export default {
    duplex,
};
