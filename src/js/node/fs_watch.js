import { fs, Buffer as BufferCtor } from "../node.js";
import EventEmitter from "./events.js";

// Node-compatible `fs.watch` / `fs.promises.watch` on top of the native
// inotify bridge. The native layer reports raw event names and filename bytes;
// this bootstrap adds Node's EventEmitter surface, encoding, abort, ref/unref,
// and async-iterator cleanup.
(function bootstrapNodeFsWatch() {
    "use strict";

    if (
        typeof globalThis.__njs_fs_watch_start !== "function" ||
        typeof globalThis.__njs_fs_watch_next !== "function" ||
        typeof globalThis.__njs_fs_watch_close !== "function"
    ) {
        return;
    }

    function invalidOption(value) {
        const error = new TypeError(
            "The argument 'options.encoding' is invalid. Received " + String(value)
        );
        error.code = "ERR_INVALID_ARG_VALUE";
        return error;
    }

    function normalizeOptions(options) {
        if (typeof options === "string") options = { encoding: options };
        if (options === undefined || options === null) options = {};
        let encoding =
            options.encoding === undefined ? "utf8" : String(options.encoding).toLowerCase();
        if (encoding === "utf-8") encoding = "utf8";
        if (encoding !== "utf8" && encoding !== "buffer") throw invalidOption(options.encoding);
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

    function rejectionFor(_signal) {
        return abortError();
    }

    function scheduleMicrotask(callback) {
        if (typeof queueMicrotask === "function") queueMicrotask(callback);
        else Promise.resolve().then(callback);
    }

    class FSWatcher extends EventEmitter {
        constructor(path, options, listener) {
            super();
            const settings = normalizeOptions(options);
            if (listener !== undefined && typeof listener !== "function") {
                const error = new TypeError('The "listener" argument must be of type function');
                error.code = "ERR_INVALID_ARG_TYPE";
                throw error;
            }
            this._encoding = settings.encoding;
            this._signal = settings.signal;
            this._handle = globalThis.__njs_fs_watch_start(
                String(path),
                settings.recursive,
                settings.persistent
            );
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
            globalThis.__njs_fs_watch_next(
                id,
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
                    globalThis.__njs_fs_watch_close(id);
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
            if (id !== 0) globalThis.__njs_fs_watch_close(id);
            if (this._signal) this._signal.removeEventListener("abort", this._onAbort);
            this._emitClose();
        }

        _emitClose() {
            if (this._closeEmitted) return;
            this._closeEmitted = true;
            scheduleMicrotask(() => this.emit("close"));
        }

        ref() {
            if (!this._closed) globalThis.__njs_fs_watch_set_ref(this._handle, true);
            return this;
        }

        unref() {
            if (!this._closed) globalThis.__njs_fs_watch_set_ref(this._handle, false);
            return this;
        }

        hasRef() {
            return !this._closed && globalThis.__njs_fs_watch_has_ref(this._handle);
        }

        [Symbol.asyncDispose]() {
            this.close();
            return Promise.resolve();
        }
    }

    function watch(path, options, listener) {
        if (typeof options === "function") {
            listener = options;
            options = undefined;
        }
        return new FSWatcher(path, options, listener);
    }

    async function* watchPromise(path, options) {
        const settings = normalizeOptions(options);
        let id = globalThis.__njs_fs_watch_start(
            String(path),
            settings.recursive,
            settings.persistent
        );
        let closed = false;
        let aborted = null;
        let pendingResolve = null;
        let pendingReject = null;

        const close = () => {
            if (closed) return;
            closed = true;
            globalThis.__njs_fs_watch_close(id);
            if (settings.signal) settings.signal.removeEventListener("abort", onAbort);
            if (pendingResolve !== null) {
                const resolve = pendingResolve;
                pendingResolve = null;
                pendingReject = null;
                resolve(null);
            }
        };
        const onAbort = () => {
            aborted = rejectionFor(settings.signal);
            close();
        };

        const nextBatch = () =>
            new Promise((resolve, reject) => {
                pendingResolve = resolve;
                pendingReject = reject;
                globalThis.__njs_fs_watch_next(
                    id,
                    (batch) => {
                        pendingResolve = null;
                        pendingReject = null;
                        resolve(batch);
                    },
                    (error) => {
                        pendingResolve = null;
                        pendingReject = null;
                        reject(error);
                    }
                );
            });

        try {
            if (settings.signal) {
                if (settings.signal.aborted) {
                    aborted = rejectionFor(settings.signal);
                    close();
                } else {
                    settings.signal.addEventListener("abort", onAbort, { once: true });
                }
            }
            while (!closed) {
                const batch = await nextBatch();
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
    }

    fs.watch = watch;
    if (fs.promises) fs.promises.watch = watchPromise;
})();
