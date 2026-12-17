import { check as checkPermission, canReadWatchEvent } from "./permission.js";
import native from "njs:native/fs_watch";
import { toPath, optionEncoding } from "./fs/inputs.js";
import { invalidArgValue, invalidArgType, abortError, codedError } from "./errors.js";
import { matchesGlobPath, path as paths } from "../core.js";
import {
    validateFunction,
    validateBoolean,
    validateObject,
    validateAbortSignal,
    validateInteger,
    validateOneOf,
} from "./validators.js";
import { Buffer as BufferCtor } from "./buffer.js";
import EventEmitter from "./events.js";

// Node-compatible `fs.watch` / `fs.promises.watch` on top of the native
// filesystem watcher. The native layer reports raw event names and filename bytes;
// this bootstrap adds Node's EventEmitter surface, encoding, abort, ref/unref,
// and async-iterator cleanup.
function ignoreMatcher(value) {
    if (value == null) return null;
    const windows = paths.sep === "\\";
    const rules = (Array.isArray(value) ? value : [value]).map((rule, index) => {
        const name = Array.isArray(value) ? "options.ignore[" + index + "]" : "options.ignore";
        if (typeof rule === "function") return rule;
        if (rule instanceof RegExp)
            return (filename) => {
                rule.lastIndex = 0;
                return rule.test(filename);
            };
        if (typeof rule !== "string")
            throw invalidArgType(name, ["string", "RegExp", "function"], rule);
        if (!rule.length) throw invalidArgValue(name, rule);
        const base = !rule.includes("/") && !(windows && rule.includes("\\"));
        return (filename) =>
            matchesGlobPath(base ? paths.basename(filename) : filename, rule, windows);
    });
    return (filename) => rules.some((test) => test(filename));
}
function eventFilter(path, settings) {
    const root = paths.resolve(path);
    return (bytes) => {
        const name = decodeFilename(bytes, "utf8");
        if (settings.recursive && name && !canReadWatchEvent(root, name)) return false;
        return !settings.ignore?.(name);
    };
}
function normalizeOptions(options) {
    if (typeof options === "string") options = { encoding: options };
    options ??= {};
    validateObject(options, "options");
    const {
        signal,
        persistent = true,
        recursive = false,
        maxQueue = 2048,
        overflow = "ignore",
    } = options;
    validateBoolean(persistent, "options.persistent");
    validateBoolean(recursive, "options.recursive");
    validateAbortSignal(signal, "options.signal");
    validateInteger(maxQueue, "options.maxQueue", 1);
    validateOneOf(overflow, "options.overflow", ["ignore", "error"]);
    return {
        signal,
        persistent,
        recursive,
        maxQueue,
        overflow,
        encoding: optionEncoding(options, "utf8"),
        ignore: ignoreMatcher(options.ignore),
    };
}

function decodeFilename(bytes, encoding) {
    if (bytes === undefined || bytes === null) return null;
    const buffer = BufferCtor.from(bytes);
    return encoding === "buffer" ? buffer : buffer.toString(encoding);
}

function scheduleMicrotask(callback) {
    if (typeof queueMicrotask === "function") queueMicrotask(callback);
    else Promise.resolve().then(callback);
}

class FSWatcher extends EventEmitter {
    #handle;
    #accept;

    constructor(path, options, listener) {
        super();
        const settings = normalizeOptions(options);
        if (listener !== undefined) validateFunction(listener, "listener");
        this._encoding = settings.encoding;
        this.#accept = eventFilter(toPath(path), settings);
        this._signal = settings.signal;
        checkPermission("fs.read", toPath(path));
        this.#handle = native.fs_watch_start(toPath(path), settings.recursive, settings.persistent);
        this._closed = false;
        this._closeEmitted = false;
        this._onAbort = () => this.close();
        if (listener !== undefined) {
            this.on("change", listener);
        }
        if (this._signal) {
            if (this._signal.aborted) {
                this.close();
            } else {
                this._signal.addEventListener("abort", this._onAbort, { once: true });
            }
        }
        if (!this._closed) this._pump();
    }

    _pump() {
        if (this._closed) return;
        const id = this.#handle;
        native.fs_watch_next(id).then(
            (batch) => {
                if (this._closed || id !== this.#handle || batch === null) return;
                for (const event of batch) {
                    if (this._closed) break;
                    if (!this.#accept(event.filename)) continue;
                    this.emit(
                        "change",
                        event.eventType,
                        decodeFilename(event.filename, this._encoding)
                    );
                }
                if (!this._closed) this._pump();
            },
            (error) => {
                if (this._closed || id !== this.#handle) return;
                this._closed = true;
                native.fs_watch_close(id);
                this.emit("error", error);
                this._emitClose();
            }
        );
    }

    close() {
        if (this._closed) return;
        this._closed = true;
        const id = this.#handle;
        this.#handle = 0;
        if (id !== 0) native.fs_watch_close(id);
        if (this._signal) this._signal.removeEventListener("abort", this._onAbort);
        this._emitClose();
    }

    _emitClose() {
        if (this._closeEmitted) return;
        this._closeEmitted = true;
        scheduleMicrotask(() => this.emit("close"));
    }

    ref() {
        if (!this._closed) native.fs_watch_set_ref(this.#handle, true);
        return this;
    }

    unref() {
        if (!this._closed) native.fs_watch_set_ref(this.#handle, false);
        return this;
    }

    hasRef() {
        return !this._closed && native.fs_watch_has_ref(this.#handle);
    }

    [Symbol.asyncDispose]() {
        this.close();
        return Promise.resolve();
    }
}

export const watch =
    native &&
    function watch(path, options, listener) {
        if (typeof options === "function") {
            listener = options;
            options = undefined;
        }
        return new FSWatcher(path, options, listener);
    };

export const watchPromise =
    native &&
    async function* watchPromise(path, options) {
        const settings = normalizeOptions(options);
        checkPermission("fs.read", toPath(path));
        const accept = eventFilter(toPath(path), settings);
        const id = native.fs_watch_start(toPath(path), settings.recursive, settings.persistent);
        let closed = false;
        let aborted = null;

        const close = () => {
            if (closed) return;
            closed = true;
            native.fs_watch_close(id);
            if (settings.signal) settings.signal.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
            aborted = abortError(settings.signal.reason);
            close();
        };

        try {
            if (settings.signal) {
                if (settings.signal.aborted) {
                    aborted = abortError(settings.signal.reason);
                    close();
                } else {
                    settings.signal.addEventListener("abort", onAbort, { once: true });
                }
            }
            while (!closed) {
                const batch = await native.fs_watch_next(id);
                if (aborted !== null) throw aborted;
                if (batch === null || closed) return;
                if (batch.length > settings.maxQueue && settings.overflow === "error")
                    throw codedError("ERR_FS_WATCH_QUEUE_OVERFLOW", "fs.watch() queue overflow");
                let queued = 0;
                for (const event of batch) {
                    if (!accept(event.filename)) continue;
                    if (++queued > settings.maxQueue) break;
                    yield {
                        eventType: event.eventType,
                        filename: decodeFilename(event.filename, settings.encoding),
                    };
                    if (closed) return;
                }
            }
            if (aborted !== null) throw aborted;
        } finally {
            close();
        }
    };
