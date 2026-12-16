// Adapted from Node.js v24.24.0 lib/internal/streams/duplexify.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import depUtils from "./utils.js";
import depEndOfStream from "./end-of-stream.js";
import * as depErrors from "./errors.js";
import depDestroy from "./destroy.js";
import depDuplex from "./duplex.js";
import depReadable from "./readable.js";
import depWritable from "./writable.js";
import depFrom from "./from.js";
import * as depHelpers from "./helpers.js";

const { FunctionPrototypeCall, PromiseWithResolvers } = depPrimordials;

const {
    isReadable,
    isWritable,
    isIterable,
    isNodeStream,
    isReadableNodeStream,
    isWritableNodeStream,
    isDuplexNodeStream,
    isReadableStream,
    isWritableStream,
} = depUtils;
const { eos } = depEndOfStream;
const {
    AbortError,
    codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_RETURN_VALUE },
} = depErrors;
const { destroyer } = depDestroy;
const Duplex = depDuplex;
const Readable = depReadable;
const Writable = depWritable;
const from = depFrom;

const { isBlob } = depHelpers;
const { AbortController } = depHelpers;

class Duplexify extends Duplex {
    constructor(options) {
        super(options);

        if (options?.readable === false) {
            this._readableState.readable = false;
            this._readableState.ended = true;
            this._readableState.endEmitted = true;
        }

        if (options?.writable === false) {
            this._writableState.writable = false;
            this._writableState.ending = true;
            this._writableState.ended = true;
            this._writableState.finished = true;
        }
    }
}

export default function duplexify(body, name) {
    if (isDuplexNodeStream(body)) {
        return body;
    }

    if (isReadableNodeStream(body)) {
        return _duplexify({ __proto__: null, readable: body });
    }

    if (isWritableNodeStream(body)) {
        return _duplexify({ __proto__: null, writable: body });
    }

    if (isNodeStream(body)) {
        return _duplexify({ __proto__: null, writable: false, readable: false });
    }

    if (isReadableStream(body)) {
        return _duplexify({ __proto__: null, readable: Readable.fromWeb(body) });
    }

    if (isWritableStream(body)) {
        return _duplexify({ __proto__: null, writable: Writable.fromWeb(body) });
    }

    if (typeof body === "function") {
        const { value, write, final, destroy } = fromAsyncGen(body);

        if (isDuplexNodeStream(value)) {
            return value;
        }

        if (isIterable(value)) {
            return from(Duplexify, value, {
                objectMode: true,
                write,
                final,
                destroy,
            });
        }

        const then = value?.then;
        if (typeof then === "function") {
            let d;

            let finalized = false;

            const promise = FunctionPrototypeCall(
                then,
                value,
                (val) => {
                    if (val != null) {
                        throw new ERR_INVALID_RETURN_VALUE("nully", "body", val);
                    }

                    if (!finalized) {
                        destroyer(d);
                    }
                },
                (err) => {
                    destroyer(d, err);
                }
            );

            return (d = new Duplexify({
                objectMode: true,
                readable: false,
                write,
                final(cb) {
                    finalized = true;
                    final(async () => {
                        try {
                            await promise;
                            process.nextTick(cb, null);
                        } catch (err) {
                            process.nextTick(cb, err);
                        }
                    });
                },
                destroy,
            }));
        }

        throw new ERR_INVALID_RETURN_VALUE("Iterable, AsyncIterable or AsyncFunction", name, value);
    }

    if (isBlob(body)) {
        return duplexify(body.arrayBuffer());
    }

    if (isIterable(body)) {
        return from(Duplexify, body, {
            objectMode: true,
            writable: false,
        });
    }

    if (isReadableStream(body?.readable) && isWritableStream(body?.writable)) {
        return Duplexify.fromWeb(body);
    }

    if (typeof body?.writable === "object" || typeof body?.readable === "object") {
        const readable = body?.readable
            ? isReadableNodeStream(body?.readable)
                ? body?.readable
                : duplexify(body.readable)
            : undefined;

        const writable = body?.writable
            ? isWritableNodeStream(body?.writable)
                ? body?.writable
                : duplexify(body.writable)
            : undefined;

        return _duplexify({ __proto__: null, readable, writable });
    }

    const then = body?.then;
    if (typeof then === "function") {
        let d;

        FunctionPrototypeCall(
            then,
            body,
            (val) => {
                if (val != null) {
                    d.push(val);
                }
                d.push(null);
            },
            (err) => {
                destroyer(d, err);
            }
        );

        return (d = new Duplexify({
            objectMode: true,
            writable: false,
            read() {},
        }));
    }

    throw new ERR_INVALID_ARG_TYPE(
        name,
        [
            "Blob",
            "ReadableStream",
            "WritableStream",
            "Stream",
            "Iterable",
            "AsyncIterable",
            "Function",
            "{ readable, writable } pair",
            "Promise",
        ],
        body
    );
}

