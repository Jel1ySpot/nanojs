import runtime from "njs:native/runtime";
import { codedError } from "../errors.js";
import { AsyncContextFrame } from "../async_hooks.js";
export { AsyncContextFrame };
export const currentContextFrame = AsyncContextFrame.current;
export const setContextFrame = AsyncContextFrame.set;
export { kEmptyObject } from "../stream/helpers.js";
export const kInspect = Symbol.for("nodejs.util.inspect.custom");
export const kEnumerableProperty = { __proto__: null, enumerable: true };
export const kValidateObjectAllowObjects = Object.freeze({ allowArray: true, allowFunction: true });
export const kValidateObjectAllowObjectsAndNull = Object.freeze({
    ...kValidateObjectAllowObjects,
    nullable: true,
});
export function assert(condition) {
    if (!condition) throw codedError("ERR_INTERNAL_ASSERTION", "Web stream invariant violated");
}
export function copyArrayBuffer(target, offset, source, start, count) {
    new Uint8Array(target, offset, count).set(new Uint8Array(source, start, count));
}
export function structuredClone(value) {
    return runtime.load("structured_clone.js").structuredClone(value);
}
