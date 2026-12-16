import runtime from "njs:native/runtime";
export function webAdapters() {
    return runtime.load("node/stream/web_adapter.js");
}
import web, { resistStop } from "../../web_platform.js";
import { Blob } from "../../blob.js";
import { isBuiltin } from "../../registry.js";
import { promisify } from "../util/functions.js";

export { promisify, Blob };
export const { AbortController, AbortSignal, TextEncoder, TextDecoder } = web;
export const kResistStopPropagation = resistStop;
export const kEmptyObject = Object.freeze(Object.create(null));
export const isBlob = (value) => value instanceof Blob;
export const isError = Error.isError;
export const lazyDOMException = (message, name) => new web.DOMException(message, name);
export const queueMicrotask =
    globalThis.queueMicrotask ?? ((callback) => Promise.resolve().then(callback));
export function once(callback) {
    let called = false;
    return function (...args) {
        if (called) return;
        called = true;
        return Reflect.apply(callback, this, args);
    };
}
export function assignFunctionName(name, fn) {
    return Object.defineProperty(fn, "name", {
        value: typeof name === "symbol" ? "[" + name.description + "]" : name,
        configurable: true,
    });
}
export function getOptionValue(option) {
    return option === "--experimental-stream-iter" && isBuiltin("stream/iter");
}
export function emitExperimentalWarning(feature) {
    process.emitWarning(
        feature + " is an experimental feature and might change at any time",
        "ExperimentalWarning"
    );
}
export function markPromiseAsHandled(promise) {
    Promise.prototype.then.call(promise, undefined, () => {});
}
