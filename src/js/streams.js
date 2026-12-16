import { lazyGlobal } from "./globals.js";
import runtime from "njs:native/runtime";

const STREAM_NAMES = [
    "ReadableStream",
    "WritableStream",
    "TransformStream",
    "ByteLengthQueuingStrategy",
    "CountQueuingStrategy",
    "ReadableStreamDefaultReader",
    "ReadableStreamBYOBReader",
    "ReadableStreamDefaultController",
    "ReadableStreamBYOBRequest",
    "ReadableByteStreamController",
    "WritableStreamDefaultWriter",
    "WritableStreamDefaultController",
    "TransformStreamDefaultController",
];

const streams = Object.create(null);
for (const name of STREAM_NAMES) {
    Object.defineProperty(streams, name, {
        enumerable: true,
        get: () => runtime.load("streams/web.js").default[name],
    });
}
export default Object.freeze(streams);

if (runtime.web) {
    for (const name of STREAM_NAMES) lazyGlobal(name, () => streams[name]);
}
