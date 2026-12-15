import { codedError, invalidArgType } from "../errors.js";
import { validateFunction } from "../validators.js";
export const promisifyCustom = Symbol.for("nodejs.util.promisify.custom");
export function promisify(original) {
    validateFunction(original, "original");
    const custom = original[promisifyCustom];
    if (custom !== undefined) {
        validateFunction(custom, "util.promisify.custom");
        return custom;
    }
    function promisified(...args) {
        return new Promise((resolve, reject) => {
            args.push((error, value) => (error ? reject(error) : resolve(value)));
            Reflect.apply(original, this, args);
        });
    }
    Object.defineProperties(promisified, {
        name: { value: original.name, configurable: true },
        length: { value: original.length, configurable: true },
        [promisifyCustom]: { value: promisified, configurable: true },
    });
    return promisified;
}
promisify.custom = promisifyCustom;
export function callbackify(original) {
    validateFunction(original, "original");
    function callbackified(...args) {
        const callback = args.pop();
        validateFunction(callback, "last argument");
        const result = Reflect.apply(original, this, args);
        if (!result || typeof result.then !== "function")
            throw codedError(
                "ERR_INVALID_RETURN_VALUE",
                'The "original" argument must return a Promise. Received ' + typeof result,
                TypeError
            );
        const receiver = this;
        result.then(
            (value) => process.nextTick(callback.bind(receiver), null, value),
            (reason) =>
                process.nextTick(function callbackifyOnRejected() {
                    let error = reason;
                    if (!reason) {
                        error = Object.assign(new Error("Promise was rejected with falsy value"), {
                            code: "ERR_FALSY_VALUE_REJECTION",
                            reason,
                        });
                        Error.captureStackTrace(error, callbackifyOnRejected);
                        error.stack = error.toString() + "\n" + error.stack;
                    }
                    Reflect.apply(callback, receiver, [error]);
                })
        );
    }
    const descriptors = Object.getOwnPropertyDescriptors(original);
    if (typeof descriptors.name?.value === "string") descriptors.name.value += "Callbackified";
    if (typeof descriptors.length?.value === "number") descriptors.length.value++;
    Object.defineProperties(callbackified, descriptors);
    return callbackified;
}
export function inherits(ctor, superCtor) {
    validateFunction(ctor, "ctor");
    if (superCtor == null) throw invalidArgType("superCtor", "function", superCtor);
    if (superCtor.prototype === undefined)
        throw invalidArgType("superCtor.prototype", "object", undefined);
    Object.defineProperty(ctor, "super_", { value: superCtor, writable: true, configurable: true });
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}
