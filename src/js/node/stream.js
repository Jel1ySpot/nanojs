(function bootstrapNodeStream() {
"use strict";

// Node-compatible subset of node:stream built on the shared node:events
// EventEmitter and node:buffer Buffer. Everything is single-threaded: the
// callbacks deferred through process.nextTick/microtasks are run by nanojs's
// job queue. No native handle is involved, so this module also works in node
// builds without async-io.

if (typeof globalThis.__njs_register_builtin !== "function") {
    throw new Error("nanojs:node:stream requires the built-in registry");
}

const getBuiltin = typeof globalThis.__njs_get_builtin === "function"
    ? globalThis.__njs_get_builtin
    : null;
const registerBuiltin = globalThis.__njs_register_builtin;
const codec = globalThis.__njs_codec || null;

// ---------------------------------------------------------------------------
// Default high water marks
// ---------------------------------------------------------------------------

// Node 24 defaults: 64 KiB for byte streams and 16 objects for object mode.
// Both values are process-wide so setDefaultHighWaterMark() is observable by
// streams created afterwards.
const DEFAULT_HIGH_WATER_MARK = { byte: 65536, object: 16 };

function getDefaultHighWaterMark(objectMode) {
    return objectMode ? DEFAULT_HIGH_WATER_MARK.object : DEFAULT_HIGH_WATER_MARK.byte;
}

function setDefaultHighWaterMark(objectMode, value) {
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 0) {
        throw streamError(
            "ERR_OUT_OF_RANGE",
            "The value of \"value\" is out of range. It must be a non-negative integer. Received " +
                String(value),
            RangeError,
        );
    }
    if (objectMode) DEFAULT_HIGH_WATER_MARK.object = limit;
    else DEFAULT_HIGH_WATER_MARK.byte = limit;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

const nextTick = (function () {
    if (typeof process !== "undefined" && process && typeof process.nextTick === "function") {
        return function schedule(callback, ...args) {
            process.nextTick(callback, ...args);
        };
    }
    if (typeof queueMicrotask === "function") {
        return function schedule(callback, ...args) {
            queueMicrotask(() => callback(...args));
        };
    }
    return function schedule(callback, ...args) {
        Promise.resolve().then(() => callback(...args));
    };
})();

// ---------------------------------------------------------------------------
// Buffer helpers
// ---------------------------------------------------------------------------

let BufferCtor = typeof globalThis.Buffer === "function" ? globalThis.Buffer : null;
if (getBuiltin) {
    try {
        const bufferModule = getBuiltin("node:buffer");
        if (bufferModule && typeof bufferModule.Buffer === "function") {
            BufferCtor = bufferModule.Buffer;
        }
    } catch (_) {
        // node:buffer is expected to exist in node builds; the fallback below
        // keeps this script usable while modules are loaded in isolation.
    }
}

function isBuffer(value) {
    if (BufferCtor && typeof BufferCtor.isBuffer === "function") return BufferCtor.isBuffer(value);
    return value instanceof Uint8Array;
}

function toBufferView(value) {
    if (isBuffer(value)) return value;
    if (value instanceof ArrayBuffer) {
        return BufferCtor ? BufferCtor.from(value) : new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
        if (BufferCtor) {
            return BufferCtor.from(value.buffer, value.byteOffset, value.byteLength);
        }
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw invalidArgType("chunk", ["string", "Buffer", "Uint8Array"], value);
}

function allocBytes(size) {
    if (BufferCtor) {
        if (typeof BufferCtor.allocUnsafe === "function") return BufferCtor.allocUnsafe(size);
        return BufferCtor.alloc(size);
    }
    return new Uint8Array(size);
}

function concatBytes(parts, total) {
    if (BufferCtor && typeof BufferCtor.concat === "function") {
        return BufferCtor.concat(parts, total);
    }
    const output = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        output.set(part, offset);
        offset += part.length;
    }
    return output;
}

function sliceBytes(bytes, start, end) {
    if (typeof bytes.subarray === "function") return bytes.subarray(start, end);
    return bytes.slice(start, end);
}

function byteLengthOf(text, encoding) {
    if (codec) return codec.encodeString(text, encoding).length;
    if (BufferCtor) return BufferCtor.byteLength(text, encoding);
    return text.length;
}

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

function normalizeEncoding(label) {
    if (codec) return codec.normalizeEncoding(label);
    if (label === undefined || label === null) return "utf8";
    const value = String(label).toLowerCase().replace(/[_\s]/g, "-");
    switch (value) {
        case "utf8":
        case "utf-8":
            return "utf8";
        case "utf16le":
        case "utf-16le":
        case "ucs2":
        case "ucs-2":
            return "utf16le";
        case "latin1":
        case "binary":
            return "latin1";
        case "ascii":
            return "ascii";
        case "hex":
            return "hex";
        case "base64":
            return "base64";
        case "base64url":
            return "base64url";
        default:
            throw streamError("ERR_UNKNOWN_ENCODING", "Unknown encoding: " + label, TypeError);
    }
}

function encodeText(text, encoding) {
    if (codec) return codec.encodeString(text, encoding);
    if (BufferCtor) return BufferCtor.from(text, encoding);
    const output = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index += 1) output[index] = text.charCodeAt(index) & 0xff;
    return output;
}

function encodeChunk(text, encoding) {
    return toBufferView(encodeText(text, encoding));
}

function decodeBytes(bytes, encoding) {
    if (codec) return codec.decodeBytes(bytes, encoding);
    if (BufferCtor) return BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(encoding);
    let text = "";
    for (const byte of bytes) text += String.fromCharCode(byte);
    return text;
}

function utf8IncompleteLength(bytes) {
    let index = bytes.length - 1;
    let continuation = 0;
    while (index >= 0 && (bytes[index] & 0xc0) === 0x80) {
        continuation += 1;
        index -= 1;
    }
    if (index < 0) return continuation > 3 ? 0 : bytes.length;
    const lead = bytes[index];
    let needed;
    if (lead < 0x80) needed = 1;
    else if (lead >= 0xc2 && lead <= 0xdf) needed = 2;
    else if (lead >= 0xe0 && lead <= 0xef) needed = 3;
    else if (lead >= 0xf0 && lead <= 0xf4) needed = 4;
    else return 0;
    const available = bytes.length - index;
    return available < needed ? available : 0;
}

function createDecoder(encoding) {
    let pending = null;
    function write(chunk) {
        if (typeof chunk === "string") return chunk;
        let bytes = chunk;
        if (pending && pending.length) bytes = concatBytes([pending, bytes], pending.length + bytes.length);
        pending = null;
        let cut = 0;
        if (encoding === "utf8") {
            cut = utf8IncompleteLength(bytes);
        } else if (encoding === "utf16le") {
            cut = bytes.length % 2;
        } else if (encoding === "hex") {
            cut = bytes.length % 2;
        } else if (encoding === "base64" || encoding === "base64url") {
            cut = bytes.length % 3;
        }
        if (cut > 0) {
            pending = sliceBytes(bytes, bytes.length - cut);
            bytes = sliceBytes(bytes, 0, bytes.length - cut);
        }
        if (bytes.length === 0) return "";
        return decodeBytes(bytes, encoding);
    }
    function end() {
        if (!pending) return "";
        const output = decodeBytes(pending, encoding);
        pending = null;
        return output;
    }
    return { write, end };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function streamError(code, message, Type) {
    const Constructor = Type || Error;
    const error = new Constructor(message);
    error.code = code;
    return error;
}

function invalidArgType(name, expected, actual) {
    const expectedText = Array.isArray(expected) ? expected.join(" or ") : expected;
    let actualText;
    try {
        actualText = actual === null ? "null" : typeof actual;
    } catch (_) {
        actualText = "value";
    }
    return streamError(
        "ERR_INVALID_ARG_TYPE",
        "The \"" + name + "\" argument must be of type " + expectedText +
            ". Received " + actualText,
        TypeError,
    );
}

function destroyedError() {
    return streamError("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed");
}

function prematureCloseError() {
    return streamError("ERR_STREAM_PREMATURE_CLOSE", "Premature close");
}

function abortError() {
    const error = streamError("ABORT_ERR", "The operation was aborted");
    error.name = "AbortError";
    return error;
}

function isArrayBufferView(value) {
    return typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(value);
}

function isUint8Array(value) {
    return typeof Uint8Array !== "undefined" && value instanceof Uint8Array;
}

function uint8ArrayToBuffer(value) {
    if (!isUint8Array(value)) {
        throw invalidArgType("value", "Uint8Array", value);
    }
    if (BufferCtor && typeof BufferCtor.from === "function") {
        return BufferCtor.from(value.buffer, value.byteOffset, value.byteLength);
    }
    return value;
}

function streamErrored(stream) {
    if (!stream) return null;
    const readableState = stream._readableState;
    const writableState = stream._writableState;
    if (readableState && readableState.errored) return readableState.errored;
    if (writableState && writableState.errored) return writableState.errored;
    return stream._destroyError || null;
}

// Restore a destroyed stream so objects can be reused by adapters (Node's
// `_undestroy()` is public for old-style stream wrappers).
function undestroyStream(stream) {
    stream._destroyCalled = false;
    stream._destroyError = null;
    stream._closed = false;
    stream._errorEmitted = false;
    if (stream._readableState) {
        stream._readableState.destroyed = false;
        stream._readableState.errored = null;
        stream._readableState.closed = false;
    }
    if (stream._writableState) {
        stream._writableState.destroyed = false;
        stream._writableState.errored = null;
        stream._writableState.closed = false;
    }
    return stream;
}

// ---------------------------------------------------------------------------
// EventEmitter base
// ---------------------------------------------------------------------------

let EventEmitter = null;
if (getBuiltin) {
    try {
        const eventsModule = getBuiltin("node:events");
        if (eventsModule && typeof eventsModule.EventEmitter === "function") {
            EventEmitter = eventsModule.EventEmitter;
        }
    } catch (_) {
        // Fall back to the compatible emitter below when node:events has not
        // been registered yet (isolated loading, partial builds).
    }
}

function emitterEvents(target) {
    if (!target._events) {
        target._events = Object.create(null);
        target._eventsCount = 0;
    }
    return target._events;
}

function checkListener(listener) {
    if (typeof listener !== "function") {
        throw streamError(
            "ERR_INVALID_ARG_TYPE",
            "The \"listener\" argument must be of type function. Received " + typeof listener,
            TypeError,
        );
    }
}

function addListener(target, type, listener, prepend) {
    checkListener(listener);
    const events = emitterEvents(target);
    const existing = events[type];
    if (!existing) {
        events[type] = listener;
        target._eventsCount = (target._eventsCount || 0) + 1;
    } else if (typeof existing === "function") {
        events[type] = prepend ? [listener, existing] : [existing, listener];
    } else if (prepend) {
        existing.unshift(listener);
    } else {
        existing.push(listener);
    }
    return target;
}

function onceWrapper(target, type, listener) {
    function wrapper(...args) {
        target.removeListener(type, wrapper);
        return listener.apply(target, args);
    }
    wrapper.listener = listener;
    return wrapper;
}

class FallbackEmitter {
    on(type, listener) {
        return addListener(this, type, listener, false);
    }
    addListener(type, listener) {
        return addListener(this, type, listener, false);
    }
    prependListener(type, listener) {
        return addListener(this, type, listener, true);
    }
    once(type, listener) {
        checkListener(listener);
        return addListener(this, type, onceWrapper(this, type, listener), false);
    }
    prependOnceListener(type, listener) {
        checkListener(listener);
        return addListener(this, type, onceWrapper(this, type, listener), true);
    }
    off(type, listener) {
        return this.removeListener(type, listener);
    }
    removeListener(type, listener) {
        checkListener(listener);
        const events = emitterEvents(this);
        const existing = events[type];
        if (!existing) return this;
        if (existing === listener || existing.listener === listener) {
            delete events[type];
            this._eventsCount = Math.max(0, (this._eventsCount || 1) - 1);
            return this;
        }
        if (Array.isArray(existing)) {
            for (let index = existing.length - 1; index >= 0; index -= 1) {
                if (existing[index] === listener || existing[index].listener === listener) {
                    existing.splice(index, 1);
                    break;
                }
            }
            if (existing.length === 0) {
                delete events[type];
                this._eventsCount = Math.max(0, (this._eventsCount || 1) - 1);
            } else if (existing.length === 1) {
                events[type] = existing[0];
            }
        }
        return this;
    }
    removeAllListeners(type) {
        const events = emitterEvents(this);
        if (type === undefined) {
            this._events = Object.create(null);
            this._eventsCount = 0;
        } else if (events[type] !== undefined) {
            delete events[type];
            this._eventsCount = Math.max(0, (this._eventsCount || 1) - 1);
        }
        return this;
    }
    emit(type, ...args) {
        const events = emitterEvents(this);
        const handler = events[type];
        if (handler === undefined) {
            if (type === "error") {
                const error = args[0];
                throw error instanceof Error ? error : new Error("Unhandled error event");
            }
            return false;
        }
        if (typeof handler === "function") {
            handler.apply(this, args);
        } else {
            const copy = handler.slice();
            for (const listener of copy) listener.apply(this, args);
        }
        return true;
    }
    listenerCount(type) {
        const events = emitterEvents(this);
        const existing = events[type];
        if (existing === undefined) return 0;
        return typeof existing === "function" ? 1 : existing.length;
    }
    listeners(type) {
        const events = emitterEvents(this);
        const existing = events[type];
        if (existing === undefined) return [];
        if (typeof existing === "function") return [existing];
        return existing.map((listener) => listener.listener || listener);
    }
    rawListeners(type) {
        const events = emitterEvents(this);
        const existing = events[type];
        if (existing === undefined) return [];
        return typeof existing === "function" ? [existing] : existing.slice();
    }
    eventNames() {
        return Object.keys(emitterEvents(this));
    }
    setMaxListeners(value) {
        this._maxListeners = Number(value);
        return this;
    }
    getMaxListeners() {
        return this._maxListeners === undefined ? 10 : this._maxListeners;
    }
}

const emitterPrototype = EventEmitter && EventEmitter.prototype
    ? EventEmitter.prototype
    : FallbackEmitter.prototype;

function initEmitter(target) {
    if (EventEmitter) {
        try {
            EventEmitter.call(target);
        } catch (_) {
            // ES class constructors cannot be called; seed the public fields
            // from a constructed instance below.
        }
        if (!target._events) {
            try {
                const template = new EventEmitter();
                for (const key of Object.keys(template)) target[key] = template[key];
            } catch (_) {
                // The fallback fields below still make common emitters work.
            }
        }
    }
    if (!target._events) {
        target._events = Object.create(null);
        target._eventsCount = 0;
    }
    if (target._eventsCount === undefined) target._eventsCount = 0;
}

const baseOn = typeof emitterPrototype.on === "function"
    ? emitterPrototype.on
    : emitterPrototype.addListener;
const baseOnce = typeof emitterPrototype.once === "function"
    ? emitterPrototype.once
    : function onceFallback(type, listener) {
        checkListener(listener);
        return addListener(this, type, onceWrapper(this, type, listener), false);
    };
const baseRemoveListener = typeof emitterPrototype.removeListener === "function"
    ? emitterPrototype.removeListener
    : function removeFallback(type, listener) {
        return FallbackEmitter.prototype.removeListener.call(this, type, listener);
    };

// ---------------------------------------------------------------------------
// Stream base
// ---------------------------------------------------------------------------

function Stream(options) {
    if (!(this instanceof Stream)) return new Stream(options);
    initEmitter(this);
    this._readableState = null;
    this._writableState = null;
    this._closed = false;
    this._destroyCalled = false;
    this._destroyError = null;
    this._errorEmitted = false;
}

Stream.prototype = Object.create(emitterPrototype);
Stream.prototype.constructor = Stream;

Object.defineProperties(Stream.prototype, {
    readable: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._readableState;
            return Boolean(state && !state.destroyed && !state.endEmitted);
        },
    },
    writable: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._writableState;
            return Boolean(state && !state.destroyed && !state.ending);
        },
    },
    destroyed: {
        enumerable: true,
        configurable: true,
        get() {
            return this._destroyCalled === true ||
                Boolean(this._readableState && this._readableState.destroyed) ||
                Boolean(this._writableState && this._writableState.destroyed);
        },
    },
    closed: {
        enumerable: true,
        configurable: true,
        get() {
            return this._closed === true;
        },
    },
});

