import diagnosticsChannel, {
    Channel,
    channel,
    hasSubscribers,
    subscribe,
    tracingChannel,
    unsubscribe,
} from "node:diagnostics_channel";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";

function check(condition, message) {
    if (!condition) throw new Error(message);
}

function expectThrow(callback, label) {
    try {
        callback();
    } catch (error) {
        return error;
    }
    throw new Error("expected " + label + " to throw");
}

function expectInvalidArgument(callback, label) {
    const error = expectThrow(callback, label);
    check(error.code === "ERR_INVALID_ARG_TYPE", label + " code: " + error.code);
    return error;
}

const require = createRequire(import.meta.url);
const cjs = require("diagnostics_channel");
const isNanojs = Boolean(process.versions && process.versions.nanojs);

// ---------------------------------------------------------------------------
// Module surface and identity
// ---------------------------------------------------------------------------

check(diagnosticsChannel === cjs, "ESM default must be the CJS module object");
check(Channel === cjs.Channel, "Channel identity");
check(channel === cjs.channel, "channel identity");
check(hasSubscribers === cjs.hasSubscribers, "hasSubscribers identity");
check(subscribe === cjs.subscribe, "subscribe identity");
check(unsubscribe === cjs.unsubscribe, "unsubscribe identity");
check(tracingChannel === cjs.tracingChannel, "tracingChannel identity");
check(
    Object.keys(cjs).sort().join(",") ===
        "Channel,channel,hasSubscribers,subscribe,tracingChannel,unsubscribe",
    "module keys: " + Object.keys(cjs).join(","),
);
check(require("node:diagnostics_channel") === cjs, "node: specifier identity");

// ---------------------------------------------------------------------------
// Channel identity and validation
// ---------------------------------------------------------------------------

const named = channel("identity");
check(named === channel("identity"), "string channel identity");
check(named.name === "identity", "channel name");
check(named instanceof Channel, "channel instanceof Channel");
check(!(({}) instanceof Channel), "plain object is not a Channel");

const symbol = Symbol("identity-symbol");
const symbolChannel = channel(symbol);
check(symbolChannel.name === symbol, "symbol channel name");
check(channel(symbol) === symbolChannel, "symbol channel identity");
check(symbolChannel !== named, "string and symbol channels are distinct");

expectInvalidArgument(() => channel(), "channel()");
expectInvalidArgument(() => channel(null), "channel(null)");
expectInvalidArgument(() => channel(42), "channel(number)");
expectInvalidArgument(() => channel({}), "channel(object)");

// Node's constructor registers directly, so an already-existing invalid key
// is returned before `channel()` validates its argument.
const direct = new Channel("direct-name");
check(channel("direct-name") === direct, "direct Channel registers itself");
check(direct.hasSubscribers === false, "new channel has no subscribers");
const numeric = new Channel(777);
check(channel(777) === numeric, "direct Channel bypasses name validation");

const replaced = channel("replaced");
const replacement = new Channel("replaced");
check(replaced !== replacement, "new Channel replaces registry entry");
check(channel("replaced") === replacement, "replacement is now canonical");
check(hasSubscribers(909090) === false, "missing name has no subscribers");

// ---------------------------------------------------------------------------
// Basic subscribe / unsubscribe / publish
// ---------------------------------------------------------------------------

const basic = channel("basic");
const calls = [];
function first(message, name) {
    calls.push(["first", message, name]);
}
function second(message, name) {
    calls.push(["second", message, name]);
}

check(basic.hasSubscribers === false, "inactive channel");
check(basic.publish("ignored") === undefined, "inactive publish returns undefined");
check(basic.unsubscribe(first) === false, "inactive unsubscribe");
check(basic.subscribe(first) === undefined, "subscribe returns undefined");
check(basic.hasSubscribers === true, "subscribe activates");
check(Object.getPrototypeOf(basic) !== Channel.prototype, "active prototype swap");
check(basic instanceof Channel, "active channel is still a Channel");
check(subscribe("basic", second) === undefined, "module subscribe returns undefined");
check(hasSubscribers("basic") === true, "module hasSubscribers");

