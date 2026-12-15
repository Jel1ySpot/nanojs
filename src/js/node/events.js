import { codedError } from "./errors.js";
import { getBuiltin } from "../registry.js";

export const domainState = { active: null };
const errorMonitor = Symbol("events.errorMonitor");
const captureRejectionSymbol = Symbol.for("nodejs.rejection");
const kMaxEventTargetListeners = Symbol("events.maxEventTargetListeners");
const kMaxEventTargetListenersWarned = Symbol("events.maxEventTargetListenersWarned");
const asyncResourceSlot = new WeakMap();
let defaultCaptureRejections = false;

function eventKey(type) {
    return typeof type === "symbol" ? type : String(type);
}

function checkListener(listener) {
    if (typeof listener !== "function") {
        throw codedError(
            "ERR_INVALID_ARG_TYPE",
            'The "listener" argument must be of type function. Received ' +
                (listener === null ? "null" : typeof listener),
            TypeError
        );
    }
}

function validateMaxListeners(count) {
    if (
        count !== Infinity &&
        (typeof count !== "number" || !Number.isInteger(count) || count < 0)
    ) {
        throw codedError(
            "ERR_OUT_OF_RANGE",
            'The value of "count" is out of range. It must be a non-negative integer or Infinity. Received ' +
                String(count),
            RangeError
        );
    }
}

function isEventTargetLike(value) {
    return (
        value !== null &&
        typeof value === "object" &&
        typeof value.addEventListener === "function" &&
        typeof value.removeEventListener === "function" &&
        typeof value.dispatchEvent === "function"
    );
}

function eventsOf(emitter) {
    if (!emitter._events) {
        emitter._events = new Map();
        emitter._eventsCount = 0;
    }
    return emitter._events;
}

function abortError() {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    return error;
}

function scheduleMicrotask(callback) {
    if (typeof queueMicrotask === "function") queueMicrotask(callback);
    else Promise.resolve().then(callback);
}

function nextTick(callback) {
    if (typeof process !== "undefined" && process && typeof process.nextTick === "function") {
        process.nextTick(callback);
    } else {
        scheduleMicrotask(callback);
    }
}

function emitUnhandled(value) {
    if (value instanceof Error) throw value;
    const error = new Error("Unhandled error. (" + String(value) + ")");
    error.code = "ERR_UNHANDLED_ERROR";
    error.context = value;
    throw error;
}

function onceWrapper(emitter, type, listener) {
    function wrapper(...args) {
        emitter.removeListener(type, wrapper);
        return listener.apply(emitter, args);
    }
    wrapper.listener = listener;
    return wrapper;
}

function EventEmitter(options) {
    if (!(this instanceof EventEmitter)) return new EventEmitter(options);
    init.call(this, options);
}

function init(options) {
    // Match Node: only reset state when this instance still shares the
    // prototype's placeholder, so re-initializing a live emitter keeps it.
    if (this._events === undefined || this._events === Object.getPrototypeOf(this)._events) {
        this._events = new Map();
        this._eventsCount = 0;
    }
    if (!this._maxListeners) this._maxListeners = undefined;
    let capture = defaultCaptureRejections;
    if (options && options.captureRejections) {
        if (typeof options.captureRejections !== "boolean") {
            throw codedError(
                "ERR_INVALID_ARG_TYPE",
                'The "options.captureRejections" property must be a boolean',
                TypeError
            );
        }
        capture = options.captureRejections;
    }
    this._captureRejections = capture;
    if (domainState.active) {
        Object.defineProperty(this, "domain", {
            value: domainState.active,
            writable: true,
            configurable: true,
        });
    }
}

// Node exposes these as own prototype properties so `init` can tell a fresh
// instance apart from one that already holds its own event table.
EventEmitter.prototype._events = undefined;
EventEmitter.prototype._eventsCount = 0;
EventEmitter.prototype._maxListeners = undefined;

EventEmitter.prototype.addListener = function addListener(type, listener) {
    checkListener(listener);
    const events = eventsOf(this);
    const key = eventKey(type);
    if (events.has("newListener")) {
        this.emit("newListener", key, listener);
    }
    const list = events.get(key);
    if (list) list.push(listener);
    else {
        events.set(key, [listener]);
        this._eventsCount += 1;
    }
    return this;
};

EventEmitter.prototype.on = EventEmitter.prototype.addListener;