Stream.prototype._destroy = function _destroy(error, callback) {
    callback(error);
};

Stream.prototype.destroy = function destroy(error) {
    const stream = this;
    if (stream._destroyCalled) return stream;
    stream._destroyCalled = true;
    stream._destroyError = error || null;

    const readableState = stream._readableState;
    const writableState = stream._writableState;

    if (readableState) {
        readableState.destroyed = true;
        readableState.closed = true;
        readableState.errored = error || null;
        readableState.flowing = false;
        readableState.buffer = [];
        readableState.length = 0;
        if (readableState.pipes && readableState.pipes.length) stream.unpipe();
    }
    if (writableState) {
        writableState.destroyed = true;
        writableState.closed = true;
        writableState.errored = error || null;
        const inFlight = writableState.writing;
        const pending = writableState.buffer.splice(0);
        writableState.length = 0;
        for (let index = 0; index < pending.length; index += 1) {
            const entry = pending[index];
            entry.done = true;
            if (!entry.callback) continue;
            const entryError = index === 0 && inFlight
                ? (error || destroyedError())
                : destroyedError();
            nextTick(entry.callback, entryError);
        }
    }

    let finished = false;
    const complete = (destroyError) => {
        if (finished) return;
        finished = true;
        const finalError = destroyError || error || null;
        if (finalError) {
            stream._destroyError = finalError;
            if (readableState) readableState.errored = finalError;
            if (writableState) writableState.errored = finalError;
        }
        nextTick(() => {
            let failure = null;
            if (finalError && !stream._errorEmitted) {
                stream._errorEmitted = true;
                try {
                    stream.emit("error", finalError);
                } catch (thrown) {
                    failure = thrown;
                }
            }
            // Node emits error and close in the same tick. A close listener
            // attached from the error handler is registered before emitClose
            // runs, so it still observes the event.
            try {
                emitClose(stream);
            } catch (thrown) {
                failure = failure || thrown;
            }
            if (failure) throw failure;
        });
    };

    try {
        stream._destroy(error, complete);
    } catch (caught) {
        complete(caught);
    }
    return stream;
};

function emitClose(stream) {
    if (stream._closed) return;
    stream._closed = true;
    if (stream._readableState) stream._readableState.closed = true;
    if (stream._writableState) stream._writableState.closed = true;
    const state = stream._readableState || stream._writableState;
    if (!state || state.emitClose !== false) {
        stream.emit("close");
    }
}

function maybeAutoDestroy(stream) {
    const readableState = stream._readableState;
    const writableState = stream._writableState;
    const readDone = !readableState ||
        (readableState.endEmitted && readableState.length === 0);
    const writeDone = !writableState ||
        (writableState.finished && writableState.finishEmitted);
    if (readDone && writeDone) {
        const state = readableState || writableState;
        if (state && state.autoDestroy !== false && !stream._destroyCalled) {
            stream.destroy();
        }
    }
}

// ---------------------------------------------------------------------------
// Readable
// ---------------------------------------------------------------------------

function ReadableState(options) {
    options = options || {};
    const objectMode = Boolean(options.objectMode || options.readableObjectMode);
    let highWaterMark = options.highWaterMark;
    if (highWaterMark === undefined) highWaterMark = options.readableHighWaterMark;
    if (highWaterMark === undefined) highWaterMark = getDefaultHighWaterMark(objectMode);
    highWaterMark = Math.floor(Number(highWaterMark));
    if (!Number.isFinite(highWaterMark) || highWaterMark < 0) highWaterMark = getDefaultHighWaterMark(objectMode);

    this.objectMode = objectMode;
    this.highWaterMark = highWaterMark;
    this.buffer = [];
    this.length = 0;
    this.pipes = [];
    this.flowing = null;
    this.readableListening = false;
    this.ended = false;
    this.endEmitted = false;
    this.endScheduled = false;
    this.reading = false;
    this.sync = false;
    this.emittedReadable = false;
    this.flowScheduled = false;
    this.destroyed = false;
    this.emitClose = options.emitClose !== false;
    this.autoDestroy = options.autoDestroy !== false;
    this.encoding = null;
    this.decoder = null;
    this.didRead = false;
    this.dataEmitted = false;
    this.errored = null;
    this.closed = false;
    this.writable = true;
}

function initReadable(stream, options) {
    const state = new ReadableState(options);
    stream._readableState = state;
    if (options && typeof options.read === "function") stream._read = options.read;
    else if (typeof stream._read !== "function") stream._read = function _read() {};
    if (options && typeof options.destroy === "function") stream._destroy = options.destroy;
    if (options && options.encoding) stream.setEncoding(options.encoding);
}

function Readable(options) {
    if (!(this instanceof Readable)) return new Readable(options);
    Stream.call(this, options);
    initReadable(this, options);
}

Readable.prototype = Object.create(Stream.prototype);
Readable.prototype.constructor = Readable;

Object.defineProperties(Readable.prototype, {
    readableHighWaterMark: {
        enumerable: true,
        configurable: true,
        get() {
            return this._readableState ? this._readableState.highWaterMark : 0;
        },
    },
    readableLength: {
        enumerable: true,
        configurable: true,
        get() {
            return this._readableState ? this._readableState.length : 0;
        },
    },
    readableObjectMode: {
        enumerable: true,
        configurable: true,
        get() {
            return Boolean(this._readableState && this._readableState.objectMode);
        },
    },
    readableEnded: {
        enumerable: true,
        configurable: true,
        get() {
            return Boolean(this._readableState && this._readableState.endEmitted);
        },
    },
    readableFlowing: {
        enumerable: true,
        configurable: true,
        get() {
            return this._readableState ? this._readableState.flowing : null;
        },
    },
    readableEncoding: {
        enumerable: true,
        configurable: true,
        get() {
            return this._readableState ? this._readableState.encoding : null;
        },
    },
    readable: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._readableState;
            return Boolean(state && !state.destroyed && !state.endEmitted);
        },
    },
    readableAborted: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._readableState;
            if (!state) return false;
            return Boolean((state.destroyed || this._destroyCalled) && !state.endEmitted);
        },
    },
    readableDidRead: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._readableState;
            return Boolean(state && (state.didRead || state.dataEmitted));
        },
    },
    readableBuffer: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._readableState;
            if (!state) return [];
            return state.buffer.map((entry) => entry.chunk);
        },
    },
    errored: {
        enumerable: true,
        configurable: true,
        get() {
            return streamErrored(this);
        },
    },
    closed: {
        enumerable: true,
        configurable: true,
        get() {
            return this._closed === true ||
                Boolean(this._readableState && this._readableState.closed);
        },
    },
    destroyed: {
        enumerable: true,
        configurable: true,
        get() {
            return this._destroyCalled === true ||
                Boolean(this._readableState && this._readableState.destroyed);
        },
    },
});

Readable.prototype._read = function _readNotImplemented() {
    throw streamError(
        "ERR_METHOD_NOT_IMPLEMENTED",
        "The _read() method is not implemented",
    );
};

