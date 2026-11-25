//! Native QuickJS heap statistics and GC graph capture.
//!
//! `std-api` installs these as `globalThis.njs.heap`. The primitive is
//! deliberately engine-shaped: it reports QuickJS allocator counters, GC object
//! kinds, and the live object graph. `node:v8` is a thin JavaScript wrapper in
//! `src/js/node/v8.js`; this module never fabricates V8 generations or V8 heap
//! spaces.
//!
//! A capture is created on the JS thread, copies every record into Rust-owned
//! storage, and releases the C capture immediately. The C pointers used to
//! relate objects never leave the capture function; the returned
//! [`HeapSnapshot`] keeps only stable per-capture node indexes.
//!
//! # Engine and ABI
//!
//! The implementation is pinned to the vendored `rquickjs-sys 0.14.0`, which
//! bundles QuickJS-NG 0.16.2. The vendored C file adds
//! `JS_NanojsHeapCaptureNew`/`JS_NanojsHeapCaptureFree` and
//! `JS_NanojsHeapGetCounts` behind `CONFIG_NANOJS_HEAP`. Their record layouts
//! are fixed `#[repr(C)]` structs in `quickjs.h`; this module mirrors them
//! exactly. The Rust crate declares the externs directly because the
//! pre-generated bindgen files are not regenerated in ordinary builds.
//!
//! # Roots
//!
//! The native snapshot deliberately does not claim a GC root set. Every node
//! is a live member of `gc_obj_list`; the JavaScript layer adds a synthetic
//! DevTools root that points at every captured node so the flat snapshot is
//! traversable. That synthetic edge is a display device, not an analysis of
//! QuickJS roots.
//!
//! # Errors and limits
//!
//! Captures fail cleanly if the GC list exceeds 1,000,000 nodes or allocation
//! fails. Edge/name caps set `truncated`, which callers must treat as an
//! incomplete graph. A capture never grows sparse arrays, never runs the GC,
//! and never invokes JavaScript getters or setters.

use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_void, CStr};
use std::rc::Rc;

use rquickjs::function::Opt;
use rquickjs::{
    class::{Trace, Tracer},
    Array, Class, Ctx, Exception, Function, JsLifetime, Object, Result,
};
use rquickjs_sys as qjs;

/// Maximum records returned by one native batch read.
const MAX_BATCH: u32 = 4096;
/// Default records returned when a batch limit is omitted.
const DEFAULT_BATCH: u32 = 256;

const NODE_KIND_OBJECT: u32 = 0;
const NODE_KIND_BYTECODE: u32 = 1;
const NODE_KIND_SHAPE: u32 = 2;
const NODE_KIND_VAR_REF: u32 = 3;
const NODE_KIND_ASYNC_FUNCTION: u32 = 4;
const NODE_KIND_CONTEXT: u32 = 5;

const EDGE_INTERNAL: u32 = 0;
const EDGE_PROPERTY: u32 = 1;
const EDGE_PROTOTYPE: u32 = 2;
const EDGE_GETTER: u32 = 3;
const EDGE_SETTER: u32 = 4;

const NODE_KIND_NAMES: [&str; 6] = [
    "object",
    "bytecode",
    "shape",
    "varRef",
    "asyncFunction",
    "context",
];

const EDGE_KIND_NAMES: [&str; 5] = ["internal", "property", "prototype", "getter", "setter"];

#[repr(C)]
struct RawNode {
    identity: *const c_void,
    kind: u32,
    class_id: u32,
    ref_count: u32,
    prop_count: u32,
    name: u32,
    size: u64,
}

#[repr(C)]
struct RawEdge {
    from: *const c_void,
    to: *const c_void,
    kind: u32,
    name: u32,
}

#[repr(C)]
struct RawCapture {
    nodes: *const RawNode,
    edges: *const RawEdge,
    names: *const *const c_char,
    name_lengths: *const u32,
    node_count: u32,
    edge_count: u32,
    name_count: u32,
    truncated: u32,
    skipped_edges: u32,
    malloc_size: u64,
    malloc_limit: u64,
    malloc_count: u64,
    atom_count: u64,
    shape_count: u64,
    object_count: u64,
    bytecode_count: u64,
    var_ref_count: u64,
    async_function_count: u64,
    context_count: u64,
    private_state: *mut c_void,
}

#[repr(C)]
#[derive(Default)]
struct RawCounts {
    gc_object_count: u64,
    object_count: u64,
    bytecode_count: u64,
    shape_count: u64,
    var_ref_count: u64,
    async_function_count: u64,
    context_count: u64,
    atom_count: u64,
    class_count: u64,
}

