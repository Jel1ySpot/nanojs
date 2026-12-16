import v8, {
    getHeapSnapshot,
    getHeapSpaceStatistics,
    getHeapStatistics,
} from "node:v8";
import { builtinModules, createRequire, isBuiltin } from "node:module";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert";

const require = createRequire(import.meta.url);
assert.equal(require("v8"), v8);
assert.equal(isBuiltin("v8"), true);
assert.equal(isBuiltin("node:v8"), true);
assert.ok(builtinModules.includes("v8"));
assert.equal(v8.getHeapStatistics, getHeapStatistics);
assert.equal(v8.getHeapSnapshot, getHeapSnapshot);
assert.equal(v8.getHeapSpaceStatistics, getHeapSpaceStatistics);

const heap = globalThis.njs.heap;
assert.equal(typeof heap.statistics, "function");
assert.equal(typeof heap.capture, "function");
assert.deepEqual(heap.nodeKinds, ["object", "bytecode", "shape", "varRef", "asyncFunction", "context"]);
assert.deepEqual(heap.edgeKinds, ["internal", "property", "prototype", "getter", "setter"]);

const statsBefore = heap.statistics();
assert.equal(statsBefore.engine, "quickjs");
assert.equal(typeof statsBefore.engineVersion, "string");
assert.ok(statsBefore.mallocSize > 0);
assert.ok(statsBefore.mallocCount > 0);
assert.ok(statsBefore.gcObjectCount > 0);
assert.ok(statsBefore.gcObjectCountByKind.object > 0);
assert.ok(statsBefore.gcObjectCountByKind.shape > 0);
assert.ok(statsBefore.gcObjectCountByKind.context >= 1);
assert.ok(statsBefore.atomCount > 0);
assert.ok(statsBefore.strCount > 0);
assert.ok(statsBefore.objectCount > 0);

globalThis.__heapProbe = { alpha: { beta: 1 } };
globalThis.__heapBig = "x".repeat(256 * 1024);
function makeClosure() {
    let captured = { value: 7 };
    return function inner() {
        return captured.value;
    };
}
globalThis.__heapClosure = makeClosure();

const statsAfter = heap.statistics();
assert.ok(statsAfter.strSize >= statsBefore.strSize + 256 * 1024);

const capture = heap.capture();
const metadata = capture.metadata();
assert.equal(metadata.engine, "quickjs");
assert.equal(metadata.truncated, false);
assert.equal(metadata.skippedEdges, 0);
assert.ok(metadata.nodeCount > 1);
assert.ok(metadata.edgeCount > 1);
assert.ok(metadata.nameCount > 1);
assert.ok(metadata.mallocSize > 0);

function readAll(kind) {
    const records = [];
    let offset = 0;
    for (;;) {
        const batch = capture[kind](offset, 257);
        assert.ok(Array.isArray(batch));
        assert.ok(batch.length <= 257);
        if (batch.length === 0) break;
        records.push(...batch);
        offset += batch.length;
    }
    return records;
}