Readable.prototype._destroy = function _destroyReadable(error, callback) {
    callback(error);
};

Readable.prototype.destroy = function destroy(error) {
    return Stream.prototype.destroy.call(this, error);
};

Readable.prototype._undestroy = function _undestroy() {
    return undestroyStream(this);
};

function maybeRead(stream) {
    const state = stream._readableState;
    if (!state || state.destroyed || state.ended || state.reading) return;
    state.reading = true;
    state.sync = true;
    try {
        stream._read(state.highWaterMark);
    } catch (error) {
        state.reading = false;
        state.sync = false;
        stream.destroy(error);
        return;
    }
    state.sync = false;
}

function countStreamListeners(target, type) {
    if (typeof target.listenerCount === "function") return target.listenerCount(type);
    const events = emitterEvents(target);
    const existing = events[type];
    if (!existing) return 0;
    return typeof existing === "function" ? 1 : existing.length;
}

// The first 'readable' listener switches the stream to paused mode: data is
// pulled by read() and the underlying _read() must start even when nobody has
// called read() yet (Node primes it with read(0) on the next tick).
function startReadableListening(stream) {
    const state = stream._readableState;
    if (!state || state.destroyed || state.endEmitted || state.readableListening) return;
    state.readableListening = true;
    state.needReadable = true;
    state.flowing = false;
    if (state.length > 0 || state.ended) {
        scheduleReadable(stream);
    } else if (!state.reading) {
        nextTick(() => {
            const current = stream._readableState;
            if (!current || current.destroyed) return;
            stream.read(0);
        });
    }
}

// After a 'readable' listener goes away, data listeners (if any) take over
// again, otherwise the stream stays paused until an explicit resume()/read().
function updateReadableListening(stream) {
    const state = stream._readableState;
    if (!state) return;
    state.readableListening = countStreamListeners(stream, "readable") > 0;
    if (state.destroyed) return;
    if (countStreamListeners(stream, "data") > 0) {
        stream.resume();
    } else if (!state.readableListening) {
        state.flowing = null;
    }
}

function notifyListenerAdded(stream, event) {
    const state = stream._readableState;
    if (!state || state.destroyed) return;
    if (event === "data") {
        state.readableListening = countStreamListeners(stream, "readable") > 0;
        if (state.flowing !== false) {
            state.flowing = true;
            scheduleFlow(stream);
        }
    } else if (event === "readable") {
        startReadableListening(stream);
    }
}

function scheduleFlow(stream) {
    const state = stream._readableState;
    if (!state || state.destroyed || !state.flowing || state.flowScheduled) return;
    state.flowScheduled = true;
    nextTick(() => {
        state.flowScheduled = false;
        flow(stream);
    });
}

function nextFlowingChunk(stream) {
    const state = stream._readableState;
    if (!state) return null;
    if (state.objectMode) return stream.read(1);
    if (!state.buffer.length) return stream.read();
    // read() without a size coalesces the whole buffer; flowing mode keeps
    // the boundaries of the chunks supplied by push().
    return stream.read(state.buffer[0].chunk.length);
}

function flow(stream) {
    const state = stream._readableState;
    if (!state || state.destroyed) return;
    while (state.flowing && state.length > 0) {
        const chunk = nextFlowingChunk(stream);
        if (chunk === null) break;
        // read() emits 'data' when data listeners exist, matching Node's
        // paused-read behavior without emitting every chunk twice.
    }
    if (state.flowing && !state.ended && state.length === 0 && !state.reading) {
        maybeRead(stream);
        if (state.length > 0) {
            scheduleFlow(stream);
            return;
        }
    }
    if (state.ended && state.length === 0) scheduleEndReadable(stream);
}

function scheduleReadable(stream) {
    const state = stream._readableState;
    if (!state || state.destroyed || state.endEmitted || state.emittedReadable) return;
    state.emittedReadable = true;
    nextTick(() => {
        if (state.destroyed) return;
        state.emittedReadable = false;
        if (state.length > 0 || state.ended) stream.emit("readable");
    });
}

function scheduleEndReadable(stream) {
    const state = stream._readableState;
    if (!state || state.destroyed || state.endScheduled || state.endEmitted) return;
    if (!state.ended || state.length > 0) return;
    state.endScheduled = true;
    nextTick(() => {
        state.endScheduled = false;
        if (state.destroyed || state.endEmitted) return;
        if (state.length > 0 || !state.ended) return;
        state.endEmitted = true;
        stream.emit("end");
        const writableState = stream._writableState;
        if (writableState && stream._allowHalfOpen === false && !writableState.ending) {
            stream.end();
        }
        maybeAutoDestroy(stream);
    });
}

function fromList(stream, state, howMuch) {
    if (state.length === 0) return null;
    if (state.objectMode) {
        const entry = state.buffer.shift();
        state.length -= 1;
        return entry.chunk;
    }
    const first = state.buffer[0];
    if (!first) return null;
    if (first.chunk.length === howMuch) {
        state.buffer.shift();
        state.length -= howMuch;
        return first.chunk;
    }
    if (first.chunk.length > howMuch) {
        const output = sliceBytes(first.chunk, 0, howMuch);
        first.chunk = sliceBytes(first.chunk, howMuch);
        state.length -= howMuch;
        return output;
    }
    const output = allocBytes(howMuch);
    let offset = 0;
    let remaining = howMuch;
    while (remaining > 0 && state.buffer.length > 0) {
        const entry = state.buffer[0];
        const available = entry.chunk.length;
        if (available <= remaining) {
            output.set(entry.chunk, offset);
            offset += available;
            remaining -= available;
            state.buffer.shift();
        } else {
            output.set(sliceBytes(entry.chunk, 0, remaining), offset);
            entry.chunk = sliceBytes(entry.chunk, remaining);
            offset += remaining;
            remaining = 0;
        }
    }
    state.length -= howMuch - remaining;
    return output;
}

Readable.prototype.read = function read(size) {
    const state = this._readableState;
    if (!state || state.destroyed) return null;
    let howMuch = size;
    if (howMuch !== undefined && howMuch !== null) {
        howMuch = Math.trunc(Number(howMuch));
        if (!Number.isFinite(howMuch)) throw invalidArgType("size", "number", size);
    } else {
        howMuch = null;
    }
    if (howMuch !== null && howMuch <= 0) {
        // read(0) is Node's idiom for priming a paused stream: it never
        // consumes buffered data (object mode included) and does not reset
        // the readable-emission bookkeeping.
        if (howMuch === 0 && state.length === 0) {
            if (state.ended) scheduleEndReadable(this);
            else maybeRead(this);
        }
        return null;
    }

    state.emittedReadable = false;

    if (state.objectMode) {
        howMuch = 1;
    }

    if (state.length === 0) {
        if (state.ended) {
            scheduleEndReadable(this);
            return null;
        }
        maybeRead(this);
        if (state.length === 0) return null;
    }

    let amount;
    if (state.objectMode) {
        amount = 1;
    } else if (howMuch === null) {
        amount = state.length;
    } else if (howMuch > state.length) {
        // Node waits for the full requested size instead of returning a short
        // chunk unless the stream has already ended.
        if (!state.ended) return null;
        amount = state.length;
    } else {
        amount = howMuch;
    }
    if (amount === 0) return null;

    let chunk = fromList(this, state, amount);
    if (chunk === null) return null;

    if (state.encoding && !state.objectMode) {
        let text = state.decoder.write(chunk);
        while (text === "" && state.buffer.length > 0) {
            const extra = fromList(this, state, state.length);
            if (extra === null) break;
            text += state.decoder.write(extra);
        }
        if (state.ended && state.length === 0) text += state.decoder.end();
        chunk = text;
    }

    state.didRead = true;
    state.needReadable = false;

    // A manual read() from a paused stream still emits 'data' to listeners in
    // Node. flow() deliberately lets read() perform this emission so the same
    // chunk is never delivered twice.
    if (countStreamListeners(this, "data") > 0) {
        state.dataEmitted = true;
        this.emit("data", chunk);
    }

    if (!state.ended && state.length < state.highWaterMark) {
        maybeRead(this);
    } else if (state.ended && state.length === 0) {
        scheduleEndReadable(this);
    }
    return chunk;
};

Readable.prototype.push = function push(chunk, encoding) {
    const state = this._readableState;
    if (!state || state.destroyed) return false;
    state.reading = false;

    if (chunk === null) {
        if (state.ended) return false;
        state.ended = true;
        // Node reports EOF through 'readable' as well; the end event is
        // scheduled after it so listeners can drain the final buffer first.
        scheduleReadable(this);
        if (state.length === 0) scheduleEndReadable(this);
        return false;
    }

    if (!state.objectMode) {
        if (typeof chunk === "string") {
            chunk = encodeChunk(chunk, normalizeEncoding(encoding || "utf8"));
        } else {
            chunk = toBufferView(chunk);
        }
        if (chunk.length === 0) return state.length < state.highWaterMark;
    }

    const size = state.objectMode ? 1 : chunk.length;
    state.buffer.push({ chunk });
    state.length += size;

    if (state.flowing) scheduleFlow(this);
    else scheduleReadable(this);

    return state.length < state.highWaterMark;
};

Readable.prototype.unshift = function unshift(chunk, encoding) {
    const state = this._readableState;
    if (!state || state.destroyed) return false;
    if (!state.objectMode) {
        if (typeof chunk === "string") chunk = encodeChunk(chunk, normalizeEncoding(encoding || "utf8"));
        else chunk = toBufferView(chunk);
        if (chunk.length === 0) return state.length < state.highWaterMark;
    }
    state.buffer.unshift({ chunk });
    state.length += state.objectMode ? 1 : chunk.length;
    if (state.flowing) scheduleFlow(this);
    else scheduleReadable(this);
    return state.length < state.highWaterMark;
};

Readable.prototype.on = function on(event, listener) {
    const result = baseOn.call(this, event, listener);
    notifyListenerAdded(this, event);
    return result;
};
Readable.prototype.addListener = Readable.prototype.on;

Readable.prototype.once = function once(event, listener) {
    const result = baseOnce.call(this, event, listener);
    // node:events' once() dispatches through this.on(), so this only has an
    // effect when an isolated/fallback emitter was used.
    notifyListenerAdded(this, event);
    return result;
};

Readable.prototype.resume = function resume() {
    const state = this._readableState;
    if (!state || state.destroyed) return this;
    if (!state.flowing) {
        // While 'readable' listeners exist they control pulling, so resume()
        // must not consume data behind their back (Node keeps flowing false).
        state.flowing = !state.readableListening;
        if (state.flowing) scheduleFlow(this);
    }
    return this;
};

Readable.prototype.pause = function pause() {
    const state = this._readableState;
    if (state) state.flowing = false;
    return this;
};

Readable.prototype.isPaused = function isPaused() {
    const state = this._readableState;
    return Boolean(state && state.flowing === false);
};

Readable.prototype.setEncoding = function setEncoding(encoding) {
    const state = this._readableState;
    if (!state) return this;
    const normalized = normalizeEncoding(encoding);
    state.encoding = normalized;
    state.decoder = createDecoder(normalized);
    return this;
};