check(basic.publish("hello") === undefined, "publish returns undefined");
check(calls.length === 2, "both subscribers called");
check(calls[0].join("|") === "first|hello|basic", "first subscriber order/message/name");
check(calls[1].join("|") === "second|hello|basic", "second subscriber order/message/name");

check(unsubscribe("basic", first) === true, "module unsubscribe removes");
check(unsubscribe("basic", first) === false, "second unsubscribe is false");
check(basic.publish("again") === undefined, "publish after unsubscribe");
check(calls.length === 3, "only remaining subscriber ran");
check(calls[2].join("|") === "second|again|basic", "remaining subscriber message");

expectInvalidArgument(() => basic.subscribe(3), "subscribe(non-function)");
expectInvalidArgument(() => subscribe("basic", null), "module subscribe(null)");

// Duplicate subscriptions are kept; unsubscribe removes one occurrence.
const duplicate = channel("duplicate");
let duplicateCount = 0;
function duplicateHandler() {
    duplicateCount += 1;
}
duplicate.subscribe(duplicateHandler);
duplicate.subscribe(duplicateHandler);
duplicate.publish(1);
check(duplicateCount === 2, "duplicate handler invoked twice");
check(duplicate.unsubscribe(duplicateHandler) === true, "remove one duplicate");
duplicate.publish(2);
check(duplicateCount === 3, "one duplicate remains");
check(duplicate.unsubscribe(duplicateHandler) === true, "remove last duplicate");
check(duplicate.hasSubscribers === false, "deactivated after last removal");
check(duplicate.unsubscribe(duplicateHandler) === false, "unsubscribe on inactive channel");

// Symbol channels use the same operations.
const symbolCalls = [];
function symbolHandler(message, name) {
    symbolCalls.push([message, name]);
}
check(subscribe(symbol, symbolHandler) === undefined, "subscribe symbol");
check(hasSubscribers(symbol) === true, "symbol hasSubscribers");
symbolChannel.publish("symbol-message");
check(symbolCalls.length === 1, "symbol subscriber called");
check(symbolCalls[0][0] === "symbol-message", "symbol message");
check(symbolCalls[0][1] === symbol, "symbol channel name argument");
check(unsubscribe(symbol, symbolHandler) === true, "unsubscribe symbol");

// ---------------------------------------------------------------------------
// Snapshot iteration, mutation during publish and reentrancy
// ---------------------------------------------------------------------------

const snapshot = channel("snapshot");
const snapshotOrder = [];
function removedHandler() {
    snapshotOrder.push("removed");
}
function removingHandler() {
    snapshotOrder.push("removing");
    snapshot.unsubscribe(removedHandler);
}
snapshot.subscribe(removingHandler);
snapshot.subscribe(removedHandler);
snapshot.publish(1);
check(snapshotOrder.join(",") === "removing,removed", "same-publish removal snapshot");
snapshot.publish(2);
check(snapshotOrder.join(",") === "removing,removed,removing", "removed handler skipped next publish");
check(snapshot.hasSubscribers === true, "remover still subscribed");

const growing = channel("growing");
const growthOrder = [];
function lateHandler() {
    growthOrder.push("late");
}
growing.subscribe(() => {
    growthOrder.push("first");
    growing.subscribe(lateHandler);
});
growing.publish(1);
check(growthOrder.join(",") === "first", "subscriber added during publish is not called");
growing.publish(2);
check(growthOrder.join(",") === "first,first,late", "subscriber added during publish runs next time");

const reentrant = channel("reentrant");
const reentrantOrder = [];
reentrant.subscribe((message) => {
    reentrantOrder.push(message);
    if (message === 1) {
        reentrant.publish(2);
        reentrantOrder.push("after-inner");
    }
});
reentrant.publish(1);
check(reentrantOrder.join(",") === "1,2,after-inner", "reentrant publish order");

// ---------------------------------------------------------------------------
// Subscriber exceptions are isolated and scheduled asynchronously
// ---------------------------------------------------------------------------

