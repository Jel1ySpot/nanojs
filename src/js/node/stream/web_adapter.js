import { invalidArgType, invalidArgValue, abortError } from "../errors.js";
import { Buffer } from "../buffer.js";
import webStreams from "../../web_streams.js";
import Readable from "./readable.js";
import Writable from "./writable.js";
import Duplex from "./duplex.js";
import state from "./state.js";
const { getDefaultHighWaterMark } = state;
const nextTick = process.nextTick;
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

function readableToWeb(stream, options = {}) {
    if (!stream || typeof stream.read !== "function" || typeof stream.on !== "function")
        throw invalidArgType("streamReadable", "stream.Readable", stream);
    const { type, strategy } = options;
    if (type !== undefined && type !== "bytes") throw invalidArgValue("options.type", type);
    const bytes = type === "bytes";
    const highWaterMark =
        stream.readableHighWaterMark ?? getDefaultHighWaterMark(Boolean(stream.readableObjectMode));
    let controller,
        settled = false;
    function cleanup() {
        stream.off("data", onData);
        stream.off("end", onEnd);
        stream.off("error", onError);
        stream.off("close", onClose);
    }
    function onError(error) {
        if (settled) return;
        settled = true;
        cleanup();
        controller.error(error);
    }
    function onEnd() {
        if (settled) return;
        settled = true;
        cleanup();
        const request = controller.byobRequest;
        controller.close();
        request?.respond(0);
    }
    function onClose() {
        if (!settled) onError(stream.errored ?? abortError());
    }
    function onData(chunk) {
        if (settled) return;
        if (chunk instanceof Uint8Array && (bytes || !stream.readableObjectMode))
            chunk = new Uint8Array(chunk);
        controller.enqueue(chunk);
        if (controller.desiredSize <= 0) stream.pause();
    }
    stream.pause();
    return new webStreams.ReadableStream(
        {
            type,
            start(ctrl) {
                controller = ctrl;
                if (stream.readableEnded) return onEnd();
                if (stream.destroyed) return onClose();
                stream.on("data", onData);
                stream.once("end", onEnd);
                stream.once("error", onError);
                stream.once("close", onClose);
            },
            pull() {
                if (!settled) stream.resume();
            },
            cancel(reason) {
                if (settled) return;
                settled = true;
                cleanup();
                return new Promise((resolve, reject) =>
                    stream.destroy(reason instanceof Error ? reason : undefined, (err) =>
                        err && err !== reason ? reject(err) : resolve()
                    )
                );
            },
        },
        strategy ?? { highWaterMark: bytes ? 0 : highWaterMark }
    );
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
                }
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
            }
        );
    }

    attachAbortSignal(stream, opts.signal);
    return stream;
}

function writableToWeb(stream) {
    const classes = webStreams;
    if (!stream || typeof stream.write !== "function" || typeof stream.end !== "function") {
        throw invalidArgType("streamWritable", "stream.Writable", stream);
    }
    return new classes.WritableStream({
        write(chunk) {
            if (
                !stream.writableObjectMode &&
                (chunk instanceof ArrayBuffer ||
                    (typeof SharedArrayBuffer !== "undefined" &&
                        chunk instanceof SharedArrayBuffer))
            )
                chunk = Buffer.from(chunk);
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
            writer.ready
                .then(() => writer.write(chunk))
                .then(
                    function written() {
                        callback();
                    },
                    function writeFailed(error) {
                        callback(error);
                    }
                );
        },
        final(callback) {
            Promise.resolve(writer.close()).then(
                function closed() {
                    callback();
                },
                function closeFailed(error) {
                    callback(error);
                }
            );
        },
        destroy(error, callback) {
            Promise.resolve(writer.abort(error)).then(
                function aborted() {
                    callback(error);
                },
                function abortFailed() {
                    callback(error);
                }
            );
        },
    });

    attachAbortSignal(stream, opts.signal);
    return stream;
}

function duplexToWeb(stream, options = {}) {
    if (!stream || !stream._readableState || !stream._writableState) {
        throw invalidArgType("streamDuplex", "stream.Duplex", stream);
    }
    return {
        writable: writableToWeb(stream),
        readable: readableToWeb(stream, {
            type: options.readableType ?? options.type,
            strategy: options.readableStrategy,
        }),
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
            writer.ready
                .then(() => writer.write(chunk))
                .then(
                    function written() {
                        callback();
                    },
                    function writeFailed(error) {
                        callback(error);
                    }
                );
        },
        final(callback) {
            Promise.resolve(writer.close()).then(
                function closed() {
                    callback();
                },
                function closeFailed(error) {
                    callback(error);
                }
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
            }
        );
    }

    attachAbortSignal(stream, opts.signal);
    return stream;
}

export {
    readableToWeb as newReadableStreamFromStreamReadable,
    readableFromWeb as newStreamReadableFromReadableStream,
    writableToWeb as newWritableStreamFromStreamWritable,
    writableFromWeb as newStreamWritableFromWritableStream,
    duplexToWeb as newReadableWritablePairFromDuplex,
    duplexFromWeb as newStreamDuplexFromReadableWritablePair,
};
