import { validateUint32 } from "./validators.js";
import { codedError } from "./errors.js";
import runtime from "njs:native/runtime";
import nativeTimers from "njs:native/timers";
import { defineGlobal, lazyGlobal } from "./globals.js";
import { TextDecoder, TextEncoder } from "./text_encoding.js";

// ---------------------------------------------------------------------------
// Event / EventTarget
// ---------------------------------------------------------------------------

const NONE = 0;
const CAPTURING_PHASE = 1;
const AT_TARGET = 2;
const BUBBLING_PHASE = 3;

const trustedEvents = new WeakSet();
class Event {
    constructor(type, init = {}) {
        if (arguments.length === 0) throw new TypeError("Event type is required");
        this._type = String(type);
        this._bubbles = Boolean(init.bubbles);
        this._cancelable = Boolean(init.cancelable);
        this._composed = Boolean(init.composed);
        this._target = null;
        this._currentTarget = null;
        this._phase = NONE;
        this._stop = false;
        this._stopImmediate = false;
        this._canceled = false;
        this._dispatching = false;
        this._inPassive = false;
        this._timeStamp = globalThis.performance?.now() ?? Date.now();
    }

    get type() {
        return this._type;
    }
    get target() {
        return this._target;
    }
    get srcElement() {
        return this._target;
    }
    get currentTarget() {
        return this._currentTarget;
    }
    get eventPhase() {
        return this._phase;
    }
    get bubbles() {
        return this._bubbles;
    }
    get cancelable() {
        return this._cancelable;
    }
    get composed() {
        return this._composed;
    }
    get defaultPrevented() {
        return this._canceled;
    }
    get isTrusted() {
        return trustedEvents.has(this);
    }
    get timeStamp() {
        return this._timeStamp;
    }

    preventDefault() {
        if (this._cancelable && !this._inPassive) this._canceled = true;
    }

    stopPropagation() {
        this._stop = true;
    }

    stopImmediatePropagation() {
        this._stop = true;
        this._stopImmediate = true;
    }

    composedPath() {
        return this._target ? [this._target] : [];
    }
}

export const resistStop = Symbol("resistStop");
for (const [key, value] of Object.entries({ NONE, CAPTURING_PHASE, AT_TARGET, BUBBLING_PHASE })) {
    Object.defineProperty(Event, key, { value, enumerable: true });
    Object.defineProperty(Event.prototype, key, { value, enumerable: true });
}

class EventTarget {
    constructor() {
        Object.defineProperty(this, "__listeners", {
            value: new Map(),
            enumerable: false,
            writable: false,
        });
    }

    addEventListener(type, callback, options) {
        type = String(type);
        let capture = false;
        let once = false;
        let passive = false;
        let signal = null;
        if (typeof options === "boolean") {
            capture = options;
        } else if (options && typeof options === "object") {
            capture = Boolean(options.capture);
            once = Boolean(options.once);
            passive = Boolean(options.passive);
            signal = options.signal;
            if (signal !== undefined && !(signal instanceof AbortSignal))
                throw new TypeError("options.signal must be an AbortSignal");
        }
        if (callback == null || signal?.aborted) return;
        if (typeof callback !== "function" && typeof callback !== "object")
            throw new TypeError("event listener must be a function or an object");
        const list = this.__listeners.get(type) || [];
        if (list.some((record) => record.callback === callback && record.capture === capture)) {
            return;
        }
        const record = {
            callback,
            capture,
            once,
            passive,
            signal,
            resistStop: Boolean(options?.[resistStop]),
            abortHandler: null,
            removed: false,
        };
        if (signal && typeof signal.addEventListener === "function") {
            record.abortHandler = () => {
                this.removeEventListener(type, callback, capture);
            };
            signal.addEventListener("abort", record.abortHandler, {
                once: true,
                [resistStop]: true,
            });
        }
        list.push(record);
        this.__listeners.set(type, list);
    }

    removeEventListener(type, callback, options) {
        type = String(type);
        const capture =
            typeof options === "boolean" ? options : Boolean(options && options.capture);
        const list = this.__listeners.get(type);
        if (!list) return;
        const index = list.findIndex(
            (record) => record.callback === callback && record.capture === capture
        );
        if (index < 0) return;
        const record = list[index];
        record.removed = true;
        list.splice(index, 1);
        if (record.signal && record.abortHandler) {
            record.signal.removeEventListener("abort", record.abortHandler);
        }
        if (list.length === 0) this.__listeners.delete(type);
    }