const failing = channel("failing");
const failureOrder = [];
function throwingSubscriber() {
    failureOrder.push("throwing");
    throw new Error("subscriber-failure");
}
failing.subscribe(throwingSubscriber);
failing.subscribe(() => failureOrder.push("after"));

const savedNextTick = process.nextTick;
const scheduled = [];
process.nextTick = (callback) => {
    scheduled.push(callback);
};
try {
    check(failing.publish("payload") === undefined, "publish with throwing subscriber returns");
} finally {
    process.nextTick = savedNextTick;
}
check(failureOrder.join(",") === "throwing,after", "later subscribers still run");
check(scheduled.length === 1, "subscriber error scheduled on next tick");
check(typeof scheduled[0] === "function", "scheduled callback is a function");
check(failing.hasSubscribers === true, "throwing subscriber state is intact");

if (isNanojs) {
    let scheduledError = null;
    try {
        scheduled[0]();
    } catch (error) {
        scheduledError = error;
    }
    check(scheduledError && scheduledError.message === "subscriber-failure", "scheduled error rethrows");
}

check(failing.unsubscribe(throwingSubscriber) === true, "remove throwing subscriber");
const usableStart = failureOrder.length;
failing.publish("second");
check(
    failureOrder.slice(usableStart).join(",") === "after",
    "channel remains usable after subscriber failure",
);

// ---------------------------------------------------------------------------
// bindStore / unbindStore / runStores
// ---------------------------------------------------------------------------

const stored = channel("stored");
const storeA = new AsyncLocalStorage();
const storeB = new AsyncLocalStorage();
let publishedData = null;
let publishedName = null;
let publishedStores = null;
function storeSubscriber(data, name) {
    publishedData = data;
    publishedName = name;
    publishedStores = [storeA.getStore(), storeB.getStore()];
}
stored.subscribe(storeSubscriber);

check(
    stored.bindStore(storeA, (data) => ({ tag: "A", data })) === undefined,
    "bindStore returns undefined",
);
check(stored.bindStore(storeB, (data) => ({ tag: "B", data })) === undefined, "second bindStore");
check(stored.hasSubscribers === true, "bound stores count as active");

const runResult = stored.runStores(
    "payload",
    function run(value, extra) {
        const a = storeA.getStore();
        const b = storeB.getStore();
        check(a && a.tag === "A" && a.data === "payload", "first store active in callback");
        check(b && b.tag === "B" && b.data === "payload", "second store active in callback");
        return value + extra;
    },
    null,
    40,
    2,
);
check(runResult === 42, "runStores forwards return value");
check(storeA.getStore() === undefined, "storeA restored after runStores");
check(storeB.getStore() === undefined, "storeB restored after runStores");
check(publishedData === "payload", "publish sees runStores data");
check(publishedName === "stored", "publish sees channel name");
check(publishedStores[0].tag === "A" && publishedStores[1].tag === "B", "subscriber sees bound stores");

// Rebinding the same store replaces its transform instead of stacking.
let transformCalls = 0;
stored.bindStore(storeA, (data) => {
    transformCalls += 1;
    return "replaced:" + data;
});
stored.runStores("next", () => {
    check(storeA.getStore() === "replaced:next", "rebound transform used");
    check(storeB.getStore().tag === "B", "other store unaffected");
});
check(transformCalls === 1, "rebound transform called once");

check(stored.unbindStore(storeA) === true, "unbindStore true");
check(stored.unbindStore(storeA) === false, "unbindStore second time false");
check(stored.unbindStore(storeB) === true, "unbind second store");

// Store-only channels are active even without subscribers, and deactivate
// once the last store is removed.
const storeOnly = channel("store-only");
const storeOnlyAls = new AsyncLocalStorage();
check(storeOnly.hasSubscribers === false, "store-only starts inactive");
check(storeOnly.bindStore(storeOnlyAls) === undefined, "store-only bind");
check(storeOnly.hasSubscribers === true, "bound store activates channel");
let storeOnlySeen = null;
check(
    storeOnly.runStores("only", () => {
        storeOnlySeen = storeOnlyAls.getStore();
        return 5;
    }) === 5,
    "store-only runStores return",
);
check(storeOnlySeen === "only", "store-only context");
check(storeOnly.unbindStore(storeOnlyAls) === true, "store-only unbind");
check(storeOnly.hasSubscribers === false, "store-only inactive after unbind");
check(storeOnly.unsubscribe(() => {}) === false, "inactive after store removal");

