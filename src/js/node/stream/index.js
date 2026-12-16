// Adapted from Node.js v24.24.0 lib/stream.js (MIT; see ../LICENSE.node).
import * as depPrimordials from "../../streams/intrinsics.js";
import * as depHelpers from "./helpers.js";
import * as depOperators from "./operators.js";
import * as depErrors from "./errors.js";
import depCompose from "./compose.js";
import depState from "./state.js";
import depPipeline from "./pipeline.js";
import depDestroy from "./destroy.js";
import depEndOfStream from "./end-of-stream.js";
import depBuffer from "../buffer.js";
import depPromises from "./promises.js";
import depUtils from "./utils.js";
import { types as depUtilTypes } from "../util.js";
import depLegacy from "./legacy.js";
import depReadable from "./readable.js";
import depWritable from "./writable.js";
import depDuplex from "./duplex.js";
import depTransform from "./transform.js";
import depPassthrough from "./passthrough.js";
import depDuplexpair from "./duplexpair.js";
import * as depAddAbortSignal from "./add-abort-signal.js";

const { ObjectDefineProperty, ObjectKeys, ReflectApply } = depPrimordials;

const {
    promisify: { custom: customPromisify },
} = depHelpers;

const { streamReturningOperators, promiseReturningOperators } = depOperators;

const {
    codes: { ERR_ILLEGAL_CONSTRUCTOR },
} = depErrors;
const compose = depCompose;
const { setDefaultHighWaterMark, getDefaultHighWaterMark } = depState;
const { pipeline } = depPipeline;
const { destroyer } = depDestroy;
const { eos } = depEndOfStream;
const FastBuffer = depBuffer.Buffer[Symbol.species];

const promises = depPromises;
const utils = depUtils;
const { isArrayBufferView, isUint8Array } = depUtilTypes;

const Stream = depLegacy.Stream;

Stream.isDestroyed = utils.isDestroyed;
Stream.isDisturbed = utils.isDisturbed;
Stream.isErrored = utils.isErrored;
Stream.isReadable = utils.isReadable;
Stream.isWritable = utils.isWritable;

Stream.Readable = depReadable;
const streamKeys = ObjectKeys(streamReturningOperators);
for (let i = 0; i < streamKeys.length; i++) {
    const key = streamKeys[i];
    const op = streamReturningOperators[key];
    function fn(...args) {
        if (new.target) {
            throw new ERR_ILLEGAL_CONSTRUCTOR();
        }
        return Stream.Readable.from(ReflectApply(op, this, args));
    }
    ObjectDefineProperty(fn, "name", { __proto__: null, value: op.name });
    ObjectDefineProperty(fn, "length", { __proto__: null, value: op.length });
    ObjectDefineProperty(Stream.Readable.prototype, key, {
        __proto__: null,
        value: fn,
        enumerable: false,
        configurable: true,
        writable: true,
    });
}
const promiseKeys = ObjectKeys(promiseReturningOperators);
for (let i = 0; i < promiseKeys.length; i++) {
    const key = promiseKeys[i];
    const op = promiseReturningOperators[key];
    function fn(...args) {
        if (new.target) {
            throw new ERR_ILLEGAL_CONSTRUCTOR();
        }
        return ReflectApply(op, this, args);
    }
    ObjectDefineProperty(fn, "name", { __proto__: null, value: op.name });
    ObjectDefineProperty(fn, "length", { __proto__: null, value: op.length });
    ObjectDefineProperty(Stream.Readable.prototype, key, {
        __proto__: null,
        value: fn,
        enumerable: false,
        configurable: true,
        writable: true,
    });
}
Stream.Writable = depWritable;
Stream.Duplex = depDuplex;
Stream.Transform = depTransform;
Stream.PassThrough = depPassthrough;
Stream.duplexPair = depDuplexpair;
Stream.pipeline = pipeline;
const { addAbortSignal } = depAddAbortSignal;
Stream.addAbortSignal = addAbortSignal;
Stream.finished = eos;
Stream.destroy = destroyer;
Stream.compose = compose;
Stream.setDefaultHighWaterMark = setDefaultHighWaterMark;
Stream.getDefaultHighWaterMark = getDefaultHighWaterMark;

ObjectDefineProperty(Stream, "promises", {
    __proto__: null,
    configurable: true,
    enumerable: true,
    get() {
        return promises;
    },
});

ObjectDefineProperty(pipeline, customPromisify, {
    __proto__: null,
    enumerable: true,
    get() {
        return promises.pipeline;
    },
});

ObjectDefineProperty(eos, customPromisify, {
    __proto__: null,
    enumerable: true,
    get() {
        return promises.finished;
    },
});

Stream.Stream = Stream;

Stream._isArrayBufferView = isArrayBufferView;
Stream._isUint8Array = isUint8Array;
Stream._uint8ArrayToBuffer = function _uint8ArrayToBuffer(chunk) {
    return new FastBuffer(chunk.buffer, chunk.byteOffset, chunk.byteLength);
};
export default Stream;
export const { Readable, Writable, Duplex, Transform } = Stream;
export { promises };
