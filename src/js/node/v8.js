import runtime from "njs:native/runtime";
import { validateFunction, validateString, validateObject, validateUint32 } from "./validators.js";
import { invalidArgType, invalidArgValue, codedError } from "./errors.js";
import { getBuiltin } from "../registry.js";
import nativeV8 from "njs:native/v8";
import asyncHooks from "njs:native/async_hooks";
import { Buffer as BufferCtor } from "./buffer.js";
import {
    getHeapSnapshot,
    writeHeapSnapshot,
    getHeapCodeStatistics,
    getHeapStatistics,
    getHeapSpaceStatistics,
    getCppHeapStatistics,
} from "./v8/heap.js";

// ---------------------------------------------------------------------------
// Value serialization and the Serializer/Deserializer classes
// ---------------------------------------------------------------------------

if (
    !nativeV8 ||
    typeof nativeV8.serialize !== "function" ||
    typeof nativeV8.deserialize !== "function"
) {
    throw new Error("nanojs:node:v8 requires the native value serializer");
}

const WIRE_VERSION = 1;
const ENTRY_VALUE = 0;
const ENTRY_UINT32 = 1;
const ENTRY_UINT64 = 2;
const ENTRY_DOUBLE = 3;
const ENTRY_RAW = 4;

function serializeError(message) {
    const error = new Error(message);
    error.name = "DataCloneError";
    return error;
}

function toBytes(value, name) {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer) {
        return new Uint8Array(value);
    }
    const error = new TypeError(
        'The "' + name + '" argument must be an instance of Buffer, TypedArray, or DataView'
    );
    error.code = "ERR_INVALID_ARG_TYPE";
    throw error;
}

function validateSerializable(value, seen) {
    const type = typeof value;
    if (type === "symbol" || type === "function") {
        throw serializeError("A " + type + " cannot be serialized");
    }
    if (value === null || type !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (
        value instanceof Date ||
        value instanceof RegExp ||
        value instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer) ||
        ArrayBuffer.isView(value)
    ) {
        return;
    }
    if (value instanceof Map) {
        for (const [key, item] of value) {
            validateSerializable(key, seen);
            validateSerializable(item, seen);
        }
        return;
    }
    if (value instanceof Set) {
        for (const item of value) validateSerializable(item, seen);
        return;
    }
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            validateSerializable(value[index], seen);
        }
        return;
    }
    for (const key of Object.keys(value)) {
        validateSerializable(value[key], seen);
    }
}

