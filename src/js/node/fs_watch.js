import native from "njs:native/fs_watch";
import { invalidArgValue, validateFunction } from "./errors.js";
import { Buffer as BufferCtor } from "./buffer.js";
import EventEmitter from "./events.js";

// Node-compatible `fs.watch` / `fs.promises.watch` on top of the native
// inotify bridge. The native layer reports raw event names and filename bytes;
// this bootstrap adds Node's EventEmitter surface, encoding, abort, ref/unref,
// and async-iterator cleanup.
function normalizeOptions(options) {
    if (typeof options === "string") options = { encoding: options };
    if (options === undefined || options === null) options = {};
    let encoding = options.encoding === undefined ? "utf8" : String(options.encoding).toLowerCase();
    if (encoding === "utf-8") encoding = "utf8";
    if (encoding !== "utf8" && encoding !== "buffer")
        throw invalidArgValue("options.encoding", options.encoding);
    return {
        persistent: options.persistent !== false,
        recursive: Boolean(options.recursive),
        encoding,
        signal: options.signal,
    };
}

function decodeFilename(bytes, encoding) {
    if (bytes === undefined || bytes === null) return null;
    const buffer = BufferCtor.from(bytes);
    return encoding === "buffer" ? buffer : buffer.toString("utf8");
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

class FSWatcher extends EventEmitter {
    constructor(path, options, listener) {
        super();
        const settings = normalizeOptions(options);
        if (listener !== undefined) validateFunction(listener, "listener");
        this._encoding = settings.encoding;
        this._signal = settings.signal;
        this._handle = native.fs_watch_start(String(path), settings.recursive, settings.persistent);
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
        const id = this._handle;
        native.fs_watch_next(id).then(
            (batch) => {
                if (this._closed || id !== this._handle || batch === null) return;
                for (const event of batch) {
                    if (this._closed) break;
                    this.emit(
                        "change",
                        event.eventType,
                        decodeFilename(event.filename, this._encoding)
                    );
                }
                if (!this._closed) this._pump();
            },
            (error) => {
                if (this._closed || id !== this._handle) return;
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
        const id = this._handle;
        this._handle = 0;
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
        if (!this._closed) native.fs_watch_set_ref(this._handle, true);
        return this;
    }

    unref() {
        if (!this._closed) native.fs_watch_set_ref(this._handle, false);
        return this;
    }

    hasRef() {
        return !this._closed && native.fs_watch_has_ref(this._handle);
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
        const id = native.fs_watch_start(String(path), settings.recursive, settings.persistent);
        let closed = false;
        let aborted = null;

        const close = () => {
            if (closed) return;
            closed = true;
            native.fs_watch_close(id);
            if (settings.signal) settings.signal.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
            aborted = abortError();
            close();
        };

        try {
            if (settings.signal) {
                if (settings.signal.aborted) {
                    aborted = abortError();
                    close();
                } else {
                    settings.signal.addEventListener("abort", onAbort, { once: true });
                }
            }
            while (!closed) {
                const batch = await native.fs_watch_next(id);
                if (aborted !== null) throw aborted;
                if (batch === null || closed) return;
                for (const event of batch) {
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
