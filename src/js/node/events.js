import FixedQueue from "./stream/queue.js";
import { codedError, invalidArgType, outOfRange, abortError } from "./errors.js";
import {
    validateBoolean,
    validateFunction,
    validateObject,
    validateAbortSignal,
    validateNumber,
    validateInteger,
} from "./validators.js";
import webPlatform, { resistStop } from "../web_platform.js";
import { getBuiltin } from "../registry.js";

export const domainState = { active: null };
const errorMonitor = Symbol("events.errorMonitor");
const captureRejectionSymbol = Symbol.for("nodejs.rejection");
const kMaxEventTargetListeners = Symbol("events.maxEventTargetListeners");
const kMaxEventTargetListenersWarned = Symbol("events.maxEventTargetListenersWarned");
const asyncResourceSlot = new WeakMap();
function emitterResource(emitter) {
    const resource = asyncResourceSlot.get(emitter);
    if (!resource)
        throw new TypeError(
            "Cannot read private member #asyncResource from an object whose class did not declare it"
        );
    return resource;
}
let defaultCaptureRejections = false;

function eventKey(type) {
    return typeof type === "symbol" ? type : String(type);
}

function checkListener(listener) {
    validateFunction(listener, "listener");
}
function validateMaxListeners(count, name = "setMaxListeners") {
    validateNumber(count, name, 0);
    if (Number.isNaN(count)) throw outOfRange(name, ">= 0", count);
}
function isEventTargetLike(value) {
    return (
        value != null &&
        typeof value.addEventListener === "function" &&
        typeof value.removeEventListener === "function"
    );
}
function nextTick(callback) {
    process.nextTick(callback);
}
const errorEventOrigins = new WeakMap();
const { captureStackTrace } = Error;
const nativeStack = Object.getOwnPropertyDescriptor(Error.prototype, "stack").get;

// Only the fatal reporter needs the second trace. A catch or uncaughtException
// listener must see the original error without the emission frames appended.
export function getErrorEventOrigin(error) {
    const origin = errorEventOrigins.get(error);
    if (!origin) return;
    let name = "";
    try {
        const ctorName = origin.emitter.constructor?.name;
        if (typeof ctorName === "string" && ctorName !== "EventEmitter") name = ctorName;
    } catch {
        // A user-defined constructor getter cannot replace the original error.
    }
    const { stack } = origin;
    const start = stack.indexOf("    at ");
    return { name, stack: start < 0 ? "" : stack.slice(start) };
}

function unhandledError(emitter, value, emit) {
    if (value instanceof Error) {
        const capture = {};
        captureStackTrace(capture, emit);
        const { stack } = capture;
        if (typeof stack === "string") errorEventOrigins.set(value, { emitter, stack });
        else errorEventOrigins.delete(value);
        // QuickJS's raw stack omits the heading. Preserve custom stacks and
        // never let formatting a user-defined name or message mask the error.
        if (Error.isError(value) && !Object.hasOwn(value, "stack") && Object.isExtensible(value)) {
            const raw = nativeStack.call(value);
            if (typeof raw === "string" && raw.startsWith("    at ")) {
                try {
                    Object.defineProperty(value, "stack", {
                        value: Error.prototype.toString.call(value) + "\n" + raw.trimEnd(),
                        configurable: true,
                        writable: true,
                    });
                } catch {
                    return value;
                }
            }
        }
        return value;
    }
    let text;
    try {
        text = getBuiltin("util").inspect(value);
    } catch {
        text = String(value);
    }
    const error = codedError("ERR_UNHANDLED_ERROR", "Unhandled error. (" + text + ")");
    error.context = value;
    return error;
}
function onceWrapper(emitter, type, listener) {
    let fired = false;
    function wrapper(...args) {
        if (fired) return;
        fired = true;
        emitter.removeListener(type, wrapper);
        return Reflect.apply(listener, emitter, args);
    }
    wrapper.listener = listener;
    return wrapper;
}
function EventEmitter(options) {
    if (!(this instanceof EventEmitter)) return new EventEmitter(options);
    init.call(this, options);
}
function init(options) {
    if (!this._events || !Object.hasOwn(this, "_events")) {
        this._events = Object.create(null);
        this._eventsCount = 0;
    }
    if (!Object.hasOwn(this, "_maxListeners")) this._maxListeners = undefined;
    if (options?.captureRejections)
        validateBoolean(options.captureRejections, "options.captureRejections");
    this._captureRejections = options?.captureRejections || defaultCaptureRejections;
    if (domainState.active)
        Object.defineProperty(this, "domain", {
            value: domainState.active,
            writable: true,
            configurable: true,
        });
}
EventEmitter.prototype._events = undefined;
EventEmitter.prototype._eventsCount = 0;
EventEmitter.prototype._maxListeners = undefined;

