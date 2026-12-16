//! Metadata for JS builtin lookups, independent of builtin initialization.
use rquickjs::{Array, Ctx, Object, Result, TypedArray, Value};

extern "C" {
    fn njs_plain_typed_array(value: rquickjs_sys::JSValue) -> bool;
    fn njs_protect_buffer(value: rquickjs_sys::JSValue);
    fn njs_map_entries(value: rquickjs_sys::JSValue) -> bool;
    fn njs_detached_ctor_name(
        ctx: *mut rquickjs_sys::JSContext,
        value: rquickjs_sys::JSValue,
    ) -> rquickjs_sys::JSValue;
}

#[rquickjs::function]
fn proxy_field<'js>(ctx: Ctx<'js>, proxy: Value<'js>, handler: bool) -> Result<Value<'js>> {
    // These APIs return owned references without invoking the proxy's traps.
    unsafe {
        let raw = ctx.as_raw().as_ptr();
        let value = if handler {
            rquickjs_sys::JS_GetProxyHandler(raw, proxy.as_raw())
        } else {
            rquickjs_sys::JS_GetProxyTarget(raw, proxy.as_raw())
        };
        if rquickjs_sys::JS_IsException(value) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Value::from_raw(ctx, value))
    }
}
#[rquickjs::function]
fn is_promise(value: Value<'_>) -> bool {
    unsafe { rquickjs_sys::JS_IsPromise(value.as_raw()) }
}

#[rquickjs::function]
fn map_entries(value: Value<'_>) -> bool {
    // SAFETY: JS_GetOpaque checks the iterator brand.
    unsafe { njs_map_entries(value.as_raw()) }
}

#[rquickjs::function]
fn detached_ctor_name<'js>(ctx: Ctx<'js>, value: Object<'js>) -> Result<Value<'js>> {
    // SAFETY: the engine returns an owned string or undefined for a live object.
    unsafe {
        let name = njs_detached_ctor_name(ctx.as_raw().as_ptr(), value.as_raw());
        if rquickjs_sys::JS_IsException(name) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Value::from_raw(ctx, name))
    }
}

#[rquickjs::function]
fn protect_buffer(value: Value<'_>) {
    // SAFETY: the engine checks the buffer class and retains no reference.
    unsafe { njs_protect_buffer(value.as_raw()) }
}

#[rquickjs::function]
fn plain_typed_array(value: Value<'_>) -> bool {
    // SAFETY: the engine only inspects the shape of this live value.
    unsafe { njs_plain_typed_array(value.as_raw()) }
}

#[rquickjs::function]
fn equal_bytes<'js>(left: TypedArray<'js, u8>, right: TypedArray<'js, u8>) -> bool {
    // SAFETY: both views remain live and no JavaScript runs during comparison.
    unsafe { matches!((left.as_bytes(), right.as_bytes()), (Some(a),Some(b)) if a==b) }
}

#[rquickjs::function]
fn find_bytes<'js>(
    haystack: TypedArray<'js, u8>,
    needle: TypedArray<'js, u8>,
    start: usize,
    reverse: bool,
) -> i32 {
    // SAFETY: the two input views are live, and searching cannot re-enter JS.
    let (Some(haystack), Some(needle)) =
        (unsafe { haystack.as_bytes() }, unsafe { needle.as_bytes() })
    else {
        return -1;
    };
    let found = if reverse {
        let end = start.saturating_add(needle.len()).min(haystack.len());
        memchr::memmem::rfind(&haystack[..end], needle)
    } else {
        haystack
            .get(start..)
            .and_then(|range| memchr::memmem::find(range, needle))
            .map(|i| i + start)
    };
    found.map_or(-1, |index| index as i32)
}

pub(super) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let bridge = Object::new(ctx.clone())?;
    bridge.set("isProxy", super::js_is_proxy)?;
    bridge.set("proxyField", js_proxy_field)?;
    bridge.set("isPromise", js_is_promise)?;
    bridge.set("plainTypedArray", js_plain_typed_array)?;
    bridge.set("protectBuffer", js_protect_buffer)?;
    bridge.set("equalBytes", js_equal_bytes)?;
    bridge.set("mapEntries", js_map_entries)?;
    bridge.set("detachedCtorName", js_detached_ctor_name)?;
    bridge.set("findBytes", js_find_bytes)?;

    let catalog = Array::new(ctx.clone())?;
    for (index, spec) in crate::builtins::catalog(ctx).enumerate() {
        let entry = Object::new(ctx.clone())?;
        entry.set("id", spec.id)?;
        entry.set("name", spec.name)?;
        entry.set("entry", spec.entry)?;
        entry.set("binding", spec.binding)?;
        entry.set("enabled", spec.enabled())?;
        catalog.set(index, entry)?;
    }
    bridge.set("catalog", catalog)?;
    bridge.set("load", super::js_load_internal)?;
    bridge.set("sync", crate::builtins::facade::js_sync_builtin)?;
    Ok(bridge)
}