// A transform failure is scheduled, subscribers and callback still run.
const badStore = channel("bad-store");
const badAls = new AsyncLocalStorage();
const badOrder = [];
badStore.bindStore(badAls, () => {
    badOrder.push("transform");
    throw new Error("transform-failure");
});
badStore.subscribe(() => badOrder.push("publish"));
const savedTransformTick = process.nextTick;
const transformScheduled = [];
process.nextTick = (callback) => {
    transformScheduled.push(callback);
};
let transformCallbackRan = false;
try {
    badStore.runStores("bad-data", () => {
        transformCallbackRan = true;
        check(badAls.getStore() === undefined, "failed transform is not active");
        return 7;
    });
} finally {
    process.nextTick = savedTransformTick;
}
check(transformCallbackRan === true, "callback runs after transform failure");
check(badOrder.join(",") === "transform,publish", "transform failure does not stop publish");
check(transformScheduled.length === 1, "transform failure scheduled");
if (isNanojs) {
    let transformError = null;
    try {
        transformScheduled[0]();
    } catch (error) {
        transformError = error;
    }
    check(transformError && transformError.message === "transform-failure", "scheduled transform rethrow");
}

// Store context survives an await inside runStores.
const asyncStore = new AsyncLocalStorage();
const asyncChannel = channel("async-store");
asyncChannel.bindStore(asyncStore, (data) => "context:" + data);
let asyncSeenInside = null;
const asyncResult = asyncChannel.runStores("value", async () => {
    check(asyncStore.getStore() === "context:value", "store active before await");
    await Promise.resolve();
    asyncSeenInside = asyncStore.getStore();
    return "async-result";
});
check((await asyncResult) === "async-result", "async runStores result");
check(asyncSeenInside === "context:value", "store survives await");

// ---------------------------------------------------------------------------
// TracingChannel construction
// ---------------------------------------------------------------------------

const traceName = "fixture";
const stringTracing = tracingChannel(traceName);
for (const event of ["start", "end", "asyncStart", "asyncEnd", "error"]) {
    check(
        stringTracing[event] === channel("tracing:" + traceName + ":" + event),
        "string tracing channel identity: " + event,
    );
}
const secondStringTracing = tracingChannel(traceName);
check(stringTracing !== secondStringTracing, "tracingChannel creates new wrapper");
check(stringTracing.start === secondStringTracing.start, "event channels are shared");

const objectChannels = {
    start: channel("object:start"),
    end: channel("object:end"),
    asyncStart: channel("object:asyncStart"),
    asyncEnd: channel("object:asyncEnd"),
    error: channel("object:error"),
};
const objectTracing = tracingChannel(objectChannels);
check(objectTracing.start === objectChannels.start, "object start channel");
check(objectTracing.end === objectChannels.end, "object end channel");
check(objectTracing.asyncStart === objectChannels.asyncStart, "object asyncStart channel");
check(objectTracing.asyncEnd === objectChannels.asyncEnd, "object asyncEnd channel");
check(objectTracing.error === objectChannels.error, "object error channel");

expectInvalidArgument(() => tracingChannel(3), "tracingChannel(number)");
expectInvalidArgument(() => tracingChannel(null), "tracingChannel(null)");
expectInvalidArgument(() => tracingChannel(() => {}), "tracingChannel(function)");
expectInvalidArgument(() => tracingChannel({ start: "not-a-channel" }), "tracingChannel(bad channel)");
expectThrow(() => tracingChannel({}), "tracingChannel(missing channels)");

// ---------------------------------------------------------------------------
// TracingChannel fast path with no subscribers
// ---------------------------------------------------------------------------

