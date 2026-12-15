import runtime from "njs:native/runtime";
import { defineGlobal, lazyGlobal } from "./globals.js";
import native from "njs:native/codec";
import codec from "./codec.js";
// Shared constructors captured during Node and WinterTC bootstrap.
// ---------------------------------------------------------------------------
// TextEncoder / TextDecoder
// ---------------------------------------------------------------------------

class TextEncoder {
    get encoding() {
        return "utf-8";
    }

    encode(input = "") {
        return native.encode(String(input));
    }

    encodeInto(source, destination) {
        source = String(source);
        const view = codec.asUint8Array(destination);
        if (!view) throw new TypeError("encodeInto expects a Uint8Array destination");
        const encoded = native.encode(source);
        if (encoded.length <= view.length) {
            view.set(encoded);
            return { read: source.length, written: encoded.length };
        }
        let read = 0;
        let written = 0;
        for (const character of source) {
            const bytes = native.encode(character);
            if (written + bytes.length > view.length) break;
            view.set(bytes, written);
            written += bytes.length;
            read += character.length;
        }
        return { read, written };
    }
}

const UTF8_LABELS = new Set([
    "utf-8",
    "utf8",
    "unicode-1-1-utf-8",
    "unicode11utf8",
    "unicode20utf8",
    "x-unicode20utf8",
]);

function utf8IncompleteTail(bytes) {
    if (bytes.length === 0) return 0;
    let index = bytes.length - 1;
    while (index >= 0 && (bytes[index] & 0xc0) === 0x80) index -= 1;
    if (index < 0) return 0;
    const lead = bytes[index];
    let needed = 0;
    if ((lead & 0x80) === 0) needed = 1;
    else if ((lead & 0xe0) === 0xc0) needed = 2;
    else if ((lead & 0xf0) === 0xe0) needed = 3;
    else if ((lead & 0xf8) === 0xf0) needed = 4;
    else return 0;
    const available = bytes.length - index;
    return available < needed ? available : 0;
}

class TextDecoder {
    constructor(label = "utf-8", options = {}) {
        const normalized = String(label).trim().toLowerCase();
        if (!UTF8_LABELS.has(normalized)) {
            throw new RangeError("TextDecoder label is not supported: " + label);
        }
        this._encoding = "utf-8";
        this._fatal = Boolean(options.fatal);
        this._ignoreBOM = Boolean(options.ignoreBOM);
        this._pending = new Uint8Array(0);
        this._started = false;
    }

    get encoding() {
        return this._encoding;
    }

    get fatal() {
        return this._fatal;
    }

    get ignoreBOM() {
        return this._ignoreBOM;
    }

    decode(input, options = {}) {
        const stream = Boolean(options && options.stream);
        let incoming = new Uint8Array(0);
        if (input !== undefined && input !== null) {
            const view = codec.asUint8Array(input);
            if (!view) throw new TypeError("TextDecoder.decode expects an ArrayBuffer or view");
            incoming = view;
        }
        let bytes;
        if (this._pending.length > 0) {
            bytes = new Uint8Array(this._pending.length + incoming.length);
            bytes.set(this._pending, 0);
            bytes.set(incoming, this._pending.length);
        } else {
            bytes = incoming;
        }
        let split = 0;
        if (stream) {
            split = utf8IncompleteTail(bytes);
        }
        const complete = split === 0 ? bytes : bytes.subarray(0, bytes.length - split);
        this._pending = split === 0 ? new Uint8Array(0) : bytes.slice(bytes.length - split);
        if (!stream) {
            // A non-streaming call ends this decoder's current stream.
            this._pending = new Uint8Array(0);
        }
        if (complete.length === 0) {
            if (!stream) this._started = false;
            return "";
        }
        const ignoreBOM = this._ignoreBOM || this._started;
        const text = native.decode(complete, this._fatal, ignoreBOM);
        if (stream) this._started = true;
        else this._started = false;
        return text;
    }
}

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

Event.NONE = NONE;
Event.CAPTURING_PHASE = CAPTURING_PHASE;
Event.AT_TARGET = AT_TARGET;
Event.BUBBLING_PHASE = BUBBLING_PHASE;
Event.prototype.NONE = NONE;
Event.prototype.CAPTURING_PHASE = CAPTURING_PHASE;
Event.prototype.AT_TARGET = AT_TARGET;
Event.prototype.BUBBLING_PHASE = BUBBLING_PHASE;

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
        if (callback === null || callback === undefined) return;
        if (typeof callback !== "function" && typeof callback.handleEvent !== "function") {
            throw new TypeError("event listener must be a function or an object with handleEvent");
        }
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
            signal = options.signal || null;
        }
        if (signal && signal.aborted) return;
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
            abortHandler: null,
            removed: false,
        };
        if (signal && typeof signal.addEventListener === "function") {
            record.abortHandler = () => {
                this.removeEventListener(type, callback, capture);
            };
            signal.addEventListener("abort", record.abortHandler, { once: true });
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
                if (record.removed) continue;
                if (record.once) {
                    this.removeEventListener(event.type, record.callback, record.capture);
                }
                event._inPassive = record.passive;
                if (typeof record.callback === "function") {
                    record.callback.call(this, event);
                } else {
                    record.callback.handleEvent(event);
                }
                event._inPassive = false;
                if (event._stopImmediate) break;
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
        super(String(message));
        this.name = String(name);
    }

    get code() {
        return DOM_EXCEPTION_CODES[this.name] || 0;
    }
}

function abortError(message = "This operation was aborted") {
    return new DOMException(message, "AbortError");
}

function timeoutError(message = "The operation was aborted due to timeout") {
    return new DOMException(message, "TimeoutError");
}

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
        setTimeout(() => controller.abort(timeoutError()), delay);
        return controller.signal;
    }

    static any(signals) {
        const controller = new AbortController();
        for (const signal of signals) {
            if (!(signal instanceof AbortSignal)) {
                throw new TypeError("AbortSignal.any expects AbortSignal instances");
            }
            if (signal.aborted) {
                controller.abort(signal.reason);
                break;
            }
            signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
        }
        return controller.signal;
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
        this.signal.dispatchEvent(new Event("abort"));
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
    lazyGlobal(name, () => runtime.load("webcrypto.js")[name]);
}