Readable.prototype.pipe = function pipe(destination, options) {
    const source = this;
    const state = source._readableState;
    if (!destination || typeof destination.write !== "function") {
        throw invalidArgType("destination", "stream.Writable", destination);
    }
    if (!state) throw streamError("ERR_INVALID_ARG_TYPE", "The stream is not readable", TypeError);
    const endDestination = !(options && options.end === false);
    const record = { destination };

    function ondata(chunk) {
        let accepted;
        try {
            accepted = destination.write(chunk);
        } catch (error) {
            destination.destroy(error);
            source.unpipe(destination);
            return;
        }
        if (accepted === false) {
            source.pause();
            state.awaitDrain = (state.awaitDrain || 0) + 1;
            if (typeof destination.once === "function") destination.once("drain", ondrain);
        }
    }
    function ondrain() {
        state.awaitDrain = Math.max(0, (state.awaitDrain || 0) - 1);
        if (state.awaitDrain === 0) source.resume();
    }
    function onend() {
        if (endDestination) destination.end();
    }
    function onerror() {
        source.unpipe(destination);
    }
    function onclose() {
        source.unpipe(destination);
    }

    record.ondata = ondata;
    record.ondrain = ondrain;
    record.onend = onend;
    record.onerror = onerror;
    record.onclose = onclose;

    source.on("data", ondata);
    if (endDestination) source.once("end", onend);
    if (typeof destination.once === "function") {
        destination.once("error", onerror);
        destination.once("close", onclose);
    }
    state.pipes.push(record);
    if (typeof destination.emit === "function") destination.emit("pipe", source);
    if (state.endEmitted) nextTick(onend);
    return destination;
};

Readable.prototype.unpipe = function unpipe(destination) {
    const state = this._readableState;
    if (!state) return this;
    const pipes = state.pipes.slice();
    for (const record of pipes) {
        if (destination !== undefined && record.destination !== destination) continue;
        this.removeListener("data", record.ondata);
        this.removeListener("end", record.onend);
        if (typeof record.destination.removeListener === "function") {
            record.destination.removeListener("drain", record.ondrain);
            record.destination.removeListener("error", record.onerror);
            record.destination.removeListener("close", record.onclose);
        }
        const index = state.pipes.indexOf(record);
        if (index !== -1) state.pipes.splice(index, 1);
    }
    if (destination === undefined || state.pipes.length === 0) {
        state.flowing = false;
        state.awaitDrain = 0;
    }
    return this;
};

Readable.prototype.removeListener = function removeListener(type, listener) {
    const result = baseRemoveListener.call(this, type, listener);
    if (type === "readable" && this._readableState) {
        // Defer so a once('readable') listener can be re-added (or data
        // listeners can take over) inside the readable callback.
        nextTick(() => updateReadableListening(this));
    }
    return result;
};
Readable.prototype.off = Readable.prototype.removeListener;

Readable.prototype.removeAllListeners = function removeAllListeners(type) {
    const removeAll = emitterPrototype.removeAllListeners;
    const result = typeof removeAll === "function"
        ? removeAll.call(this, type)
        : this;
    if ((type === "data" || type === undefined) && this._readableState) {
        this._readableState.flowing = false;
    }
    if ((type === "readable" || type === undefined) && this._readableState) {
        nextTick(() => updateReadableListening(this));
    }
    return result;
};

function wrapReadable(stream, options) {
    const wrapped = new Readable(options || {});
    let paused = false;

    wrapped._read = function readWrapped() {
        if (paused) {
            paused = false;
            stream.resume();
        }
    };
    wrapped.pause = function pauseWrapped() {
        if (typeof stream.pause === "function") stream.pause();
        return wrapped;
    };
    wrapped.resume = function resumeWrapped() {
        if (typeof stream.resume === "function") stream.resume();
        return wrapped;
    };
    wrapped.destroy = function destroyWrapped(error) {
        if (typeof stream.destroy === "function") stream.destroy(error);
        return wrapped;
    };

    stream.on("data", (chunk) => {
        if (!wrapped.push(chunk)) {
            paused = true;
            if (typeof stream.pause === "function") stream.pause();
        }
    });
    stream.on("end", () => {
        wrapped.push(null);
    });
    stream.on("error", (error) => {
        wrapped.destroy(error);
    });
    return wrapped;
}

Readable.prototype.wrap = function wrap(stream, options) {
    return wrapReadable(stream, options);
};

Readable.wrap = function wrap(stream, options) {
    return wrapReadable(stream, options);
};

Readable.prototype.compose = function composeReadable(stream, options) {
    return compose(this, stream, options);
};

function iteratorOptions(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "Object", options);
    }
    return options || {};
}

async function* dropIterator(source, limit, options) {
    const chain = iteratorOptions(options);
    const signal = chain.signal;
    const iterator = source.iterator({ destroyOnReturn: false });
    const cleanup = attachAbortDestroy(source, signal);
    let completed = false;
    try {
        let dropped = 0;
        for (;;) {
            const step = await abortableNext(iterator, signal);
            if (step.done) {
                completed = true;
                break;
            }
            if (dropped < limit) {
                dropped += 1;
                continue;
            }
            yield step.value;
        }
    } finally {
        cleanup();
        await iterator.return(undefined);
        if (!completed && !source.destroyed) source.destroy();
    }
}

Readable.prototype.drop = function drop(limit, options) {
    const count = Math.trunc(Number(limit));
    if (!Number.isFinite(count) || count < 0) {
        throw invalidArgType("limit", "number", limit);
    }
    return Readable.from(dropIterator(this, count, options), { objectMode: true });
};

async function* takeIterator(source, limit, options) {
    const chain = iteratorOptions(options);
    const signal = chain.signal;
    const iterator = source.iterator({ destroyOnReturn: false });
    const cleanup = attachAbortDestroy(source, signal);
    let completed = false;
    try {
        let taken = 0;
        while (taken < limit) {
            const step = await abortableNext(iterator, signal);
            if (step.done) {
                completed = true;
                break;
            }
            taken += 1;
            yield step.value;
        }
    } finally {
        cleanup();
        await iterator.return(undefined);
        if (!completed && !source.destroyed) source.destroy();
    }
}

Readable.prototype.take = function take(limit, options) {
    const count = Math.trunc(Number(limit));
    if (!Number.isFinite(count) || count < 0) {
        throw invalidArgType("limit", "number", limit);
    }
    return Readable.from(takeIterator(this, count, options), { objectMode: true });
};

async function* flatMapIterator(source, fn, options) {
    const chain = iteratorOptions(options);
    const signal = chain.signal;
    const iterator = source.iterator({ destroyOnReturn: false });
    const cleanup = attachAbortDestroy(source, signal);
    let completed = false;
    try {
        for (;;) {
            const step = await abortableNext(iterator, signal);
            if (step.done) {
                completed = true;
                break;
            }
            const mapped = await fn(step.value, { signal });
            if (mapped === null || mapped === undefined) continue;
            const inner = typeof mapped[Symbol.asyncIterator] === "function"
                ? mapped[Symbol.asyncIterator]()
                : typeof mapped[Symbol.iterator] === "function"
                    ? mapped[Symbol.iterator]()
                    : null;
            if (!inner) {
                throw invalidArgType("fn", "Iterable or AsyncIterable", mapped);
            }
            let innerCompleted = false;
            try {
                for (;;) {
                    const item = await abortableNext(inner, signal);
                    if (item.done) {
                        innerCompleted = true;
                        break;
                    }
                    yield item.value;
                }
            } finally {
                if (!innerCompleted && typeof inner.return === "function") {
                    await inner.return(undefined);
                }
            }
        }
    } finally {
        cleanup();
        await iterator.return(undefined);
        if (!completed && !source.destroyed) source.destroy();
    }
}

Readable.prototype.flatMap = function flatMap(fn, options) {
    if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
    return Readable.from(flatMapIterator(this, fn, options), { objectMode: true });
};

async function scanReadable(source, fn, options, mode) {
    if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
    const chain = iteratorOptions(options);
    const signal = chain.signal;
    const iterator = source.iterator({ destroyOnReturn: false });
    const cleanup = attachAbortDestroy(source, signal);
    let completed = false;
    try {
        for (;;) {
            const step = await abortableNext(iterator, signal);
            if (step.done) {
                completed = true;
                break;
            }
            const match = await fn(step.value, { signal });
            if (mode === "find" && match) return step.value;
            if (mode === "every" && !match) return false;
            if (mode === "some" && match) return true;
        }
        if (mode === "every") return true;
        if (mode === "some") return false;
        return undefined;
    } finally {
        cleanup();
        await iterator.return(undefined);
        if (!completed && !source.destroyed) source.destroy();
    }
}

Readable.prototype.every = function every(fn, options) {
    return scanReadable(this, fn, options, "every");
};

Readable.prototype.some = function some(fn, options) {
    return scanReadable(this, fn, options, "some");
};

Readable.prototype.find = function find(fn, options) {
    return scanReadable(this, fn, options, "find");
};

Readable.prototype[Symbol.asyncIterator] = function asyncIterator() {
    return createAsyncIterator(this);
};

function waitForReadable(stream) {
    return new Promise((resolve, reject) => {
        let settled = false;
        function cleanup() {
            stream.removeListener("readable", onreadable);
            stream.removeListener("end", onend);
            stream.removeListener("error", onerror);
            stream.removeListener("close", onclose);
        }
        function settle(callback, value) {
            if (settled) return;
            settled = true;
            cleanup();
            callback(value);
        }
        function onreadable() {
            settle(resolve);
        }
        function onend() {
            settle(resolve);
        }
        function onerror(error) {
            settle(reject, error);
        }
        function onclose() {
            settle(resolve);
        }
        stream.on("readable", onreadable);
        stream.on("end", onend);
        stream.on("error", onerror);
        stream.on("close", onclose);
        const state = stream._readableState;
        if (state && (state.length > 0 || state.ended || state.destroyed || stream._closed)) {
            nextTick(() => settle(resolve));
        }
    });
}

function guardUnhandledError(stream) {
    function guard() {
        stream.removeListener("error", guard);
    }
    stream.once("error", guard);
    stream.once("close", function removeGuard() {
        stream.removeListener("close", removeGuard);
        stream.removeListener("error", guard);
    });
}

function createAsyncIterator(stream, options) {
    const destroyOnReturn = !options || options.destroyOnReturn !== false;
    let done = false;
    const iterator = {
        next() {
            if (done) return Promise.resolve({ value: undefined, done: true });
            let chunk;
            try {
                chunk = stream.read();
            } catch (error) {
                done = true;
                return Promise.reject(error);
            }
            if (chunk !== null) return Promise.resolve({ value: chunk, done: false });
            const state = stream._readableState;
            if (state && (state.endEmitted || (state.ended && state.length === 0))) {
                done = true;
                return Promise.resolve({ value: undefined, done: true });
            }
            if (state && state.destroyed) {
                if (stream._destroyError) {
                    done = true;
                    if (!stream._errorEmitted) guardUnhandledError(stream);
                    return Promise.reject(stream._destroyError);
                }
                done = true;
                return Promise.resolve({ value: undefined, done: true });
            }
            return waitForReadable(stream).then(() => iterator.next());
        },
        return(value) {
            done = true;
            if (destroyOnReturn && !stream.destroyed) stream.destroy();
            return Promise.resolve({ value, done: true });
        },
        throw(error) {
            done = true;
            if (!stream.destroyed) stream.destroy(error);
            return Promise.reject(error);
        },
    };
    iterator[Symbol.asyncIterator] = function () {
        return this;
    };
    if (typeof Symbol.asyncDispose === "symbol") {
        iterator[Symbol.asyncDispose] = function asyncDispose() {
            return iterator.return(undefined);
        };
    }
    return iterator;
}

