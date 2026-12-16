import nativeTimers from "njs:native/timers";
import { initResource, runResource, destroyResource } from "./async_context.js";
const timerFrame = Symbol("timerFrame");
import { abortError, invalidThis, codedError } from "./errors.js";
import {
    validateFunction,
    validateObject,
    validateBoolean,
    validateAbortSignal,
} from "./validators.js";
let warnedNaN = false,
    warnedNegative = false;
// One implementation for globals, node:timers and node:timers/promises.
// The native registry owns scheduling, cancellation and loop liveness.
function timerDelay(delay = 1) {
    const value = Number(delay);
    if (value > 2147483647) {
        process.emitWarning(
            value +
                " does not fit into a 32-bit signed integer.\n" +
                "Timeout duration was set to 1.",
            "TimeoutOverflowWarning"
        );
    }
    if (Number.isNaN(value) && !warnedNaN) {
        warnedNaN = true;
        process.emitWarning(
            "NaN is not a number.\nTimeout duration was set to 1.",
            "TimeoutNaNWarning"
        );
    } else if (value < 0 && !warnedNegative) {
        warnedNegative = true;
        process.emitWarning(
            value + " is a negative number.\nTimeout duration was set to 1.",
            "TimeoutNegativeWarning"
        );
    }
    return value >= 1 && value <= 2147483647 ? Math.trunc(value) : 1;
}

const dispose = typeof Symbol.dispose === "symbol" ? Symbol.dispose : Symbol.for("nodejs.dispose");

const activeTimeouts = new Map();
const activeImmediates = new Set();
let running;
export function activeTimers() {
    const list = [];
    for (const timer of activeTimeouts.values()) if (timer._refed) list.push("Timeout");
    if (running?._refed && !running._destroyed && !activeTimeouts.has(running._id))
        list.push("Timeout");
    for (const timer of activeImmediates) if (timer._refed) list.push("Immediate");
    return list;
}

class Timeout {
    constructor(kind, delay, callback, args) {
        this._id = 0;
        this._kind = kind;
        this._idleTimeout = delay;
        this._repeat = kind === 1 ? delay : null;
        this._onTimeout = callback;
        this._args = args;
        this._refed = true;
        this._destroyed = false;
    }

    ref() {
        if (this._id && !this._destroyed) nativeTimers.timer_set_ref(this._id, true);
        this._refed = true;
        return this;
    }

    unref() {
        if (this._id && !this._destroyed) nativeTimers.timer_set_ref(this._id, false);
        this._refed = false;
        return this;
    }

    hasRef() {
        if (this._destroyed) return this._refed;
        if (nativeTimers.timer_has_ref(this._id)) return true;
        return this._refed;
    }