function fromAsyncGen(fn) {
    let { promise, resolve } = PromiseWithResolvers();
    const ac = new AbortController();
    const signal = ac.signal;
    const value = fn(
        (async function* () {
            while (true) {
                const _promise = promise;
                promise = null;
                const { chunk, done, cb } = await _promise;
                process.nextTick(cb);
                if (done) return;
                if (signal.aborted) throw new AbortError(undefined, { cause: signal.reason });
                ({ promise, resolve } = PromiseWithResolvers());
                yield chunk;
            }
        })(),
        { signal }
    );

    return {
        value,
        write(chunk, encoding, cb) {
            const _resolve = resolve;
            resolve = null;
            _resolve({ __proto__: null, chunk, done: false, cb });
        },
        final(cb) {
            const _resolve = resolve;
            resolve = null;
            _resolve({ __proto__: null, done: true, cb });
        },
        destroy(err, cb) {
            ac.abort(err);

            if (resolve !== null) {
                const _resolve = resolve;
                resolve = null;
                _resolve({ __proto__: null, done: true, cb() {} });
            }

            cb(err);
        },
    };
}

function _duplexify(pair) {
    const r =
        pair.readable && typeof pair.readable.read !== "function"
            ? Readable.wrap(pair.readable)
            : pair.readable;
    const w = pair.writable;

    let readable = !!isReadable(r);
    let writable = !!isWritable(w);

    let ondrain;
    let onfinish;
    let onreadable;
    let onclose;
    let d;

    function onfinished(err) {
        const cb = onclose;
        onclose = null;

        if (cb) {
            cb(err);
        } else if (err) {
            d.destroy(err);
        }
    }

    d = new Duplexify({
        readableObjectMode: !!r?.readableObjectMode,
        writableObjectMode: !!w?.writableObjectMode,
        readable,
        writable,
    });

    if (writable) {
        eos(w, (err) => {
            writable = false;
            if (err) {
                destroyer(r, err);
            }
            onfinished(err);
        });

        d._write = function (chunk, encoding, callback) {
            if (w.write(chunk, encoding)) {
                callback();
            } else {
                ondrain = callback;
            }
        };

        d._final = function (callback) {
            w.end();
            onfinish = callback;
        };

        w.on("drain", function () {
            if (ondrain) {
                const cb = ondrain;
                ondrain = null;
                cb();
            }
        });

        w.on("finish", function () {
            if (onfinish) {
                const cb = onfinish;
                onfinish = null;
                cb();
            }
        });
    }

    if (readable) {
        eos(r, (err) => {
            readable = false;
            if (err) {
                destroyer(w, err);
            }
            onfinished(err);
        });

        r.on("readable", function () {
            if (onreadable) {
                const cb = onreadable;
                onreadable = null;
                cb();
            }
        });

        r.on("end", function () {
            d.push(null);
        });

        d._read = function () {
            while (true) {
                const buf = r.read();

                if (buf === null) {
                    onreadable = d._read;
                    return;
                }

                if (!d.push(buf)) {
                    return;
                }
            }
        };
    }

    d._destroy = function (err, callback) {
        if (!err && onclose !== null) {
            err = new AbortError();
        }

        onreadable = null;
        ondrain = null;
        onfinish = null;

        if (onclose === null) {
            callback(err);
        } else {
            onclose = callback;
            destroyer(w, err);
            destroyer(r, err);
        }
    };

    return d;
}