const fast = tracingChannel("fast");
check(fast.hasSubscribers === false, "fresh tracing channel has no subscribers");
const fastContext = {};
const fastCall = { value: 0 };
function fastFunction(value) {
    fastCall.value = this;
    return value * 2;
}
check(fast.traceSync(fastFunction, fastContext, fastCall, 21) === 42, "traceSync fast path");
check(fastCall.value === fastCall, "traceSync fast path receiver");
check(fastContext.result === undefined, "fast path does not set context.result");

const fastPromise = fast.tracePromise(() => 5, fastContext);
check(fastPromise === 5, "tracePromise fast path returns raw value");
check(fastContext.result === undefined, "tracePromise fast path does not set result");

let fastCallbackSeen = false;
const fastCallbackResult = fast.traceCallback(
    (value) => {
        fastCallbackSeen = true;
        return value;
    },
    0,
    fastContext,
    null,
    9,
);
check(fastCallbackSeen === true, "traceCallback fast path calls function");
check(fastCallbackResult === 9, "traceCallback fast path return value");

// ---------------------------------------------------------------------------
// TracingChannel event ordering and context
// ---------------------------------------------------------------------------

const traced = tracingChannel("events");
const traceLog = [];
const traceContexts = [];
function eventHandler(event) {
    return (context, name) => {
        traceLog.push(event);
        traceContexts.push(context);
        check(name === "tracing:events:" + event, "event channel name: " + event);
    };
}
const eventHandlers = {};
for (const event of ["start", "end", "asyncStart", "asyncEnd", "error"]) {
    eventHandlers[event] = eventHandler(event);
}
check(traced.subscribe(eventHandlers) === undefined, "tracing subscribe returns undefined");
check(traced.hasSubscribers === true, "tracing hasSubscribers");
check(traced.start.hasSubscribers === true, "start has subscribers");
check(traced.error.hasSubscribers === true, "error has subscribers");

function takeTraceLog() {
    const events = traceLog.slice();
    traceLog.length = 0;
    traceContexts.length = 0;
    return events;
}

const syncContext = { marker: "sync" };
const syncResult = traced.traceSync((left, right) => left + right, syncContext, null, 20, 22);
check(syncResult === 42, "traceSync result");
check(syncContext.result === 42, "traceSync sets context.result");
check(takeTraceLog().join(",") === "start,end", "traceSync success order");
check(traceContexts.length === 0, "trace contexts reset");

const syncFailure = new Error("sync-failure");
const syncFailureContext = {};
let syncCaught = null;
try {
    traced.traceSync(() => {
        throw syncFailure;
    }, syncFailureContext);
} catch (error) {
    syncCaught = error;
}
check(syncCaught === syncFailure, "traceSync rethrows original error");
check(syncFailureContext.error === syncFailure, "traceSync sets context.error");
check(takeTraceLog().join(",") === "start,error,end", "traceSync failure order");

const promiseContext = { marker: "promise" };
const promiseResult = traced.tracePromise(async (value) => value + 1, promiseContext, null, 41);
check(promiseResult instanceof Promise, "tracePromise returns a promise");
check(takeTraceLog().join(",") === "start,end", "tracePromise publishes start/end synchronously");
check((await promiseResult) === 42, "tracePromise result");
check(promiseContext.result === 42, "tracePromise sets context.result");
check(
    takeTraceLog().join(",") === "asyncStart,asyncEnd",
    "tracePromise asynchronous order",
);

const rejection = new Error("promise-rejection");
const rejectionContext = {};
let rejectedWith = null;
await traced.tracePromise(() => Promise.reject(rejection), rejectionContext).catch((error) => {
    rejectedWith = error;
});
check(rejectedWith === rejection, "tracePromise rejection propagates");
check(rejectionContext.error === rejection, "tracePromise sets context.error");
check(
    takeTraceLog().join(",") === "start,end,error,asyncStart,asyncEnd",
    "tracePromise rejection order",
);

const promiseThrow = new Error("promise-sync-throw");
const promiseThrowContext = {};
let promiseThrown = null;
try {
    traced.tracePromise(() => {
        throw promiseThrow;
    }, promiseThrowContext);
} catch (error) {
    promiseThrown = error;
}
check(promiseThrown === promiseThrow, "tracePromise synchronous throw propagates");
check(promiseThrowContext.error === promiseThrow, "tracePromise sync throw context.error");
check(takeTraceLog().join(",") === "start,error,end", "tracePromise sync throw order");

