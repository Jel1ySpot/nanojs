import native from "njs:native/zlib";
import protocols from "../stream_iter/types.js";
import { emitExperimentalWarning } from "../stream/helpers.js";
import { validateObject, validateInteger, validateNumber } from "../validators.js";

import { resolveOptions } from "./options.js";
import { Buffer } from "../buffer.js";

const empty = new Uint8Array(0);
function open(codec, operation, options) {
    if (options.chunkSize !== undefined)
        validateInteger(options.chunkSize, "options.chunkSize", 64);
    if (options.params !== undefined) {
        validateObject(options.params, "options.params", { allowArray: true });
        for (const [key, value] of Object.entries(options.params))
            if (typeof value !== "boolean") validateNumber(value, "options.params[" + key + "]");
    }
    const config = resolveOptions(codec, operation, options);
    const handle = native.streamCreate(codec, operation, config);
    return { handle, flush: config.flush, finishFlush: config.finishFlush };
}

function* processBatch(state, batch) {
    for (const chunk of batch) {
        let input = chunk;
        do {
            const output = state.handle.process(input, state.flush);
            if (output.length)
                yield output.map((view) =>
                    Buffer.from(view.buffer, view.byteOffset, view.byteLength)
                );
            input = empty;
        } while (state.handle.hasPendingOutput());
    }
}
function* finish(state) {
    const output = state.handle.finish(state.finishFlush);
    if (output.length)
        yield output.map((view) => Buffer.from(view.buffer, view.byteOffset, view.byteLength));
}
function factory(codec, operation, sync) {
    return function (options = {}) {
        validateObject(options, "options");
        if (sync)
            return {
                __proto__: null,
                *transform(source) {
                    const state = open(codec, operation, options);
                    try {
                        for (const batch of source) {
                            if (batch === null) {
                                yield* finish(state);
                                return;
                            }
                            yield* processBatch(state, batch);
                        }
                    } finally {
                        state.handle.close();
                    }
                },
            };
        return {
            __proto__: null,
            [protocols.kValidatedTransform]: true,
            async *transform(source, { signal }) {
                const state = open(codec, operation, options);
                try {
                    for await (const batch of source) {
                        signal?.throwIfAborted();
                        yield* processBatch(state, batch);
                    }
                    signal?.throwIfAborted();
                    yield* finish(state);
                } finally {
                    state.handle.close();
                }
            },
        };
    };
}
const api = {};
for (const codec of ["Gzip", "Deflate", "Brotli", "Zstd"])
    for (const operation of ["compress", "decompress"])
        for (const sync of [false, true]) {
            const name = operation + codec + (sync ? "Sync" : "");
            api[name] = Object.defineProperty(
                factory(codec.toLowerCase(), operation, sync),
                "name",
                { value: name, configurable: true }
            );
        }
emitExperimentalWarning("zlib/iter");
export default api;