    refresh() {
        if (this._onTimeout && this._idleTimeout >= 0) {
            this._destroyed = false;
            const active = activeTimeouts.has(this._id);
            if (!active) this[timerFrame] = initResource("Timeout", this);
            activeTimeouts.set(this._id, this);
            nativeTimers.timer_refresh(
                this._id,
                this._kind,
                this._idleTimeout,
                this._nativeCallback,
                this._refed,
                active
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
        this._onTimeout = callback;
        this._args = args;
        this._refed = true;
        this._destroyed = false;
    }

    ref() {
        if (this._id && !this._destroyed) nativeTimers.timer_set_ref(this._id, true);
        this._refed = true;
        return this;
    }

    unref() {
        if (this._id && !this._destroyed) nativeTimers.timer_set_ref(this._id, false);
        this._refed = false;
        return this;
    }

    hasRef() {
        if (this._destroyed) return this._refed;
        return nativeTimers.timer_has_ref(this._id);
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
    validateFunction(callback, "callback");
    const handle =
        kind === 2 ? new Immediate(callback, args) : new Timeout(kind, delay, callback, args);
    handle[timerFrame] = initResource(kind === 2 ? "Immediate" : "Timeout", handle);
    handle._nativeCallback = () => {
        const frame = handle[timerFrame];
        if (kind === 2) {
            activeImmediates.delete(handle);
            handle._destroyed = true;
            try {
                runResource(frame, handle._onTimeout, handle, handle._args, true);
            } finally {
                destroyResource(frame);
            }
            return;
        }
        if (!handle._onTimeout || handle._idleTimeout < 0) {
            clearTimer(handle);
            return;
        }
        if (handle._kind === 0) {
            running = handle;
            activeTimeouts.delete(handle._id);
        }
        try {
            runResource(frame, handle._onTimeout, handle, handle._args, true);
        } finally {
            running = undefined;
            if (handle._kind === 0 && !handle._destroyed) destroyResource(frame);
            if (
                handle._idleTimeout < 0 ||
                !handle._onTimeout ||
                (handle._kind === 1 && !handle._repeat)
            )
                clearTimer(handle);
            else if (
                handle._repeat &&
                (handle._kind !== 1 || handle._idleTimeout !== handle._repeat)
            ) {
                handle._kind = 1;
                handle._idleTimeout = handle._repeat;
                handle.refresh();
            } else if (!activeTimeouts.has(handle._id)) handle._destroyed = true;
        }
    };
    handle._id = nativeTimers.timer_start(kind, delay, handle._nativeCallback);
    if (kind !== 2) activeTimeouts.set(handle._id, handle);
    else activeImmediates.add(handle);
    return handle;
}

function nodeSetTimeout(callback, delay = 0, ...args) {
    return startTimer(0, timerDelay(delay), callback, args);
}

function nodeSetInterval(callback, delay = 0, ...args) {
    return startTimer(1, timerDelay(delay), callback, args);
}

function nodeSetImmediate(callback, ...args) {
    return startTimer(2, 0, callback, args);
}

function clearTimer(handle) {
    if (typeof handle === "number" || typeof handle === "string")
        handle = activeTimeouts.get(Number(handle));
    if (!(handle instanceof Timeout || handle instanceof Immediate)) return;
    activeTimeouts.delete(handle._id);
    activeImmediates.delete(handle);
    if (!handle._destroyed) {
        nativeTimers.timer_clear(handle._id);
        destroyResource(handle[timerFrame]);
    }
    handle._onTimeout = null;
    handle._idleTimeout = -1;
    handle._destroyed = true;
}
function rejectionFor(signal) {
    return abortError(signal.reason);
}
function timerSignal(options) {
    if (options === undefined) return;
    validateObject(options, "options");
    if (options.ref !== undefined) validateBoolean(options.ref, "options.ref");
    const signal = options.signal;
    validateAbortSignal(signal, "options.signal");
    return signal;
}

function applyRef(id, options) {
    if (options && options.ref === false) {
        nativeTimers.timer_set_ref(id, false);
    }
}

function timerPromise(ms, value, options) {
    return new Promise((resolve, reject) => {
        const signal = timerSignal(options);
        if (signal && signal.aborted) {
            reject(rejectionFor(signal));
            return;
        }
        let id = 0;
        const onAbort = () => {
            nativeTimers.timer_clear(id);
            reject(rejectionFor(signal));
        };
        id = nativeTimers.timer_start(0, ms, () => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve(value);
        });
        applyRef(id, options);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
}

function immediatePromise(value, options) {
    return new Promise((resolve, reject) => {
        const signal = timerSignal(options);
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
    const signal = timerSignal(options);
    let done = false;
    let abortErrorValue = null;
    let pendingTicks = 0;
    let waiters = [];
    let id = 0;
    const finish = (reason) => {
        if (done) return;
        done = true;
        if (id !== 0) nativeTimers.timer_clear(id);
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
        id = nativeTimers.timer_start(1, ms, () => {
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

Object.defineProperties(nodeSetTimeout, {
    name: { value: "setTimeout" },
    [Symbol.for("nodejs.util.promisify.custom")]: {
        value: function setTimeout(ms, value, options) {
            return timerPromise(timerDelay(ms), value, options);
        },
    },
});
Object.defineProperties(nodeSetImmediate, {
    name: { value: "setImmediate" },
    [Symbol.for("nodejs.util.promisify.custom")]: { value: immediatePromise },
});
Object.defineProperty(immediatePromise, "name", { value: "setImmediate" });
Object.defineProperty(nodeSetInterval, "name", { value: "setInterval" });
const timers = {
    setTimeout: nodeSetTimeout,
    clearTimeout(handle) {
        if (!(handle instanceof Immediate)) clearTimer(handle);
    },
    setInterval: nodeSetInterval,
    clearInterval(handle) {
        if (!(handle instanceof Immediate)) clearTimer(handle);
    },
    setImmediate: nodeSetImmediate,
    clearImmediate(handle) {
        if (handle instanceof Immediate) clearTimer(handle);
    },
};
Object.assign(globalThis, timers);

const token = Symbol("Scheduler");
class Scheduler {
    constructor(key) {
        if (key !== token)
            throw codedError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError);
    }
    wait(ms, options) {
        if (this !== scheduler) throw invalidThis("Scheduler");
        return timerPromise(timerDelay(ms), undefined, options);
    }
    yield() {
        if (this !== scheduler) throw invalidThis("Scheduler");
        return immediatePromise();
    }
}
const scheduler = new Scheduler(token);
timers.promises = {
    setTimeout: nodeSetTimeout[Symbol.for("nodejs.util.promisify.custom")],
    setImmediate: immediatePromise,
    setInterval: (ms, value, options) => intervalPromise(timerDelay(ms), value, options),
    scheduler,
};

export default timers;
export const promises = timers.promises;
