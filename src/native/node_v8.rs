//! Native value serialization for `node:v8`.
//!
//! nanojs does not have V8's `ValueSerializer` wire format.  The closest
//! engine-native equivalent is QuickJS's object writer, which already
//! implements a reference-preserving structured acyclic/cyclic graph for the
//! same data model (primitives, strings, bigints, arrays, plain objects, dates,
//! regexps, maps, sets, array buffers and typed arrays).  The bytes are wrapped
//! in a small nanojs header so `v8.Deserializer` can validate them and report
//! its own wire-format version instead of pretending to be V8.

use std::ffi::c_void;

use rquickjs::{qjs, Ctx, Exception, Result, TypedArray, Value};

/// nanojs wire-format marker.  The first byte mirrors V8's `0xFF` magic so
/// callers can cheaply recognise "not a plain JS value", the second byte is
/// nanojs's own version.
const MAGIC: u8 = 0xFF;
const WIRE_VERSION: u8 = 1;
const HEADER_LEN: usize = 2;

fn throw_serialize<'js>(ctx: &Ctx<'js>) -> rquickjs::Error {
    let value = ctx.catch();
    if value.is_undefined() {
        return Exception::throw_message(ctx, "Value could not be serialized");
    }
    ctx.throw(value)
}

#[rquickjs::function]
fn serialize<'js>(ctx: Ctx<'js>, value: Value<'js>) -> Result<TypedArray<'js, u8>> {
    let mut size: qjs::size_t = 0;
    // JS_WRITE_OBJ_REFERENCE preserves shared and cyclic object graphs.  We do
    // not enable bytecode, which makes functions, symbols implemented as
    // bytecode, and unsupported exotic objects fail instead of being smuggled
    // across the boundary.
    let pointer = unsafe {
        qjs::JS_WriteObject(
            ctx.as_raw().as_ptr(),
            &mut size,
            value.as_raw(),
            qjs::JS_WRITE_OBJ_REFERENCE as i32,
        )
    };
    if pointer.is_null() {
        return Err(throw_serialize(&ctx));
    }
    let payload = unsafe { std::slice::from_raw_parts(pointer, size as usize) };
    let mut bytes = Vec::with_capacity(HEADER_LEN + payload.len());
    bytes.push(MAGIC);
    bytes.push(WIRE_VERSION);
    bytes.extend_from_slice(payload);
    unsafe { qjs::js_free(ctx.as_raw().as_ptr(), pointer as *mut c_void) };
    TypedArray::new(ctx, bytes)
}

#[rquickjs::function]
fn deserialize<'js>(ctx: Ctx<'js>, data: TypedArray<'js, u8>) -> Result<Value<'js>> {
    let bytes = unsafe { data.as_bytes() }
        .map(|bytes| bytes.to_vec())
        .unwrap_or_default();
    if bytes.len() < HEADER_LEN || bytes[0] != MAGIC {
        return Err(Exception::throw_message(
            &ctx,
            "Unable to deserialize cloned data due to invalid or unsupported version.",
        ));
    }
    if bytes[1] != WIRE_VERSION {
        return Err(Exception::throw_message(
            &ctx,
            "Unable to deserialize cloned data due to an unsupported nanojs wire-format version.",
        ));
    }
    let value = unsafe {
        qjs::JS_ReadObject(
            ctx.as_raw().as_ptr(),
            bytes[HEADER_LEN..].as_ptr(),
            (bytes.len() - HEADER_LEN) as qjs::size_t,
            qjs::JS_READ_OBJ_REFERENCE as i32,
        )
    };
    if unsafe { qjs::JS_IsException(value) } {
        return Err(throw_serialize(&ctx));
    }
    // SAFETY: JS_ReadObject returns an owned JSValue.
    Ok(unsafe { Value::from_raw(ctx.clone(), value) })
}

#[rquickjs::function]
fn query_objects<'js>(ctx: Ctx<'js>, prototype: Value<'js>, summary: bool) -> Result<Value<'js>> {
    extern "C" {
        fn njs_query_objects(
            ctx: *mut qjs::JSContext,
            prototype: qjs::JSValue,
            summary: bool,
        ) -> qjs::JSValue;
    }
    // The query owns its result and never calls JS while enumerating the heap.
    unsafe {
        let result = njs_query_objects(ctx.as_raw().as_ptr(), prototype.as_raw(), summary);
        if qjs::JS_IsException(result) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Value::from_raw(ctx, result))
    }
}

#[rquickjs::function]
fn wire_version() -> u32 {
    WIRE_VERSION as u32
}

/// A small, stable version tag for cache-key use.  It changes when the
/// QuickJS engine version or the nanojs wire version changes.
#[rquickjs::function]
fn cached_data_version_tag() -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    let version = unsafe {
        let pointer = qjs::JS_GetVersion();
        if pointer.is_null() {
            "quickjs".to_string()
        } else {
            std::ffi::CStr::from_ptr(pointer)
                .to_string_lossy()
                .into_owned()
        }
    };
    for byte in version.as_bytes().iter().copied().chain([WIRE_VERSION]) {
        hash ^= byte as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

#[rquickjs::function]
fn near_limit(ctx: Ctx<'_>, count: u32) -> Result<bool> {
    #[cfg(all(feature = "node", feature = "async-io"))]
    if let Some(budget) = super::shared(&ctx)?.worker_heap.get() {
        budget.enable(count);
        return Ok(true);
    }
    let _ = (ctx, count);
    Ok(false)
}

#[rquickjs::function]
fn memory_budget() -> f64 {
    let physical = super::process::totalmem();
    let cgroup = super::process::constrained_memory();
    let mut budget = if physical > 0.0 {
        physical.min(cgroup)
    } else {
        0.0
    };
    #[cfg(unix)]
    {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: getrlimit writes into a valid rlimit structure.
        if unsafe { libc::getrlimit(libc::RLIMIT_AS, &mut limit) } == 0
            && limit.rlim_cur != libc::RLIM_INFINITY
        {
            let ceiling = limit.rlim_cur as f64;
            budget = if budget > 0.0 {
                budget.min(ceiling)
            } else {
                ceiling
            };
        }
    }
    budget
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let v8 = rquickjs::Object::new(ctx.clone())?;
    v8.set("nearLimit", js_near_limit)?;
    v8.set("memoryBudget", js_memory_budget)?;
    v8.set("serialize", js_serialize)?;
    v8.set("deserialize", js_deserialize)?;
    v8.set("queryObjects", js_query_objects)?;
    v8.set("wireVersion", js_wire_version)?;
    v8.set("cachedDataVersionTag", js_cached_data_version_tag)?;
    Ok(v8)
}
