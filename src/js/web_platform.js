import runtime from "njs:native/runtime";
import { defineGlobal, lazyGlobal } from "./globals.js";
import { TextDecoder, TextEncoder } from "./text_encoding.js";

// ---------------------------------------------------------------------------
// Event / EventTarget
// ---------------------------------------------------------------------------

const NONE = 0;
const CAPTURING_PHASE = 1;
const AT_TARGET = 2;
const BUBBLING_PHASE = 3;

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
        return false;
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

const dependents = new WeakMap();
class AbortSignal extends EventTarget {
    constructor() {
        super();
        this._aborted = false;
        this._reason = undefined;
        this._onabort = null;
    }

    get aborted() {
        return this._aborted;
    }

    get reason() {
        return this._reason;
    }

    get onabort() {
        return this._onabort;
    }

    set onabort(handler) {
        if (this._onabort) this.removeEventListener("abort", this._onabort);
        this._onabort = typeof handler === "function" ? handler : null;
        if (this._onabort) this.addEventListener("abort", this._onabort);
    }

    throwIfAborted() {
        if (this._aborted) throw this._reason;
    }

    static abort(reason) {
        const controller = new AbortController();
        controller.abort(reason === undefined ? abortError() : reason);
        return controller.signal;
    }

    static timeout(milliseconds) {
        const controller = new AbortController();
        const delay = Number(milliseconds);
        setTimeout(() => controller.abort(timeoutError()), delay)?.unref?.();
        return controller.signal;
    }

    static any(signals) {
        const invalid = (message) =>
            Object.assign(new TypeError(message), { code: "ERR_INVALID_ARG_TYPE" });
        if (typeof signals?.[Symbol.iterator] !== "function")
            throw invalid("signals cannot be converted to sequence.");
        const sources = new Set();
        let index = 0;
        for (const signal of signals) {
            if (!(signal instanceof AbortSignal))
                throw invalid("signals[" + index + "] is not of type AbortSignal.");
            sources.add(signal);
            index++;
        }
        for (const signal of sources) if (signal.aborted) return AbortSignal.abort(signal.reason);
        const result = new AbortSignal();
        for (const signal of sources) {
            let list = dependents.get(signal);
            if (!list) dependents.set(signal, (list = []));
            list.push(new WeakRef(result));
        }
        return result;
    }
}

class AbortController {
    constructor() {
        this.signal = new AbortSignal();
    }

    abort(reason) {
        if (this.signal._aborted) return;
        this.signal._aborted = true;
        this.signal._reason = reason === undefined ? abortError() : reason;
        const queue = [this.signal];
        for (const source of queue) {
            for (const ref of dependents.get(source) ?? []) {
                const target = ref.deref();
                if (!target || target.aborted) continue;
                target._aborted = true;
                target._reason = this.signal.reason;
                queue.push(target);
            }
            dependents.delete(source);
        }
        for (const target of queue) target.dispatchEvent(new Event("abort"));
    }
}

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