const nodes = readAll("readNodes");
const edges = readAll("readEdges");
const names = readAll("readNames");
assert.equal(nodes.length, metadata.nodeCount);
assert.equal(edges.length, metadata.edgeCount);
assert.equal(names.length, metadata.nameCount);
assert.ok(nodes.every((node) => Number.isInteger(node.kind) && typeof node.name === "string"));
assert.ok(nodes.every((node) => node.selfSize >= 0 && node.edgeCount >= 0));
assert.ok(edges.every((edge) =>
    edge.from >= 0 && edge.from < metadata.nodeCount &&
    edge.to >= 0 && edge.to < metadata.nodeCount &&
    Number.isInteger(edge.kind) &&
    (edge.name === null || typeof edge.name === "string")
));
assert.ok(nodes.some((node) => node.kind === heap.NODE_OBJECT));
assert.ok(nodes.some((node) => node.kind === heap.NODE_BYTECODE));
assert.ok(nodes.some((node) => node.kind === heap.NODE_SHAPE));
assert.ok(nodes.some((node) => node.kind === heap.NODE_VAR_REF));
assert.ok(nodes.some((node) => node.kind === heap.NODE_CONTEXT));
assert.ok(names.includes("Object"));
assert.ok(names.includes("Array"));
assert.ok(names.includes("__heapProbe"));
assert.ok(names.includes("alpha"));
assert.ok(names.includes("beta"));
assert.ok(names.includes("prototype"));
assert.ok(names.includes("inner"));
assert.ok(edges.some((edge) => edge.kind === heap.EDGE_PROPERTY && edge.name === "__heapClosure"));
assert.ok(edges.some((edge) => edge.kind === heap.EDGE_PROPERTY && edge.name === "__heapProbe"));
assert.ok(edges.some((edge) => edge.kind === heap.EDGE_PROPERTY && edge.name === "alpha"));
assert.ok(edges.some((edge) => edge.kind === heap.EDGE_PROTOTYPE && edge.name === "prototype"));
const middle = Math.floor(metadata.nodeCount / 2);
const middleNode = capture.readNodes(middle, 1);
assert.equal(middleNode.length, 1);
assert.equal(middleNode[0].kind, nodes[middle].kind);
assert.equal(middleNode[0].name, nodes[middle].name);
const middleEdge = capture.readEdges(Math.floor(metadata.edgeCount / 2), 1);
assert.equal(middleEdge.length, 1);
assert.equal(middleEdge[0].from, edges[Math.floor(metadata.edgeCount / 2)].from);
assert.equal(capture.readNodes(metadata.nodeCount, 1).length, 0);
assert.equal(capture.readEdges(metadata.edgeCount, 1).length, 0);
assert.equal(capture.readNames(metadata.nameCount, 1).length, 0);
capture.close();
capture.close();
assert.equal(capture.isClosed(), true);
let closedError = null;
try {
    capture.readNodes(0, 1);
} catch (error) {
    closedError = error;
}
assert.ok(closedError);

const heapStatistics = v8.getHeapStatistics();
assert.equal(heapStatistics.engine, "quickjs");
assert.equal(typeof heapStatistics.engineVersion, "string");
assert.ok(heapStatistics.total_heap_size > 0);
assert.ok(heapStatistics.total_physical_size > 0);
assert.ok(heapStatistics.used_heap_size > 0);
assert.ok(heapStatistics.malloced_memory > 0);
assert.equal(typeof heapStatistics.peak_malloced_memory, "number");
assert.equal(heapStatistics.does_zap_garbage, 0);
assert(!Object.keys(heapStatistics).includes('quickjs'));
assert.ok(heapStatistics.number_of_native_contexts >= 1);
assert.ok(heapStatistics.quickjs.mallocSize > 0);

const spaces = v8.getHeapSpaceStatistics();
assert.ok(Array.isArray(spaces));
assert.ok(spaces.length >= 6);
for (const space of spaces) {
    assert.equal(typeof space.space_name, "string");
    assert.equal(typeof space.space_size, "number");
    assert.equal(typeof space.space_used_size, "number");
    assert.equal(typeof space.space_available_size, "number");
    assert.equal(typeof space.physical_space_size, "number");
}
assert.ok(spaces.some((space) => space.space_name === "atoms"));
assert.ok(spaces.some((space) => space.space_name === "strings"));
assert.ok(spaces.some((space) => space.space_name === "objects"));
assert.ok(!spaces.some((space) => space.space_name === "new_space"));
assert.ok(!spaces.some((space) => space.space_name === "old_space"));

const snapshot = v8.getHeapSnapshot();
const chunks = [];
await new Promise((resolve, reject) => {
    snapshot.on("data", (chunk) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    });
    snapshot.on("error", reject);
    snapshot.on("end", resolve);
});
const text = chunks.join("");
const parsed = JSON.parse(text);
const nodeFields = parsed.snapshot.meta.node_fields.length;
const edgeFields = parsed.snapshot.meta.edge_fields.length;
assert.equal(nodeFields, 6);
assert.equal(edgeFields, 3);
assert.ok(parsed.snapshot.node_count > 1);
assert.ok(parsed.snapshot.edge_count > 0);
assert.equal(parsed.nodes.length, parsed.snapshot.node_count * nodeFields);
assert.equal(parsed.edges.length, parsed.snapshot.edge_count * edgeFields);
assert.equal(parsed.snapshot.meta.node_types[0][parsed.nodes[0]], "synthetic");
assert.ok(parsed.strings.includes("(GC roots)"));
assert.ok(parsed.strings.includes("__heapProbe"));
assert.ok(parsed.strings.includes("alpha"));
assert.ok(parsed.strings.includes("prototype"));

