const heap = globalThis.njs && globalThis.njs.heap;
if (!heap) throw new Error("njs.heap missing in a std-api build");
if (typeof heap.statistics !== "function" || typeof heap.capture !== "function") {
    throw new Error("njs.heap surface is incomplete");
}

const stats = heap.statistics();
if (stats.engine !== "quickjs") throw new Error("engine");
if (!(stats.mallocSize > 0)) throw new Error("mallocSize");
if (!(stats.mallocCount > 0)) throw new Error("mallocCount");
if (!(stats.gcObjectCount > 0)) throw new Error("gcObjectCount");
if (!(stats.gcObjectCountByKind.context >= 1)) throw new Error("context count");
if (!heap.nodeKinds || heap.nodeKinds[heap.NODE_OBJECT] !== "object") throw new Error("node kind constants");
if (!heap.edgeKinds || heap.edgeKinds[heap.EDGE_PROPERTY] !== "property") throw new Error("edge kind constants");

globalThis.__heapProbe = { alpha: 1 };
const capture = heap.capture();
const metadata = capture.metadata();
if (metadata.truncated || metadata.skippedEdges !== 0) throw new Error("truncated capture");
if (!(metadata.nodeCount > 1) || !(metadata.edgeCount > 0) || !(metadata.nameCount > 1)) {
    throw new Error("empty capture");
}

function readAll(kind) {
    const records = [];
    let offset = 0;
    for (;;) {
        const batch = capture[kind](offset, 128);
        if (!Array.isArray(batch)) throw new Error("batch type");
        if (batch.length === 0) break;
        if (batch.length > 128) throw new Error("batch limit");
        records.push(...batch);
        offset += batch.length;
    }
    return records;
}
const nodes = readAll("readNodes");
const edges = readAll("readEdges");
const names = readAll("readNames");
if (nodes.length !== metadata.nodeCount) throw new Error("node count");
if (edges.length !== metadata.edgeCount) throw new Error("edge count");
if (names.length !== metadata.nameCount) throw new Error("name count");
if (!names.includes("__heapProbe") || !names.includes("alpha")) throw new Error("property names");
if (!edges.some((edge) => edge.kind === heap.EDGE_PROPERTY && edge.name === "__heapProbe")) {
    throw new Error("property edge");
}
if (!nodes.some((node) => node.kind === heap.NODE_SHAPE)) throw new Error("shape node");
if (!nodes.some((node) => node.kind === heap.NODE_CONTEXT)) throw new Error("context node");
if (capture.readNodes(metadata.nodeCount, 1).length !== 0) throw new Error("offset clamp");
capture.close();
capture.close();
if (!capture.isClosed()) throw new Error("close state");
njs.process.stdout.write("std-heap ok\n");