extern "C" {
    fn JS_NanojsHeapCaptureNew(rt: *mut qjs::JSRuntime) -> *mut RawCapture;
    fn JS_NanojsHeapCaptureFree(capture: *mut RawCapture);
    fn JS_NanojsHeapGetCounts(rt: *mut qjs::JSRuntime, out: *mut RawCounts);
}

/// One GC object in a captured graph. Indexes are positions in the runtime's
/// live GC list at capture time and are stable for the lifetime of the
/// snapshot.
struct SnapshotNode {
    kind: u32,
    class_id: u32,
    ref_count: u32,
    prop_count: u32,
    name: u32,
    self_size: u64,
    edge_count: u32,
}

struct SnapshotEdge {
    from: u32,
    to: u32,
    kind: u32,
    name: Option<u32>,
}

struct HeapSnapshot {
    nodes: Vec<SnapshotNode>,
    edges: Vec<SnapshotEdge>,
    names: Vec<String>,
    engine_version: String,
    truncated: bool,
    skipped_edges: u32,
    malloc_size: u64,
    malloc_limit: u64,
    malloc_count: u64,
    atom_count: u64,
    shape_count: u64,
    object_count: u64,
    bytecode_count: u64,
    var_ref_count: u64,
    async_function_count: u64,
    context_count: u64,
}

/// JavaScript handle for one captured graph. Dropping or `close()` releases
/// every Rust-owned record; `close()` is idempotent.
#[rquickjs::class]
#[qjs(rename = "HeapCapture")]
pub struct HeapCapture {
    snapshot: Option<Rc<HeapSnapshot>>,
}

impl<'js> Trace<'js> for HeapCapture {
    fn trace<'a>(&self, _tracer: Tracer<'a, 'js>) {}
}

// The struct owns no JavaScript values.
unsafe impl<'js> JsLifetime<'js> for HeapCapture {
    type Changed<'to> = HeapCapture;
}

fn raw_runtime(ctx: &Ctx<'_>) -> *mut qjs::JSRuntime {
    // `Ctx` is bound to the active context for the duration of the native
    // call; the runtime outlives that context.
    unsafe { qjs::JS_GetRuntime(ctx.as_raw().as_ptr()) }
}

fn engine_version() -> String {
    unsafe {
        let pointer = qjs::JS_GetVersion();
        if pointer.is_null() {
            return String::from("quickjs");
        }
        CStr::from_ptr(pointer).to_string_lossy().into_owned()
    }
}

fn statistics<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let rt = raw_runtime(&ctx);
    if rt.is_null() {
        return Err(Exception::throw_internal(
            &ctx,
            "heap statistics: runtime is unavailable",
        ));
    }

    let mut usage: qjs::JSMemoryUsage = unsafe { std::mem::zeroed() };
    unsafe { qjs::JS_ComputeMemoryUsage(rt, &mut usage) };
    let mut counts = RawCounts::default();
    unsafe { JS_NanojsHeapGetCounts(rt, &mut counts) };

    let output = Object::new(ctx)?;
    output.set("engine", "quickjs")?;
    output.set("engineVersion", engine_version())?;
    output.set("mallocSize", usage.malloc_size as f64)?;
    output.set("mallocLimit", usage.malloc_limit as f64)?;
    output.set("mallocLimitUnlimited", usage.malloc_limit == 0)?;
    output.set("mallocCount", usage.malloc_count as f64)?;
    output.set("memoryUsedSize", usage.memory_used_size as f64)?;
    output.set("memoryUsedCount", usage.memory_used_count as f64)?;
    output.set("atomCount", usage.atom_count as f64)?;
    output.set("atomSize", usage.atom_size as f64)?;
    output.set("strCount", usage.str_count as f64)?;
    output.set("strSize", usage.str_size as f64)?;
    output.set("objectCount", usage.obj_count as f64)?;
    output.set("objectSize", usage.obj_size as f64)?;
    output.set("propertyCount", usage.prop_count as f64)?;
    output.set("propertySize", usage.prop_size as f64)?;
    output.set("shapeCount", usage.shape_count as f64)?;
    output.set("shapeSize", usage.shape_size as f64)?;
    output.set("jsFunctionCount", usage.js_func_count as f64)?;
    output.set("jsFunctionSize", usage.js_func_size as f64)?;
    output.set("jsFunctionCodeSize", usage.js_func_code_size as f64)?;
    output.set("jsFunctionPc2LineCount", usage.js_func_pc2line_count as f64)?;
    output.set("jsFunctionPc2LineSize", usage.js_func_pc2line_size as f64)?;
    output.set("cFunctionCount", usage.c_func_count as f64)?;
    output.set("arrayCount", usage.array_count as f64)?;
    output.set("fastArrayCount", usage.fast_array_count as f64)?;
    output.set("fastArrayElements", usage.fast_array_elements as f64)?;
    output.set("binaryObjectCount", usage.binary_object_count as f64)?;
    output.set("binaryObjectSize", usage.binary_object_size as f64)?;

    output.set("gcObjectCount", counts.gc_object_count as f64)?;
    output.set("gcObjectCountByKind", {
        let kinds = Object::new(output.ctx().clone())?;
        kinds.set("object", counts.object_count as f64)?;
        kinds.set("bytecode", counts.bytecode_count as f64)?;
        kinds.set("shape", counts.shape_count as f64)?;
        kinds.set("varRef", counts.var_ref_count as f64)?;
        kinds.set("asyncFunction", counts.async_function_count as f64)?;
        kinds.set("context", counts.context_count as f64)?;
        kinds
    })?;
    output.set("gcAtomCount", counts.atom_count as f64)?;
    output.set("gcClassCount", counts.class_count as f64)?;
    Ok(output)
}

