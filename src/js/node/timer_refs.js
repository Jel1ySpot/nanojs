// `node:timers` / `node:timers/promises` reference flags.
//
// The native loop owns timer liveness. This bootstrap replaces the shared
// module functions (and the Node-installed globals, when present) with handles
// whose ref()/unref()/hasRef()/refresh() call the native timer registry, and
// applies the `options.ref` contract to timers/promises.
(function bootstrapNodeTimerRefs() {
"use strict";

if (
    typeof globalThis.__njs_timer_start !== "function" ||
    typeof globalThis.__njs_timer_set_ref !== "function" ||
    typeof globalThis.__njs_timer_has_ref !== "function" ||
    typeof globalThis.__njs_timer_refresh !== "function" ||
    typeof globalThis.__njs_get_builtin !== "function"
) {
    return;
}

const timers = globalThis.__njs_get_builtin("node:timers");
const timerPromises = globalThis.__njs_get_builtin("node:timers/promises");

function timerDelay(delay) {
    let value = Number(delay);
    if (!Number.isFinite(value) || value < 0) value = 0;
    if (value > 2147483647) value = 2147483647;
    return value;
}

const dispose = typeof Symbol.dispose === "symbol" ? Symbol.dispose : Symbol.for("nodejs.dispose");

const activeTimeouts = new Map();

class Timeout {
    constructor(kind, delay, callback, args) {
        this._id = 0;
        this._kind = kind;
        this._delay = delay;
        this._callback = callback;
        this._args = args;
        this._refed = true;
        this._destroyed = false;
    }

    ref() {
        if (!this._destroyed) globalThis.__njs_timer_set_ref(this._id, true);
        this._refed = true;
        return this;
    }

    unref() {
        if (!this._destroyed) globalThis.__njs_timer_set_ref(this._id, false);
        this._refed = false;
        return this;
    }

    hasRef() {
        if (this._destroyed) return this._refed;
        if (globalThis.__njs_timer_has_ref(this._id)) return true;
        return this._refed;
    }

    refresh() {
        if (!this._destroyed) {
            const active = activeTimeouts.has(this._id);
            activeTimeouts.set(this._id, this);
            globalThis.__njs_timer_refresh(
                this._id,
                this._kind,
                this._delay,
                this._nativeCallback,
                this._refed,
                active,
            );
        }
        return this;
    }

    close() {
        clearTimer(this);
        return this;
    }

    [dispose]() {
        clearTimer(this);
    }

    [Symbol.toPrimitive]() {
        return this._id;
    }
}

class Immediate {
    constructor(callback, args) {
        this._id = 0;
        this._callback = callback;
        this._args = args;
        this._refed = true;
        this._destroyed = false;
    }

    ref() {
        if (!this._destroyed) globalThis.__njs_timer_set_ref(this._id, true);
        this._refed = true;
        return this;
    }

    unref() {
        if (!this._destroyed) globalThis.__njs_timer_set_ref(this._id, false);
        this._refed = false;
        return this;
    }

    hasRef() {
        if (this._destroyed) return this._refed;
        return globalThis.__njs_timer_has_ref(this._id);
    }

    close() {
        clearTimer(this);
        return this;
    }

    [dispose]() {
        clearTimer(this);
    }

    [Symbol.toPrimitive]() {
        return this._id;
    }
}

function startTimer(kind, delay, callback, args) {
    if (typeof callback !== "function") {
        throw new TypeError(kind === 0 ? "setTimeout expects a function" : "setInterval expects a function");
    }
    const handle = kind === 2
        ? new Immediate(callback, args)
        : new Timeout(kind, delay, callback, args);
    handle._nativeCallback = () => {
        // Node binds the callback's `this` to the handle, including for
        // setImmediate.
        if (kind === 0) activeTimeouts.delete(handle._id);
        handle._callback.apply(handle, handle._args);
    };
    handle._id = globalThis.__njs_timer_start(kind, delay, handle._nativeCallback);
    if (kind !== 2) activeTimeouts.set(handle._id, handle);
    return handle;
}

function nodeSetTimeout(callback, delay = 0, ...args) {
    return startTimer(0, timerDelay(delay), callback, args);
}

function nodeSetInterval(callback, delay = 0, ...args) {
    return startTimer(1, timerDelay(delay), callback, args);
}

function nodeSetImmediate(callback, ...args) {
    if (typeof callback !== "function") {
        throw new TypeError("setImmediate expects a function");
    }
    return startTimer(2, 0, callback, args);
}

function clearTimer(handle) {
    if (handle === undefined || handle === null) return;
    if (typeof handle !== "object") handle = activeTimeouts.get(Number(handle)) ?? handle;
    if (typeof handle === "object") {
        activeTimeouts.delete(handle._id);
        if (handle._destroyed) return;
        globalThis.__njs_timer_clear(handle._id);
        handle._destroyed = true;
        return;
    }
    globalThis.__njs_timer_clear(Number(handle));
}

timers.setTimeout = nodeSetTimeout;
timers.clearTimeout = clearTimer;
timers.setInterval = nodeSetInterval;
timers.clearInterval = clearTimer;
timers.setImmediate = nodeSetImmediate;
timers.clearImmediate = clearTimer;

// `node` and `winter-tc` can both be enabled, in which case the WinterTC
// bootstrap has already installed numeric-id globals. The Node timer contract
// is handle identity plus ref()/unref(), so this bootstrap (node + async-io)
// always installs the Node functions as the six globals. A WinterTC-only build
// never loads this file and keeps its numeric timers.
globalThis.setTimeout = nodeSetTimeout;
globalThis.clearTimeout = clearTimer;
globalThis.setInterval = nodeSetInterval;
globalThis.clearInterval = clearTimer;
globalThis.setImmediate = nodeSetImmediate;
globalThis.clearImmediate = clearTimer;

function abortError() {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    return error;
}

function rejectionFor(_signal) {
    return abortError();
}

function applyRef(id, options) {
    if (options && options.ref === false) {
        globalThis.__njs_timer_set_ref(id, false);
    }
}

function timerPromise(ms, value, options) {
    return new Promise((resolve, reject) => {
        const signal = options && options.signal;
        if (signal && signal.aborted) {
            reject(rejectionFor(signal));
            return;
        }
        let id = 0;
        const onAbort = () => {
            globalThis.__njs_timer_clear(id);
            reject(rejectionFor(signal));
        };
        id = globalThis.__njs_timer_start(0, ms, () => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve(value);
        });
        applyRef(id, options);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
}

function immediatePromise(value, options) {
    return new Promise((resolve, reject) => {
        const signal = options && options.signal;
        if (signal && signal.aborted) {
            reject(rejectionFor(signal));
            return;
        }
        let handle;
        const onAbort = () => {
            clearTimer(handle);
            reject(rejectionFor(signal));
        };
        handle = nodeSetImmediate(() => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve(value);
        });
        applyRef(handle._id, options);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
}

function intervalPromise(ms, value, options) {
    const signal = options && options.signal;
    let done = false;
    let abortErrorValue = null;
    let pendingTicks = 0;
    let waiters = [];
    let id = 0;
    const finish = (reason) => {
        if (done) return;
        done = true;
        if (id !== 0) globalThis.__njs_timer_clear(id);
        if (reason && signal && signal.aborted && waiters.length === 0) {
            abortErrorValue = reason;
        }
        for (const waiter of waiters) {
            if (reason === undefined) waiter.resolve({ value: undefined, done: true });
            else waiter.reject(reason);
        }
        waiters = [];
    };
    const onAbort = () => finish(rejectionFor(signal));
    const start = () => {
        if (id !== 0 || done) return;
        id = globalThis.__njs_timer_start(1, ms, () => {
            if (waiters.length) waiters.shift().resolve({ value, done: false });
            else if (pendingTicks < Number.MAX_SAFE_INTEGER) pendingTicks += 1;
        });
        applyRef(id, options);
    };
    if (signal) {
        if (signal.aborted) finish(rejectionFor(signal));
        else signal.addEventListener("abort", onAbort, { once: true });
    }
    return {
        next() {
            if (pendingTicks > 0) {
                pendingTicks -= 1;
                return Promise.resolve({ value, done: false });
            }
            if (abortErrorValue) {
                const error = abortErrorValue;
                abortErrorValue = null;
                return Promise.reject(error);
            }
            if (done) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve, reject) => {
                waiters.push({ resolve, reject });
                start();
            });
        },
        return() {
            finish(undefined);
            if (signal) signal.removeEventListener("abort", onAbort);
            return Promise.resolve({ value: undefined, done: true });
        },
        throw(error) {
            finish(error);
            if (signal) signal.removeEventListener("abort", onAbort);
            return Promise.reject(error);
        },
        [Symbol.asyncIterator]() {
            return this;
        },
    };
}

timerPromises.setTimeout = (ms, value, options) =>
    timerPromise(Math.max(0, Number(ms) || 0), value, options);
timerPromises.setImmediate = immediatePromise;
timerPromises.setInterval = (ms, value, options) =>
    intervalPromise(Math.max(0, Number(ms) || 0), value, options);
timerPromises.scheduler.wait = (ms, options) =>
    timerPromise(Math.max(0, Number(ms) || 0), undefined, options);
})();