function add(emitter, type, listener, prepend) {
    checkListener(listener);
    if (emitter._events?.newListener)
        emitter.emit("newListener", type, listener.listener ?? listener);
    const events = (emitter._events ??= Object.create(null));
    let current = events[type];
    if (!current) {
        events[type] = listener;
        emitter._eventsCount++;
        return emitter;
    }
    if (typeof current === "function")
        current = events[type] = prepend ? [listener, current] : [current, listener];
    else if (prepend) current.unshift(listener);
    else current.push(listener);
    const max = emitter._maxListeners ?? defaultMaxListeners;
    if (max > 0 && current.length > max && !current.warned) {
        current.warned = true;
        const count = current.length;
        const warning = Object.assign(
            new Error(
                "Possible EventEmitter memory leak detected. " +
                    count +
                    " " +
                    String(type) +
                    " listeners added to [" +
                    emitter.constructor.name +
                    "]. MaxListeners is " +
                    max +
                    ". Use emitter.setMaxListeners() to increase limit"
            ),
            { name: "MaxListenersExceededWarning", emitter, type, count }
        );
        process.emitWarning(warning);
    }
    return emitter;
}
EventEmitter.prototype.addListener = function addListener(type, listener) {
    return add(this, type, listener, false);
};
EventEmitter.prototype.on = EventEmitter.prototype.addListener;
EventEmitter.prototype.prependListener = function prependListener(type, listener) {
    return add(this, type, listener, true);
};
EventEmitter.prototype.once = function once(type, listener) {
    checkListener(listener);
    return this.on(type, onceWrapper(this, type, listener));
};
EventEmitter.prototype.prependOnceListener = function prependOnceListener(type, listener) {
    checkListener(listener);
    return this.prependListener(type, onceWrapper(this, type, listener));
};

