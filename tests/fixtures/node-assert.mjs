import assert from "node:assert";
import {
    AssertionError,
    Assert,
    CallTracker,
    strictEqual,
    notStrictEqual,
    deepStrictEqual,
    notDeepStrictEqual,
    throws,
    doesNotThrow,
    rejects,
    doesNotReject,
    match,
    doesNotMatch,
    ifError,
    fail,
} from "node:assert";
import strict from "node:assert/strict";

if (assert.strictEqual !== strictEqual || assert.AssertionError !== AssertionError) {
    throw new Error("node:assert named exports disagree");
}
if (typeof assert !== "function" || assert.ok !== assert) throw new Error("assert callable");
if (typeof strict !== "function") throw new Error("strict callable");
if (strict.ok !== assert || strict.fail !== assert.fail) throw new Error("strict inherits assert");
if (strict.strict !== strict) throw new Error("strict self reference");
if (strict.Assert !== Assert || strict.CallTracker !== CallTracker) {
    throw new Error("strict static classes");
}
if (assert.strict !== strict) throw new Error("assert.strict identity");
if (strict.equal !== strict.strictEqual || strict.deepEqual !== strict.deepStrictEqual) {
    throw new Error("strict aliases");
}
if (AssertionError.prototype.toString.call(new AssertionError({ message: "boom" })) !==
    "AssertionError [ERR_ASSERTION]: boom") {
    throw new Error("AssertionError.toString");
}

if (typeof Assert !== "function" || typeof CallTracker !== "function") {
    throw new Error("assert static classes");
}
const instance = new Assert();
if (instance.AssertionError !== AssertionError || typeof instance.ok !== "function") {
    throw new Error("Assert instance members");
}
if (instance.equal !== instance.strictEqual || instance.deepEqual !== instance.deepStrictEqual) {
    throw new Error("Assert strict aliases");
}
if (Object.getOwnPropertyNames(instance).join(",") !==
    "AssertionError,equal,deepEqual,notEqual,notDeepEqual") {
    throw new Error("Assert instance own properties");
}
try {
    Assert();
    throw new Error("Assert without new");
} catch (error) {
    if (error.code !== "ERR_CONSTRUCT_CALL_REQUIRED") throw error;
}
const loose = new Assert({ strict: false });
if (loose.equal !== Assert.prototype.equal || loose.deepEqual !== Assert.prototype.deepEqual) {
    throw new Error("Assert non-strict aliases");
}
instance.strictEqual(1, 1);
try {
    instance.strictEqual(1, 2);
    throw new Error("Assert.strictEqual did not throw");
} catch (error) {
    if (!(error instanceof AssertionError)) throw error;
}

const tracker = new CallTracker();
const tracked = tracker.calls((value) => value * 2, 2);
if (tracked(2) !== 4) throw new Error("CallTracker proxy result");
if (tracker.getCalls(tracked).length !== 1) throw new Error("CallTracker getCalls");
if (tracker.report().length !== 1) throw new Error("CallTracker report");
let trackerError;
try {
    tracker.verify();
} catch (error) {
    trackerError = error;
}
if (!trackerError || trackerError.code !== "ERR_ASSERTION") {
    throw new Error("CallTracker verify");
}
tracked(3);
if (tracker.report().length !== 0) throw new Error("CallTracker report clear");
tracker.verify();
tracker.reset();
if (tracker.getCalls(tracked).length !== 0) throw new Error("CallTracker reset");

assert(true);
assert.ok(1, "ok");
try {
    assert(false, "custom message");
    throw new Error("assert did not throw");
} catch (error) {
    if (!(error instanceof AssertionError) || error.message !== "custom message") {
        throw new Error("assert custom message");
    }
    if (error.code !== "ERR_ASSERTION" || error.expected !== true || error.operator !== "==") {
        throw new Error("assert error fields");
    }
}

let failure;
try {
    strictEqual(1, 2);
} catch (error) {
    failure = error;
}
if (!failure || failure.name !== "AssertionError" || failure.code !== "ERR_ASSERTION") {
    throw new Error("strictEqual error identity");
}
if (failure.actual !== 1 || failure.expected !== 2 || failure.operator !== "strictEqual") {
    throw new Error("strictEqual error fields");
}
if (!failure.generatedMessage) throw new Error("strictEqual generatedMessage");

notStrictEqual(1, "1");
try {
    notStrictEqual(NaN, NaN);
    throw new Error("notStrictEqual did not throw");
} catch (error) {
    if (!(error instanceof AssertionError)) throw error;
}

deepStrictEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] });
notDeepStrictEqual({ a: 1 }, { a: 2 });
try {
    deepStrictEqual(new Map([["a", 1]]), new Map([["a", 2]]));
    throw new Error("deepStrictEqual did not throw");
} catch (error) {
    if (!(error instanceof AssertionError)) throw error;
}

throws(() => {
    const error = new TypeError("bad value");
    error.code = "E_BAD";
    throw error;
}, TypeError);
throws(() => { throw new Error("match me"); }, /match/);
throws(() => { throw new Error("props"); }, { message: "props" });
throws(() => { throw new Error("regex property"); }, { message: /property/ });
doesNotThrow(() => 1);
let rethrown;
try {
    doesNotThrow(() => { throw new RangeError("range"); }, TypeError);
} catch (error) {
    rethrown = error;
}
if (!(rethrown instanceof RangeError)) throw new Error("doesNotThrow rethrow");
ifError(null);
ifError(undefined);

let missing;
try {
    throws(() => {});
} catch (error) {
    missing = error;
}
if (!missing || missing.operator !== "throws") throw new Error("throws missing error");

let didNotThrow;
try {
    doesNotThrow(() => { throw new Error("unexpected"); });
} catch (error) {
    didNotThrow = error;
}
if (!didNotThrow || didNotThrow.operator !== "doesNotThrow") {
    throw new Error("doesNotThrow failure");
}

let rejected;
try {
    await rejects(Promise.reject(new Error("async bad")));
} catch (error) {
    rejected = error;
}
if (rejected) throw rejected;
rejected = undefined;
try {
    await rejects(Promise.resolve(1));
} catch (error) {
    rejected = error;
}
if (!rejected || rejected.operator !== "rejects") throw new Error("rejects resolved");
await doesNotReject(Promise.resolve(1));

match("hello world", /world/);
doesNotMatch("hello", /world/);
try {
    match("hello", /world/);
    throw new Error("match did not throw");
} catch (error) {
    if (!(error instanceof AssertionError)) throw error;
}

let failed;
try {
    fail("nope");
} catch (error) {
    failed = error;
}
if (!failed || failed.operator !== "fail" || failed.message !== "nope") {
    throw new Error("fail");
}

process.stdout.write("node-assert-ok\n");