EventEmitter.prototype.prependListener = function prependListener(type, listener) {
    checkListener(listener);
    const events = eventsOf(this);
    const key = eventKey(type);
    if (events.has("newListener")) {
        this.emit("newListener", key, listener);
    }
    const list = events.get(key);
    if (list) list.unshift(listener);
    else {
        events.set(key, [listener]);
        this._eventsCount += 1;
    }
    return this;
};

EventEmitter.prototype.once = function once(type, listener) {
    checkListener(listener);
    return this.on(type, onceWrapper(this, eventKey(type), listener));
};

EventEmitter.prototype.prependOnceListener = function prependOnceListener(type, listener) {
    checkListener(listener);
    return this.prependListener(type, onceWrapper(this, eventKey(type), listener));
};

EventEmitter.prototype.removeListener = function removeListener(type, listener) {
    checkListener(listener);
    const events = eventsOf(this);
    const key = eventKey(type);
    const list = events.get(key);
    if (!list) return this;
    let index = -1;
    for (let cursor = list.length - 1; cursor >= 0; cursor -= 1) {
        if (list[cursor] === listener || list[cursor].listener === listener) {
            index = cursor;
            break;
        }
    }
    if (index < 0) return this;
    const removed = list.splice(index, 1)[0];
    if (list.length === 0) {
        events.delete(key);
        this._eventsCount -= 1;
    }
    if (key !== "removeListener" && events.has("removeListener")) {
        this.emit("removeListener", key, removed.listener || removed);
    }
    return this;
};

EventEmitter.prototype.off = EventEmitter.prototype.removeListener;

EventEmitter.prototype.removeAllListeners = function removeAllListeners(type) {
    const events = eventsOf(this);
    if (type === undefined) {
        for (const key of Array.from(events.keys())) {
            if (key !== "removeListener") this.removeAllListeners(key);
        }
        this.removeAllListeners("removeListener");
        return this;
    }
    const key = eventKey(type);
    const list = events.get(key);
    if (!list) return this;
    for (const listener of list.slice().reverse()) {
        this.removeListener(key, listener.listener || listener);
    }
    return this;
};

function invokeListener(emitter, type, args, listener) {
    const result = listener.apply(emitter, args);
    if (!emitter._captureRejections || result === undefined || result === null) {
        return;
    }
    let then;
    try {
        then = result.then;
    } catch (error) {
        emitter.emit("error", error);
        return;
    }
    if (typeof then !== "function") return;
    try {
        then.call(result, undefined, (error) => {
            if (typeof emitter[captureRejectionSymbol] === "function") {
                emitter[captureRejectionSymbol](error, type, ...args);
                return;
            }
            if (emitter.listenerCount("error") > 0) {
                emitter.emit("error", error);
                return;
            }
            // Match Node: an unhandled captured rejection is reported through
            // the regular uncaught 'error' path, not silently swallowed.
            nextTick(() => {
                const previous = emitter._captureRejections;
                emitter._captureRejections = false;
                try {
                    emitter.emit("error", error);
                } finally {
                    emitter._captureRejections = previous;
                }
            });
        });
    } catch (error) {
        emitter.emit("error", error);
    }
}

EventEmitter.prototype.emit = function emit(type, ...args) {
    const key = eventKey(type);
    const events = eventsOf(this);
    if (key === "error") {
        const monitors = events.get(errorMonitor);
        if (monitors && monitors.length) {
            for (const listener of monitors.slice()) listener.apply(this, args);
        }
        const listeners = events.get("error");
        if (!listeners || listeners.length === 0) {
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
            emitUnhandled(args[0]);
        }
        for (const listener of listeners.slice()) {
            invokeListener(this, key, args, listener);
        }
        return true;
    }
    const listeners = events.get(key);
    if (!listeners || listeners.length === 0) return false;
    for (const listener of listeners.slice()) {
        invokeListener(this, key, args, listener);
    }
    return true;
};

EventEmitter.prototype.listeners = function listeners(type) {
    const list = eventsOf(this).get(eventKey(type));
    if (!list) return [];
    return list.map((listener) => listener.listener || listener);
};

EventEmitter.prototype.rawListeners = function rawListeners(type) {
    const list = eventsOf(this).get(eventKey(type));
    return list ? list.slice() : [];
};

EventEmitter.prototype.listenerCount = function listenerCount(type) {
    const list = eventsOf(this).get(eventKey(type));
    return list ? list.length : 0;
};

EventEmitter.prototype.eventNames = function eventNames() {
    return Array.from(eventsOf(this).keys());
};