function matches(fn, listener) {
    return fn === listener || fn.listener === listener;
}
EventEmitter.prototype.removeListener = function removeListener(type, listener) {
    checkListener(listener);
    const events = this._events,
        current = events?.[type];
    if (!current) return this;
    let removed;
    if (typeof current === "function") {
        if (!matches(current, listener)) return this;
        removed = current;
        delete events[type];
        this._eventsCount--;
    } else {
        const i = current.findLastIndex((fn) => matches(fn, listener));
        if (i < 0) return this;
        removed = current[i];
        current.splice(i, 1);
        if (current.length === 1) events[type] = current[0];
    }
    if (events.removeListener) this.emit("removeListener", type, removed.listener ?? removed);
    return this;
};
EventEmitter.prototype.off = EventEmitter.prototype.removeListener;
EventEmitter.prototype.removeAllListeners = function removeAllListeners(type) {
    const events = this._events;
    if (!events) return this;
    if (!arguments.length) {
        if (events.removeListener) {
            for (const key of Reflect.ownKeys(events))
                if (key !== "removeListener") this.removeAllListeners(key);
            this.removeAllListeners("removeListener");
        }
        this._events = Object.create(null);
        this._eventsCount = 0;
    } else if (events[type]) {
        if (!events.removeListener) {
            delete events[type];
            this._eventsCount--;
        } else
            for (const listener of raw(events[type]).reverse()) this.removeListener(type, listener);
    }
    return this;
};
function invokeListener(emitter, type, args, listener) {
    const result = Reflect.apply(listener, emitter, args);
    if (!(emitter._captureRejections ?? defaultCaptureRejections) || result == null) return;
    try {
        const then = result.then;
        if (typeof then === "function")
            then.call(result, undefined, (error) =>
                nextTick(() => {
                    if (typeof emitter[captureRejectionSymbol] === "function") {
                        emitter[captureRejectionSymbol](error, type, ...args);
                        return;
                    }
                    const previous = emitter._captureRejections;
                    emitter._captureRejections = false;
                    try {
                        emitter.emit("error", error);
                    } finally {
                        emitter._captureRejections = previous;
                    }
                })
            );
    } catch (error) {
        emitter.emit("error", error);
    }
}
EventEmitter.prototype.emit = function emit(type, ...args) {
    if (type === "error" && this._events?.[errorMonitor]) this.emit(errorMonitor, ...args);
    const current = this._events?.[type];
    if (!current) {
        if (type !== "error") return false;
        if (this.domain) {
            const error = args[0];
            if (error && typeof error === "object")
                Object.assign(error, {
                    domain: this.domain,
                    domainEmitter: this,
                    domainThrown: false,
                });
            return this.domain.emit("error", error);
        }
        return raiseUnhandled(unhandledError(this, args[0], emit));
    }
    if (typeof current === "function") invokeListener(this, type, args, current);
    else {
        const listeners = current.slice();
        for (let i = 0; i < listeners.length; i++) invokeListener(this, type, args, listeners[i]);
    }
    return true;
};
function raiseUnhandled(er) {
    throw er; // Unhandled 'error' event
}
function raw(current) {
    return !current ? [] : typeof current === "function" ? [current] : current.slice();
}
EventEmitter.prototype.listeners = function listeners(type) {
    return raw(this._events?.[type]).map((fn) => fn.listener ?? fn);
};
EventEmitter.prototype.rawListeners = function rawListeners(type) {
    return raw(this._events?.[type]);
};
EventEmitter.prototype.listenerCount = function listenerCount(type, listener) {
    const current = this._events?.[type];
    if (!current) return 0;
    if (typeof current === "function")
        return listener === undefined || matches(current, listener) ? 1 : 0;
    if (listener === undefined) return current.length;
    let count = 0;
    for (const fn of current) if (matches(fn, listener)) count++;
    return count;
};
EventEmitter.prototype.eventNames = function eventNames() {
    return this._events ? Reflect.ownKeys(this._events) : [];
};
EventEmitter.prototype.setMaxListeners = function setMaxListeners(count) {
    validateMaxListeners(count);
    this._maxListeners = count;
    return this;
};
EventEmitter.prototype.getMaxListeners = function getMaxListeners() {
    return this._maxListeners ?? defaultMaxListeners;
};
let defaultMaxListeners = 10;
Object.defineProperty(EventEmitter, "defaultMaxListeners", {
    enumerable: true,
    get() {
        return defaultMaxListeners;
    },
    set(value) {
        validateMaxListeners(value, "defaultMaxListeners");
        defaultMaxListeners = value;
    },
});
EventEmitter.errorMonitor = errorMonitor;
EventEmitter.captureRejectionSymbol = captureRejectionSymbol;
Object.defineProperty(EventEmitter, "captureRejections", {
    enumerable: true,
    configurable: true,
    get() {
        return defaultCaptureRejections;
    },
    set(value) {
        validateBoolean(value, "EventEmitter.captureRejections");
        defaultCaptureRejections = value;
    },
});

const EventEmitterAsyncResource = class EventEmitterAsyncResource extends EventEmitter {
    constructor(options = undefined) {
        let name;
        if (typeof options === "string") {
            name = options;
            options = undefined;
        } else {
            if (new.target === EventEmitterAsyncResource) {
                const candidate = options && options.name;
                if (typeof candidate !== "string") {
                    throw codedError(
                        "ERR_INVALID_ARG_TYPE",
                        'The "options.name" property must be of type string. Received ' +
                            (candidate === null ? "null" : typeof candidate),
                        TypeError
                    );
                }
            }
            name = (options && options.name) || new.target.name;
        }
        super(options);
        const AsyncResource = resolveAsyncResource();
        const resource = new AsyncResource(name, options);
        Object.defineProperty(resource, "eventEmitter", { get: () => this, configurable: true });
        asyncResourceSlot.set(this, resource);
    }

    emit(type, ...args) {
        const resource = emitterResource(this);
        return resource.runInAsyncScope(EventEmitter.prototype.emit, this, type, ...args);
    }

    emitDestroy() {
        emitterResource(this).emitDestroy();
    }

    get asyncId() {
        return emitterResource(this).asyncId();
    }

    get triggerAsyncId() {
        return emitterResource(this).triggerAsyncId();
    }

    get asyncResource() {
        return emitterResource(this);
    }
};

