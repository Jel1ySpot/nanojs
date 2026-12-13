// Timer reference semantics for node:timers and node:timers/promises.
// Exits only after every referenced check has run; the final long unref timer
// must not keep the process alive.
import { transferableAbortController } from "node:util";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const timers = require("node:timers");
const promises = require("node:timers/promises");

function check(condition, message) {
    if (!condition) throw new Error(message);
}

function log(message) {
    process.stdout.write(message + "\n");
}

function delay(ms) {
    return new Promise((resolve) => timers.setTimeout(resolve, ms));
}

const started = Date.now();
const { AsyncLocalStorage } = require("node:async_hooks");
const storage = new AsyncLocalStorage();
const observed = [];
const refreshedHandle = storage.run("original", () => timers.setTimeout(() => {
    observed.push(storage.getStore());
}, 2));
refreshedHandle.refresh();
await delay(15);
storage.run("reactivated", () => refreshedHandle.refresh());
await delay(15);
check(observed.join(",") === "original,reactivated", "refresh async context");
const cancelledHandle = timers.setTimeout(() => { throw new Error("cancelled timeout fired"); }, 1);
timers.clearTimeout(Number(cancelledHandle));
cancelledHandle.refresh();

let unrefLongFired = false;
let unrefIntervalTicks = 0;

// Handle API.
const handle = timers.setTimeout(() => {}, 1000);
check(handle.hasRef() === true, "new Timeout must be referenced");
check(handle.unref() === handle, "unref returns the handle");
check(handle.hasRef() === false, "unref clears the reference");
check(handle.ref() === handle, "ref returns the handle");
check(handle.hasRef() === true, "ref restores the reference");
check(Number(handle) > 0, "handle converts to its numeric id");
timers.clearTimeout(handle);
check(handle.hasRef() === true, "cleared Timeout hasRef must match Node's handle state");

// The six global timers must be the node:timers functions even when the
// WinterTC bootstrap has already installed numeric-return globals.
check(globalThis.setTimeout === timers.setTimeout, "global setTimeout is not node:timers.setTimeout");
check(globalThis.clearTimeout === timers.clearTimeout, "global clearTimeout is not node:timers.clearTimeout");
check(globalThis.setInterval === timers.setInterval, "global setInterval is not node:timers.setInterval");
check(globalThis.clearInterval === timers.clearInterval, "global clearInterval is not node:timers.clearInterval");
check(globalThis.setImmediate === timers.setImmediate, "global setImmediate is not node:timers.setImmediate");
check(globalThis.clearImmediate === timers.clearImmediate, "global clearImmediate is not node:timers.clearImmediate");

const globalHandle = setTimeout(() => {}, 1000);
check(typeof globalHandle.unref === "function", "global setTimeout did not return a Node handle");
globalHandle.unref();
check(globalHandle.hasRef() === false, "global timeout unref failed");
clearTimeout(globalHandle);
const globalInterval = setInterval(() => {}, 1000);
globalInterval.unref();
check(globalInterval.hasRef() === false, "global interval unref failed");
clearInterval(globalInterval);
const globalImmediate = setImmediate(() => {});
globalImmediate.unref();
check(globalImmediate.hasRef() === false, "global immediate unref failed");
clearImmediate(globalImmediate);

// Global and module clear functions share the same timer registry.
let crossUseFired = false;
const crossModuleHandle = timers.setTimeout(() => {
    crossUseFired = true;
}, 20);
clearTimeout(crossModuleHandle);
const crossGlobalHandle = setTimeout(() => {
    crossUseFired = true;
}, 20);
timers.clearTimeout(crossGlobalHandle);
await delay(50);
check(crossUseFired === false, "clearing across global/module registries failed");

// An unref timer still fires while a referenced timer keeps the loop alive.
let unrefRan = false;
const shortUnref = timers.setTimeout(() => {
    unrefRan = true;
}, 10);
shortUnref.unref();
await delay(60);
check(unrefRan === true, "unref timer did not fire while other work was alive");
check(shortUnref.hasRef() === false, "fired unref timer still reports ref");

// ref() after unref() restores liveness: the process must live to 120ms.
let refBackFired = false;
const refBack = timers.setTimeout(() => {
    refBackFired = true;
}, 120);
refBack.unref();
const refBackTimer = timers.setTimeout(() => {
    refBack.ref();
    check(refBack.hasRef() === true, "ref() after unref() did not restore liveness");
}, 20);
await delay(80);
check(refBackFired === false, "ref-back timer fired before its 120ms deadline");
await delay(80);
check(refBackFired === true, "ref-back timer never fired");

// Unref intervals tick while a referenced timer is alive. Each interval handle
// is one value; clear it by value.
const interval = timers.setInterval(() => {
    unrefIntervalTicks += 1;
}, 10);
interval.unref();
check(interval.hasRef() === false, "unref interval still referenced");
await delay(50);
check(unrefIntervalTicks >= 1, "unref interval never ticked while work was alive");
timers.clearInterval(interval);

// setImmediate handles are Immediate objects with ref()/unref().
const immediate = timers.setImmediate(() => {});
check(immediate.constructor.name === "Immediate", "setImmediate must return an Immediate");
check(typeof immediate.refresh === "undefined", "Immediate must not expose refresh()");
check(immediate.hasRef() === true, "setImmediate handle lacks ref()");
immediate.unref();
check(immediate.hasRef() === false, "setImmediate unref failed");
timers.clearImmediate(immediate);

