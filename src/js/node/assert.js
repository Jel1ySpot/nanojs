import util, { internal } from "./util.js";

const inspectImpl = internal.inspect;
const isDeepStrictEqual = (left, right) => internal.deepEqual(left, right, true);

class AssertionError extends Error {
    constructor(options) {
        if (typeof options === "string") options = { message: options };
        options = options || {};
        const actual = options.actual;
        const expected = options.expected;
        const operator = options.operator;
        const generatedMessage = options.message === undefined;
        const message = generatedMessage
            ? defaultAssertionMessage(actual, expected, operator)
            : String(options.message);
        super(message);
        Object.defineProperty(this, "name", {
            value: "AssertionError",
            enumerable: false,
            writable: true,
            configurable: true,
        });
        this.code = "ERR_ASSERTION";
        if (Array.isArray(options.details)) {
            this.actual = undefined;
            this.expected = undefined;
            this.operator = undefined;
            for (let index = 0; index < options.details.length; index++) {
                const detail = options.details[index];
                this["message " + index] = detail.message;
                this["actual " + index] = detail.actual;
                this["expected " + index] = detail.expected;
                this["operator " + index] = detail.operator;
                this["stack trace " + index] = detail.stack;
            }
        } else {
            this.actual = actual;
            this.expected = expected;
            this.operator = operator;
        }
        this.generatedMessage = generatedMessage;
        if (options.stackStartFn && typeof options.stackStartFn === "function") {
            // QuickJS does not expose stack start trimming; keep the error stack.
        }
    }

    toString() {
        return this.name + " [" + this.code + "]: " + this.message;
    }
}

function defaultAssertionMessage(actual, expected, operator) {
    switch (operator) {
        case "strictEqual":
            return (
                "Expected values to be strictly equal:\n\n" +
                inspectImpl(actual) +
                " !== " +
                inspectImpl(expected)
            );
        case "notStrictEqual":
            return (
                "Expected values to be strictly not equal:\n\n" +
                inspectImpl(actual) +
                " === " +
                inspectImpl(expected)
            );
        case "deepStrictEqual":
            return (
                "Expected values to be strictly deep-equal:\n\n" +
                inspectImpl(actual) +
                " !== " +
                inspectImpl(expected)
            );
        case "partialDeepStrictEqual":
            return (
                "Expected values to be partially and strictly deep-equal:\n\n" +
                inspectImpl(actual) +
                " !== " +
                inspectImpl(expected)
            );
        case "notDeepStrictEqual":
            return (
                "Expected values to be strictly not deep-equal:\n\n" +
                inspectImpl(actual) +
                " === " +
                inspectImpl(expected)
            );
        case "deepEqual":
            return (
                "Expected values to be loosely deep-equal:\n\n" +
                inspectImpl(actual) +
                " != " +
                inspectImpl(expected)
            );
        case "notDeepEqual":
            return (
                "Expected values to be loosely not deep-equal:\n\n" +
                inspectImpl(actual) +
                " == " +
                inspectImpl(expected)
            );
        case "notEqual":
            return (
                "Expected values to be not equal:\n\n" +
                inspectImpl(actual) +
                " == " +
                inspectImpl(expected)
            );
        case "throws":
            return "Missing expected exception.";
        case "doesNotThrow":
            return "Got unwanted exception.";
        case "rejects":
            return "Missing expected rejection.";
        case "doesNotReject":
            return "Got unwanted rejection.";
        default:
            return inspectImpl(actual) + " " + (operator || "==") + " " + inspectImpl(expected);
    }
}

function assertionError(actual, expected, operator, message) {
    return new AssertionError({
        actual,
        expected,
        operator,
        message,
    });
}

const assert = function ok(value, message) {
    if (!value) {
        throw assertionError(value, true, "==", message);
    }
};

function fail(message) {
    throw assertionError(undefined, undefined, "fail", message || "Failed");
}

function strictEqual(actual, expected, message) {
    if (!Object.is(actual, expected)) {
        throw assertionError(actual, expected, "strictEqual", message);
    }
}

function notStrictEqual(actual, expected, message) {
    if (Object.is(actual, expected)) {
        throw assertionError(actual, expected, "notStrictEqual", message);
    }
}

function equal(actual, expected, message) {
    if (actual != expected) {
        // eslint-disable-line eqeqeq
        throw assertionError(actual, expected, "==", message);
    }
}

