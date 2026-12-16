// Adapted from Node.js v24.24.0 lib/internal/streams/duplex.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import depLegacy from "./legacy.js";
import depReadable from "./readable.js";
import depWritable from "./writable.js";
import * as depAddAbortSignal from "./add-abort-signal.js";
import depDestroy from "./destroy.js";
import depUtils from "./utils.js";
import runtime from "njs:native/runtime";

const { ObjectDefineProperties, ObjectGetOwnPropertyDescriptor, ObjectKeys, ObjectSetPrototypeOf } =
    depPrimordials;

export default Duplex;

const Stream = depLegacy.Stream;
const Readable = depReadable;
const Writable = depWritable;

const { addAbortSignal } = depAddAbortSignal;

const destroyImpl = depDestroy;
const { kOnConstructed } = depUtils;

ObjectSetPrototypeOf(Duplex.prototype, Readable.prototype);
ObjectSetPrototypeOf(Duplex, Readable);

{
    const keys = ObjectKeys(Writable.prototype);

    for (let i = 0; i < keys.length; i++) {
        const method = keys[i];
        Duplex.prototype[method] ||= Writable.prototype[method];
    }
}

Duplex.prototype.destroy = Writable.prototype.destroy;

function Duplex(options) {
    if (!(this instanceof Duplex)) return new Duplex(options);

    this._events ??= {
        __proto__: null,
        close: undefined,
        error: undefined,
        prefinish: undefined,
        finish: undefined,
        drain: undefined,
        data: undefined,
        end: undefined,
        readable: undefined,
    };
    this._readableState = new Readable.ReadableState(options, this, true);
    this._writableState = new Writable.WritableState(options, this, true);

    if (options) {
        this.allowHalfOpen = options.allowHalfOpen !== false;

        if (options.readable === false) {
            this._readableState.readable = false;
            this._readableState.ended = true;
            this._readableState.endEmitted = true;
        }

        if (options.writable === false) {
            this._writableState.writable = false;
            this._writableState.ending = true;
            this._writableState.ended = true;
            this._writableState.finished = true;
        }

        if (typeof options.read === "function") this._read = options.read;

        if (typeof options.write === "function") this._write = options.write;

        if (typeof options.writev === "function") this._writev = options.writev;

        if (typeof options.destroy === "function") this._destroy = options.destroy;

        if (typeof options.final === "function") this._final = options.final;

        if (typeof options.construct === "function") this._construct = options.construct;

        if (options.signal) addAbortSignal(options.signal, this);
    } else {
        this.allowHalfOpen = true;
    }

    Stream.call(this, options);

    if (this._construct != null) {
        destroyImpl.construct(this, () => {
            this._readableState[kOnConstructed](this);
            this._writableState[kOnConstructed](this);
        });
    }
}

ObjectDefineProperties(Duplex.prototype, {
    writable: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writable"),
    },
    writableHighWaterMark: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableHighWaterMark"),
    },
    writableObjectMode: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableObjectMode"),
    },
    writableBuffer: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableBuffer"),
    },
    writableLength: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableLength"),
    },
    writableFinished: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableFinished"),
    },
    writableCorked: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableCorked"),
    },
    writableEnded: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableEnded"),
    },
    writableNeedDrain: {
        __proto__: null,
        ...ObjectGetOwnPropertyDescriptor(Writable.prototype, "writableNeedDrain"),
    },

    destroyed: {
        __proto__: null,
        get() {
            if (this._readableState === undefined || this._writableState === undefined) {
                return false;
            }
            return this._readableState.destroyed && this._writableState.destroyed;
        },
        set(value) {
            if (this._readableState && this._writableState) {
                this._readableState.destroyed = value;
                this._writableState.destroyed = value;
            }
        },
    },
});

let webStreamsAdapters;

function lazyWebStreams() {
    if (webStreamsAdapters === undefined)
        webStreamsAdapters = runtime.load("node/stream/web_adapter.js");
    return webStreamsAdapters;
}

Duplex.fromWeb = function (pair, options) {
    return lazyWebStreams().newStreamDuplexFromReadableWritablePair(pair, options);
};

Duplex.toWeb = function (duplex, options) {
    return lazyWebStreams().newReadableWritablePairFromDuplex(duplex, options);
};

let duplexify;

Duplex.from = function (body) {
    duplexify ??= runtime.load("node/stream/duplexify.js").default;
    return duplexify(body, "body");
};
