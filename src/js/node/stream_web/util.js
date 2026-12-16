// Adapted from Node.js v24.24.0 lib/internal/webstreams/util.js (MIT; see ../LICENSE.node).
import {
    ArrayBufferPrototypeGetByteLength,
    ArrayBufferPrototypeGetDetached,
    ArrayBufferPrototypeSlice,
    DataViewPrototypeGetBuffer,
    DataViewPrototypeGetByteLength,
    DataViewPrototypeGetByteOffset,
    FunctionPrototypeCall,
    MathMax,
    NumberIsNaN,
    ObjectFreeze,
    PromisePrototypeThen,
    PromiseReject,
    PromiseResolve,
    TypedArrayPrototypeGetBuffer,
    TypedArrayPrototypeGetByteLength,
    TypedArrayPrototypeGetByteOffset,
} from "../stream/primordials.js";
import * as errors from "./errors.js";
import util from "../util.js";
import { types } from "../util.js";
import runtime from "njs:native/runtime";
import { copyArrayBuffer, assert } from "./helpers.js";
import { validateFunction } from "../validators.js";

const { ERR_INVALID_ARG_VALUE } = errors;

const { inspect } = util;

const { isDataView } = types;

const kState = Symbol("kState");
const kType = Symbol("kType");

const getNonWritablePropertyDescriptor = (value) => {
    return {
        __proto__: null,
        configurable: true,
        value,
    };
};

function extractHighWaterMark(value, defaultHWM) {
    if (value === undefined) return defaultHWM;
    const coercedValue = +value;
    if (NumberIsNaN(coercedValue) || coercedValue < 0)
        throw new ERR_INVALID_ARG_VALUE.RangeError("strategy.highWaterMark", value);
    return coercedValue;
}

const defaultSizeAlgorithm = () => 1;

function extractSizeAlgorithm(size) {
    if (size === undefined) return defaultSizeAlgorithm;
    validateFunction(size, "strategy.size");
    return size;
}

function customInspect(depth, options, name, data) {
    if (depth < 0) return this;

    const opts = {
        ...options,
        depth: options.depth == null ? null : options.depth - 1,
    };

    return `${name} ${inspect(data, opts)}`;
}

function ArrayBufferViewGetBuffer(view) {
    return isDataView(view) ? DataViewPrototypeGetBuffer(view) : TypedArrayPrototypeGetBuffer(view);
}

function ArrayBufferViewGetByteLength(view) {
    return isDataView(view)
        ? DataViewPrototypeGetByteLength(view)
        : TypedArrayPrototypeGetByteLength(view);
}

function ArrayBufferViewGetByteOffset(view) {
    return isDataView(view)
        ? DataViewPrototypeGetByteOffset(view)
        : TypedArrayPrototypeGetByteOffset(view);
}

function cloneAsUint8Array(view) {
    const buffer = ArrayBufferViewGetBuffer(view);
    const byteOffset = ArrayBufferViewGetByteOffset(view);
    const byteLength = ArrayBufferViewGetByteLength(view);
    return new Uint8Array(ArrayBufferPrototypeSlice(buffer, byteOffset, byteOffset + byteLength));
}

function canCopyArrayBuffer(toBuffer, toIndex, fromBuffer, fromIndex, count) {
    return (
        toBuffer !== fromBuffer &&
        !ArrayBufferPrototypeGetDetached(toBuffer) &&
        !ArrayBufferPrototypeGetDetached(fromBuffer) &&
        toIndex + count <= ArrayBufferPrototypeGetByteLength(toBuffer) &&
        fromIndex + count <= ArrayBufferPrototypeGetByteLength(fromBuffer)
    );
}

function isBrandCheck(brand) {
    return (value) => {
        return value != null && value[kState] !== undefined && value[kType] === brand;
    };
}

class Queue {
    constructor(listLength = 8) {
        this.head = 0;
        this.tail = 0;

        this.length = 0;
        this.capacityMask = listLength - 1;
        this.list = new Array(listLength);
        this.dequeuedSize = 0;
    }

    push(entry) {
        if (this.length === this.list.length) this.grow();
        const tail = this.tail;
        this.list[tail] = entry;
        this.tail = (tail + 1) & this.capacityMask;
        this.length++;
    }

    shift() {
        const head = this.head;
        const list = this.list;
        const entry = list[head];
        list[head] = undefined;
        this.head = (head + 1) & this.capacityMask;
        if (--this.length === 0) this.rewind();
        return entry;
    }

    peek() {
        return this.list[this.head];
    }

    pushPair(value, size) {
        if (this.length * 2 === this.list.length) this.grow();
        const tail = this.tail;
        const list = this.list;
        list[tail] = value;
        list[tail + 1] = size;
        this.tail = (tail + 2) & this.capacityMask;
        this.length++;
    }

    shiftPair() {
        const head = this.head;
        const list = this.list;
        const value = list[head];
        this.dequeuedSize = list[head + 1];
        list[head] = undefined;
        list[head + 1] = undefined;
        this.head = (head + 2) & this.capacityMask;
        if (--this.length === 0) this.rewind();
        return value;
    }

    peekPairValue() {
        return this.list[this.head];
    }