EventEmitter.prototype.setMaxListeners = function setMaxListeners(count) {
    validateMaxListeners(count);
    this._maxListeners = count;
    return this;
};

EventEmitter.prototype.getMaxListeners = function getMaxListeners() {
    return this._maxListeners === undefined ? EventEmitter.defaultMaxListeners : this._maxListeners;
};

EventEmitter.defaultMaxListeners = 10;
EventEmitter.errorMonitor = errorMonitor;
EventEmitter.captureRejectionSymbol = captureRejectionSymbol;
Object.defineProperty(EventEmitter, "captureRejections", {
    enumerable: true,
    configurable: true,
    get() {
        return defaultCaptureRejections;
    },
    set(value) {
        if (typeof value !== "boolean") {
            throw codedError(
                "ERR_INVALID_ARG_TYPE",
                'The "EventEmitter.captureRejections" property must be a boolean',
                TypeError
            );
        }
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
        asyncResourceSlot.set(this, new AsyncResource(name, options));
    }

    emit(type, ...args) {
        const resource = asyncResourceSlot.get(this);
        if (!resource) return EventEmitter.prototype.emit.call(this, type, ...args);
        return resource.runInAsyncScope(EventEmitter.prototype.emit, this, type, ...args);
    }

    emitDestroy() {
        const resource = asyncResourceSlot.get(this);
        if (resource) resource.emitDestroy();
    }

    get asyncId() {
        const resource = asyncResourceSlot.get(this);
        return resource ? resource.asyncId() : 0;
    }

    get triggerAsyncId() {
        const resource = asyncResourceSlot.get(this);
        return resource ? resource.triggerAsyncId() : 0;
    }

    get asyncResource() {
        return asyncResourceSlot.get(this) || null;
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

function once(emitter, name, options) {
    const key = eventKey(name);
    const signal = options && options.signal;
    return new Promise((resolve, reject) => {
        if (signal) {
            if (signal.aborted) {
                reject(abortError());
                return;
            }
        }
        function cleanup() {
            emitter.removeListener(key, onEvent);
            if (key !== "error") emitter.removeListener("error", onError);
            if (signal && typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", onAbort);
            }
        }
        function onEvent(...args) {
            cleanup();
            resolve(args);
        }
        function onError(error) {
            cleanup();
            reject(error);
        }
        function onAbort() {
            cleanup();
            reject(abortError());
        }
        emitter.once(key, onEvent);
        if (key !== "error") emitter.once("error", onError);
        if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", onAbort, { once: true });
        }
    });
}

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
    const queue = [];
    const waiters = [];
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
        if (waiters.length) {
            waiters.shift().resolve({ value: args, done: false });
        } else {
            queue.push({ value: args });
        }
    }

    function onError(error) {
        if (finished) return;
        if (waiters.length) waiters.shift().reject(error);
        else queue.push({ error });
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
        failure = abortError();
        removeListeners();
        settleWaiters(undefined, failure);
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
        next() {
            if (queue.length) {
                const item = queue.shift();
                if (item.error) return Promise.reject(item.error);
                return Promise.resolve({ value: item.value, done: false });
            }
            if (failure) return Promise.reject(failure);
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
            queue.length = 0;
            settleWaiters({ value, done: true });
            return Promise.resolve({ value, done: true });
        },
        throw(error) {
            if (!finished) {
                finished = true;
                removeListeners();
            }
            queue.length = 0;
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
    throw codedError(
        "ERR_INVALID_ARG_TYPE",
        'The "emitter" argument must be an instance of EventEmitter or EventTarget',
        TypeError
    );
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
        } else if (typeof emitter.setMaxListeners === "function") {
            emitter.setMaxListeners(count);
        } else {
            throw codedError(
                "ERR_INVALID_ARG_TYPE",
                'The "eventTargets" argument must be an instance of EventEmitter or EventTarget',
                TypeError
            );
        }
    }
}

function addAbortListener(signal, listener) {
    checkListener(listener);
    if (signal.aborted) {
        scheduleMicrotask(listener);
        return {
            dispose() {},
            [Symbol.dispose]() {},
        };
    }
    signal.addEventListener("abort", listener, { once: true });
    const handle = {
        dispose() {
            signal.removeEventListener("abort", listener);
        },
    };
    if (typeof Symbol.dispose === "symbol") {
        handle[Symbol.dispose] = handle.dispose;
    }
    return handle;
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