function readableFrom(iterable, options) {
    options = options || {};
    const streamOptions = {};
    for (const key of Object.keys(options)) streamOptions[key] = options[key];
    if (streamOptions.objectMode === undefined) streamOptions.objectMode = true;
    if (streamOptions.objectMode && options.highWaterMark === undefined) {
        streamOptions.highWaterMark = 16;
    }
    const stream = new Readable(streamOptions);

    if (typeof iterable === "string" || isBuffer(iterable)) {
        stream._read = function readSingle() {
            stream.push(iterable);
            stream.push(null);
        };
        return stream;
    }

    let iterator;
    if (iterable && typeof iterable[Symbol.asyncIterator] === "function") {
        iterator = iterable[Symbol.asyncIterator]();
    } else if (iterable && typeof iterable[Symbol.iterator] === "function") {
        iterator = iterable[Symbol.iterator]();
    } else {
        throw invalidArgType("iterable", "Iterable", iterable);
    }

    let pulling = false;
    let iteratorDone = false;

    function pull() {
        if (pulling || iteratorDone || stream.destroyed) return;
        pulling = true;
        let result;
        try {
            result = iterator.next();
        } catch (error) {
            pulling = false;
            iteratorDone = true;
            stream.destroy(error);
            return;
        }
        Promise.resolve(result).then((record) => {
            pulling = false;
            if (stream.destroyed) return;
            if (!record || record.done) {
                iteratorDone = true;
                stream.push(null);
                return;
            }
            let accepted;
            try {
                accepted = stream.push(record.value);
            } catch (error) {
                iteratorDone = true;
                stream.destroy(error);
                return;
            }
            if (accepted) pull();
        }, (error) => {
            pulling = false;
            iteratorDone = true;
            stream.destroy(error);
        });
    }

    stream._read = function readFromIterator() {
        pull();
    };
    return stream;
}

Readable.from = readableFrom;

Readable.isDisturbed = function isDisturbed(stream) {
    return Boolean(stream && stream._readableState && stream._readableState.didRead);
};

Readable.prototype.iterator = function iterator(options) {
    if (options !== undefined && (options === null || typeof options !== "object")) {
        throw invalidArgType("options", "Object", options);
    }
    return createAsyncIterator(this, options || {});
};

function helperSignal(options) {
    if (options && options.signal) return options.signal;
    if (typeof AbortController === "function") return new AbortController().signal;
    return undefined;
}

function abortableNext(iterator, signal) {
    if (!signal) return iterator.next();
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        let settled = false;
        function cleanup() {
            if (typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", onAbort);
            }
        }
        function onAbort() {
            if (settled) return;
            settled = true;
            cleanup();
            reject(abortError());
        }
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(iterator.next()).then(
            (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            },
            (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            },
        );
    });
}

function attachAbortDestroy(stream, signal) {
    if (!signal || typeof signal.addEventListener !== "function") {
        return function noopAbortCleanup() {};
    }
    const onAbort = function abortDestroy() {
        if (!stream.destroyed) stream.destroy();
    };
    if (signal.aborted) {
        if (!stream.destroyed) stream.destroy();
        return function noopAbortCleanup() {};
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return function abortCleanup() {
        if (typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
        }
    };
}

Readable.prototype.toArray = async function toArray(options) {
    const signal = options && options.signal;
    const iterator = this.iterator({ destroyOnReturn: false });
    const cleanup = attachAbortDestroy(this, signal);
    const result = [];
    try {
        for (;;) {
            const step = await abortableNext(iterator, signal);
            if (step.done) break;
            result.push(step.value);
        }
        return result;
    } finally {
        cleanup();
        await iterator.return(undefined);
    }
};

Readable.prototype.forEach = async function forEach(fn, options) {
    if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
    const signal = helperSignal(options);
    const iterator = this.iterator({ destroyOnReturn: false });
    const cleanup = attachAbortDestroy(this, options && options.signal);
    try {
        for (;;) {
            const step = await abortableNext(iterator, options && options.signal);
            if (step.done) break;
            await fn(step.value, { signal });
        }
    } finally {
        cleanup();
        await iterator.return(undefined);
    }
};

function mapReadable(source, fn, options, keep) {
    const signal = helperSignal(options);
    async function* transform() {
        const iterator = source.iterator({ destroyOnReturn: false });
        const cleanup = attachAbortDestroy(source, signal);
        let completed = false;
        try {
            for (;;) {
                const step = await abortableNext(iterator, signal);
                if (step.done) {
                    completed = true;
                    break;
                }
                const value = await fn(step.value, { signal });
                if (keep === null) yield value;
                else if (keep(value)) yield step.value;
            }
        } finally {
            cleanup();
            await iterator.return(undefined);
            if (!completed && !source.destroyed) source.destroy();
        }
    }
    return Readable.from(transform(), { objectMode: true });
}

Readable.prototype.map = function map(fn, options) {
    if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
    return mapReadable(this, fn, options, null);
};

Readable.prototype.filter = function filter(fn, options) {
    if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
    return mapReadable(this, fn, options, (value) => Boolean(value));
};

Readable.prototype.reduce = async function reduce(fn, initialValue, options) {
    if (typeof fn !== "function") throw invalidArgType("fn", "function", fn);
    const hasInitial = arguments.length >= 2;
    const signal = options && options.signal;
    const iterator = this.iterator({ destroyOnReturn: false });
    const cleanup = attachAbortDestroy(this, signal);
    let accumulator = initialValue;
    let hasValue = hasInitial;
    try {
        for (;;) {
            const step = await abortableNext(iterator, signal);
            if (step.done) break;
            if (!hasValue) {
                accumulator = step.value;
                hasValue = true;
            } else {
                accumulator = await fn(accumulator, step.value, {
                    signal: signal || helperSignal(options),
                });
            }
        }
        if (!hasValue) {
            throw streamError(
                "ERR_MISSING_ARGS",
                "Reduce of an empty stream requires an initial value",
                TypeError,
            );
        }
        return accumulator;
    } finally {
        cleanup();
        await iterator.return(undefined);
    }
};

if (typeof Symbol.asyncDispose === "symbol") {
    Readable.prototype[Symbol.asyncDispose] = function asyncDispose() {
        if (!this.destroyed) this.destroy();
        return Promise.resolve();
    };
}

// ---------------------------------------------------------------------------
// Writable
// ---------------------------------------------------------------------------

function WritableState(options) {
    options = options || {};
    const objectMode = Boolean(options.objectMode || options.writableObjectMode);
    let highWaterMark = options.highWaterMark;
    if (highWaterMark === undefined) highWaterMark = options.writableHighWaterMark;
    if (highWaterMark === undefined) highWaterMark = getDefaultHighWaterMark(objectMode);
    highWaterMark = Math.floor(Number(highWaterMark));
    if (!Number.isFinite(highWaterMark) || highWaterMark < 0) highWaterMark = getDefaultHighWaterMark(objectMode);

    this.objectMode = objectMode;
    this.highWaterMark = highWaterMark;
    this.decodeStrings = options.decodeStrings !== false;
    this.defaultEncoding = options.defaultEncoding ? normalizeEncoding(options.defaultEncoding) : "utf8";
    this.buffer = [];
    this.length = 0;
    this.writing = false;
    this.corked = 0;
    this.needDrain = false;
    this.ending = false;
    this.ended = false;
    this.finished = false;
    this.finishEmitted = false;
    this.finalCalled = false;
    this.destroyed = false;
    this.emitClose = options.emitClose !== false;
    this.autoDestroy = options.autoDestroy !== false;
    this.errorEmitted = false;
    this.errored = null;
    this.closed = false;
}

function initWritable(stream, options) {
    const state = new WritableState(options);
    stream._writableState = state;
    if (options && typeof options.write === "function") stream._write = options.write;
    if (options && typeof options.writev === "function") stream._writev = options.writev;
    if (options && typeof options.final === "function") stream._final = options.final;
    if (options && typeof options.destroy === "function") stream._destroy = options.destroy;
}

function Writable(options) {
    if (!(this instanceof Writable)) return new Writable(options);
    Stream.call(this, options);
    initWritable(this, options);
}

Writable.prototype = Object.create(Stream.prototype);
Writable.prototype.constructor = Writable;

Object.defineProperties(Writable.prototype, {
    writableHighWaterMark: {
        enumerable: true,
        configurable: true,
        get() {
            return this._writableState ? this._writableState.highWaterMark : 0;
        },
    },
    writableLength: {
        enumerable: true,
        configurable: true,
        get() {
            return this._writableState ? this._writableState.length : 0;
        },
    },
    writableObjectMode: {
        enumerable: true,
        configurable: true,
        get() {
            return Boolean(this._writableState && this._writableState.objectMode);
        },
    },
    writableEnded: {
        enumerable: true,
        configurable: true,
        get() {
            return Boolean(this._writableState && this._writableState.ending);
        },
    },
    writableFinished: {
        enumerable: true,
        configurable: true,
        get() {
            return Boolean(this._writableState && this._writableState.finishEmitted);
        },
    },
    writableNeedDrain: {
        enumerable: true,
        configurable: true,
        get() {
            return Boolean(this._writableState && this._writableState.needDrain);
        },
    },
    writableCorked: {
        enumerable: true,
        configurable: true,
        get() {
            return this._writableState ? this._writableState.corked : 0;
        },
    },
    writableBuffer: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._writableState;
            if (!state) return [];
            return state.buffer.map((entry) => ({
                chunk: entry.chunk,
                encoding: entry.encoding,
            }));
        },
    },
    writableAborted: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._writableState;
            if (!state) return false;
            return Boolean((state.destroyed || this._destroyCalled) && !state.finished);
        },
    },
    writable: {
        enumerable: true,
        configurable: true,
        get() {
            const state = this._writableState;
            return Boolean(state && !state.destroyed && !state.ending);
        },
    },
    errored: {
        enumerable: true,
        configurable: true,
        get() {
            return streamErrored(this);
        },
    },
    closed: {
        enumerable: true,
        configurable: true,
        get() {
            return this._closed === true ||
                Boolean(this._writableState && this._writableState.closed);
        },
    },
    destroyed: {
        enumerable: true,
        configurable: true,
        get() {
            return this._destroyCalled === true ||
                Boolean(this._writableState && this._writableState.destroyed);
        },
    },
});

Writable.prototype._destroy = function _destroyWritable(error, callback) {
    callback(error);
};

Writable.prototype.destroy = function destroy(error) {
    return Stream.prototype.destroy.call(this, error);
};

Writable.prototype._undestroy = function _undestroy() {
    return undestroyStream(this);
};

Writable.prototype._writev = null;

Writable.prototype.pipe = function pipeNotReadable() {
    this.destroy(streamError(
        "ERR_STREAM_CANNOT_PIPE",
        "Cannot pipe, not readable",
    ));
    return this;
};

function normalizeWrite(stream, state, chunk, encoding) {
    if (chunk === null || chunk === undefined) {
        return {
            error: streamError("ERR_STREAM_NULL_VALUES", "May not write null values to stream", TypeError),
        };
    }
    if (state.objectMode) {
        const textEncoding = typeof chunk === "string"
            ? normalizeEncoding(encoding || state.defaultEncoding)
            : "utf8";
        return { chunk, encoding: textEncoding, size: 1 };
    }
    if (typeof chunk === "string") {
        const normalized = normalizeEncoding(encoding || state.defaultEncoding);
        if (state.decodeStrings) {
            return { chunk: encodeChunk(chunk, normalized), encoding: "buffer", size: byteLengthOf(chunk, normalized) };
        }
        return { chunk, encoding: normalized, size: byteLengthOf(chunk, normalized) };
    }
    if (isBuffer(chunk) || chunk instanceof ArrayBuffer || ArrayBuffer.isView(chunk)) {
        const view = toBufferView(chunk);
        return { chunk: view, encoding: "buffer", size: view.length };
    }
    return {
        error: invalidArgType("chunk", ["string", "Buffer", "Uint8Array"], chunk),
    };
}

