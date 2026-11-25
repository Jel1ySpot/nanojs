// node:test compatibility additions: expectFailure, getTestContext, mock,
// snapshot, run, and assert.register.
import test, {
    expectFailure,
    getTestContext,
    mock,
    run,
    snapshot,
    assert as testAssert,
} from "node:test";
import nodeAssert from "node:assert";

function check(value, message) {
    if (!value) throw new Error("node-test-compat: " + (message || "assertion failed"));
}

check(typeof expectFailure === "function", "expectFailure export");
check(typeof getTestContext === "function", "getTestContext export");
check(typeof mock === "object" && mock !== null, "mock export");
check(typeof snapshot === "object" && snapshot !== null, "snapshot export");
check(typeof run === "function", "run export");
check(typeof testAssert.register === "function", "assert.register export");
check(typeof test.describe.expectFailure === "function", "describe.expectFailure export");
check(typeof test.suite.expectFailure === "function", "suite.expectFailure export");

check(test.mock === mock, "default export mock");
check(test.snapshot === snapshot, "default export snapshot");
check(test.run === run, "default export run");
check(test.expectFailure === expectFailure, "default export expectFailure");
check(test.getTestContext === getTestContext, "default export getTestContext");
check(test.assert === testAssert, "default export assert");

check(getTestContext() === undefined, "no context outside a test");

testAssert.register("isCompatMarker", (value) => {
    if (value !== "compat") {
        throw new nodeAssert.AssertionError({ message: "expected compat" });
    }
});

test("custom assertion and context", async (t) => {
    t.assert.isCompatMarker("compat");
    check(getTestContext() === t, "active test context");
    await t.test("child context", () => {
        check(getTestContext().name === "child context", "child context name");
    });
});

test("mock functions and methods", () => {
    const fn = mock.fn((left, right) => left + right);
    check(fn(1, 2) === 3, "mock implementation");
    check(fn.mock.callCount() === 1, "mock call count");
    check(fn.mock.calls[0].arguments[0] === 1, "mock call arguments");
    fn.mock.resetCalls();
    check(fn.mock.callCount() === 0, "mock resetCalls");

    const target = { value() { return 1; } };
    const method = mock.method(target, "value", () => 2);
    check(target.value() === 2, "mock method implementation");
    method.mock.restore();
    check(target.value() === 1, "mock method restore");
});

test("mock timers", () => {
    mock.timers.enable();
    let fired = 0;
    setTimeout(() => { fired += 1; }, 25);
    mock.timers.tick(25);
    check(fired === 1, "mock timer fired");
    mock.timers.reset();
});

expectFailure("expected failure", () => {
    throw new Error("this failure is expected");
});

test.describe.expectFailure("suite expected failure", () => {
    test("inner failure", () => {
        throw new Error("this suite failure is expected");
    });
});
