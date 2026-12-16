import { invalidArgType } from "../errors.js";
import { validateFunction } from "../validators.js";
import { bufferView } from "../../byte_views.js";
import { resolveKey } from "./keys.js";
import { defer, toBuffer, keyStateOf } from "./common.js";
function run(callback, operation) {
    if (callback === undefined) return operation();
    validateFunction(callback, "callback");
    let result;
    try {
        result = operation();
    } catch (error) {
        defer(() => callback(new Error("Deriving bits failed", { cause: error })));
        return;
    }
    defer(() => callback(null, result));
}
export function encapsulate(key, callback) {
    const handle = keyStateOf(resolveKey(key, false)).handle;
    return run(callback, () => {
        const { sharedKey, ciphertext } = handle.encapsulate();
        return { sharedKey: toBuffer(sharedKey), ciphertext: toBuffer(ciphertext) };
    });
}
export function decapsulate(key, ciphertext, callback) {
    const handle = keyStateOf(resolveKey(key, true)).handle;
    const input = bufferView(ciphertext);
    if (!input)
        throw invalidArgType(
            "ciphertext",
            ["ArrayBuffer", "Buffer", "TypedArray", "DataView"],
            ciphertext
        );
    return run(callback, () => toBuffer(handle.decapsulate(input)));
}
