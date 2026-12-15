import codec from "../../codec.js";
import { invalidArgType } from "../errors.js";
import { toStreamable, toAsyncStreamable } from "./protocol.js";

function chunk(value) {
    if (typeof value === "string") return codec.encodeString(value, "utf8");
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (
        value instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer)
    )
        return new Uint8Array(value);
}

function source(input, async) {
    if (input == null) throw invalidArgType("input", "a non-null value", input);
    if (async && typeof input[toAsyncStreamable] === "function") return input[toAsyncStreamable]();
    if (typeof input[toStreamable] === "function") return input[toStreamable]();
    if (
        typeof input === "string" ||
        ArrayBuffer.isView(input) ||
        input instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer === "function" && input instanceof SharedArrayBuffer)
    )
        return input;
    if (typeof input[Symbol.iterator] === "function") return input;
    if (typeof input[Symbol.asyncIterator] === "function" || typeof input.then === "function") {
        if (async) return input;
        throw invalidArgType(
            "input",
            "a synchronous input, not " +
                (typeof input.then === "function" ? "a promise" : "an async iterable"),
            input
        );
    }
    throw invalidArgType(
        "input",
        async
            ? [
                  "string",
                  "ArrayBuffer",
                  "ArrayBufferView",
                  "Iterable",
                  "AsyncIterable",
                  "toStreamable",
                  "toAsyncStreamable",
              ]
            : ["string", "ArrayBuffer", "ArrayBufferView", "Iterable", "an toStreamable"],
        input
    );
}

function* flatten(value) {
    const bytes = chunk(value);
    if (bytes) yield bytes;
    else if (typeof value?.[toStreamable] === "function") yield* flatten(value[toStreamable]());
    else if (typeof value?.[Symbol.iterator] === "function") {
        for (const item of value) yield* flatten(item);
    } else
        throw invalidArgType(
            "value",
            ["string", "ArrayBuffer", "ArrayBufferView", "Iterable", "an toStreamable"],
            value
        );
}

function byteBatch(value) {
    return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((item) => item instanceof Uint8Array)
    );
}

export function fromSync(input) {
    const value = source(input, false);
    return {
        __proto__: null,
        *[Symbol.iterator]() {
            const bytes = chunk(value);
            if (bytes) yield [bytes];
            else if (byteBatch(value)) yield value;
            else
                for (const item of value) {
                    const batch = byteBatch(item) ? item : [...flatten(item)];
                    if (batch.length) yield batch;
                }
        },
    };
}

async function* batches(input) {
    const value = await input;
    const bytes = chunk(value);
    if (bytes) {
        yield [bytes];
        return;
    }
    if (byteBatch(value)) {
        yield value;
        return;
    }
    const asynchronous = typeof value?.[Symbol.asyncIterator] === "function";
    for await (const item of value) {
        if (byteBatch(item)) yield item;
        else if (asynchronous && (item?.[toAsyncStreamable] || item?.[Symbol.asyncIterator]))
            yield* from(item);
        else {
            const batch = [...flatten(item)];
            if (batch.length) yield batch;
        }
    }
}

export function from(input) {
    const value = source(input, true);
    return {
        __proto__: null,
        [Symbol.asyncIterator]() {
            return batches(value);
        },
    };
}
