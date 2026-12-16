import { codedError, inspectArgument } from "../errors.js";
import { codes } from "../stream/errors.js";
export { invalidThis as ERR_INVALID_THIS } from "../errors.js";
export { AbortError } from "../stream/errors.js";
export const {
    ERR_ILLEGAL_CONSTRUCTOR,
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_STATE,
    ERR_OUT_OF_RANGE,
} = codes;
export function ERR_MISSING_OPTION(name) {
    return codedError("ERR_MISSING_OPTION", name + " is required", TypeError);
}
export function ERR_ARG_NOT_ITERABLE(value) {
    return codedError(
        "ERR_ARG_NOT_ITERABLE",
        inspectArgument(value) + " must be iterable",
        TypeError
    );
}