// A fired one-shot timeout can be reactivated by refresh().
let refreshed = 0;
const refreshable = timers.setTimeout(() => {
    refreshed += 1;
    if (refreshed === 1) refreshable.refresh();
}, 5);
const refreshableId = Number(refreshable);
await delay(40);
check(refreshed >= 2, "refresh() did not reactivate a fired timeout");
check(Number(refreshable) === refreshableId, "refresh() changed the timeout's numeric id");
timers.clearTimeout(refreshable);

// Callback `this` is the handle, and Symbol.dispose clears it.
const bound = timers.setTimeout(function boundCallback() {
    check(this === bound, "timeout callback this binding");
}, 5);
check(typeof bound[Symbol.dispose] === "function", "Timeout Symbol.dispose missing");
await delay(20);
bound[Symbol.dispose]();

// timers/promises respects options.ref = false.
let lateSettled = false;
promises.setTimeout(5000, "late", { ref: false }).then(() => {
    lateSettled = true;
});
await delay(40);
check(lateSettled === false, "unref promise timer settled early");

let intervalPromiseSettled = false;
const iterator = promises.setInterval(5000, "tick", { ref: false });
iterator.next().then(() => {
    intervalPromiseSettled = true;
});
await delay(40);
check(intervalPromiseSettled === false, "unref interval promise settled early");
await iterator.return();

// An already aborted interval rejects its first next() call, then completes.
const abortedIntervalController = transferableAbortController();
abortedIntervalController.abort();
const abortedInterval = promises.setInterval(10, "tick", {
    signal: abortedIntervalController.signal,
});
let intervalAbortCode;
try {
    await abortedInterval.next();
} catch (error) {
    intervalAbortCode = error.code;
}
check(intervalAbortCode === "ABORT_ERR", "pre-aborted interval did not reject next()");
check((await abortedInterval.next()).done === true, "aborted interval did not finish after rejection");

// Promise setImmediate shares the callback immediate queue and ordering.
const immediateOrder = [];
await new Promise((resolve) => timers.setImmediate(() => {
    promises.setImmediate().then(() => immediateOrder.push("promise"));
    timers.setImmediate(() => {
        immediateOrder.push("callback");
        resolve();
    });
}));
check(
    immediateOrder.join(",") === "promise,callback",
    "timers/promises.setImmediate did not preserve immediate queue order",
);

// A recursive immediate chain must yield to an already-due timeout.
const fairnessOrder = [];
await new Promise((resolve) => timers.setImmediate(() => {
    timers.setTimeout(() => fairnessOrder.push("timer"), 1);
    const busyUntil = Date.now() + 5;
    while (Date.now() < busyUntil) {}
    let turns = 0;
    const repeat = () => {
        turns += 1;
        if (turns === 8) {
            fairnessOrder.push("immediates");
            resolve();
        } else {
            timers.setImmediate(repeat);
        }
    };
    timers.setImmediate(repeat);
}));
check(
    fairnessOrder.join(",") === "timer,immediates",
    "recursive immediates starved an already-due timeout",
);

// Numeric ids from clearTimeout also work.
let numericCleared = false;
const numeric = timers.setTimeout(() => {
    numericCleared = true;
}, 30);
timers.clearTimeout(Number(numeric));
await delay(60);
check(numericCleared === false, "clearTimeout(number) did not cancel");

let immediateRan = false;
timers.setImmediate(() => { immediateRan = true; });
await promises.scheduler.yield();
check(immediateRan, "scheduler.yield did not wait for the check phase");

// Bound the test even if an overflow is accidentally clamped to 24 days.
let overflowThis;
const short = timers.setTimeout(function () { overflowThis = this; }, 2 ** 31);
const overflowPromise = promises.setTimeout(2 ** 31, true, { ref: false });
check(await Promise.race([overflowPromise, delay(150).then(() => false)]), "overflow delay");
timers.clearTimeout(short);
check(overflowThis === short, "callback overflow delay");

// Scheduler wait is a regular promise timer.
check(typeof promises.scheduler.wait === "function", "scheduler.wait missing");
const yielded = await promises.scheduler.wait(10, { ref: true });
check(yielded === undefined, "scheduler.wait resolved a value");

{
    const running = transferableAbortController();
    const abortedTimer = promises.setTimeout(5000, "never", { signal: running.signal })
        .then(() => null, (error) => error);
    running.abort();
    const timerError = await abortedTimer;
    check(timerError !== null, "timers/promises.setTimeout resolved after abort");
    check(timerError.name === "AbortError", "timer abort name: " + timerError.name);
    check(timerError.code === "ABORT_ERR", "timer abort code: " + timerError.code);

    const already = transferableAbortController();
    already.abort();
    const preAborted = await promises.setTimeout(5000, null, { signal: already.signal })
        .then(() => null, (error) => error);
    check(preAborted !== null && preAborted.name === "AbortError", "pre-aborted timer did not reject");

    const intervalController = transferableAbortController();
    const abortedIterator = promises.setInterval(5000, null, { signal: intervalController.signal });
    const pendingNext = abortedIterator.next().then(() => null, (error) => error);
    intervalController.abort();
    const intervalError = await pendingNext;
    check(intervalError !== null && intervalError.name === "AbortError", "interval abort did not reject");
}

// Final liveness check: everything referenced is done. This 5000ms unref
// timeout must neither fire nor delay exit.
timers.setTimeout(() => {
    unrefLongFired = true;
}, 5000).unref();
const elapsed = Date.now() - started;
check(elapsed < 2000, "process stayed alive too long: " + elapsed + "ms");
log("node-timer-refs OK (" + elapsed + "ms)");
