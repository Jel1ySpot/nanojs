import { codedError, missingArgs } from "./errors.js";
import { validateOneOf } from "./validators.js";
import { internal } from "./util.js";
import { AssertionError, expression, failure, settings } from "./assert/assertion_error.js";
import {
    throws,
    doesNotThrow,
    rejects,
    doesNotReject,
    unwantedError,
    match,
    doesNotMatch,
} from "./assert/exceptions.js";

function checkTruthy(value, message) {
    if (value) return;
    const generated = message == null;
    if (generated) {
        if (!arguments.length) message = "No value argument passed to `assert.ok()`";
        else {
            const source = expression();
            if (source)
                message = "The expression evaluated to a falsy value:\n\n  " + source + "\n";
        }
    }
    throw failure(this, value, true, "==", message, generated);
}
const assert = function ok(value, message) {
    return checkTruthy.apply(this, arguments);
};
function fail(message) {
    throw failure(this, undefined, undefined, "fail", message ?? "Failed", message == null);
}

// Preserve the upstream throw site shown in uncaught assertion diagnostics.
// prettier-ignore
function innerFail(obj) {
  if (obj.message instanceof Error) throw obj.message;
  throw new AssertionError(obj);
}

function ifError(value) {
    if (value == null) return;
    const newErr = unwantedError(this, value, ifError);
    throw newErr;
}

function binary(name, operator, compare, negate = false) {
    const check = {
        [name](actual, expected, message) {
            if (arguments.length < 2) throw missingArgs("actual", "expected");
            if (compare(actual, expected, this?.[settings]?.skipPrototype) === negate)
                innerFail({
                    actual,
                    expected,
                    operator,
                    message,
                    stackStartFn: check,
                    diff: this?.[settings]?.diff,
                });
        },
    }[name];
    return check;
}
const loose = (a, b) => a == b || (Number.isNaN(a) && Number.isNaN(b));
const strictDeep = (a, b, skip) => internal.deepEqual(a, b, true, skip);
const looseDeep = (a, b) => internal.deepEqual(a, b, false);
const equal = binary("equal", "==", loose);
const notEqual = binary("notEqual", "!=", loose, true);
const strictEqual = binary("strictEqual", "strictEqual", Object.is);
const notStrictEqual = binary("notStrictEqual", "notStrictEqual", Object.is, true);
const deepEqual = binary("deepEqual", "deepEqual", looseDeep);
const notDeepEqual = binary("notDeepEqual", "notDeepEqual", looseDeep, true);
const deepStrictEqual = binary("deepStrictEqual", "deepStrictEqual", strictDeep);
const notDeepStrictEqual = binary("notDeepStrictEqual", "notDeepStrictEqual", strictDeep, true);
const partialDeepStrictEqual = binary(
    "partialDeepStrictEqual",
    "partialDeepStrictEqual",
    internal.partialEqual
);

function Assert(options) {
    if (!new.target) {
        throw codedError(
            "ERR_CONSTRUCT_CALL_REQUIRED",
            "Class constructor Assert cannot be invoked without 'new'",
            TypeError
        );
    }
    options = Object.assign({ __proto__: null, strict: true, skipPrototype: false }, options);
    if (options.diff !== undefined) validateOneOf(options.diff, "options.diff", ["simple", "full"]);
    this.AssertionError = AssertionError;
    Object.defineProperty(this, settings, {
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
    ok(value, message) {
        return checkTruthy.apply(this, arguments);
    },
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
        throw codedError(
            "ERR_INVALID_ARG_VALUE",
            "The argument 'tracked' is not a tracked function",
            TypeError
        );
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
            throw codedError(
                "ERR_UNAVAILABLE_DURING_EXIT",
                "CallTracker is not available during process exit",
                Error
            );
        }
        if (typeof fn === "number") {
            expected = fn;
            fn = function () {};
        } else if (fn === undefined) {
            fn = function () {};
        }
        if (!Number.isInteger(expected) || expected < 1 || expected > 0xffffffff) {
            throw codedError(
                "ERR_OUT_OF_RANGE",
                'The value of "expected" is out of range. It must be >= 1 && <= 4294967295. Received ' +
                    String(expected),
                RangeError
            );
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
    return checkTruthy.apply(this, arguments);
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