function clearWritableBuffer(stream, state) {
    if (state.writing || state.corked > 0 || state.destroyed) return;
    if (state.buffer.length === 0) {
        finishWritableIfNeeded(stream, state);
        return;
    }
    const entry = state.buffer[0];
    state.writing = true;
    let sync = true;
    let called = false;

    function onwrite(error) {
        if (called) return;
        called = true;
        const wasSync = sync;
        sync = false;
        state.writing = false;
        const index = state.buffer.indexOf(entry);
        if (index !== -1) {
            state.buffer.splice(index, 1);
            state.length = Math.max(0, state.length - entry.size);
        }
        if (state.destroyed) {
            if (entry.callback && !entry.done) {
                entry.done = true;
                nextTick(entry.callback, error || destroyedError());
            }
            return;
        }
        if (entry.callback && !entry.done) {
            entry.done = true;
            nextTick(entry.callback, error || null);
        }
        if (error) {
            stream.destroy(error);
            return;
        }
        if (state.needDrain && state.length === 0) {
            state.needDrain = false;
            nextTick(() => {
                if (!state.destroyed) stream.emit("drain");
            });
        }
        if (state.buffer.length > 0 && state.corked === 0) {
            if (wasSync) nextTick(() => clearWritableBuffer(stream, state));
            else clearWritableBuffer(stream, state);
        } else {
            finishWritableIfNeeded(stream, state);
        }
    }

    try {
        stream._write(entry.chunk, entry.encoding, onwrite);
    } catch (error) {
        onwrite(error);
    }
    if (!called) sync = false;
}

function finishWritableIfNeeded(stream, state) {
    if (!state.ending || state.finished || state.writing || state.buffer.length > 0) return;
    if (!state.finalCalled && typeof stream._final === "function") {
        state.finalCalled = true;
        let called = false;
        const done = (error) => {
            if (called) return;
            called = true;
            if (error) {
                stream.destroy(error);
                return;
            }
            completeWritableFinish(stream, state);
        };
        try {
            stream._final(done);
        } catch (error) {
            done(error);
        }
        return;
    }
    if (state.finalCalled && typeof stream._final === "function") return;
    completeWritableFinish(stream, state);
}

function completeWritableFinish(stream, state) {
    if (state.finished) return;
    state.finished = true;
    state.ended = true;
    nextTick(() => {
        if (state.destroyed) return;
        state.finishEmitted = true;
        stream.emit("finish");
        maybeAutoDestroy(stream);
    });
}

Writable.prototype._write = function _writeNotImplemented(chunk, encoding, callback) {
    callback(streamError("ERR_METHOD_NOT_IMPLEMENTED", "The _write() method is not implemented"));
};

Writable.prototype.write = function write(chunk, encoding, callback) {
    const state = this._writableState;
    if (!state) throw streamError("ERR_INVALID_ARG_TYPE", "The stream is not writable", TypeError);
    if (typeof encoding === "function") {
        callback = encoding;
        encoding = undefined;
    }

    if (state.ending) {
        const error = streamError("ERR_STREAM_WRITE_AFTER_END", "write after end");
        if (callback) {
            nextTick(callback, error);
        } else if (state.destroyed || this._destroyCalled) {
            nextTick(() => {
                if (!this._errorEmitted) {
                    this._errorEmitted = true;
                    this.emit("error", error);
                }
            });
        }
        this.destroy(error);
        return false;
    }
    if (state.destroyed) {
        const error = destroyedError();
        if (callback) nextTick(callback, error);
        else nextTick(() => {
            if (!this._errorEmitted) {
                this._errorEmitted = true;
                this.emit("error", error);
            }
        });
        return false;
    }

    const normalized = normalizeWrite(this, state, chunk, encoding);
    if (normalized.error) {
        if (callback) nextTick(callback, normalized.error);
        this.destroy(normalized.error);
        return false;
    }

    state.buffer.push({
        chunk: normalized.chunk,
        encoding: normalized.encoding,
        callback,
        size: normalized.size,
        done: false,
    });
    state.length += normalized.size;
    const accepted = state.length < state.highWaterMark;
    if (!accepted) state.needDrain = true;
    if (state.writing || state.corked > 0) return accepted;
    clearWritableBuffer(this, state);
    return accepted;
};

Writable.prototype.cork = function cork() {
    const state = this._writableState;
    if (state) state.corked += 1;
};

Writable.prototype.uncork = function uncork() {
    const state = this._writableState;
    if (!state) return;
    if (state.corked > 0) state.corked -= 1;
    if (state.corked === 0) clearWritableBuffer(this, state);
};

Writable.prototype.setDefaultEncoding = function setDefaultEncoding(encoding) {
    const state = this._writableState;
    if (state) state.defaultEncoding = normalizeEncoding(encoding);
    return this;
};

Writable.prototype.end = function end(chunk, encoding, callback) {
    const state = this._writableState;
    if (!state) return this;
    if (typeof chunk === "function") {
        callback = chunk;
        chunk = undefined;
        encoding = undefined;
    } else if (typeof encoding === "function") {
        callback = encoding;
        encoding = undefined;
    }
    if (state.destroyed) {
        if (callback) nextTick(callback, this._destroyError || destroyedError());
        return this;
    }
    if (state.ending) {
        if (callback) nextTick(callback);
        return this;
    }
    if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
    state.ending = true;
    state.corked = 0;
    if (callback) {
        let called = false;
        const onceDone = (error) => {
            if (called) return;
            called = true;
            callback(error || undefined);
        };
        this.once("finish", onceDone);
        this.once("error", onceDone);
    }
    finishWritableIfNeeded(this, state);
    if (!state.writing && state.buffer.length === 0) clearWritableBuffer(this, state);
    return this;
};

// ---------------------------------------------------------------------------
// Duplex
// ---------------------------------------------------------------------------

function Duplex(options) {
    if (!(this instanceof Duplex)) return new Duplex(options);
    Readable.call(this, options);
    initWritable(this, options || {});
    this._allowHalfOpen = !(options && options.allowHalfOpen === false);
}

Duplex.prototype = Object.create(Readable.prototype);
Duplex.prototype.constructor = Duplex;

// Node's Duplex exposes the writable surface as own properties instead of
// inheriting Writable.prototype (Duplex has a single prototype chain rooted at
// Readable). Keep the same own-property shape without copying `pipe`, which
// must stay Readable's implementation.
for (const key of [
    "write",
    "cork",
    "uncork",
    "setDefaultEncoding",
    "_write",
    "_writev",
    "end",
    "writableHighWaterMark",
    "writableObjectMode",
    "writableBuffer",
    "writableLength",
    "writableFinished",
    "writableCorked",
    "writableEnded",
    "writableNeedDrain",
]) {
    const descriptor = Object.getOwnPropertyDescriptor(Writable.prototype, key);
    if (descriptor) Object.defineProperty(Duplex.prototype, key, descriptor);
}
for (const key of ["destroy", "destroyed", "writable"]) {
    const descriptor = Object.getOwnPropertyDescriptor(Stream.prototype, key);
    if (descriptor) Object.defineProperty(Duplex.prototype, key, descriptor);
}

// ---------------------------------------------------------------------------
// Transform / PassThrough
// ---------------------------------------------------------------------------

function Transform(options) {
    if (!(this instanceof Transform)) return new Transform(options);
    Duplex.call(this, options);
    if (options && typeof options.transform === "function") this._transform = options.transform;
    if (options && typeof options.flush === "function") this._flush = options.flush;
}

Transform.prototype = Object.create(Duplex.prototype);
Transform.prototype.constructor = Transform;

Transform.prototype._transform = function _transformNotImplemented(chunk, encoding, callback) {
    callback(streamError("ERR_METHOD_NOT_IMPLEMENTED", "The _transform() method is not implemented"));
};

Transform.prototype._write = function _writeTransform(chunk, encoding, callback) {
    const stream = this;
    let called = false;
    function done(error, data) {
        if (called) return;
        called = true;
        if (error) {
            callback(error);
            return;
        }
        let accepted = true;
        if (data !== null && data !== undefined) accepted = stream.push(data);
        if (!accepted) {
            stream._transformPending = callback;
            return;
        }
        callback();
    }
    try {
        this._transform(chunk, encoding, done);
    } catch (error) {
        done(error);
    }
};

Transform.prototype._read = function _readTransform() {
    const pending = this._transformPending;
    if (pending) {
        this._transformPending = null;
        pending();
    }
};

Transform.prototype._final = function _finalTransform(callback) {
    const stream = this;
    let called = false;
    function done(error, data) {
        if (called) return;
        called = true;
        if (error) {
            callback(error);
            return;
        }
        if (data !== null && data !== undefined) stream.push(data);
        stream.push(null);
        callback();
    }
    try {
        if (typeof this._flush === "function") this._flush(done);
        else done();
    } catch (error) {
        done(error);
    }
};

function PassThrough(options) {
    if (!(this instanceof PassThrough)) return new PassThrough(options);
    Transform.call(this, options);
}

PassThrough.prototype = Object.create(Transform.prototype);
PassThrough.prototype.constructor = PassThrough;

PassThrough.prototype._transform = function _transformPassThrough(chunk, encoding, callback) {
    callback(null, chunk);
};

// Duplex has both directions without inheriting two constructor chains; make
// `duplex instanceof Writable` and `duplex instanceof Readable` truthful.
Object.defineProperty(Readable, Symbol.hasInstance, {
    value(instance) {
        if (!instance) return false;
        if (instance._readableState) return true;
        return Readable.prototype.isPrototypeOf(instance);
    },
});
Object.defineProperty(Writable, Symbol.hasInstance, {
    value(instance) {
        if (!instance) return false;
        if (instance._writableState) return true;
        return Writable.prototype.isPrototypeOf(instance);
    },
});

// ---------------------------------------------------------------------------
// finished / pipeline
// ---------------------------------------------------------------------------

const pipelineErrorListeners = typeof WeakMap === "function" ? new WeakMap() : null;

function addPipelineErrorGuard(stream) {
    if (!pipelineErrorListeners) return function noGuardCleanup() {};
    if (pipelineErrorListeners.has(stream)) return function noGuardCleanup() {};
    function cleanup() {
        stream.removeListener("error", guard);
        stream.removeListener("close", cleanup);
        pipelineErrorListeners.delete(stream);
    }
    function guard() {
        cleanup();
    }
    pipelineErrorListeners.set(stream, guard);
    stream.on("error", guard);
    stream.on("close", cleanup);
    return cleanup;
}

function finished(stream, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === "function") {
        cb = opts;
        opts = {};
    }
    opts = opts || {};
    if (typeof cb !== "function") {
        throw invalidArgType("callback", "function", cb);
    }
    const readableState = stream._readableState;
    const writableState = stream._writableState;
    const wantReadable = opts.readable !== false && Boolean(readableState);
    const wantWritable = opts.writable !== false && Boolean(writableState);
    let readDone = !wantReadable || Boolean(readableState.endEmitted);
    let writeDone = !wantWritable || Boolean(writableState.finished && writableState.finishEmitted);
    let settled = false;

    const listeners = [];
    function cleanup() {
        for (const [event, listener] of listeners) stream.removeListener(event, listener);
        listeners.length = 0;
    }
    function on(event, listener) {
        listeners.push([event, listener]);
        stream.on(event, listener);
    }
    function done(error) {
        if (settled) return;
        settled = true;
        cleanup();
        cb(error || null);
    }
    function maybeDone() {
        if (readDone && writeDone) done();
    }

    if (readDone && writeDone) {
        nextTick(() => done());
        return function cleanupFinished() {
            settled = true;
            cleanup();
        };
    }

    on("error", (error) => done(error));
    if (!readDone) on("end", () => {
        readDone = true;
        maybeDone();
    });
    if (!writeDone) on("finish", () => {
        writeDone = true;
        maybeDone();
    });
    on("close", () => {
        if (settled) return;
        if (readDone && writeDone) done();
        else done(prematureCloseError());
    });

    if (stream.destroyed || stream._closed) {
        nextTick(() => {
            if (settled) return;
            const error = stream._destroyError;
            if (error) done(error);
            else if (readDone && writeDone) done();
            else done(prematureCloseError());
        });
    }

    return function cleanupFinished() {
        settled = true;
        cleanup();
    };
}

