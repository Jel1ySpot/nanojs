import { ErrorPrepareStackTrace } from "../stack_hooks.js";
import native from "njs:native/worker_threads";
import { encodeProcessMessage, decodeProcessMessage } from "../../structured_clone.js";
import { Buffer } from "../buffer.js";
const types = {
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    URIError,
    EvalError,
    ReferenceError,
    AggregateError,
};
export function reportError(value) {
    let error;
    if (Error.isError(value)) {
        let stack;
        try {
            stack =
                typeof Error.prepareStackTrace === "function" &&
                Error.prepareStackTrace !== ErrorPrepareStackTrace
                    ? Error.prepareStackTrace(value, [])
                    : value.stack;
        } catch {
            stack = undefined;
        }
        error = {
            type: "error",
            name: value.name,
            message: value.message,
            code: value.code,
            stack,
        };
    } else if (typeof value === "symbol")
        error = { type: "symbol", key: Symbol.keyFor(value), description: value.description };
    else {
        try {
            error = { type: "value", data: encodeProcessMessage(value, Buffer) };
        } catch {
            error = {
                type: "error",
                name: "Error",
                code: "ERR_WORKER_UNSERIALIZABLE_ERROR",
                message: "Serializing an uncaught exception failed",
            };
        }
    }
    native.reportError(JSON.stringify(error));
}
export function restoreError(text) {
    const value = JSON.parse(text);
    if (value.type === "value") return decodeProcessMessage(value.data, Buffer);
    if (value.type === "symbol")
        return value.key === undefined ? Symbol(value.description) : Symbol.for(value.key);
    const Type = Object.hasOwn(types, value.name) ? types[value.name] : Error;
    const error = Type === AggregateError ? new Type([], value.message) : new Type(value.message);
    Object.defineProperty(error, "stack", {
        value: value.stack,
        configurable: true,
        writable: true,
    });
    error.name = value.name;
    if (value.code !== undefined) error.code = value.code;
    return error;
}