fn read_name(names: &[String], index: u32) -> Option<&str> {
    names.get(index as usize).map(String::as_str)
}

fn build_snapshot(ctx: &Ctx<'_>) -> Result<HeapSnapshot> {
    let rt = raw_runtime(ctx);
    if rt.is_null() {
        return Err(Exception::throw_internal(
            ctx,
            "heap capture: runtime is unavailable",
        ));
    }
    let raw = unsafe { JS_NanojsHeapCaptureNew(rt) };
    if raw.is_null() {
        return Err(Exception::throw_internal(
            ctx,
            "heap capture failed: the live GC graph exceeds the 1,000,000-object safety limit or memory is exhausted",
        ));
    }

    // Copy everything before freeing. No C pointer from `raw` is retained.
    let copied = (|| {
        let raw = unsafe { &*raw };
        let node_count = raw.node_count as usize;
        let edge_count = raw.edge_count as usize;
        let name_count = raw.name_count as usize;

        let mut names = Vec::with_capacity(name_count);
        for index in 0..name_count {
            let pointer = unsafe { *raw.names.add(index) };
            let length = unsafe { *raw.name_lengths.add(index) } as usize;
            if pointer.is_null() {
                names.push(String::new());
                continue;
            }
            let bytes = unsafe { std::slice::from_raw_parts(pointer as *const u8, length) };
            names.push(String::from_utf8_lossy(bytes).into_owned());
        }
        let fallback_name = names.len();
        names.push(String::from("GCObject"));

        let mut nodes = Vec::with_capacity(node_count);
        let mut identity = HashMap::with_capacity(node_count);
        for index in 0..node_count {
            let node = unsafe { &*raw.nodes.add(index) };
            let name = if (node.name as usize) < name_count {
                node.name
            } else {
                fallback_name as u32
            };
            identity.insert(node.identity as usize, index as u32);
            nodes.push(SnapshotNode {
                kind: node.kind,
                class_id: node.class_id,
                ref_count: node.ref_count,
                prop_count: node.prop_count,
                name,
                self_size: node.size,
                edge_count: 0,
            });
        }

        let mut raw_edges = Vec::with_capacity(edge_count);
        let mut invalid_edges = 0u32;
        for index in 0..edge_count {
            let edge = unsafe { &*raw.edges.add(index) };
            let Some(from) = identity.get(&(edge.from as usize)).copied() else {
                invalid_edges = invalid_edges.saturating_add(1);
                continue;
            };
            let Some(to) = identity.get(&(edge.to as usize)).copied() else {
                invalid_edges = invalid_edges.saturating_add(1);
                continue;
            };
            let name = if (edge.name as usize) < name_count {
                Some(edge.name)
            } else {
                None
            };
            raw_edges.push(SnapshotEdge {
                from,
                to,
                kind: edge.kind,
                name,
            });
        }

        // `mark_children` reports every GC edge, including the same property
        // object that the labeled pass also sees. Collapse exact duplicates and
        // let a labeled edge replace an unlabeled internal edge to the same
        // object, while keeping distinct property names that alias one target.
        let named_pairs: HashSet<(u32, u32)> = raw_edges
            .iter()
            .filter(|edge| edge.kind != EDGE_INTERNAL)
            .map(|edge| (edge.from, edge.to))
            .collect();
        let mut seen_named: HashSet<(u32, u32, u32, Option<u32>)> = HashSet::new();
        let mut seen_internal: HashSet<(u32, u32)> = HashSet::new();
        let mut edges = Vec::with_capacity(raw_edges.len());
        for edge in raw_edges {
            if edge.kind == EDGE_INTERNAL {
                if named_pairs.contains(&(edge.from, edge.to)) {
                    continue;
                }
                if !seen_internal.insert((edge.from, edge.to)) {
                    continue;
                }
            } else if !seen_named.insert((edge.from, edge.to, edge.kind, edge.name)) {
                continue;
            }
            edges.push(edge);
        }
        edges.sort_by_key(|edge| (edge.from, edge.to, edge.kind, edge.name));
        for edge in &edges {
            nodes[edge.from as usize].edge_count += 1;
        }

        let skipped_edges = raw.skipped_edges.saturating_add(invalid_edges);
        Ok(HeapSnapshot {
            nodes,
            edges,
            names,
            engine_version: engine_version(),
            truncated: raw.truncated != 0,
            skipped_edges,
            malloc_size: raw.malloc_size,
            malloc_limit: raw.malloc_limit,
            malloc_count: raw.malloc_count,
            atom_count: raw.atom_count,
            shape_count: raw.shape_count,
            object_count: raw.object_count,
            bytecode_count: raw.bytecode_count,
            var_ref_count: raw.var_ref_count,
            async_function_count: raw.async_function_count,
            context_count: raw.context_count,
        })
    })();

    unsafe { JS_NanojsHeapCaptureFree(raw) };
    copied
}