function pipeline(...args) {
    let callback = null;
    if (typeof args[args.length - 1] === "function") callback = args.pop();
    if (args.length === 1 && Array.isArray(args[0])) args = args[0].slice();
    if (typeof callback !== "function") {
        throw invalidArgType("callback", "function", callback);
    }
    if (args.length < 2) {
        throw streamError(
            "ERR_INVALID_ARG_VALUE",
            "The \"streams\" argument must contain at least two streams",
            TypeError,
        );
    }
    const streams = args;
    let settled = false;
    let remaining = streams.length;
    const cleanups = [];

    function finish(error) {
        if (settled) return;
        settled = true;
        for (const cleanup of cleanups) {
            try {
                cleanup();
            } catch (_) {
                // Cleanup must not mask the pipeline result.
            }
        }
        if (error) {
            for (const stream of streams) {
                if (stream && typeof stream.destroy === "function" && !stream.destroyed) {
                    try {
                        stream.destroy(error);
                    } catch (_) {
                        // The callback still reports the original failure.
                    }
                }
            }
        }
        callback(error || null);
    }

    for (const stream of streams) {
        if (!stream || (typeof stream.pipe !== "function" && typeof stream.write !== "function")) {
            finish(invalidArgType("streams", "stream", stream));
            return streams[streams.length - 1];
        }
        addPipelineErrorGuard(stream);
        const cleanup = finished(stream, (error) => {
            if (error) {
                finish(error);
                return;
            }
            remaining -= 1;
            if (remaining === 0) finish();
        });
        cleanups.push(cleanup);
    }

    for (let index = 0; index < streams.length - 1; index += 1) {
        streams[index].pipe(streams[index + 1]);
    }
    return streams[streams.length - 1];
}

function isReadable(stream) {
    const state = stream && stream._readableState;
    return Boolean(
        state &&
        !state.destroyed &&
        !state.endEmitted &&
        stream.destroyed !== true,
    );
}

function isWritable(stream) {
    const state = stream && stream._writableState;
    return Boolean(
        state &&
        !state.destroyed &&
        !state.ending &&
        stream.destroyed !== true,
    );
}

function isDestroyed(stream) {
    return Boolean(stream && (stream.destroyed === true || stream._destroyCalled === true));
}

// ---------------------------------------------------------------------------
// Web Streams bridges
// ---------------------------------------------------------------------------

function webStreamClasses() {
    if (globalThis.__njs_web_streams) return globalThis.__njs_web_streams;
    if (getBuiltin) {
        try {
            return getBuiltin("node:stream/web");
        } catch (_) {
            // The explicit failure below names the missing bootstrap.
        }
    }
    throw streamError(
        "ERR_NANOJS_UNAVAILABLE",
        "node:stream/web requires the Web Streams bootstrap",
        Error,
    );
}

function copyOptions(options) {
    const copy = {};
    if (options && typeof options === "object") {
        for (const key of Object.keys(options)) copy[key] = options[key];
    }
    return copy;
}