let thenableResult = null;
await traced.tracePromise(
    () => ({
        then(resolve) {
            resolve(9);
        },
    }),
    {},
).then((value) => {
    thenableResult = value;
});
check(thenableResult === 9, "tracePromise converts thenables");
takeTraceLog();

const callbackContext = {};
const callbackOrder = [];
const callbackReturn = traced.traceCallback(
    function callbackBody(callback) {
        callbackOrder.push("body");
        callback(null, 12);
        return "body-return";
    },
    0,
    callbackContext,
    null,
    function userCallback(err, value) {
        callbackOrder.push(["callback", err, value]);
    },
);
check(callbackReturn === "body-return", "traceCallback returns function result");
check(callbackContext.result === 12, "traceCallback sets context.result");
check(callbackOrder.join(",") === "body,callback,,12", "traceCallback callback args: " + callbackOrder.join(","));
check(takeTraceLog().join(",") === "start,asyncStart,asyncEnd,end", "traceCallback success order");

const callbackFailure = new Error("callback-failure");
const callbackFailureContext = {};
const callbackFailureOrder = [];
traced.traceCallback(
    function callbackBody(callback) {
        callback(callbackFailure);
        callbackFailureOrder.push("after-call");
    },
    0,
    callbackFailureContext,
    null,
    function userCallback(error) {
        callbackFailureOrder.push(error.message);
    },
);
check(callbackFailureContext.error === callbackFailure, "traceCallback sets context.error");
check(callbackFailureOrder.join(",") === "callback-failure,after-call", "callback error propagation");
check(
    takeTraceLog().join(",") === "start,error,asyncStart,asyncEnd,end",
    "traceCallback error order",
);

// Receiver and negative position follow Node's forwarding.
const receiver = { value: 33 };
let callbackReceiver = null;
const receiverReturn = traced.traceCallback(
    function callbackBody(value, callback) {
        return callback.call(this, null, value + this.value);
    },
    -1,
    {},
    receiver,
    4,
    function userCallback(err, value) {
        callbackReceiver = this;
        check(err === null, "negative position callback error");
        check(value === 37, "negative position callback value");
        return "callback-return";
    },
);
check(receiverReturn === undefined, "wrapped callback return value is not forwarded");
check(callbackReceiver === receiver, "callback receiver forwarding");
takeTraceLog();

expectInvalidArgument(
    () => traced.traceCallback(() => {}, 0, {}, null, 1),
    "traceCallback missing callback",
);

// Tracing is active when only the error channel has subscribers.
const onlyError = tracingChannel("only-error");
let onlyErrorCalls = 0;
function errorOnlyHandler() {
    onlyErrorCalls += 1;
}
onlyError.error.subscribe(errorOnlyHandler);
check(onlyError.hasSubscribers === true, "error-only tracing hasSubscribers");
const onlyErrorContext = {};
check(onlyError.traceSync(() => 6, onlyErrorContext) === 6, "error-only trace result");
check(onlyErrorContext.result === 6, "error-only trace sets result");
check(onlyErrorCalls === 0, "error-only success does not publish error");
try {
    onlyError.traceSync(() => {
        throw new Error("only-error-failure");
    }, {});
} catch (_) {
    // expected
}
check(onlyErrorCalls === 1, "error-only failure publishes error");
check(onlyError.error.unsubscribe(errorOnlyHandler) === true, "unsubscribe error-only handler");
check(onlyError.hasSubscribers === false, "error-only tracing deactivated");

