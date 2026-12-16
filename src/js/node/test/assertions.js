import { getBuiltin } from "../../registry.js";
import { invalidArgType } from "../errors.js";
import { validateInteger } from "../validators.js";
const assert = getBuiltin("assert");
function calls(fn) {
    if (typeof fn !== "function" || !Array.isArray(fn.mock?.calls))
        throw invalidArgType("fn", "mock function", fn);
    return fn.mock.calls;
}
function called(fn) {
    assert.ok(calls(fn).length, "Expected mock function to have been called");
}
function callCount(fn, count) {
    validateInteger(count, "count", 0);
    const actual = calls(fn).length;
    if (actual !== count)
        assert.fail(
            `Expected mock function to have been called ${count} times, but it was called ${actual} times`
        );
}
function nthCalledWith(fn, n, ...args) {
    validateInteger(n, "n", 1);
    const history = calls(fn);
    if (n > history.length)
        assert.fail(
            `Expected mock function to have been called at least ${n} times, but it was called ${history.length} times`
        );
    const actual = history[n - 1].arguments;
    if (!getBuiltin("util").isDeepStrictEqual(actual, args))
        assert.deepStrictEqual(
            actual,
            args,
            `Expected call ${n} of mock function to have been called with:\n${getBuiltin("util").inspect(args)}`
        );
}
function lastCalledWith(fn, ...args) {
    called(fn);
    nthCalledWith(fn, calls(fn).length, ...args);
}
export const matchers = { called, callCount, nthCalledWith, lastCalledWith };
