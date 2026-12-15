import { validateFunction } from "../validators.js";
import { from, fromSync } from "./from.js";

export function tapSync(callback) {
    validateFunction(callback, "callback");
    return (batch) => {
        callback(batch);
        return batch;
    };
}
export function tap(callback) {
    validateFunction(callback, "callback");
    return async (batch) => {
        await callback(batch);
        return batch;
    };
}

function* transformSync(input, fn) {
    for (const batch of input) {
        const result = fn(batch);
        if (result != null) yield* fromSync(result);
    }
    const tail = fn(null);
    if (tail != null) yield* fromSync(tail);
}

async function* transform(input, fn) {
    for await (const batch of input) {
        const result = await fn(batch);
        if (result != null) yield* from(result);
    }
    const tail = await fn(null);
    if (tail != null) yield* from(tail);
}

export function pullSync(input, ...transforms) {
    return transforms.reduce(transformSync, fromSync(input));
}
export function pull(input, ...transforms) {
    return transforms.reduce(transform, from(input));
}