// Start-channel stores wrap the traced function and every sync publish.
const storeTracing = tracingChannel("store-tracing");
const traceStore = new AsyncLocalStorage();
storeTracing.start.bindStore(traceStore, (context) => ({ tag: "start", context }));
const storeTraceOrder = [];
storeTracing.start.subscribe(() => storeTraceOrder.push(["start", traceStore.getStore()?.tag]));
storeTracing.end.subscribe(() => storeTraceOrder.push(["end", traceStore.getStore()?.tag]));
const storeTraceContext = {};
check(
    storeTracing.traceSync(() => {
        storeTraceOrder.push(["fn", traceStore.getStore()?.tag]);
        return 3;
    }, storeTraceContext) === 3,
    "store tracing result",
);
check(
    storeTraceOrder.map((entry) => entry.join(":")).join(",") === "start:start,fn:start,end:start",
    "start store wraps publishes and function: " + JSON.stringify(storeTraceOrder),
);
check(traceStore.getStore() === undefined, "store tracing restores store");

// ---------------------------------------------------------------------------
// Reentrant tracing and error-handler isolation
// ---------------------------------------------------------------------------

const nestedTracing = tracingChannel("nested");
const nestedOrder = [];
let nested = false;
nestedTracing.start.subscribe(() => {
    nestedOrder.push("start");
    if (!nested) {
        nested = true;
        nestedTracing.traceSync(() => {
            nestedOrder.push("inner-fn");
            return "inner";
        }, {});
        nested = false;
    }
});
nestedTracing.end.subscribe(() => nestedOrder.push("end"));
const outerContext = {};
const outerValue = nestedTracing.traceSync(() => {
    nestedOrder.push("outer-fn");
    return "outer";
}, outerContext);
check(outerValue === "outer", "nested trace outer result");
check(nestedOrder.join(",") === "start,start,inner-fn,end,outer-fn,end", "nested trace order: " + nestedOrder.join(","));
check(outerContext.result === "outer", "nested trace context isolation");

const leaky = tracingChannel("leaky");
let leakyErrorCalls = 0;
function leakyErrorHandler() {
    leakyErrorCalls += 1;
    throw new Error("error-handler-failure");
}
leaky.error.subscribe(leakyErrorHandler);
const leakyContext = {};
const savedLeakyTick = process.nextTick;
const leakyScheduled = [];
process.nextTick = (callback) => {
    leakyScheduled.push(callback);
};
let leakyOriginal = null;
try {
    leaky.traceSync(() => {
        throw new Error("original-failure");
    }, leakyContext);
} catch (error) {
    leakyOriginal = error;
} finally {
    process.nextTick = savedLeakyTick;
}
check(leakyErrorCalls === 1, "error handler called once");
check(leakyOriginal && leakyOriginal.message === "original-failure", "original error still propagates");
check(leakyScheduled.length === 1, "error handler failure scheduled");
if (isNanojs) {
    let handlerError = null;
    try {
        leakyScheduled[0]();
    } catch (error) {
        handlerError = error;
    }
    check(handlerError && handlerError.message === "error-handler-failure", "scheduled handler error");
}
check(leakyErrorHandler && leaky.error.unsubscribe(leakyErrorHandler) === true, "unsubscribe leaky handler");
const recoveredContext = {};
leaky.start.subscribe(() => {});
check(leaky.traceSync(() => 11, recoveredContext) === 11, "tracing recovers after handler failure");
check(recoveredContext.result === 11, "recovered context.result");

// TracingChannel.unsubscribe returns false once an event is already inactive.
const unsubscribeTracing = tracingChannel("unsubscribe");
const unsubscribeHandlers = {
    start() {},
    end() {},
};
unsubscribeTracing.subscribe(unsubscribeHandlers);
check(unsubscribeTracing.hasSubscribers === true, "unsubscribe tracing active");
check(unsubscribeTracing.unsubscribe(unsubscribeHandlers) === true, "tracing unsubscribe true");
check(unsubscribeTracing.unsubscribe(unsubscribeHandlers) === false, "tracing unsubscribe false");
check(unsubscribeTracing.hasSubscribers === false, "unsubscribe tracing inactive");
check(unsubscribeTracing.unsubscribe({}) === true, "empty handler object is done");
check(
    unsubscribeTracing.unsubscribe({ start: unsubscribeHandlers.start }) === false,
    "inactive event reports false",
);

process.stdout.write("node-diagnostics-channel-ok\n");