function attachAbortSignal(stream, signal) {
    if (!signal || typeof signal.addEventListener !== "function") return;
    function onAbort() {
        stream.destroy(abortError());
    }
    if (signal.aborted) {
        nextTick(onAbort);
        return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    stream.once("close", function removeAbortListener() {
        if (typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
        }
    });
}

function readableToWeb(stream) {
    const classes = webStreamClasses();
    if (!stream || !stream._readableState) {
        throw invalidArgType("streamReadable", "stream.Readable", stream);
    }
    let iterator;
    let closed = false;
    let ended = false;
    let cancelled = false;
    let errored = false;
    let controllerRef = null;

    function removeListeners() {
        stream.removeListener("error", onError);
        stream.removeListener("end", onEnd);
        stream.removeListener("close", onClose);
    }

    function onError(error) {
        if (closed || errored) return;
        errored = true;
        removeListeners();
        try {
            if (controllerRef) controllerRef.error(error);
        } catch (_) {
            // The stream is already settled.
        }
    }

    function onEnd() {
        ended = true;
    }

    function onClose() {
        if (closed || errored || cancelled || ended) {
            removeListeners();
            return;
        }
        errored = true;
        removeListeners();
        try {
            if (controllerRef) controllerRef.error(abortError());
        } catch (_) {
            // The stream is already settled.
        }
    }

    stream.on("error", onError);
    stream.on("end", onEnd);
    stream.on("close", onClose);

    return new classes.ReadableStream({
        start(controller) {
            controllerRef = controller;
            iterator = typeof stream[Symbol.asyncIterator] === "function"
                ? stream[Symbol.asyncIterator]()
                : null;
        },
        async pull(controller) {
            if (closed || errored) return;
            try {
                if (!iterator) {
                    throw streamError(
                        "ERR_INVALID_ARG_TYPE",
                        "The stream is not async iterable",
                        TypeError,
                    );
                }
                const result = await iterator.next();
                if (closed || errored) return;
                if (result.done) {
                    if (
                        stream.destroyed &&
                        !ended &&
                        !stream.readableEnded &&
                        !stream._readableState.endEmitted
                    ) {
                        errored = true;
                        removeListeners();
                        try {
                            controller.error(stream._destroyError || abortError());
                        } catch (_) {
                            // The stream is already settled.
                        }
                        return;
                    }
                    closed = true;
                    removeListeners();
                    controller.close();
                    return;
                }
                controller.enqueue(result.value);
            } catch (error) {
                if (closed || errored) return;
                errored = true;
                removeListeners();
                try {
                    controller.error(error);
                } catch (_) {
                    // The stream is already settled.
                }
            }
        },
        cancel(reason) {
            closed = true;
            cancelled = true;
            removeListeners();
            try {
                if (iterator && typeof iterator.return === "function") {
                    return Promise.resolve(iterator.return()).then(
                        function cancelled() {},
                        function cancelledWithError() {},
                    );
                }
                if (typeof stream.destroy === "function") {
                    stream.destroy(reason instanceof Error ? reason : undefined);
                }
            } catch (_) {
                // Cancellation is best-effort.
            }
            return undefined;
        },
    }, { highWaterMark: stream.readableHighWaterMark || getDefaultHighWaterMark(false) });
}

function readableFromWeb(webStream, options) {
    if (!webStream || typeof webStream.getReader !== "function") {
        throw invalidArgType("streamReadable", "ReadableStream", webStream);
    }
    const opts = copyOptions(options);
    if (opts.objectMode === undefined) opts.objectMode = false;
    if (opts.highWaterMark === undefined) opts.highWaterMark = 65536;
    const reader = webStream.getReader();
    let reading = false;
    let ended = false;
    let released = false;

    function release() {
        if (released) return;
        released = true;
        try {
            reader.releaseLock();
        } catch (_) {
            // Releasing is only bookkeeping here.
        }
    }

    const stream = new Readable({
        objectMode: opts.objectMode,
        highWaterMark: opts.highWaterMark,
        encoding: opts.encoding,
        read() {
            pump();
        },
        destroy(error, callback) {
            Promise.resolve(reader.cancel(error)).then(
                function cancelled() {
                    release();
                    callback(error);
                },
                function cancelFailed() {
                    release();
                    callback(error);
                },
            );
        },
    });

    function pump() {
        if (reading || ended || stream.destroyed) return;
        reading = true;
        reader.read().then(
            function read(result) {
                reading = false;
                if (stream.destroyed) return;
                if (result.done) {
                    ended = true;
                    release();
                    stream.push(null);
                    return;
                }
                let accepted;
                try {
                    accepted = stream.push(result.value);
                } catch (error) {
                    release();
                    stream.destroy(error);
                    return;
                }
                if (accepted) pump();
            },
            function failed(error) {
                reading = false;
                release();
                if (!stream.destroyed) stream.destroy(error);
            },
        );
    }

    attachAbortSignal(stream, opts.signal);
    return stream;
}

function writableToWeb(stream) {
    const classes = webStreamClasses();
    if (!stream || !stream._writableState) {
        throw invalidArgType("streamWritable", "stream.Writable", stream);
    }
    return new classes.WritableStream({
        write(chunk) {
            return new Promise((resolve, reject) => {
                let settled = false;
                try {
                    stream.write(chunk, function written(error) {
                        if (settled) return;
                        settled = true;
                        if (error) reject(error);
                        else resolve();
                    });
                } catch (error) {
                    if (!settled) {
                        settled = true;
                        reject(error);
                    }
                }
            });
        },
        close() {
            return new Promise((resolve, reject) => {
                let settled = false;
                stream.end(function ended(error) {
                    if (settled) return;
                    settled = true;
                    if (error) reject(error);
                    else resolve();
                });
            });
        },
        abort(reason) {
            stream.destroy(reason instanceof Error ? reason : undefined);
        },
    });
}

function writableFromWeb(webStream, options) {
    if (!webStream || typeof webStream.getWriter !== "function") {
        throw invalidArgType("streamWritable", "WritableStream", webStream);
    }
    const opts = copyOptions(options);
    if (opts.objectMode === undefined) opts.objectMode = false;
    if (opts.highWaterMark === undefined) opts.highWaterMark = 65536;
    const writer = webStream.getWriter();

    const stream = new Writable({
        objectMode: opts.objectMode,
        highWaterMark: opts.highWaterMark,
        decodeStrings: opts.decodeStrings,
        write(chunk, encoding, callback) {
            Promise.resolve(writer.write(chunk)).then(
                function written() {
                    callback();
                },
                function writeFailed(error) {
                    callback(error);
                },
            );
        },
        final(callback) {
            Promise.resolve(writer.close()).then(
                function closed() {
                    callback();
                },
                function closeFailed(error) {
                    callback(error);
                },
            );
        },
        destroy(error, callback) {
            Promise.resolve(writer.abort(error)).then(
                function aborted() {
                    callback(error);
                },
                function abortFailed() {
                    callback(error);
                },
            );
        },
    });

    attachAbortSignal(stream, opts.signal);
    return stream;
}

function duplexToWeb(stream) {
    if (!stream || !stream._readableState || !stream._writableState) {
        throw invalidArgType("streamDuplex", "stream.Duplex", stream);
    }
    return {
        writable: writableToWeb(stream),
        readable: readableToWeb(stream),
    };
}

function duplexFromWeb(pair, options) {
    if (!pair || typeof pair !== "object") {
        throw invalidArgType("pair", "ReadableWritablePair", pair);
    }
    if (!pair.readable || typeof pair.readable.getReader !== "function") {
        throw invalidArgType("pair.readable", "ReadableStream", pair.readable);
    }
    if (!pair.writable || typeof pair.writable.getWriter !== "function") {
        throw invalidArgType("pair.writable", "WritableStream", pair.writable);
    }
    const opts = copyOptions(options);
    if (opts.objectMode === undefined) opts.objectMode = false;
    if (opts.highWaterMark === undefined) opts.highWaterMark = 65536;
    const reader = pair.readable.getReader();
    const writer = pair.writable.getWriter();
    let reading = false;
    let ended = false;

    const stream = new Duplex({
        objectMode: opts.objectMode,
        highWaterMark: opts.highWaterMark,
        read() {
            pump();
        },
        write(chunk, encoding, callback) {
            Promise.resolve(writer.write(chunk)).then(
                function written() {
                    callback();
                },
                function writeFailed(error) {
                    callback(error);
                },
            );
        },
        final(callback) {
            Promise.resolve(writer.close()).then(
                function closed() {
                    callback();
                },
                function closeFailed(error) {
                    callback(error);
                },
            );
        },
        destroy(error, callback) {
            let pending = 2;
            function done() {
                pending -= 1;
                if (pending === 0) callback(error);
            }
            Promise.resolve(reader.cancel(error)).then(done, done);
            Promise.resolve(writer.abort(error)).then(done, done);
        },
    });

    function pump() {
        if (reading || ended || stream.destroyed) return;
        reading = true;
        reader.read().then(
            function read(result) {
                reading = false;
                if (stream.destroyed) return;
                if (result.done) {
                    ended = true;
                    stream.push(null);
                    return;
                }
                let accepted;
                try {
                    accepted = stream.push(result.value);
                } catch (error) {
                    stream.destroy(error);
                    return;
                }
                if (accepted) pump();
            },
            function failed(error) {
                reading = false;
                if (!stream.destroyed) stream.destroy(error);
            },
        );
    }

    attachAbortSignal(stream, opts.signal);
    return stream;
}

// ---------------------------------------------------------------------------
// Composition and conversions
// ---------------------------------------------------------------------------

function addAbortSignal(signal, stream, options) {
    if (
        !signal ||
        typeof signal !== "object" ||
        typeof signal.aborted !== "boolean" ||
        typeof signal.addEventListener !== "function"
    ) {
        throw invalidArgType("signal", "AbortSignal", signal);
    }
    if (!stream || (typeof stream.on !== "function" && typeof stream.destroy !== "function")) {
        throw invalidArgType("stream", "Stream", stream);
    }
    const errorFactory = options && typeof options.error === "function"
        ? options.error
        : abortError;
    if (signal.aborted) {
        stream.destroy(errorFactory());
        return stream;
    }
    function onAbort() {
        if (!stream.destroyed) stream.destroy(errorFactory());
    }
    signal.addEventListener("abort", onAbort, { once: true });
    if (typeof stream.once === "function") {
        stream.once("close", function removeAbortListener() {
            if (typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", onAbort);
            }
        });
    }
    return stream;
}

function destroyStream(stream, error) {
    if (!stream || typeof stream.destroy !== "function") {
        throw invalidArgType("stream", "Stream", stream);
    }
    stream.destroy(error);
    return stream;
}

function isErrored(stream) {
    return streamErrored(stream) !== null;
}

function createDuplexFromSources(readable, writable, options) {
    const opts = copyOptions(options);
    if (opts.objectMode === undefined && readable && readable.readableObjectMode) {
        opts.objectMode = true;
    }
    const duplex = new Duplex(opts);

    if (readable) {
        duplex._read = function readSource() {
            if (typeof readable.resume === "function") readable.resume();
        };
        readable.on("data", (chunk) => {
            if (!duplex.push(chunk) && typeof readable.pause === "function") {
                readable.pause();
            }
        });
        readable.once("end", () => {
            duplex.push(null);
        });
        readable.once("error", (error) => {
            duplex.destroy(error);
        });
        if (readable.destroyed) {
            nextTick(() => {
                if (!duplex.destroyed) duplex.destroy(readable.errored || undefined);
            });
        }
    } else {
        // No readable source: expose both stream directions but keep the
        // readable side in a permanent idle state.
        duplex._read = function readNothing() {};
    }

    duplex._write = function writeSink(chunk, encoding, callback) {
        if (!writable || typeof writable.write !== "function") {
            callback();
            return;
        }
        let called = false;
        try {
            const accepted = writable.write(chunk, encoding, function written(error) {
                if (called) return;
                called = true;
                callback(error || null);
            });
            if (accepted === false && typeof writable.once === "function") {
                writable.once("drain", () => {});
            }
        } catch (error) {
            if (!called) {
                called = true;
                callback(error);
            }
        }
    };
    duplex._final = function finalSink(callback) {
        if (!writable || typeof writable.end !== "function") {
            callback();
            return;
        }
        writable.end(function ended(error) {
            callback(error || null);
        });
    };
    duplex._destroy = function destroySources(error, callback) {
        let pending = 0;
        function done() {
            pending -= 1;
            if (pending === 0) callback(error);
        }
        for (const source of [readable, writable]) {
            if (!source || source === duplex || typeof source.destroy !== "function" || source.destroyed) {
                continue;
            }
            pending += 1;
            try {
                source.destroy(error);
            } catch (_) {
                // Destruction is best-effort; the duplex still closes.
            }
            done();
        }
        if (pending === 0) callback(error);
    };
    return duplex;
}

function markWritableEnded(duplex) {
    const state = duplex._writableState;
    if (!state) return duplex;
    state.ending = true;
    state.ended = true;
    state.finished = true;
    state.finishEmitted = true;
    return duplex;
}

function isWebReadable(value) {
    return Boolean(value && typeof value.getReader === "function");
}

function isWebWritable(value) {
    return Boolean(value && typeof value.getWriter === "function");
}

function isNodeReadable(value) {
    return Boolean(value && value._readableState && typeof value.on === "function");
}

function isNodeWritable(value) {
    return Boolean(value && value._writableState && typeof value.write === "function");
}

function duplexFrom(source, options) {
    if (source instanceof Duplex) return source;
    if (source === null || source === undefined) {
        throw invalidArgType("source", "Stream, Iterable, AsyncIterable, or ReadableWritablePair", source);
    }

    if (isWebReadable(source) || isWebWritable(source)) {
        if (isWebReadable(source) && isWebWritable(source)) {
            return duplexFromWeb({ readable: source, writable: source }, options);
        }
        if (isWebWritable(source)) {
            const duplex = createDuplexFromSources(null, writableFromWeb(source, options), options);
            duplex._readableState = null;
            return duplex;
        }
        return markWritableEnded(
            createDuplexFromSources(readableFromWeb(source, options), null, options),
        );
    }

    if (source && typeof source === "object" &&
        source.readable !== undefined && source.writable !== undefined &&
        typeof source.readable !== "boolean" && typeof source.writable !== "boolean") {
        if (isWebReadable(source.readable) || isWebWritable(source.writable)) {
            return duplexFromWeb(source, options);
        }
        if (isNodeReadable(source.readable) || isNodeWritable(source.writable)) {
            return createDuplexFromSources(source.readable || null, source.writable || null, options);
        }
    }

    if (isNodeReadable(source)) {
        return markWritableEnded(createDuplexFromSources(source, null, options));
    }
    if (isNodeWritable(source)) {
        const duplex = createDuplexFromSources(null, source, options);
        duplex._readableState = null;
        return duplex;
    }

    if (typeof source === "string" || isBuffer(source) ||
        typeof source[Symbol.asyncIterator] === "function" ||
        typeof source[Symbol.iterator] === "function") {
        return markWritableEnded(
            createDuplexFromSources(readableFrom(source, options), null, options),
        );
    }

    throw invalidArgType("source", "Stream, Iterable, AsyncIterable, or ReadableWritablePair", source);
}

function compose(...args) {
    let options;
    while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
    if (args.length > 0 && args[args.length - 1] &&
        typeof args[args.length - 1] === "object" &&
        !args[args.length - 1].pipe && !args[args.length - 1].write) {
        options = args.pop();
    }
    if (args.length === 0) {
        throw streamError(
            "ERR_MISSING_ARGS",
            "The \"streams\" argument must contain at least one stream",
            TypeError,
        );
    }
    if (args.length === 1) return duplexFrom(args[0], options);
    const streams = args;
    const first = streams[0];
    const last = streams[streams.length - 1];
    for (const stream of streams) {
        if (!stream || (typeof stream.pipe !== "function" && typeof stream.write !== "function")) {
            throw invalidArgType("streams", "Stream", stream);
        }
    }
    for (let index = 0; index < streams.length - 1; index += 1) {
        streams[index].pipe(streams[index + 1]);
    }
    for (let index = 0; index < streams.length; index += 1) {
        addPipelineErrorGuard(streams[index]);
    }
    const duplex = createDuplexFromSources(last, first, options);
    if (typeof first.write !== "function") markWritableEnded(duplex);
    return duplex;
}

function duplexPair(options) {
    let left = null;
    let right = null;

    function createSide(peer) {
        const streamOptions = copyOptions(options);
        streamOptions.read = function readPair() {};
        streamOptions.write = function writePair(chunk, encoding, callback) {
            const target = peer();
            if (!target) {
                callback();
                return;
            }
            let accepted;
            try {
                accepted = target.push(chunk);
            } catch (error) {
                callback(error);
                return;
            }
            if (accepted === false) {
                target.once("readable", callback);
            } else {
                callback();
            }
        };
        streamOptions.final = function finalPair(callback) {
            const target = peer();
            if (target) target.push(null);
            callback();
        };
        streamOptions.destroy = function destroyPair(error, callback) {
            const target = peer();
            if (target && !target.destroyed) target.destroy(error);
            callback(error);
        };
        return new Duplex(streamOptions);
    }

    left = createSide(() => right);
    right = createSide(() => left);
    return [left, right];
}

// ---------------------------------------------------------------------------
// Module exports
// ---------------------------------------------------------------------------

Stream.Stream = Stream;
Stream.Readable = Readable;
Stream.Writable = Writable;
Stream.Duplex = Duplex;
Stream.Transform = Transform;
Stream.PassThrough = PassThrough;
Stream.pipeline = pipeline;
Stream.finished = finished;
Stream.isReadable = isReadable;
Stream.isWritable = isWritable;
Stream.isDestroyed = isDestroyed;
Stream.isDisturbed = function isDisturbed(stream) {
    return Boolean(stream && stream._readableState && stream._readableState.didRead);
};
Stream.isErrored = isErrored;
Stream.addAbortSignal = addAbortSignal;
Stream.compose = compose;
Stream.destroy = destroyStream;
Stream.duplexPair = duplexPair;
Stream.getDefaultHighWaterMark = getDefaultHighWaterMark;
Stream.setDefaultHighWaterMark = setDefaultHighWaterMark;
Stream._isArrayBufferView = isArrayBufferView;
Stream._isUint8Array = isUint8Array;
Stream._uint8ArrayToBuffer = uint8ArrayToBuffer;

Readable.toWeb = readableToWeb;
Readable.fromWeb = readableFromWeb;
Readable.ReadableState = ReadableState;
Readable._fromList = function _fromList(howMuch, state) {
    if (!state || !Array.isArray(state.buffer)) return null;
    return fromList(null, state, howMuch);
};

Writable.toWeb = writableToWeb;
Writable.fromWeb = writableFromWeb;
Writable.WritableState = WritableState;

Duplex.toWeb = duplexToWeb;
Duplex.fromWeb = duplexFromWeb;
Duplex.from = duplexFrom;

const promisesModule = {
    pipeline(...streams) {
        return new Promise((resolve, reject) => {
            pipeline(...streams, (error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    },
    finished(stream, options) {
        return new Promise((resolve, reject) => {
            finished(stream, options, (error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    },
};

Stream.promises = promisesModule;

// Node's base Stream prototype owns `pipe` and `eventNames`. Readable overrides
// `pipe`; other stream subclasses still see the shared EventEmitter helper.
Object.defineProperty(Stream.prototype, "pipe", Object.getOwnPropertyDescriptor(Readable.prototype, "pipe"));
Object.defineProperty(Stream.prototype, "eventNames", {
    enumerable: false,
    configurable: true,
    writable: true,
    value: function eventNames() {
        return Object.keys(emitterEvents(this));
    },
});

if (registerBuiltin) {
    registerBuiltin("node:stream", Stream);
    registerBuiltin("node:stream/promises", promisesModule);
}
})();