let edgeSum = 0;
for (let index = 0; index < parsed.snapshot.node_count; index += 1) {
    edgeSum += parsed.nodes[index * nodeFields + 4];
}
assert.equal(edgeSum, parsed.snapshot.edge_count);
for (let index = 0; index < parsed.snapshot.edge_count; index += 1) {
    const toNode = parsed.edges[index * edgeFields + 2];
    assert.ok(toNode >= 0 && toNode < parsed.nodes.length);
    assert.equal(toNode % nodeFields, 0);
    const type = parsed.snapshot.meta.edge_types[0][parsed.edges[index * edgeFields]];
    assert.equal(typeof type, "string");
    const nameOrIndex = parsed.edges[index * edgeFields + 1];
    if (typeof nameOrIndex === "number") {
        assert.ok(nameOrIndex >= 0 && nameOrIndex < parsed.strings.length);
    }
}
const propertyEdges = [];
for (let index = 0; index < parsed.snapshot.edge_count; index += 1) {
    const type = parsed.snapshot.meta.edge_types[0][parsed.edges[index * edgeFields]];
    const rawName = parsed.edges[index * edgeFields + 1];
    if (type === "property" && typeof rawName === "number") {
        propertyEdges.push(parsed.strings[rawName]);
    }
}
assert.ok(propertyEdges.includes("__heapProbe"));
assert.ok(propertyEdges.includes("alpha"));

const cancelled = v8.getHeapSnapshot();
let cancellationError = null;
cancelled.on("error", (error) => {
    cancellationError = error;
});
cancelled.destroy();
await new Promise((resolve) => process.nextTick(resolve));
assert.equal(cancellationError, null);
assert.equal(cancelled.destroyed, true);

const secondCapture = heap.capture();
assert.ok(secondCapture.metadata().nodeCount > 0);
secondCapture.close();

// ---------------------------------------------------------------------------
// Value serialization and the remaining v8 surface
// ---------------------------------------------------------------------------
const circular = { name: "root", nested: { list: [1, true, null, "x"] } };
circular.self = circular;
const roundTripped = v8.deserialize(v8.serialize(circular));
assert.equal(roundTripped.self, roundTripped);
assert.deepEqual(roundTripped.nested, circular.nested);
assert.equal(v8.deserialize(v8.serialize(new Date(1234))).getTime(), 1234);
assert.equal(v8.deserialize(v8.serialize(new Map([["k", 2]]))).get("k"), 2);
assert.deepEqual(Array.from(v8.deserialize(v8.serialize(new Set([1, 2])))), [1, 2]);
assert.equal(v8.deserialize(v8.serialize(10n)).toString(), "10");
assert.equal(v8.deserialize(v8.serialize(undefined)), undefined);
assert.equal(v8.isStringOneByteRepresentation("héllo"), true);
assert.equal(v8.isStringOneByteRepresentation("😀"), false);
let stringTypeError = null;
try {
    v8.isStringOneByteRepresentation(1);
} catch (error) {
    stringTypeError = error;
}
assert.equal(stringTypeError.code, "ERR_INVALID_ARG_TYPE");
assert.equal(typeof v8.cachedDataVersionTag(), "number");
assert.ok(v8.getHeapCodeStatistics().code_and_metadata_size >= 0);
assert.equal(typeof v8.getCppHeapStatistics().used_size_bytes, "number");
assert.equal(v8.startupSnapshot.isBuildingSnapshot(), false);
assert.equal(v8.takeCoverage(), undefined);
assert.equal(v8.stopCoverage(), undefined);
let snapshotError = null;
try {
    v8.startupSnapshot.addSerializeCallback(() => {});
} catch (error) {
    snapshotError = error;
}
assert.equal(snapshotError.code, "ERR_NOT_BUILDING_SNAPSHOT");

