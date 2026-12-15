import webPlatform from "../../web_platform.js";
import { outOfRange } from "../errors.js";
import { validateAbortSignal, validateInteger } from "../validators.js";
import { from, fromSync } from "./from.js";

function collector(options) {
    const limit = options?.limit ?? Number.MAX_SAFE_INTEGER;
    validateInteger(limit, "options.limit", 0);
    const chunks = [];
    let size = 0;
    return {
        add(batch) {
            for (const bytes of batch) {
                size += bytes.byteLength;
                if (size > limit) throw outOfRange("totalBytes", "<= " + limit, size);
                chunks.push(bytes);
            }
        },
        result(asArray) {
            if (asArray) return chunks;
            const output = new Uint8Array(size);
            let offset = 0;
            for (const bytes of chunks) {
                output.set(bytes, offset);
                offset += bytes.byteLength;
            }
            return output;
        },
    };
}

function collectSync(input, options, asArray) {
    const output = collector(options);
    for (const batch of fromSync(input)) output.add(batch);
    return output.result(asArray);
}

async function collect(input, options, asArray) {
    const signal = options?.signal;
    validateAbortSignal(signal, "options.signal");
    signal?.throwIfAborted();
    const output = collector(options);
    const iterator = from(input)[Symbol.asyncIterator]();
    let onAbort;
    const abort =
        signal &&
        new Promise((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
        });
    try {
        while (true) {
            const step = iterator.next();
            const result = await (abort ? Promise.race([step, abort]) : step);
            if (result.done) return output.result(asArray);
            output.add(result.value);
        }
    } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
        if (signal?.aborted) iterator.return();
        else await iterator.return();
    }
}

export function bytesSync(input, options = {}) {
    return collectSync(input, options, false);
}
export function bytes(input, options = {}) {
    return collect(input, options, false);
}
export function arraySync(input, options = {}) {
    return collectSync(input, options, true);
}
export function array(input, options = {}) {
    return collect(input, options, true);
}
export function arrayBufferSync(input, options = {}) {
    return bytesSync(input, options).buffer;
}
export async function arrayBuffer(input, options = {}) {
    return (await bytes(input, options)).buffer;
}
export function textSync(input, options = {}) {
    return new webPlatform.TextDecoder(options.encoding, options).decode(bytesSync(input, options));
}
export async function text(input, options = {}) {
    return new webPlatform.TextDecoder(options.encoding, options).decode(
        await bytes(input, options)
    );
}