function rawSerialize(value) {
    validateSerializable(value, new Set());
    const view = nativeV8.serialize(value);
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function rawDeserialize(bytes) {
    return nativeV8.deserialize(bytes);
}

function encodeEntries(entries) {
    let size = 6;
    for (const entry of entries) {
        size += 1;
        if (entry.type === ENTRY_VALUE || entry.type === ENTRY_RAW) {
            size += 4 + entry.data.length;
        } else if (entry.type === ENTRY_UINT32) {
            size += 4;
        } else if (entry.type === ENTRY_UINT64 || entry.type === ENTRY_DOUBLE) {
            size += 8;
        } else {
            throw new Error("nanojs: invalid serializer entry type");
        }
    }
    const output = new Uint8Array(size);
    const view = new DataView(output.buffer);
    output[0] = 0xff;
    output[1] = WIRE_VERSION;
    view.setUint32(2, entries.length, true);
    let offset = 6;
    for (const entry of entries) {
        output[offset] = entry.type;
        offset += 1;
        if (entry.type === ENTRY_VALUE || entry.type === ENTRY_RAW) {
            view.setUint32(offset, entry.data.length, true);
            offset += 4;
            output.set(entry.data, offset);
            offset += entry.data.length;
        } else if (entry.type === ENTRY_UINT32) {
            view.setUint32(offset, entry.value >>> 0, true);
            offset += 4;
        } else if (entry.type === ENTRY_UINT64) {
            view.setBigUint64(offset, BigInt(entry.value) & 0xffff_ffff_ffff_ffffn, true);
            offset += 8;
        } else {
            view.setFloat64(offset, entry.value, true);
            offset += 8;
        }
    }
    return output;
}

function decodeEntries(bytes) {
    if (!(bytes instanceof Uint8Array)) bytes = toBytes(bytes, "data");
    if (bytes.length < 6 || bytes[0] !== 0xff) {
        throw new Error("Unable to deserialize cloned data due to invalid or unsupported version.");
    }
    const version = bytes[1];
    if (version !== WIRE_VERSION) {
        throw new Error(
            "Unable to deserialize cloned data due to an unsupported nanojs wire-format version."
        );
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(2, true);
    const entries = [];
    let offset = 6;
    for (let index = 0; index < count; index += 1) {
        if (offset >= bytes.length) throw new Error("Unable to deserialize cloned data.");
        const type = bytes[offset];
        offset += 1;
        if (type === ENTRY_VALUE || type === ENTRY_RAW) {
            if (offset + 4 > bytes.length) throw new Error("Unable to deserialize cloned data.");
            const length = view.getUint32(offset, true);
            offset += 4;
            if (offset + length > bytes.length)
                throw new Error("Unable to deserialize cloned data.");
            entries.push({ type, data: bytes.subarray(offset, offset + length) });
            offset += length;
        } else if (type === ENTRY_UINT32) {
            if (offset + 4 > bytes.length) throw new Error("Unable to deserialize cloned data.");
            entries.push({ type, value: view.getUint32(offset, true) });
            offset += 4;
        } else if (type === ENTRY_UINT64) {
            if (offset + 8 > bytes.length) throw new Error("Unable to deserialize cloned data.");
            entries.push({ type, value: view.getBigUint64(offset, true) });
            offset += 8;
        } else if (type === ENTRY_DOUBLE) {
            if (offset + 8 > bytes.length) throw new Error("Unable to deserialize cloned data.");
            entries.push({ type, value: view.getFloat64(offset, true) });
            offset += 8;
        } else {
            throw new Error("Unable to deserialize cloned data.");
        }
    }
    if (offset !== bytes.length) throw new Error("Unable to deserialize cloned data.");
    return { version, entries };
}

function serialize(value) {
    const bytes = encodeEntries([{ type: ENTRY_VALUE, data: rawSerialize(value) }]);
    return BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function deserialize(data) {
    const decoded = decodeEntries(toBytes(data, "buffer"));
    if (decoded.entries.length !== 1 || decoded.entries[0].type !== ENTRY_VALUE) {
        throw new Error("Unable to deserialize cloned data.");
    }
    return rawDeserialize(decoded.entries[0].data);
}

function serializationConstructor(ctor) {
    const name = ctor.name;
    const wrapped = new Proxy(ctor, {
        apply() {
            throw Object.assign(
                new TypeError(`Class constructor ${name} cannot be invoked without 'new'`),
                {
                    code: "ERR_CONSTRUCT_CALL_REQUIRED",
                }
            );
        },
    });
    ctor.prototype.constructor = wrapped;
    return wrapped;
}

const Serializer = serializationConstructor(
    class Serializer {
        constructor() {
            this._entries = [];
            this._headerWritten = false;
            this._arrayBuffers = new Map();
            this._treatViewsAsHostObjects = false;
        }

        writeHeader() {
            this._entries = [];
            this._headerWritten = true;
            return undefined;
        }

        writeValue(value) {
            this._entries.push({ type: ENTRY_VALUE, data: rawSerialize(value) });
            return true;
        }

        writeUint32(value) {
            this._entries.push({ type: ENTRY_UINT32, value: Number(value) });
            return undefined;
        }

        writeUint64(value) {
            this._entries.push({ type: ENTRY_UINT64, value: value });
            return undefined;
        }

        writeDouble(value) {
            this._entries.push({ type: ENTRY_DOUBLE, value: Number(value) });
            return undefined;
        }

        writeRawBytes(value) {
            const bytes = toBytes(value, "value");
            this._entries.push({
                type: ENTRY_RAW,
                data: new Uint8Array(bytes),
            });
            return undefined;
        }

        releaseBuffer() {
            const bytes = encodeEntries(this._entries);
            this._entries = [];
            this._headerWritten = false;
            return BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }

        transferArrayBuffer(id, arrayBuffer) {
            if (typeof id !== "number" || !Number.isInteger(id) || id < 0) {
                const error = new RangeError('The value of "id" is out of range.');
                error.code = "ERR_OUT_OF_RANGE";
                throw error;
            }
            if (!(arrayBuffer instanceof ArrayBuffer)) {
                const error = new TypeError(
                    'The "arrayBuffer" argument must be an instance of ArrayBuffer'
                );
                error.code = "ERR_INVALID_ARG_TYPE";
                throw error;
            }
            this._arrayBuffers.set(id, arrayBuffer);
        }

        _setTreatArrayBufferViewsAsHostObjects(flag) {
            this._treatViewsAsHostObjects = Boolean(flag);
        }

        _getDataCloneError(message) {
            return serializeError(String(message));
        }
    }
);

const Deserializer = serializationConstructor(
    class Deserializer {
        constructor(data) {
            const decoded = decodeEntries(toBytes(data, "buffer"));
            this._version = decoded.version;
            this._entries = decoded.entries;
            this._offset = 0;
            this._arrayBuffers = new Map();
            this._treatViewsAsHostObjects = false;
        }

        readHeader() {
            return true;
        }

        getWireFormatVersion() {
            return this._version;
        }

        _next(type, name) {
            if (this._offset >= this._entries.length) {
                throw new Error("Unable to deserialize cloned data.");
            }
            const entry = this._entries[this._offset];
            if (entry.type !== type) {
                throw new Error("Unable to deserialize cloned data: expected " + name + ".");
            }
            this._offset += 1;
            return entry;
        }

        readValue() {
            return rawDeserialize(this._next(ENTRY_VALUE, "a serialized value").data);
        }

        readUint32() {
            return this._next(ENTRY_UINT32, "a uint32").value >>> 0;
        }

        readUint64() {
            return BigInt(this._next(ENTRY_UINT64, "a uint64").value);
        }

        readDouble() {
            return this._next(ENTRY_DOUBLE, "a double").value;
        }

        readRawBytes(length) {
            const entry = this._next(ENTRY_RAW, "raw bytes");
            if (length !== undefined && Number(length) !== entry.data.length) {
                throw new Error("Unable to deserialize cloned data.");
            }
            return BufferCtor.from(entry.data);
        }

        transferArrayBuffer(id, arrayBuffer) {
            if (typeof id !== "number" || !Number.isInteger(id) || id < 0) {
                const error = new RangeError('The value of "id" is out of range.');
                error.code = "ERR_OUT_OF_RANGE";
                throw error;
            }
            if (!(arrayBuffer instanceof ArrayBuffer)) {
                const error = new TypeError(
                    'The "arrayBuffer" argument must be an instance of ArrayBuffer'
                );
                error.code = "ERR_INVALID_ARG_TYPE";
                throw error;
            }
            this._arrayBuffers.set(id, arrayBuffer);
        }

        _setTreatArrayBufferViewsAsHostObjects(flag) {
            this._treatViewsAsHostObjects = Boolean(flag);
        }

        _readHostObject() {
            throw serializeError("Host objects cannot be deserialized by nanojs");
        }
    }
);

class DefaultSerializer extends Serializer {
    _writeHostObject(object) {
        throw serializeError(
            "Cannot serialize host object of type " + Object.prototype.toString.call(object)
        );
    }
}

class DefaultDeserializer extends Deserializer {
    _readHostObject() {
        throw serializeError("Cannot read host object; nanojs has no host object table");
    }
}

// ---------------------------------------------------------------------------
// Remaining Node v8 surface
// ---------------------------------------------------------------------------

function cachedDataVersionTag() {
    return nativeV8.cachedDataVersionTag() >>> 0;
}

function isStringOneByteRepresentation(value) {
    validateString(value, "content");
    for (let index = 0; index < value.length; index += 1) {
        if (value.charCodeAt(index) > 0xff) return false;
    }
    return true;
}

let queryWarning = false;
function queryObjects(constructor, options = {}) {
    validateFunction(constructor, "constructor");
    validateObject(options, "options");
    const { format = "count" } = options;
    if (format !== "count" && format !== "summary") throw invalidArgValue("options.format", format);
    if (!queryWarning) {
        queryWarning = true;
        process.emitWarning(
            "v8.queryObjects() is an experimental feature and might change at any time",
            "ExperimentalWarning"
        );
    }
    const result = nativeV8.queryObjects(constructor.prototype, format === "summary");
    if (format === "count") return result;
    const { inspect } = getBuiltin("util");
    return result.map((value) =>
        inspect(value, { depth: 0, customInspect: false, getters: false })
    );
}

function setFlagsFromString(flags) {
    validateString(flags, "flags");
    // QuickJS has no V8 flag table.  Accepting the call is the accurate
    // behavior for an engine with no V8 flags to set; nothing is hidden.
    return undefined;
}

function setHeapSnapshotNearHeapLimit(limit) {
    validateUint32(limit, "limit", true);
    if (!nativeV8.nearLimit(limit))
        throw codedError(
            "ERR_NANOJS_UNSUPPORTED",
            "Near-limit snapshots require a worker heap limit"
        );
}

// Promise hooks are forwarded by the shared native QuickJS promise hook.  The
// async-hooks dispatcher and this dispatcher are independent subscribers.
const promiseInitHooks = new Set();
const promiseBeforeHooks = new Set();
const promiseAfterHooks = new Set();
const promiseSettledHooks = new Set();
let promiseHooksEnabled = false;

function ensurePromiseHooks() {
    if (promiseHooksEnabled) return;
    promiseHooksEnabled = true;
    if (!asyncHooks || typeof asyncHooks.setPromiseTracking !== "function") {
        throw new Error("nanojs:node:v8 requires the native promise hook bridge");
    }
    runtime.setHook("v8Promise", function v8PromiseEvent(kind, promise, parent) {
        const hooks =
            kind === 0
                ? promiseInitHooks
                : kind === 1
                  ? promiseBeforeHooks
                  : kind === 2
                    ? promiseAfterHooks
                    : promiseSettledHooks;
        for (const callback of Array.from(hooks)) {
            try {
                if (kind === 0) callback(promise, parent);
                else callback(promise);
            } catch (error) {
                queueMicrotask(() => {
                    throw error;
                });
            }
        }
    });
    asyncHooks.setPromiseTracking(true);
}

function addPromiseHook(set, callback, name) {
    if (typeof callback !== "function" || getBuiltin("util").types.isAsyncFunction(callback))
        throw invalidArgType(name + "Hook", "function", callback);
    ensurePromiseHooks();
    set.add(callback);
    let active = true;
    return function stopPromiseHook() {
        if (!active) return;
        active = false;
        set.delete(callback);
    };
}

const promiseHooks = {
    createHook({ init, before, after, settled } = {}) {
        const stops = [];
        try {
            if (init) stops.push(promiseHooks.onInit(init));
            if (before) stops.push(promiseHooks.onBefore(before));
            if (after) stops.push(promiseHooks.onAfter(after));
            if (settled) stops.push(promiseHooks.onSettled(settled));
        } catch (error) {
            for (const stop of stops) stop();
            throw error;
        }
        let active = true;
        return function stopPromiseHooks() {
            if (!active) return;
            active = false;
            for (const stop of stops) stop();
        };
    },
    onInit(callback) {
        return addPromiseHook(promiseInitHooks, callback, "init");
    },
    onBefore(callback) {
        return addPromiseHook(promiseBeforeHooks, callback, "before");
    },
    onAfter(callback) {
        return addPromiseHook(promiseAfterHooks, callback, "after");
    },
    onSettled(callback) {
        return addPromiseHook(promiseSettledHooks, callback, "settled");
    },
};

const startupSnapshot = {
    addDeserializeCallback(callback) {
        if (typeof callback !== "function") {
            const error = new TypeError('The "callback" argument must be a function');
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const error = new Error("Operation cannot be invoked when not building startup snapshot");
        error.code = "ERR_NOT_BUILDING_SNAPSHOT";
        throw error;
    },
    addSerializeCallback(callback) {
        if (typeof callback !== "function") {
            const error = new TypeError('The "callback" argument must be a function');
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const error = new Error("Operation cannot be invoked when not building startup snapshot");
        error.code = "ERR_NOT_BUILDING_SNAPSHOT";
        throw error;
    },
    setDeserializeMainFunction(callback) {
        if (typeof callback !== "function") {
            const error = new TypeError('The "callback" argument must be a function');
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const error = new Error("Operation cannot be invoked when not building startup snapshot");
        error.code = "ERR_NOT_BUILDING_SNAPSHOT";
        throw error;
    },
    isBuildingSnapshot() {
        return false;
    },
};

function coverageUnsupported(name) {
    if (typeof process !== "undefined" && process.env && process.env.NODE_V8_COVERAGE) {
        const error = new Error(
            "v8." +
                name +
                "() is not supported by nanojs: QuickJS does not " +
                "collect V8 block coverage"
        );
        error.code = "ERR_NANOJS_UNSUPPORTED";
        throw error;
    }
    // Node returns undefined when coverage collection is not active.
    return undefined;
}

function takeCoverage() {
    return coverageUnsupported("takeCoverage");
}

function stopCoverage() {
    return coverageUnsupported("stopCoverage");
}

function emptyCpuProfile(startTime, endTime) {
    return JSON.stringify({
        nodes: [
            {
                id: 1,
                hitCount: 0,
                callFrame: {
                    functionName: "(root)",
                    lineNumber: -1,
                    columnNumber: -1,
                    scriptId: 0,
                    url: "",
                },
                children: [],
            },
        ],
        startTime,
        endTime,
        samples: [],
        timeDeltas: [],
    });
}

function startCpuProfile() {
    const started = Date.now() * 1000;
    let active = true;
    return {
        stop() {
            if (!active) {
                throw new Error("CPU profile has already been stopped");
            }
            active = false;
            return emptyCpuProfile(started, Date.now() * 1000);
        },
    };
}

class GCProfiler {
    constructor() {
        this._started = false;
        this._startTime = 0;
    }

    start() {
        if (this._started) return;
        this._started = true;
        this._startTime = Date.now();
        return undefined;
    }

    [Symbol.dispose]() {
        this._started = false;
    }

    stop() {
        if (!this._started) return;
        this._started = false;
        // QuickJS reports allocator totals but has no GC event callback, so
        // the profile contains timing only and an empty event list.
        return {
            version: 1,
            startTime: this._startTime,
            statistics: [],
            endTime: Date.now(),
        };
    }
}

const v8 = {
    getHeapStatistics,
    getHeapSpaceStatistics,
    getHeapSnapshot,
    getHeapCodeStatistics,
    getCppHeapStatistics,
    Serializer,
    Deserializer,
    DefaultSerializer,
    DefaultDeserializer,
    serialize,
    deserialize,
    cachedDataVersionTag,
    isStringOneByteRepresentation,
    promiseHooks,
    queryObjects,
    setFlagsFromString,
    setHeapSnapshotNearHeapLimit,
    startCpuProfile,
    startupSnapshot,
    takeCoverage,
    stopCoverage,
    GCProfiler,
    writeHeapSnapshot,
};

export default v8;