function resolveAsyncResource() {
    const hooks = getBuiltin("node:async_hooks");
    if (!hooks || typeof hooks.AsyncResource !== "function") {
        throw codedError(
            "ERR_UNSUPPORTED_OPERATION",
            "EventEmitterAsyncResource requires the node:async_hooks built-in",
            Error
        );
    }
    return hooks.AsyncResource;
}

function once(emitter, name, options = {}) {
    return new Promise((resolve, reject) => {
        validateObject(options, "options");
        const { signal } = options;
        validateAbortSignal(signal, "options.signal");
        if (signal?.aborted) throw abortError(signal.reason);
        const node = typeof emitter?.once === "function";
        if (!node && !isEventTargetLike(emitter))
            throw invalidArgType("emitter", ["EventEmitter", "EventTarget"], emitter);
        let subscription;
        function cleanup() {
            if (node) {
                emitter.removeListener(name, onEvent);
                if (name !== "error") emitter.removeListener("error", onError);
            } else emitter.removeEventListener(name, onEvent);
            subscription?.[Symbol.dispose]();
        }
        function onEvent(...args) {
            cleanup();
            resolve(args);
        }
        function onError(error) {
            cleanup();
            reject(error);
        }
        if (node) {
            emitter.once(name, onEvent);
            if (name !== "error") emitter.once("error", onError);
        } else emitter.addEventListener(name, onEvent, { once: true });
        if (signal)
            subscription = addAbortListener(signal, () => onError(abortError(signal.reason)));
    });
}

export const firstEventParam = Symbol("firstEventParam");
function on(emitter, name, options) {
    const key = eventKey(name);
    options = options || {};
    const signal = options.signal;
    const closeEvents = options.close === undefined ? [] : options.close;
    if (!Array.isArray(closeEvents) || closeEvents.some((event) => typeof event !== "string")) {
        throw codedError(
            "ERR_INVALID_ARG_TYPE",
            'The "options.close" argument must be an array of strings',
            TypeError
        );
    }
    const high = options.highWaterMark ?? options.highWatermark ?? Number.MAX_SAFE_INTEGER;
    const low = options.lowWaterMark ?? options.lowWatermark ?? 1;
    validateInteger(high, "options.highWaterMark", 1);
    validateInteger(low, "options.lowWaterMark", 1);
    const first = options[firstEventParam];
    const queue = new FixedQueue();
    const waiters = [];
    let paused = false;
    let finished = false;
    let failure = null;

    function removeListeners() {
        emitter.removeListener(key, onEvent);
        if (key !== "error") emitter.removeListener("error", onError);
        for (const event of closeEvents) emitter.removeListener(event, onClose);
        if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
        }
    }

    function settleWaiters(value, error) {
        while (waiters.length) {
            const waiter = waiters.shift();
            if (error) waiter.reject(error);
            else waiter.resolve(value);
        }
    }

    function onEvent(...args) {
        if (finished) return;
        const value = first ? args[0] : args;
        if (waiters.length) waiters.shift().resolve({ value, done: false });
        else {
            queue.push(value);
            if (!paused && queue.length > high) {
                paused = true;
                emitter.pause();
            }
        }
    }

    function onError(error) {
        if (finished) return;
        if (waiters.length) waiters.shift().reject(error);
        else failure = error;
        onClose();
    }

    function onClose() {
        if (finished) return;
        finished = true;
        removeListeners();
        settleWaiters({ value: undefined, done: true });
    }

    function onAbort() {
        if (finished) return;
        finished = true;
        const error = abortError(signal.reason);
        if (!waiters.length) failure = error;
        removeListeners();
        settleWaiters(undefined, error);
    }

    if (signal) {
        if (signal.aborted) {
            finished = true;
            failure = abortError();
        } else if (typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", onAbort, { once: true });
        }
    }

    if (!finished) {
        emitter.on(key, onEvent);
        if (key !== "error") emitter.on("error", onError);
        for (const event of closeEvents) emitter.on(event, onClose);
    }

    const iterator = {
        [Symbol.for("nodejs.watermarkData")]: {
            get size() {
                return queue.length;
            },
            get low() {
                return low;
            },
            get high() {
                return high;
            },
            get isPaused() {
                return paused;
            },
        },
        next() {
            if (queue.length) {
                const value = queue.shift();
                if (paused && queue.length < low) {
                    paused = false;
                    emitter.resume();
                }
                return Promise.resolve({ value, done: false });
            }
            if (failure) {
                const error = failure;
                failure = null;
                return Promise.reject(error);
            }
            if (finished) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve, reject) => {
                waiters.push({ resolve, reject });
            });
        },
        return(value) {
            if (!finished) {
                finished = true;
                removeListeners();
            }
            settleWaiters({ value, done: true });
            return Promise.resolve({ value, done: true });
        },
        throw(error) {
            if (!finished) {
                finished = true;
                removeListeners();
            }
            settleWaiters(undefined, error);
            return Promise.reject(error);
        },
        [Symbol.asyncIterator]() {
            return this;
        },
    };
    if (typeof Symbol.asyncDispose === "symbol") {
        iterator[Symbol.asyncDispose] = function asyncDispose() {
            return iterator.return(undefined);
        };
    }
    return iterator;
}

