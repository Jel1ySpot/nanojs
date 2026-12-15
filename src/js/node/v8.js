import runtime from "njs:native/runtime";
import nativeV8 from "njs:native/v8";
import asyncHooks from "njs:native/async_hooks";
import { fs as fsModule } from "./fs/index.js";
import std from "njs:native/std";
import { Buffer as BufferCtor } from "./buffer.js";
import { Readable } from "./stream.js";

// node:v8 is a thin adapter over the native `njs.heap` primitive. QuickJS
// does not have V8's generational heap, so this module reports QuickJS
// allocator/GC counters and emits a DevTools-format heap snapshot from the
// real `gc_obj_list` graph. Nothing here fabricates V8 heap spaces.

const heap = std.heap;
if (!heap || typeof heap.statistics !== "function" || typeof heap.capture !== "function") {
    throw new Error("nanojs:node:v8 requires the native njs.heap primitive");
}

if (typeof Readable !== "function") {
    throw new Error("nanojs:node:v8 requires node:stream.Readable");
}

const NODE_TYPES = [
    "hidden",
    "array",
    "string",
    "object",
    "code",
    "closure",
    "regexp",
    "number",
    "native",
    "synthetic",
    "concatenated string",
    "sliced string",
    "symbol",
    "bigint",
    "object shape",
];
const EDGE_TYPES = ["context", "element", "property", "internal", "hidden", "shortcut", "weak"];
const SNAPSHOT_META = {
    node_fields: ["type", "name", "id", "self_size", "edge_count", "detachedness"],
    node_types: [NODE_TYPES, "string", "number", "number", "number", "number"],
    edge_fields: ["type", "name_or_index", "to_node"],
    edge_types: [EDGE_TYPES, "string_or_number", "node"],
    trace_function_info_fields: [
        "function_id",
        "name",
        "script_name",
        "script_id",
        "line",
        "column",
    ],
    trace_node_fields: ["id", "function_info_index", "count", "size", "children"],
    sample_fields: ["timestamp_us", "last_assigned_id"],
    location_fields: ["object_index", "script_id", "line", "column"],
};

const NODE_FIELD_COUNT = 6;
const SNAPSHOT_CHUNK = 64 * 1024;
const BATCH_SIZE = 256;

function heapError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function number(value) {
    const result = Number(value);
    return Number.isFinite(result) && result > 0 ? Math.floor(result) : 0;
}

function checkedStatistics() {
    const stats = heap.statistics();
    if (!stats || typeof stats !== "object") {
        throw heapError("ERR_NANOJS_HEAP", "njs.heap.statistics() returned no data");
    }
    return stats;
}

function getHeapStatistics() {
    const stats = checkedStatistics();
    const limit = number(stats.mallocLimit);
    const used = number(stats.mallocSize);
    const available = limit === 0 ? 0 : Math.max(0, limit - used);
    return {
        // These fields are QuickJS allocator/engine counters. QuickJS has one
        // malloc-tracked heap, so total/used/physical sizes are all the live
        // allocator bytes; there is no separate committed but unused reserve.
        total_heap_size: used,
        total_heap_size_executable: number(stats.jsFunctionCodeSize),
        total_physical_size: used,
        total_available_size: available,
        used_heap_size: used,
        heap_size_limit: limit,
        malloced_memory: used,
        // QuickJS exposes only the current malloc count, not a historical
        // peak. Report 0 rather than inventing a peak.
        peak_malloced_memory: 0,
        does_zap_garbage: false,
        number_of_native_contexts: number(
            stats.gcObjectCountByKind && stats.gcObjectCountByKind.context
        ),
        number_of_detached_contexts: 0,
        total_global_handles_size: 0,
        used_global_handles_size: 0,
        external_memory: number(stats.binaryObjectSize),
        engine: "quickjs",
        engineVersion: String(stats.engineVersion || "quickjs"),
        // Non-V8 extras, kept for diagnostics. Node callers that only read
        // standard fields are unaffected.
        quickjs: stats,
    };
}

function getHeapSpaceStatistics() {
    const stats = checkedStatistics();
    const limit = number(stats.mallocLimit);
    const used = number(stats.mallocSize);
    const available = limit === 0 ? 0 : Math.max(0, limit - used);
    const space = (name, size, count) => ({
        space_name: name,
        space_size: number(size),
        space_used_size: number(size),
        space_available_size: 0,
        physical_space_size: number(size),
        quickjs_object_count: number(count),
    });

    // These are QuickJS allocation categories, not V8 new/old/large-object
    // spaces. A category's size is the live QuickJS-accounted bytes for it.
    return [
        {
            space_name: "malloc",
            space_size: used,
            space_used_size: used,
            space_available_size: available,
            physical_space_size: used,
            quickjs_object_count: number(stats.mallocCount),
        },
        space("atoms", stats.atomSize, stats.atomCount),
        space("strings", stats.strSize, stats.strCount),
        space("objects", stats.objectSize, stats.objectCount),
        space("properties", stats.propertySize, stats.propertyCount),
        space("shapes", stats.shapeSize, stats.shapeCount),
        space("bytecode", stats.jsFunctionCodeSize, stats.jsFunctionCount),
    ];
}