    grow() {
        const list = this.list;
        const capacity = list.length;
        const head = this.head;
        if (head !== 0) {
            const relinearized = new Array(capacity * 2);
            let n = 0;
            for (let i = head; i < capacity; i++) relinearized[n++] = list[i];
            for (let i = 0; i < head; i++) relinearized[n++] = list[i];
            this.list = relinearized;
            this.head = 0;
        } else {
            list.length = capacity * 2;
        }
        this.tail = capacity;
        this.capacityMask = capacity * 2 - 1;
    }

    rewind() {
        this.head = 0;
        this.tail = 0;
        if (this.list.length > 1024) {
            this.list.length = 8;
            this.capacityMask = 0b111;
        }
    }
}

const kEmptyQueue = ObjectFreeze(new Queue(0));

function materializeQueue(state) {
    const queue = state.queue;
    if (queue === kEmptyQueue) return (state.queue = new Queue());
    return queue;
}

function dequeueValue(controller) {
    const state = controller[kState];
    const queue = state.queue;
    assert(queue.length);
    const value = queue.shiftPair();
    state.queueTotalSize = MathMax(0, state.queueTotalSize - queue.dequeuedSize);
    return value;
}

function resetQueue(controller) {
    const state = controller[kState];
    state.queue = kEmptyQueue;
    state.queueTotalSize = 0;
}

function peekQueueValue(controller) {
    const state = controller[kState];
    assert(state.queue.length);
    return state.queue.peekPairValue();
}

function enqueueValueWithSize(controller, value, size) {
    const state = controller[kState];
    const coercedSize = +size;
    if (NumberIsNaN(coercedSize) || coercedSize < 0 || coercedSize === Infinity) {
        throw new ERR_INVALID_ARG_VALUE.RangeError("size", size);
    }
    materializeQueue(state).pushPair(value, coercedSize);
    state.queueTotalSize += coercedSize;
}

function createRawCallback1Param(name, fn, thisArg) {
    validateFunction(fn, name);
    return (arg) => FunctionPrototypeCall(fn, thisArg, arg);
}

function createRawCallback2Params(name, fn, thisArg) {
    validateFunction(fn, name);
    return (arg1, arg2) => FunctionPrototypeCall(fn, thisArg, arg1, arg2);
}

function createPromiseCallback1Param(name, fn, thisArg) {
    validateFunction(fn, name);
    return async (arg) => FunctionPrototypeCall(fn, thisArg, arg);
}

function promiseCall1Param(fn, thisArg, arg) {
    let result;
    try {
        result = FunctionPrototypeCall(fn, thisArg, arg);
    } catch (error) {
        return PromiseReject(error);
    }
    return promiseResolvedWith(result);
}

function promiseCallNoParams(fn, thisArg) {
    let result;
    try {
        result = FunctionPrototypeCall(fn, thisArg);
    } catch (error) {
        return PromiseReject(error);
    }
    return promiseResolvedWith(result);
}

function promiseResolvedWith(value) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) {
        return PromiseResolve(value);
    }
    return new Promise((resolve) => resolve(value));
}

const kResolvedPromise = PromiseResolve();

const kParkedAlgorithmResult = Symbol("kParkedAlgorithmResult");

const kDeferredStart = Symbol("kDeferredStart");

function deferredStartAlgorithm() {
    return kDeferredStart;
}

function thenAlgorithmResult(result, onFulfilled, onRejected) {
    if (result === kParkedAlgorithmResult) return;
    if (result === null || (typeof result !== "object" && typeof result !== "function")) {
        PromisePrototypeThen(kResolvedPromise, onFulfilled);
    } else {
        PromisePrototypeThen(PromiseResolve(result), onFulfilled, onRejected);
    }
}

function isPromisePending(promise) {
    return promise !== undefined && runtime.isPromisePending(promise);
}

function resolvedRecord() {
    return {
        promise: PromiseResolve(),
        resolve: undefined,
        reject: undefined,
    };
}

function rejectedHandledRecord(error) {
    const record = {
        promise: PromiseReject(error),
        resolve: undefined,
        reject: undefined,
    };
    setPromiseHandled(record.promise);
    return record;
}

const kPendingPromise = new Promise(() => {});

function setPromiseHandled(promise) {
    if (promise === kPendingPromise) return;

    PromisePrototypeThen(promise, undefined, () => {});
}

function nonOpCallback() {}

async function nonOpCancel() {}
export {
    Queue,
    createRawCallback2Params,
    customInspect,
    defaultSizeAlgorithm,
    dequeueValue,
    enqueueValueWithSize,
    extractHighWaterMark,
    extractSizeAlgorithm,
    getNonWritablePropertyDescriptor,
    isBrandCheck,
    isPromisePending,
    kDeferredStart,
    kEmptyQueue,
    kState,
    kType,
    nonOpCallback,
    peekQueueValue,
    promiseCall1Param,
    promiseCallNoParams,
    rejectedHandledRecord,
    resetQueue,
    resolvedRecord,
    setPromiseHandled,
    thenAlgorithmResult,
    ArrayBufferViewGetBuffer,
    ArrayBufferViewGetByteLength,
    ArrayBufferViewGetByteOffset,
    canCopyArrayBuffer,
    cloneAsUint8Array,
    copyArrayBuffer,
    createPromiseCallback1Param,
    createRawCallback1Param,
    kParkedAlgorithmResult,
    kPendingPromise,
    kResolvedPromise,
    materializeQueue,
    nonOpCancel,
    deferredStartAlgorithm,
};