    dispatchEvent(event) {
        if (!(event instanceof Event)) {
            throw new TypeError("dispatchEvent expects an Event");
        }
        if (event._dispatching) {
            const error = new Error("The event is already being dispatched");
            error.name = "InvalidStateError";
            throw error;
        }
        event._target = this;
        event._currentTarget = this;
        event._phase = AT_TARGET;
        event._dispatching = true;
        event._stop = false;
        event._stopImmediate = false;
        const list = (this.__listeners.get(event.type) || []).slice();
        try {
            for (const record of list) {
                if (record.removed || (event._stopImmediate && !record.resistStop)) continue;
                if (record.once) {
                    this.removeEventListener(event.type, record.callback, record.capture);
                }
                event._inPassive = record.passive;
                try {
                    if (typeof record.callback === "function")
                        Reflect.apply(record.callback, this, [event]);
                    else record.callback.handleEvent(event);
                } catch (error) {
                    if (!runtime.node) throw error;
                    process.nextTick(() => {
                        throw error;
                    });
                }
                event._inPassive = false;
            }
            return !event._canceled;
        } finally {
            event._inPassive = false;
            event._currentTarget = null;
            event._phase = NONE;
            event._dispatching = false;
        }
    }
}

// ---------------------------------------------------------------------------
// AbortController / AbortSignal
// ---------------------------------------------------------------------------

const DOM_EXCEPTION_CODES = {
    IndexSizeError: 1,
    HierarchyRequestError: 3,
    WrongDocumentError: 4,
    InvalidCharacterError: 5,
    NoModificationAllowedError: 7,
    NotFoundError: 8,
    NotSupportedError: 9,
    InvalidStateError: 11,
    SyntaxError: 12,
    InvalidModificationError: 13,
    NamespaceError: 14,
    InvalidAccessError: 15,
    TypeMismatchError: 17,
    SecurityError: 18,
    NetworkError: 19,
    AbortError: 20,
    URLMismatchError: 21,
    QuotaExceededError: 22,
    TimeoutError: 23,
    InvalidNodeTypeError: 24,
    DataCloneError: 25,
};

class DOMException extends Error {
    constructor(message = "", name = "Error") {
        const options = name !== null && typeof name === "object" ? name : undefined;
        super(`${message}`, options);
        this.name = String(options ? options.name : name);
    }

    get code() {
        return Object.hasOwn(DOM_EXCEPTION_CODES, this.name) ? DOM_EXCEPTION_CODES[this.name] : 0;
    }
}

function abortError(message = "This operation was aborted") {
    return new DOMException(message, "AbortError");
}

function timeoutError(message = "The operation was aborted due to timeout") {
    return new DOMException(message, "TimeoutError");
}

const constructSignal = Symbol();
const inspect = Symbol.for("nodejs.util.inspect.custom");
const timers = new FinalizationRegistry((timer) => clearTimeout(timer));
function referenceTimer(handle, active) {
    // WinterTC timers use numeric IDs. Node timers expose Timeout objects.
    if (typeof handle === "number") nativeTimers?.timer_set_ref?.(handle, active);
    else if (active) handle?.ref?.();
    else handle?.unref?.();
}
function expireSignal(timer) {
    const target = timer.ref.deref();
    if (target) signalAbort(target, timeoutError());
}
const dependents = new WeakMap();
function unsubscribe({ sources, listener }) {
    const entry = listener.deref();
    if (!entry) return;
    for (const source of sources) dependents.get(source.deref())?.delete(entry);
}
const subscriptions = new FinalizationRegistry(unsubscribe);
let signalAbort;

class AbortSignal extends EventTarget {
    #aborted = false;
    #reason;
    #onabort = null;
    #subscription;
    #timer;
    #timeouts;

