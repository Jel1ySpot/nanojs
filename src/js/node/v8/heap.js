import runtime from "njs:native/runtime";
import nativeV8 from "njs:native/v8";
import std from "njs:native/std";
import { getBuiltin } from "../../registry.js";
import { validateBoolean, validateObject, validateOneOf } from "../validators.js";
import { fs as fsModule } from "../fs/index.js";
import { toPath } from "../fs/inputs.js";
import { Buffer as BufferCtor } from "../buffer.js";
import { Readable } from "../stream/index.js";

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

function heapLimit(stats) {
    return stats.mallocLimitUnlimited ? nativeV8.memoryBudget() : number(stats.mallocLimit);
}

export function getHeapStatistics() {
    const stats = checkedStatistics();
    const limit = heapLimit(stats);
    const used = number(stats.mallocSize);
    const available = limit === 0 ? 0 : Math.max(0, limit - used);
    const result = {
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
        does_zap_garbage: 0,
        number_of_native_contexts: number(
            stats.gcObjectCountByKind && stats.gcObjectCountByKind.context
        ),
        number_of_detached_contexts: 0,
        total_global_handles_size: 0,
        used_global_handles_size: 0,
        external_memory: number(stats.binaryObjectSize),
    };
    return Object.defineProperties(result, {
        engine: { value: "quickjs" },
        engineVersion: { value: String(stats.engineVersion || "quickjs") },
        quickjs: { value: stats },
    });
}

export function getHeapSpaceStatistics() {
    const stats = checkedStatistics();
    const limit = heapLimit(stats);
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
export function getHeapSnapshot(options = {}) {
    validateObject(options, "options");
    for (const name of ["exposeInternals", "exposeNumericValues"]) {
        const value = options[name];
        if (value !== undefined) validateBoolean(value, "options." + name);
        if (value)
            throw heapError(
                "ERR_NANOJS_UNSUPPORTED",
                "QuickJS heap snapshots do not support " + name
            );
    }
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

    function flushChunk(readAll) {
        if (buffer.length < SNAPSHOT_CHUNK) return true;
        const chunk = buffer;
        buffer = "";
        return stream.push(chunk) || readAll;
    }

    function pump(readAll = false) {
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
                        if (!flushChunk(readAll)) return;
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
                        if (!flushChunk(readAll)) return;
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
                        if (!flushChunk(readAll)) return;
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
                        if (!flushChunk(readAll)) return;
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

    class SnapshotStream extends Readable {
        read(size) {
            // A synchronous, unbounded pull requests the whole remaining graph.
            // Sized reads and flowing consumers still respect backpressure.
            if (size === undefined && !this.readableFlowing && !this.destroyed) pump(true);
            return super.read(size);
        }
    }
    stream = new SnapshotStream({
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

export function getHeapCodeStatistics() {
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

export function getCppHeapStatistics(type = "detailed") {
    validateOneOf(type, "type", ["brief", "detailed"]);
    // QuickJS is a C engine; there is no cppgc managed heap.  Keep Node's
    // object shape with real zeros instead of inventing V8 spaces.
    return {
        committed_size_bytes: 0,
        resident_size_bytes: 0,
        used_size_bytes: 0,
        space_statistics: [],
        type_names: [],
        detail_level: type,
    };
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

let serial = 0;
function snapshotName() {
    const stamp = new Date()
        .toISOString()
        .slice(0, 19)
        .replaceAll("-", "")
        .replaceAll(":", "")
        .replace("T", ".");
    const thread = runtime.workerEnv ? getBuiltin("worker_threads").threadId : 0;
    const name = [
        "Heap",
        stamp,
        process.pid,
        thread,
        String(++serial).padStart(3, "0"),
        "heapsnapshot",
    ].join(".");
    return runtime.diagnosticDir ? getBuiltin("path").join(runtime.diagnosticDir, name) : name;
}

export function writeHeapSnapshot(filename = snapshotName(), options) {
    const target = toPath(filename);
    const text = readStreamSynchronously(getHeapSnapshot(options));
    fsModule.writeFileSync(target, text, { encoding: "utf8", mode: 0o600 });
    return BufferCtor.isBuffer(filename) ? filename : target;
}