function nodeTypeIndex(node) {
    const kind = Number(node.kind);
    if (kind === heap.NODE_BYTECODE) return 4; // code
    if (kind === heap.NODE_SHAPE) return 14; // object shape
    if (kind === heap.NODE_VAR_REF) return 0; // hidden
    if (kind === heap.NODE_CONTEXT) return 3; // object (QuickJS realm)
    if (kind === heap.NODE_ASYNC_FUNCTION) return 3; // object
    const name = String(node.name || "");
    if (name === "Array") return 1;
    if (
        name === "Function" ||
        name === "BoundFunction" ||
        name === "CClosure" ||
        name === "BytecodeFunction" ||
        name === "GeneratorFunction" ||
        name === "AsyncFunction" ||
        name === "AsyncGeneratorFunction"
    ) {
        return 5; // closure
    }
    if (name === "RegExp") return 6;
    return 3; // object
}

function edgeEncoding(edge) {
    const kind = Number(edge.kind);
    const rawName = typeof edge.name === "string" ? edge.name : null;
    if (kind === heap.EDGE_PROPERTY) {
        return { type: 2, name: rawName || "property" };
    }
    if (kind === heap.EDGE_GETTER) {
        return { type: 2, name: rawName ? "get " + rawName : "getter" };
    }
    if (kind === heap.EDGE_SETTER) {
        return { type: 2, name: rawName ? "set " + rawName : "setter" };
    }
    if (kind === heap.EDGE_PROTOTYPE) {
        return { type: 3, name: rawName || "prototype" };
    }
    return { type: 3, name: rawName || "internal" };
}

/**
 * Produce a DevTools flat heap snapshot stream.
 *
 * The native capture owns an immutable graph. JSON is generated incrementally:
 * a synthetic root node, native nodes, root edges, native edges, then the
 * string table. Backpressure is honored by returning from `_read` when
 * `push()` reports a full buffer. Destroying the Readable (including an error
 * from a consumer) closes the native capture.
 */