    constructor(key) {
        if (key !== constructSignal)
            throw codedError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError);
        super();
    }

    get aborted() {
        return this.#aborted;
    }

    get reason() {
        return this.#reason;
    }

    get onabort() {
        return this.#onabort;
    }

    #handleAbort(event) {
        this.#onabort?.(event);
    }

    set onabort(handler) {
        const wasSet = this.#onabort !== null;
        this.#onabort = typeof handler === "function" ? handler : null;
        if (!wasSet && this.#onabort) this.addEventListener("abort", this.#handleAbort);
        if (wasSet && !this.#onabort) this.removeEventListener("abort", this.#handleAbort);
    }

    throwIfAborted() {
        if (this.#aborted) throw this.#reason;
    }

    [inspect](depth) {
        if (depth !== null && depth < 0) return "[AbortSignal]";
        if (depth === 0) return "AbortSignal [Object]";
        return "AbortSignal { aborted: " + this.#aborted + " }";
    }

    static abort(reason) {
        const signal = new AbortSignal(constructSignal);
        signal.#aborted = true;
        signal.#reason = reason === undefined ? abortError() : reason;
        return signal;
    }

    static timeout(milliseconds) {
        validateUint32(milliseconds, "delay");
        const signal = new AbortSignal(constructSignal);
        const timer = { ref: new WeakRef(signal) };
        signal.#timer = timer;
        const handle = setTimeout(expireSignal, milliseconds, timer);
        timer.handle = handle;
        referenceTimer(handle, false);
        timers.register(signal, handle, timer);
        return signal;
    }

    // A timer or a source should retain a dependent only while there is
    // an abort listener to notify.
    #updateRetention() {
        if (this.#aborted) return;
        const active = this.__listeners.has("abort") ? this : undefined;
        if (this.#timer) this.#updateTimer();
        const listener = this.#subscription?.listener.deref();
        if (listener && listener.active !== active) {
            listener.active = active;
            for (const source of this.#timeouts ?? []) source.#updateTimer();
        }
    }

    #updateTimer() {
        const timer = this.#timer;
        if (!timer) return;
        let observed = this.__listeners.has("abort");
        if (!observed) {
            for (const dependent of dependents.get(this) ?? []) {
                if (dependent.active) {
                    observed = true;
                    break;
                }
            }
        }
        if (observed === !!timer.active) return;
        timer.active = observed ? this : undefined;
        referenceTimer(timer.handle, observed);
    }

    addEventListener(...args) {
        super.addEventListener(...args);
        this.#updateRetention();
    }

    removeEventListener(...args) {
        super.removeEventListener(...args);
        this.#updateRetention();
    }

    static any(signals) {
        const invalid = (message) => codedError("ERR_INVALID_ARG_TYPE", message, TypeError);
        if (typeof signals?.[Symbol.iterator] !== "function")
            throw invalid("signals cannot be converted to sequence.");
        const sources = new Set();
        let index = 0;
        let aborted;
        for (const signal of signals) {
            if (!(signal instanceof AbortSignal) || !(#aborted in signal))
                throw invalid("signals[" + index + "] is not of type AbortSignal.");
            if (signal.#aborted) aborted ??= signal;
            else if (signal.#subscription) {
                // Subscribe to the original sources. An intermediate composite
                // may be collected as soon as this call returns.
                for (const ref of signal.#subscription.sources) {
                    const source = ref.deref();
                    if (source) sources.add(source);
                }
            } else sources.add(signal);
            index++;
        }
        if (aborted) return AbortSignal.abort(aborted.#reason);
        const result = new AbortSignal(constructSignal);
        const listener = { ref: new WeakRef(result) };
        const refs = [];
        for (const source of sources) {
            let list = dependents.get(source);
            if (!list) dependents.set(source, (list = new Set()));
            list.add(listener);
            if (source.#timer) (result.#timeouts ??= []).push(source);
            refs.push(new WeakRef(source));
        }
        // Keep only weak edges in the registry. The registration itself is
        // the removal token so it survives collection of the composite.
        const subscription = { sources: refs, listener: new WeakRef(listener) };
        result.#subscription = subscription;
        if (refs.length) subscriptions.register(result, subscription, subscription);
        return result;
    }

    static {
        signalAbort = (signal, reason) => {
            if (signal.#aborted) return;
            if (reason === undefined) reason = abortError();
            const queue = [signal];
            for (const listener of dependents.get(signal) ?? []) {
                const target = listener.ref.deref();
                if (target && !target.#aborted) queue.push(target);
            }
            dependents.delete(signal);
            for (const target of queue) {
                target.#aborted = true;
                target.#reason = reason;
                if (target.#timer) {
                    timers.unregister(target.#timer);
                    target.#timer = undefined;
                }
                if (target.#subscription) {
                    subscriptions.unregister(target.#subscription);
                    unsubscribe(target.#subscription);
                    for (const source of target.#timeouts ?? []) source.#updateTimer();
                    target.#subscription = target.#timeouts = undefined;
                }
            }
            for (const target of queue) {
                const event = new Event("abort");
                trustedEvents.add(event);
                target.dispatchEvent(event);
            }
        };
    }
}

class AbortController {
    #signal = new AbortSignal(constructSignal);

    get signal() {
        return this.#signal;
    }

    abort(reason) {
        signalAbort(this.#signal, reason);
    }

    [inspect](depth) {
        if (depth !== null && depth < 0) return "AbortController {}";
        if (depth === 0) return "AbortController [Object]";
        const signal = this.#signal[inspect](depth === null ? null : depth === 1 ? -1 : depth - 1);
        return "AbortController { signal: " + signal + " }";
    }
}

for (const ctor of [AbortController, AbortSignal])
    Object.defineProperty(ctor.prototype, Symbol.toStringTag, {
        value: ctor.name,
        configurable: true,
    });

export default Object.freeze({
    Event,
    EventTarget,
    AbortController,
    AbortSignal,
    DOMException,
    TextEncoder,
    TextDecoder,
});

export const cryptoKeyStates = new WeakMap();
export function isCryptoKey(value) {
    return cryptoKeyStates.has(value);
}

defineGlobal("DOMException", DOMException);
lazyGlobal("structuredClone", () => runtime.load("structured_clone.js").structuredClone, true);
for (const name of ["Crypto", "CryptoKey", "SubtleCrypto", "crypto"]) {
    lazyGlobal(name, () => runtime.load("webcrypto.js")[name], runtime.node && name === "crypto");
}

export function listenForAbort(signal, listener) {
    if (signal.aborted) Promise.resolve().then(listener);
    else signal.addEventListener("abort", listener, { once: true, [resistStop]: true });
    return {
        __proto__: null,
        [Symbol.dispose]() {
            signal.removeEventListener("abort", listener);
        },
    };
}