function getEventListeners(emitter, name) {
    if (isEventTargetLike(emitter) && emitter.__listeners instanceof Map)
        return (emitter.__listeners.get(name) || []).map((record) => record.callback);
    return emitter.listeners(name);
}

function listenerCount(emitter, type) {
    if (isEventTargetLike(emitter) && emitter.__listeners instanceof Map)
        return emitter.__listeners.get(type)?.length ?? 0;
    return emitter.listenerCount(type);
}

function getMaxListeners(emitterOrTarget) {
    if (emitterOrTarget && typeof emitterOrTarget.getMaxListeners === "function") {
        return emitterOrTarget.getMaxListeners();
    }
    if (emitterOrTarget && typeof emitterOrTarget[kMaxEventTargetListeners] === "number") {
        return emitterOrTarget[kMaxEventTargetListeners];
    }
    if (isEventTargetLike(emitterOrTarget))
        return emitterOrTarget instanceof webPlatform.AbortSignal ? 0 : defaultMaxListeners;
    throw invalidArgType("emitter", ["EventEmitter", "EventTarget"], emitterOrTarget);
}

function setMaxListeners(count, ...emitters) {
    validateMaxListeners(count);
    if (emitters.length === 0) {
        EventEmitter.defaultMaxListeners = count;
        return;
    }
    for (const emitter of emitters) {
        if (isEventTargetLike(emitter)) {
            emitter[kMaxEventTargetListeners] = count;
            emitter[kMaxEventTargetListenersWarned] = false;
        } else if (typeof emitter?.setMaxListeners === "function") {
            emitter.setMaxListeners(count);
        } else {
            throw invalidArgType("eventTargets", ["EventEmitter", "EventTarget"], emitter);
        }
    }
}

function addAbortListener(signal, listener) {
    if (!isEventTargetLike(signal) || !("aborted" in signal))
        throw invalidArgType("signal", "AbortSignal", signal);
    checkListener(listener);
    if (signal.aborted) Promise.resolve().then(listener);
    else signal.addEventListener("abort", listener, { once: true, [resistStop]: true });
    return {
        __proto__: null,
        [Symbol.dispose]() {
            signal.removeEventListener("abort", listener);
        },
    };
}

EventEmitter.EventEmitter = EventEmitter;
EventEmitter.EventEmitterAsyncResource = EventEmitterAsyncResource;
EventEmitter.init = init;
EventEmitter.usingDomains = false;
Object.defineProperty(EventEmitter, "kMaxEventTargetListeners", {
    value: kMaxEventTargetListeners,
    writable: false,
    enumerable: false,
    configurable: false,
});
Object.defineProperty(EventEmitter, "kMaxEventTargetListenersWarned", {
    value: kMaxEventTargetListenersWarned,
    writable: false,
    enumerable: false,
    configurable: false,
});
EventEmitter.once = once;
EventEmitter.on = on;
EventEmitter.getEventListeners = getEventListeners;
EventEmitter.listenerCount = listenerCount;
EventEmitter.getMaxListeners = getMaxListeners;
EventEmitter.setMaxListeners = setMaxListeners;
EventEmitter.addAbortListener = addAbortListener;

export default EventEmitter;