function notEqual(actual, expected, message) {
    if (actual == expected) {
        // eslint-disable-line eqeqeq
        throw assertionError(actual, expected, "!=", message);
    }
}

function deepStrictEqual(actual, expected, message) {
    if (!isDeepStrictEqual(actual, expected)) {
        throw assertionError(actual, expected, "deepStrictEqual", message);
    }
}

function notDeepStrictEqual(actual, expected, message) {
    if (isDeepStrictEqual(actual, expected)) {
        throw assertionError(actual, expected, "notDeepStrictEqual", message);
    }
}

const isPartialDeepStrictEqual = (left, right) => internal.partialEqual(left, right);

function partialDeepStrictEqual(actual, expected, message) {
    if (!isPartialDeepStrictEqual(actual, expected)) {
        throw assertionError(actual, expected, "partialDeepStrictEqual", message);
    }
}

function deepEqual(actual, expected, message) {
    if (!internal.deepEqual(actual, expected, false)) {
        throw assertionError(actual, expected, "deepEqual", message);
    }
}

function notDeepEqual(actual, expected, message) {
    if (internal.deepEqual(actual, expected, false)) {
        throw assertionError(actual, expected, "notDeepEqual", message);
    }
}

function isErrorConstructor(value) {
    return (
        typeof value === "function" &&
        (value === Error || (value.prototype && value.prototype instanceof Error))
    );
}

function validateExpected(error, expected, message) {
    if (expected === undefined) return error;
    if (expected instanceof RegExp) {
        const text = error && error.message !== undefined ? String(error.message) : String(error);
        if (!expected.test(text)) {
            throw assertionError(
                text,
                expected,
                "throws",
                message || 'The error message "' + text + '" does not match ' + String(expected)
            );
        }
        return error;
    }
    if (typeof expected === "function") {
        if (isErrorConstructor(expected)) {
            if (!(error instanceof expected)) {
                throw assertionError(
                    error,
                    expected,
                    "throws",
                    message ||
                        'The error is expected to be an instance of "' +
                            (expected.name || "Error") +
                            '"'
                );
            }
            return error;
        }
        let matched;
        try {
            matched = expected(error);
        } catch (validationError) {
            throw assertionError(
                error,
                expected,
                "throws",
                message ||
                    "The validation function threw: " +
                        String(validationError && validationError.message)
            );
        }
        if (!matched) {
            throw assertionError(
                error,
                expected,
                "throws",
                message || "The validation function returned a falsy value"
            );
        }
        return error;
    }
    if (expected !== null && typeof expected === "object") {
        if (error instanceof Error) {
            if (expected instanceof Error) {
                if (error.name !== expected.name || error.message !== expected.message) {
                    throw assertionError(
                        error,
                        expected,
                        "throws",
                        message || "Expected error name/message to match"
                    );
                }
            }
            for (const key of Object.keys(expected)) {
                if (expected[key] instanceof RegExp && key === "message") {
                    if (!expected[key].test(String(error.message))) {
                        throw assertionError(
                            error,
                            expected,
                            "throws",
                            message || 'The error property "' + key + '" does not match'
                        );
                    }
                    continue;
                }
                if (!isDeepStrictEqual(error[key], expected[key])) {
                    throw assertionError(
                        error,
                        expected,
                        "throws",
                        message || 'The error property "' + key + '" does not match'
                    );
                }
            }
            return error;
        }
        for (const key of Object.keys(expected)) {
            if (!error || !isDeepStrictEqual(error[key], expected[key])) {
                throw assertionError(
                    error,
                    expected,
                    "throws",
                    message || "The thrown value does not match the expected properties"
                );
            }
        }
        return error;
    }
    throw new TypeError('The "expected" argument must be a RegExp, function, object, or Error');
}