fn capture<'js>(ctx: Ctx<'js>) -> Result<Class<'js, HeapCapture>> {
    let snapshot = build_snapshot(&ctx)?;
    Class::instance(
        ctx,
        HeapCapture {
            snapshot: Some(Rc::new(snapshot)),
        },
    )
}

fn missing_capture<'js>(ctx: &Ctx<'js>) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), "Heap capture is closed") {
        Ok(exception) => exception.throw(),
        Err(error) => error,
    }
}

impl HeapCapture {
    fn snapshot(&self, ctx: &Ctx<'_>) -> Result<Rc<HeapSnapshot>> {
        self.snapshot.clone().ok_or_else(|| missing_capture(ctx))
    }

    fn batch_range(total: usize, offset: u32, limit: Opt<u32>) -> (usize, usize) {
        let start = (offset as usize).min(total);
        let requested = limit.0.unwrap_or(DEFAULT_BATCH).min(MAX_BATCH);
        let end = start.saturating_add(requested as usize).min(total);
        (start, end)
    }
}

#[rquickjs::methods]
impl HeapCapture {
    #[qjs(rename = "metadata")]
    fn metadata<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        let snapshot = self.snapshot(&ctx)?;
        let output = Object::new(ctx.clone())?;
        output.set("engine", "quickjs")?;
        output.set("engineVersion", snapshot.engine_version.clone())?;
        output.set("nodeCount", snapshot.nodes.len() as f64)?;
        output.set("edgeCount", snapshot.edges.len() as f64)?;
        output.set("nameCount", snapshot.names.len() as f64)?;
        output.set("truncated", snapshot.truncated)?;
        output.set("skippedEdges", snapshot.skipped_edges as f64)?;
        output.set("mallocSize", snapshot.malloc_size as f64)?;
        output.set("mallocLimit", snapshot.malloc_limit as f64)?;
        output.set("mallocCount", snapshot.malloc_count as f64)?;
        output.set("atomCount", snapshot.atom_count as f64)?;
        output.set("shapeCount", snapshot.shape_count as f64)?;
        output.set("objectCount", snapshot.object_count as f64)?;
        output.set("bytecodeCount", snapshot.bytecode_count as f64)?;
        output.set("varRefCount", snapshot.var_ref_count as f64)?;
        output.set("asyncFunctionCount", snapshot.async_function_count as f64)?;
        output.set("contextCount", snapshot.context_count as f64)?;
        Ok(output)
    }

    #[qjs(rename = "readNodes")]
    fn read_nodes<'js>(
        &self,
        ctx: Ctx<'js>,
        offset: Opt<u32>,
        limit: Opt<u32>,
    ) -> Result<Array<'js>> {
        let snapshot = self.snapshot(&ctx)?;
        let (start, end) = Self::batch_range(snapshot.nodes.len(), offset.0.unwrap_or(0), limit);
        let output = Array::new(ctx.clone())?;
        for (slot, node) in snapshot.nodes[start..end].iter().enumerate() {
            let entry = Object::new(ctx.clone())?;
            entry.set("kind", node.kind)?;
            entry.set("classId", node.class_id)?;
            entry.set("refCount", node.ref_count)?;
            entry.set("propCount", node.prop_count)?;
            entry.set(
                "name",
                read_name(&snapshot.names, node.name).unwrap_or("GCObject"),
            )?;
            entry.set("selfSize", node.self_size as f64)?;
            entry.set("edgeCount", node.edge_count)?;
            output.set(slot, entry)?;
        }
        Ok(output)
    }

    #[qjs(rename = "readEdges")]
    fn read_edges<'js>(
        &self,
        ctx: Ctx<'js>,
        offset: Opt<u32>,
        limit: Opt<u32>,
    ) -> Result<Array<'js>> {
        let snapshot = self.snapshot(&ctx)?;
        let (start, end) = Self::batch_range(snapshot.edges.len(), offset.0.unwrap_or(0), limit);
        let output = Array::new(ctx.clone())?;
        for (slot, edge) in snapshot.edges[start..end].iter().enumerate() {
            let entry = Object::new(ctx.clone())?;
            entry.set("from", edge.from)?;
            entry.set("to", edge.to)?;
            entry.set("kind", edge.kind)?;
            match edge.name.and_then(|name| read_name(&snapshot.names, name)) {
                Some(name) => entry.set("name", name)?,
                None => entry.set("name", rquickjs::Value::new_null(ctx.clone()))?,
            }
            output.set(slot, entry)?;
        }
        Ok(output)
    }

    #[qjs(rename = "readNames")]
    fn read_names<'js>(
        &self,
        ctx: Ctx<'js>,
        offset: Opt<u32>,
        limit: Opt<u32>,
    ) -> Result<Array<'js>> {
        let snapshot = self.snapshot(&ctx)?;
        let (start, end) = Self::batch_range(snapshot.names.len(), offset.0.unwrap_or(0), limit);
        let output = Array::new(ctx.clone())?;
        for (slot, name) in snapshot.names[start..end].iter().enumerate() {
            output.set(slot, name.as_str())?;
        }
        Ok(output)
    }

    #[qjs(rename = "close")]
    fn close(&mut self) {
        self.snapshot = None;
    }

    #[qjs(rename = "isClosed")]
    fn is_closed(&self) -> bool {
        self.snapshot.is_none()
    }
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    let heap = Object::new(ctx.clone())?;
    heap.set("statistics", Function::new(ctx.clone(), statistics)?)?;
    heap.set("capture", Function::new(ctx.clone(), capture)?)?;
    let node_kinds = Array::new(ctx.clone())?;
    for (index, name) in NODE_KIND_NAMES.iter().enumerate() {
        node_kinds.set(index, *name)?;
    }
    let edge_kinds = Array::new(ctx.clone())?;
    for (index, name) in EDGE_KIND_NAMES.iter().enumerate() {
        edge_kinds.set(index, *name)?;
    }
    heap.set("nodeKinds", node_kinds)?;
    heap.set("edgeKinds", edge_kinds)?;

    // Expose the integer kind constants so callers do not have to hard-code
    // the QuickJS GC enum ordering.
    heap.set("NODE_OBJECT", NODE_KIND_OBJECT)?;
    heap.set("NODE_BYTECODE", NODE_KIND_BYTECODE)?;
    heap.set("NODE_SHAPE", NODE_KIND_SHAPE)?;
    heap.set("NODE_VAR_REF", NODE_KIND_VAR_REF)?;
    heap.set("NODE_ASYNC_FUNCTION", NODE_KIND_ASYNC_FUNCTION)?;
    heap.set("NODE_CONTEXT", NODE_KIND_CONTEXT)?;
    heap.set("EDGE_INTERNAL", EDGE_INTERNAL)?;
    heap.set("EDGE_PROPERTY", EDGE_PROPERTY)?;
    heap.set("EDGE_PROTOTYPE", EDGE_PROTOTYPE)?;
    heap.set("EDGE_GETTER", EDGE_GETTER)?;
    heap.set("EDGE_SETTER", EDGE_SETTER)?;
    njs.set("heap", heap)?;
    Ok(())
}
