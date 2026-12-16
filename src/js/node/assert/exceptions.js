import { codedError, describeReceived, invalidArgType, invalidArgValue } from "../errors.js";
import { validateFunction } from "../validators.js";
import { internal, types } from "../util.js";
import { failure } from "./assertion_error.js";

const none = Symbol("no exception");
class Comparison {}

function validateProperties(receiver, error, expected, message, operator) {
    const keys = new Set(Object.keys(expected));
    if (Error.isError(expected)) {
        keys.add("name");
        keys.add("message");
    }
    if (!keys.size) throw invalidArgValue("error", expected, "may not be an empty object");
    const object = error !== null && typeof error === "object";
    const left = new Comparison(),
        right = new Comparison();
    let matches = object;
    if (object)
        for (const key of keys) {
            const value = error[key],
                test = expected[key];
            if (key in error) left[key] = value;
            if (typeof value === "string" && types.isRegExp(test) && test.test(value))
                right[key] = value;
            else {
                right[key] = test;
                if (!(key in error) || !internal.deepEqual(value, test, true)) matches = false;
            }
        }
    if (matches) return;
    if (object && message != null) throw failure(receiver, error, expected, operator, message);
    const err = failure(
        receiver,
        object ? left : error,
        object ? right : expected,
        "deepStrictEqual",
        message
    );
    err.actual = error;
    err.expected = expected;
    err.operator = operator;
    throw err;
}

function check(receiver, operator, error, expected, message) {
    const negative = operator === "doesNotThrow" || operator === "doesNotReject";
    const noun = operator === "rejects" || operator === "doesNotReject" ? "rejection" : "exception";
    if (typeof expected === "string") {
        if (message !== undefined && !negative)
            throw invalidArgType("error", ["function", "Error", "RegExp", "Object"], expected);
        if (!negative && (error === expected || error?.message === expected)) {
            throw codedError(
                "ERR_AMBIGUOUS_ARGUMENT",
                `The "error/message" argument is ambiguous. The error${error === expected ? "" : " message"} "${expected}" is identical to the message.`,
                TypeError
            );
        }
        message = expected;
        expected = undefined;
    }
    if (expected != null && typeof expected !== "function" && !types.isRegExp(expected)) {
        if (negative) throw invalidArgType("expected", ["function", "RegExp"], expected);
        if (typeof expected !== "object")
            throw invalidArgType("error", ["function", "Error", "RegExp", "Object"], expected);
    }
    const suffix = message ? ": " + String(message) : ".";
    if (error === none) {
        if (negative) return;
        const name = expected?.name ? ` (${expected.name})` : "";
        throw failure(
            receiver,
            undefined,
            expected,
            operator,
            `Missing expected ${noun}${name}${suffix}`
        );
    }
    let mismatch;
    if (types.isRegExp(expected)) {
        if (!expected.test(String(error)))
            mismatch = `The input did not match the regular expression ${expected}. Input:\n\n${internal.inspect(String(error))}\n`;
    } else if (typeof expected === "function") {
        if (!(expected.prototype && error instanceof expected)) {
            if (expected === Error || Error.isPrototypeOf(expected)) {
                const received = Error.isError(error)
                    ? error.constructor.name
                    : typeof error === "object" && error !== null
                      ? `[${error.constructor?.name}]`
                      : String(error);
                const detail =
                    received === expected.name
                        ? "an error with identical name but a different prototype."
                        : `"${received}"`;
                mismatch = `The error is expected to be an instance of "${expected.name}". Received ${detail}`;
                if (error?.message) mismatch += `\n\nError message:\n\n${error.message}`;
            } else {
                const result = expected(error);
                if (result !== true) {
                    const name = expected.name ? ` "${expected.name}"` : "";
                    mismatch = `The${name} validation function is expected to return "true". Received ${internal.inspect(result)}`;
                    if (Error.isError(error)) mismatch += `\n\nCaught error:\n\n${error}`;
                }
            }
        }
    } else if (expected != null)
        return validateProperties(receiver, error, expected, message, operator);
    if (negative) {
        if (mismatch) throw error;
        throw failure(
            receiver,
            error,
            undefined,
            operator,
            `Got unwanted ${noun}${suffix}\nActual message: "${error?.message}"`
        );
    }
    if (mismatch)
        throw failure(receiver, error, expected, operator, message ?? mismatch, message == null);
}

function capture(fn) {
    validateFunction(fn, "fn");
    try {
        fn();
    } catch (error) {
        return error;
    }
    return none;
}

async function rejection(promiseFn) {
    const factory = typeof promiseFn === "function";
    const value = factory ? promiseFn() : promiseFn;
    if (
        value === null ||
        typeof value !== "object" ||
        typeof value.then !== "function" ||
        typeof value.catch !== "function"
    ) {
        if (factory)
            throw codedError(
                "ERR_INVALID_RETURN_VALUE",
                `Expected instance of Promise to be returned from the "promiseFn" function but got ${describeReceived(value)}.`,
                TypeError
            );
        throw invalidArgType("promiseFn", ["function", "Promise"], promiseFn);
    }
    try {
        await value;
    } catch (error) {
        return error;
    }
    return none;
}

export function throws(fn, expected, message) {
    check(this, "throws", capture(fn), expected, message);
}
export function doesNotThrow(fn, expected, message) {
    check(this, "doesNotThrow", capture(fn), expected, message);
}
export async function rejects(promiseFn, expected, message) {
    check(this, "rejects", await rejection(promiseFn), expected, message);
}
export async function doesNotReject(promiseFn, expected, message) {
    check(this, "doesNotReject", await rejection(promiseFn), expected, message);
}

export function unwantedError(receiver, value, stackStartFn) {
    const detail =
        typeof value.message === "string"
            ? value.message || value.constructor?.name || ""
            : internal.inspect(value);
    const error = failure(
        receiver,
        value,
        null,
        "ifError",
        `ifError got unwanted exception: ${detail}`,
        false,
        stackStartFn
    );
    if (typeof value.stack === "string" && typeof error.stack === "string") {
        const original = value.stack.split("\n").filter((line) => line.startsWith("    at "));
        const frames = error.stack.trimEnd().split("\n");
        while (original.length && frames.includes(original.at(-1))) original.pop();
        if (original.length) error.stack = frames.concat(original).join("\n");
    }
    return error;
}

function testPattern(receiver, string, regexp, message, negative) {
    if (!types.isRegExp(regexp)) throw invalidArgType("regexp", "RegExp", regexp);
    if (typeof string === "string" && regexp.test(string) !== negative) return;
    const phrase = negative ? "was expected to not match" : "did not match";
    const detail =
        typeof string === "string"
            ? `The input ${phrase} the regular expression ${regexp}. Input:\n\n${internal.inspect(string)}\n`
            : `The "string" argument must be of type string. Received type ${typeof string} (${internal.inspect(string)})`;
    throw failure(
        receiver,
        string,
        regexp,
        negative ? "doesNotMatch" : "match",
        message ?? detail,
        message == null
    );
}
export function match(string, regexp, message) {
    testPattern(this, string, regexp, message, false);
}
export function doesNotMatch(string, regexp, message) {
    testPattern(this, string, regexp, message, true);
}