function getHeapSnapshot() {
    let capture;
    let metadata;
    try {
        capture = heap.capture();
        metadata = capture.metadata();
    } catch (error) {
        if (capture) {
            try {
                capture.close();
            } catch (_) {}
        }
        throw error;
    }
    if (!metadata || metadata.truncated || number(metadata.skippedEdges) > 0) {
        try {
            capture.close();
        } catch (_) {}
        throw heapError(
            "ERR_NANOJS_HEAP_SNAPSHOT_TRUNCATED",
            "heap snapshot was truncated: the GC graph exceeded the native capture limits"
        );
    }

    const nodeCount = number(metadata.nodeCount);
    const edgeCount = number(metadata.edgeCount);
    const totalNodes = nodeCount + 1;
    const totalEdges = edgeCount + nodeCount;
    const strings = [];
    const stringIndexes = new Map();

    function stringIndex(value) {
        const text = String(value);
        let index = stringIndexes.get(text);
        if (index === undefined) {
            index = strings.length;
            stringIndexes.set(text, index);
            strings.push(text);
        }
        return index;
    }

    const rootName = stringIndex("(GC roots)");
    const rootEdgeName = stringIndex("root");
    const snapshotHeader =
        '{"snapshot":' +
        JSON.stringify({
            meta: SNAPSHOT_META,
            node_count: totalNodes,
            edge_count: totalEdges,
            trace_function_count: 0,
        }) +
        ',"nodes":[';

    let stream;
    let released = false;
    let finished = false;
    let stage = 0;
    let nodeOffset = 0;
    let edgeOffset = 0;
    let rootEdgeIndex = 0;
    let nodeOrdinal = 0;
    let edgeOrdinal = 0;
    let stringOffset = 0;
    let buffer = "";

    function release() {
        if (released) return;
        released = true;
        try {
            capture.close();
        } catch (_) {}
    }

    function append(text) {
        buffer += text;
    }

    function flushChunk() {
        if (buffer.length < SNAPSHOT_CHUNK) return true;
        const chunk = buffer;
        buffer = "";
        return stream.push(chunk);
    }

    function pump() {
        if (finished) return;
        try {
            for (;;) {
                if (stage === 0) {
                    append(snapshotHeader);
                    append("9," + rootName + ",1,0," + nodeCount + ",0");
                    nodeOrdinal = 1;
                    stage = 1;
                }

                if (stage === 1) {
                    if (nodeOffset < nodeCount) {
                        const batch = capture.readNodes(nodeOffset, BATCH_SIZE);
                        if (!Array.isArray(batch) || batch.length === 0) {
                            throw heapError(
                                "ERR_NANOJS_HEAP",
                                "native heap capture returned an empty node batch"
                            );
                        }
                        for (let i = 0; i < batch.length; i += 1) {
                            const node = batch[i];
                            append(nodeOrdinal === 0 ? "" : ",");
                            append(String(nodeTypeIndex(node)) + ",");
                            append(stringIndex(node.name || "GCObject") + ",");
                            append(nodeOrdinal + 1 + ",");
                            append(number(node.selfSize) + ",");
                            append(number(node.edgeCount) + ",0");
                            nodeOrdinal += 1;
                        }
                        nodeOffset += batch.length;
                        if (!flushChunk()) return;
                        continue;
                    }
                    append('],"edges":[');
                    stage = 2;
                }

                if (stage === 2) {
                    let emitted = 0;
                    while (rootEdgeIndex < nodeCount && emitted < BATCH_SIZE) {
                        append(edgeOrdinal === 0 ? "" : ",");
                        append("3," + rootEdgeName + "," + (rootEdgeIndex + 1) * NODE_FIELD_COUNT);
                        edgeOrdinal += 1;
                        rootEdgeIndex += 1;
                        emitted += 1;
                    }
                    if (emitted > 0) {
                        if (!flushChunk()) return;
                        continue;
                    }
                    if (edgeOffset < edgeCount) {
                        const batch = capture.readEdges(edgeOffset, BATCH_SIZE);
                        if (!Array.isArray(batch) || batch.length === 0) {
                            throw heapError(
                                "ERR_NANOJS_HEAP",
                                "native heap capture returned an empty edge batch"
                            );
                        }
                        for (let i = 0; i < batch.length; i += 1) {
                            const edge = batch[i];
                            const target = Number(edge.to);
                            if (!Number.isInteger(target) || target < 0 || target >= nodeCount) {
                                throw heapError(
                                    "ERR_NANOJS_HEAP",
                                    "native heap edge points outside the capture"
                                );
                            }
                            const encoding = edgeEncoding(edge);
                            append(edgeOrdinal === 0 ? "" : ",");
                            append(encoding.type + ",");
                            append(stringIndex(encoding.name) + ",");
                            append((target + 1) * NODE_FIELD_COUNT);
                            edgeOrdinal += 1;
                        }
                        edgeOffset += batch.length;
                        if (!flushChunk()) return;
                        continue;
                    }
                    append('],"strings":[');
                    stage = 3;
                }

                if (stage === 3) {
                    if (stringOffset < strings.length) {
                        let text = "";
                        while (stringOffset < strings.length && text.length < SNAPSHOT_CHUNK) {
                            text +=
                                (stringOffset === 0 ? "" : ",") +
                                JSON.stringify(strings[stringOffset]);
                            stringOffset += 1;
                        }
                        append(text);
                        if (!flushChunk()) return;
                        continue;
                    }
                    append(
                        '],"locations":[],"trace_function_infos":[],"trace_tree":[],"samples":[]}'
                    );
                    stage = 4;
                }

                if (stage === 4) {
                    if (nodeOrdinal !== totalNodes) {
                        throw heapError(
                            "ERR_NANOJS_HEAP",
                            "heap snapshot node accounting mismatch"
                        );
                    }
                    if (edgeOrdinal !== totalEdges) {
                        throw heapError(
                            "ERR_NANOJS_HEAP",
                            "heap snapshot edge accounting mismatch"
                        );
                    }
                    const finalChunk = buffer;
                    buffer = "";
                    if (finalChunk) stream.push(finalChunk);
                    stream.push(null);
                    finished = true;
                    release();
                    return;
                }
            }
        } catch (error) {
            finished = true;
            release();
            if (!stream.destroyed) stream.destroy(error);
        }
    }

    stream = new Readable({
        read() {
            pump();
        },
        destroy(error, callback) {
            release();
            callback(error);
        },
    });

    return stream;
}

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

function getHeapCodeStatistics() {
    const stats = checkedStatistics();
    const codeSize = number(stats.jsFunctionCodeSize);
    const totalFunctionSize = number(stats.jsFunctionSize);
    const pc2line = number(stats.jsFunctionPc2LineSize);
    return {
        code_and_metadata_size: codeSize,
        bytecode_and_metadata_size: Math.max(0, totalFunctionSize - codeSize) + pc2line,
        external_script_source_size: 0,
        cpu_profiler_metadata_size: 0,
    };
}

