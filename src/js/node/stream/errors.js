import {
    codedError,
    invalidArgType,
    invalidArgValue,
    invalidState,
    methodNotImplemented,
    missingArgs,
    operationFailed,
    outOfRange,
    describeReceived,
    inspectArgument,
} from "../errors.js";

export class AbortError extends Error {
    constructor(message = "The operation was aborted", options) {
        super(message, options);
        this.code = "ABORT_ERR";
        this.name = "AbortError";
    }
}

export function aggregateTwoErrors(first, second) {
    if (!first || first === second) return second;
    if (!second) return first;
    if (Array.isArray(second.errors)) {
        second.errors.push(first);
        return second;
    }
    const error = new AggregateError([second, first], second.message);
    Error.captureStackTrace(error, aggregateTwoErrors);
    error.code = second.code;
    return error;
}

const messages = {
    ERR_ILLEGAL_CONSTRUCTOR: () => "Illegal constructor",
    ERR_MULTIPLE_CALLBACK: () => "Callback called multiple times",
    ERR_STREAM_ALREADY_FINISHED: (method) =>
        "Cannot call " + method + " after a stream was finished",
    ERR_STREAM_CANNOT_PIPE: () => "Cannot pipe, not readable",
    ERR_STREAM_DESTROYED: (method) => "Cannot call " + method + " after a stream was destroyed",
    ERR_STREAM_ITER_MISSING_FLAG: () =>
        "The stream/iter API requires the --experimental-stream-iter flag",
    ERR_STREAM_NULL_VALUES: () => "May not write null values to stream",
    ERR_STREAM_PREMATURE_CLOSE: () => "Premature close",
    ERR_STREAM_PUSH_AFTER_EOF: () => "stream.push() after EOF",
    ERR_STREAM_UNABLE_TO_PIPE: () => "Cannot pipe to a closed or destroyed stream",
    ERR_STREAM_UNSHIFT_AFTER_END_EVENT: () => "stream.unshift() after end event",
    ERR_STREAM_WRITE_AFTER_END: () => "write after end",
    ERR_UNKNOWN_ENCODING: (encoding) =>
        "Unknown encoding: " +
        (typeof encoding === "string" ? encoding : inspectArgument(encoding)),
    ERR_INVALID_RETURN_VALUE: (expected, name, actual) =>
        `Expected ${expected} to be returned from the "${name}" function but got ${describeReceived(actual)}.`,
};
export const codes = {
    ERR_INVALID_ARG_TYPE: invalidArgType,
    ERR_INVALID_ARG_VALUE: Object.assign(
        function ArgumentError(...args) {
            return invalidArgValue(...args);
        },
        {
            RangeError: function ArgumentRangeError(...args) {
                return codedError(
                    "ERR_INVALID_ARG_VALUE",
                    invalidArgValue(...args).message,
                    RangeError
                );
            },
        }
    ),
    ERR_OUT_OF_RANGE: outOfRange,
    ERR_INVALID_STATE: Object.assign(
        function StateError(message) {
            return invalidState(message);
        },
        {
            TypeError: function StateTypeError(message) {
                return codedError("ERR_INVALID_STATE", "Invalid state: " + message, TypeError);
            },
            RangeError: function StateRangeError(message) {
                return codedError("ERR_INVALID_STATE", "Invalid state: " + message, RangeError);
            },
        }
    ),
    ERR_OPERATION_FAILED: operationFailed,
    ERR_METHOD_NOT_IMPLEMENTED: methodNotImplemented,
    ERR_MISSING_ARGS: missingArgs,
};
for (const [code, message] of Object.entries(messages)) {
    const Type = [
        "ERR_ILLEGAL_CONSTRUCTOR",
        "ERR_STREAM_ITER_MISSING_FLAG",
        "ERR_STREAM_NULL_VALUES",
        "ERR_UNKNOWN_ENCODING",
        "ERR_INVALID_RETURN_VALUE",
    ].includes(code)
        ? TypeError
        : Error;
    codes[code] = function StreamError(...args) {
        return codedError(code, message(...args), Type);
    };
}

export default { AbortError, aggregateTwoErrors, codes };
