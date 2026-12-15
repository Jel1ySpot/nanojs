import { getBuiltin } from "../../registry.js";
import { from, fromSync } from "./from.js";

export function fromReadable(stream) {
    return {
        __proto__: null,
        stream,
        async *[Symbol.asyncIterator]() {
            for await (const chunk of stream) yield* from(chunk);
        },
    };
}

export function toReadable(input, options = {}) {
    async function* chunks() {
        for await (const batch of from(input)) yield* batch;
    }
    return getBuiltin("stream").Readable.from(chunks(), { objectMode: false, ...options });
}

export function toReadableSync(input, options = {}) {
    function* chunks() {
        for (const batch of fromSync(input)) yield* batch;
    }
    return getBuiltin("stream").Readable.from(chunks(), { objectMode: false, ...options });
}