function throws(fn, expected, message) {
    if (typeof fn !== "function") {
        const error = new TypeError('The "fn" argument must be of type function');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (typeof expected === "string" && message === undefined) {
        message = expected;
        expected = undefined;
    }
    let thrown;
    let didThrow = false;
    try {
        fn();
    } catch (error) {
        thrown = error;
        didThrow = true;
    }
    if (!didThrow) {
        throw assertionError(undefined, expected, "throws", message);
    }
    validateExpected(thrown, expected, message);
}

function doesNotThrow(fn, expected, message) {
    if (typeof fn !== "function") {
        const error = new TypeError('The "fn" argument must be of type function');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (typeof expected === "string" && message === undefined) {
        message = expected;
        expected = undefined;
    }
    let thrown;
    let didThrow = false;
    try {
        fn();
    } catch (error) {
        thrown = error;
        didThrow = true;
    }
    if (didThrow) {
        if (expected !== undefined) {
            try {
                validateExpected(thrown, expected, message);
            } catch (_) {
                throw thrown;
            }
        }
        throw assertionError(
            thrown,
            undefined,
            "doesNotThrow",
            message || "Got unwanted exception: " + inspectImpl(thrown)
        );
    }
}

async function rejects(promiseFn, expected, message) {
    if (typeof expected === "string" && message === undefined) {
        message = expected;
        expected = undefined;
    }
    let promise = promiseFn;
    if (typeof promiseFn === "function") {
        try {
            promise = promiseFn();
        } catch (error) {
            validateExpected(error, expected, message);
            return undefined;
        }
    }
    if (!promise || typeof promise.then !== "function") {
        const error = new TypeError('The "promiseFn" argument must return a Promise');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    try {
        await promise;
    } catch (error) {
        validateExpected(error, expected, message);
        return undefined;
    }
    throw assertionError(undefined, expected, "rejects", message);
}

async function doesNotReject(promiseFn, expected, message) {
    if (typeof expected === "string" && message === undefined) {
        message = expected;
        expected = undefined;
    }
    let promise = promiseFn;
    if (typeof promiseFn === "function") {
        try {
            promise = promiseFn();
        } catch (error) {
            if (expected !== undefined) {
                try {
                    validateExpected(error, expected, message);
                } catch (_) {
                    throw error;
                }
            }
            throw assertionError(
                error,
                undefined,
                "doesNotReject",
                message || "Got unwanted rejection: " + inspectImpl(error)
            );
        }
    }
    if (!promise || typeof promise.then !== "function") {
        const error = new TypeError('The "promiseFn" argument must return a Promise');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    try {
        await promise;
    } catch (error) {
        if (expected !== undefined) {
            try {
                validateExpected(error, expected, message);
            } catch (_) {
                throw error;
            }
        }
        throw assertionError(
            error,
            undefined,
            "doesNotReject",
            message || "Got unwanted rejection: " + inspectImpl(error)
        );
    }
}

function ifError(value) {
    if (value !== null && value !== undefined) {
        if (value instanceof Error) throw value;
        throw assertionError(
            value,
            null,
            "ifError",
            "ifError got unwanted exception: " + inspectImpl(value)
        );
    }
}

function match(string, regexp, message) {
    if (!(regexp instanceof RegExp)) {
        const error = new TypeError('The "regexp" argument must be a RegExp');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (!regexp.test(String(string))) {
        throw assertionError(
            string,
            regexp,
            "match",
            message || "The input did not match the regular expression " + String(regexp)
        );
    }
}

function doesNotMatch(string, regexp, message) {
    if (!(regexp instanceof RegExp)) {
        const error = new TypeError('The "regexp" argument must be a RegExp');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (regexp.test(String(string))) {
        throw assertionError(
            string,
            regexp,
            "doesNotMatch",
            message || "The input matched the regular expression " + String(regexp)
        );
    }
}

const kAssertOptions = Symbol("options");

function Assert(options) {
    if (!new.target) {
        const error = new TypeError("Class constructor Assert cannot be invoked without 'new'");
        error.code = "ERR_CONSTRUCT_CALL_REQUIRED";
        throw error;
    }
    options = Object.assign({ __proto__: null, strict: true, skipPrototype: false }, options);
    if (options.diff !== undefined && options.diff !== "simple" && options.diff !== "full") {
        const error = new TypeError(
            "The argument 'options.diff' must be one of: 'simple', 'full'. Received '" +
                String(options.diff) +
                "'"
        );
        error.code = "ERR_INVALID_ARG_VALUE";
        throw error;
    }
    this.AssertionError = AssertionError;
    Object.defineProperty(this, kAssertOptions, {
        value: options,
        enumerable: false,
        configurable: false,
        writable: false,
    });
    if (options.strict) {
        this.equal = this.strictEqual;
        this.deepEqual = this.deepStrictEqual;
        this.notEqual = this.notStrictEqual;
        this.notDeepEqual = this.notDeepStrictEqual;
    }
}

const assertPrototypeMethods = {
    fail,
    ok: assert,
    equal,
    notEqual,
    deepEqual,
    notDeepEqual,
    deepStrictEqual,
    notDeepStrictEqual,
    strictEqual,
    notStrictEqual,
    partialDeepStrictEqual,
    throws,
    rejects,
    doesNotThrow,
    doesNotReject,
    ifError,
    match,
    doesNotMatch,
};

for (const name of Object.keys(assertPrototypeMethods)) {
    Object.defineProperty(Assert.prototype, name, {
        value: assertPrototypeMethods[name],
        enumerable: false,
        configurable: true,
        writable: true,
    });
}

const callTrackerState = new WeakMap();

function getTrackedContext(tracker, tracked) {
    const state = callTrackerState.get(tracker);
    if (!state || !state.tracked.has(tracked)) {
        const error = new TypeError("The argument 'tracked' is not a tracked function");
        error.code = "ERR_INVALID_ARG_VALUE";
        throw error;
    }
    return state.tracked.get(tracked);
}

class CallTracker {
    constructor() {
        callTrackerState.set(this, {
            checks: new Set(),
            tracked: new WeakMap(),
        });
    }

    reset(tracked) {
        const state = callTrackerState.get(this);
        if (tracked === undefined) {
            for (const check of state.checks) check.calls = [];
            return;
        }
        getTrackedContext(this, tracked).calls = [];
    }

    getCalls(tracked) {
        return Object.freeze(Array.prototype.slice.call(getTrackedContext(this, tracked).calls));
    }

    calls(fn, expected = 1) {
        if (typeof globalThis.process === "object" && globalThis.process._exiting) {
            const error = new Error("CallTracker is not available during process exit");
            error.code = "ERR_UNAVAILABLE_DURING_EXIT";
            throw error;
        }
        if (typeof fn === "number") {
            expected = fn;
            fn = function () {};
        } else if (fn === undefined) {
            fn = function () {};
        }
        if (!Number.isInteger(expected) || expected < 1 || expected > 0xffffffff) {
            const error = new RangeError(
                'The value of "expected" is out of range. It must be >= 1 && <= 4294967295. Received ' +
                    String(expected)
            );
            error.code = "ERR_OUT_OF_RANGE";
            throw error;
        }
        const context = {
            expected,
            name: fn.name || "calls",
            stack: new Error(),
            calls: [],
        };
        const tracked = new Proxy(fn, {
            apply(target, thisArg, argList) {
                context.calls.push(
                    Object.freeze({
                        thisArg,
                        arguments: Object.freeze(Array.prototype.slice.call(argList)),
                    })
                );
                return Reflect.apply(target, thisArg, argList);
            },
        });
        const state = callTrackerState.get(this);
        state.checks.add(context);
        state.tracked.set(tracked, context);
        return tracked;
    }

    report() {
        const errors = [];
        const state = callTrackerState.get(this);
        for (const context of state.checks) {
            const delta = context.calls.length - context.expected;
            if (delta !== 0) {
                errors.push({
                    message:
                        "Expected the " +
                        context.name +
                        " function to be " +
                        "executed " +
                        context.expected +
                        " time(s) but was " +
                        "executed " +
                        context.calls.length +
                        " time(s).",
                    actual: context.calls.length,
                    expected: context.expected,
                    operator: context.name,
                    stack: context.stack,
                });
            }
        }
        return errors;
    }

    verify() {
        const errors = this.report();
        if (errors.length === 0) return;
        const message =
            errors.length === 1
                ? errors[0].message
                : "Functions were not called the expected number of times";
        throw new AssertionError({ message, details: errors });
    }
}

Object.assign(assert, {
    AssertionError,
    CallTracker,
    ok: assert,
    fail,
    equal,
    notEqual,
    deepEqual,
    notDeepEqual,
    deepStrictEqual,
    notDeepStrictEqual,
    strictEqual,
    notStrictEqual,
    partialDeepStrictEqual,
    match,
    doesNotMatch,
    throws,
    rejects,
    doesNotThrow,
    doesNotReject,
    ifError,
});

function strict(value, message) {
    assert(value, message);
}

Object.assign(strict, assert, {
    equal: strictEqual,
    notEqual: notStrictEqual,
    deepEqual: deepStrictEqual,
    notDeepEqual: notDeepStrictEqual,
});
assert.strict = strict;
assert.strict.Assert = Assert;
assert.strict.strict = strict;
assert.Assert = Assert;

export default assert;
export { strict };