for (const ctor of [v8.Serializer, v8.Deserializer]) {
    assert.equal(ctor.prototype.constructor, ctor);
    assert.throws(() => ctor(), {
        constructor: TypeError,
        code: "ERR_CONSTRUCT_CALL_REQUIRED",
        message: `Class constructor ${ctor.name} cannot be invoked without 'new'`,
    });
}
for (const ctor of [v8.DefaultSerializer, v8.DefaultDeserializer]) {
    assert.throws(() => ctor(), (error) => error instanceof TypeError &&
        error.code === undefined &&
        error.message === `Class constructor ${ctor.name} cannot be invoked without 'new'`);
}
assert.equal(Object.getPrototypeOf(v8.DefaultSerializer), v8.Serializer);
assert.equal(Object.getPrototypeOf(v8.DefaultDeserializer), v8.Deserializer);
const serializer = new v8.Serializer();
assert.equal(serializer.writeHeader(), undefined);
assert.equal(serializer.writeValue("first"), true);
serializer.writeUint32(7);
serializer.writeUint64(9n);
serializer.writeDouble(1.25);
serializer.writeRawBytes(Buffer.from([3, 4]));
const serialized = serializer.releaseBuffer();
assert.ok(Buffer.isBuffer(serialized));
const deserializer = new v8.Deserializer(serialized);
assert.equal(deserializer.readHeader(), true);
assert.equal(deserializer.getWireFormatVersion(), 1);
assert.equal(deserializer.readValue(), "first");
assert.equal(deserializer.readUint32(), 7);
assert.equal(deserializer.readUint64(), 9n);
assert.equal(deserializer.readDouble(), 1.25);
assert.deepEqual(Array.from(deserializer.readRawBytes(2)), [3, 4]);
let exhausted = null;
try {
    deserializer.readValue();
} catch (error) {
    exhausted = error;
}
assert.ok(exhausted);
assert.equal(typeof new v8.DefaultSerializer().writeValue, "function");
assert.equal(typeof new v8.DefaultDeserializer(serialized).readValue, "function");
const cpuProfile = v8.startCpuProfile();
assert.equal(typeof cpuProfile.stop(), "string");
const gcProfiler = new v8.GCProfiler();
assert.equal(gcProfiler.start(), undefined);
assert.equal(gcProfiler.stop().version, 1);
class Base {}
class Derived extends Base {}
const instance = new Derived();
assert.equal(v8.queryObjects(Base), 2);
assert.equal(v8.queryObjects(Derived), 1);
assert.deepEqual(v8.queryObjects(Derived, {format: 'summary'}), [require('util').inspect(instance, {depth: 0})]);
assert.throws(()=>v8.queryObjects(Base,{format:'bad'}), {code:'ERR_INVALID_ARG_VALUE'});
gcProfiler.start();
gcProfiler[Symbol.dispose]();
assert.equal(gcProfiler.stop(), undefined);
assert.equal(typeof v8.setFlagsFromString, "function");
assert.equal(v8.setFlagsFromString("--expose-gc"), undefined);

const snapshotPath = join(tmpdir(), "nanojs-v8-" + process.pid + ".heapsnapshot");
assert.equal(v8.writeHeapSnapshot(snapshotPath), snapshotPath);
unlinkSync(snapshotPath);

let promiseInits = 0;
let promiseSettles = 0;
const stopPromiseHook = v8.promiseHooks.createHook({
    init() {
        promiseInits += 1;
    },
    settled() {
        promiseSettles += 1;
    },
});
await Promise.resolve(1).then(() => {});
assert.ok(promiseInits > 0);
assert.ok(promiseSettles > 0);
stopPromiseHook();
const hookCount = promiseInits;
await Promise.resolve(2);
assert.equal(promiseInits, hookCount);

process.stdout.write("node-v8 ok\n");