function getCppHeapStatistics() {
    // QuickJS is a C engine; there is no cppgc managed heap.  Keep Node's
    // object shape with real zeros instead of inventing V8 spaces.
    return {
        committed_size_bytes: 0,
        resident_size_bytes: 0,
        used_size_bytes: 0,
        space_statistics: [],
        type_names: [],
        detail_level: "brief",
    };
}

function isStringOneByteRepresentation(value) {
    if (typeof value !== "string") {
        const error = new TypeError(
            'The "value" argument must be of type string. Received ' +
                (value === null ? "null" : typeof value)
        );
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    for (let index = 0; index < value.length; index += 1) {
        if (value.charCodeAt(index) > 0xff) return false;
    }
    return true;
}

function queryObjects(constructor, _options) {
    if (typeof constructor !== "function") {
        const error = new TypeError(
            'The "constructor" argument must be of type function. Received ' +
                (constructor === null ? "null" : typeof constructor)
        );
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const unsupported = new Error(
        "v8.queryObjects() is not supported by nanojs: QuickJS does not expose " +
            "a converted JS value list for its GC graph"
    );
    unsupported.code = "ERR_NANOJS_UNSUPPORTED";
    throw unsupported;
}

function setFlagsFromString(flags) {
    if (typeof flags !== "string") {
        const error = new TypeError(
            'The "flags" argument must be of type string. Received ' +
                (flags === null ? "null" : typeof flags)
        );
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    // QuickJS has no V8 flag table.  Accepting the call is the accurate
    // behavior for an engine with no V8 flags to set; nothing is hidden.
    return undefined;
}

function setHeapSnapshotNearHeapLimit(limit) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
        const error = new RangeError(
            'The value of "limit" is out of range. It must be a non-negative integer. Received ' +
                String(limit)
        );
        error.code = "ERR_OUT_OF_RANGE";
        throw error;
    }
    const unsupported = new Error(
        "v8.setHeapSnapshotNearHeapLimit() is not supported by nanojs: QuickJS " +
            "does not run a V8 near-heap-limit callback"
    );
    unsupported.code = "ERR_NANOJS_UNSUPPORTED";
    throw unsupported;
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

function addPromiseHook(set, callback) {
    if (typeof callback !== "function") {
        const error = new TypeError('The "callback" argument must be a function');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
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
    createHook(callbacks) {
        if (callbacks === null || typeof callbacks !== "object") {
            const error = new TypeError('The "callbacks" argument must be an object');
            error.code = "ERR_INVALID_ARG_TYPE";
            throw error;
        }
        const stops = [];
        if (callbacks.init !== undefined) {
            stops.push(addPromiseHook(promiseInitHooks, callbacks.init));
        }
        if (callbacks.before !== undefined) {
            stops.push(addPromiseHook(promiseBeforeHooks, callbacks.before));
        }
        if (callbacks.after !== undefined) {
            stops.push(addPromiseHook(promiseAfterHooks, callbacks.after));
        }
        if (callbacks.settled !== undefined) {
            stops.push(addPromiseHook(promiseSettledHooks, callbacks.settled));
        }
        let active = true;
        return function stopPromiseHooks() {
            if (!active) return;
            active = false;
            for (const stop of stops) stop();
        };
    },
    onInit(callback) {
        return addPromiseHook(promiseInitHooks, callback);
    },
    onBefore(callback) {
        return addPromiseHook(promiseBeforeHooks, callback);
    },
    onAfter(callback) {
        return addPromiseHook(promiseAfterHooks, callback);
    },
    onSettled(callback) {
        return addPromiseHook(promiseSettledHooks, callback);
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
        if (this._started) {
            throw new Error("GCProfiler is already started");
        }
        this._started = true;
        this._startTime = Date.now();
        return undefined;
    }

    stop() {
        if (!this._started) {
            throw new Error("GCProfiler is not started");
        }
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

function readStreamSynchronously(stream) {
    const chunks = [];
    for (;;) {
        const chunk = stream.read();
        if (chunk === null) break;
        chunks.push(typeof chunk === "string" ? chunk : BufferCtor.from(chunk).toString("utf8"));
    }
    return chunks.join("");
}

function writeHeapSnapshot(filename, options) {
    let target = filename;
    if (target === undefined) {
        const pid = (typeof process !== "undefined" && process.pid) || 0;
        target = "Heap." + pid + "." + Date.now() + ".heapsnapshot";
    } else if (typeof target !== "string") {
        const error = new TypeError(
            'The "filename" argument must be of type string. Received ' +
                (target === null ? "null" : typeof target)
        );
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    if (options !== undefined && options !== null && typeof options !== "object") {
        const error = new TypeError('The "options" argument must be an object');
        error.code = "ERR_INVALID_ARG_TYPE";
        throw error;
    }
    const text = readStreamSynchronously(getHeapSnapshot());
    fsModule.writeFileSync(target, text, "utf8");
    return target;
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
