//! QuickJS stack introspection. Keep raw frame and exception ownership here.
use super::{caught, js_error, EngineError};
use rquickjs::{qjs, Ctx, Error, Function, Object, Value};

#[cfg(feature = "debug")]
mod locals;
#[cfg(feature = "debug")]
pub use locals::{locals, Locals, Slot, SlotValue};
#[cfg(feature = "debug")]
mod snapshot;
#[cfg(feature = "debug")]
pub use snapshot::{capture, Frame};

extern "C" {
    fn njs_script_filename(
        ctx: *mut qjs::JSContext,
        line: *mut i32,
        column: *mut i32,
    ) -> qjs::JSValue;
    fn njs_raw_stack(ctx: *mut qjs::JSContext, skip: qjs::JSValue) -> qjs::JSValue;
    fn njs_take_throw_site(
        ctx: *mut qjs::JSContext,
        line: *mut i32,
        column: *mut i32,
        excerpt: *mut qjs::JSValue,
    ) -> qjs::JSValue;
    fn njs_set_default_prepare(ctx: *mut qjs::JSContext, hook: qjs::JSValue);
    fn njs_set_eval_source(ctx: *mut qjs::JSContext, hook: qjs::JSValue);
}

pub(crate) fn install_hook<'js>(ctx: &Ctx<'js>, name: &str, callback: &Function<'js>) -> bool {
    let install = match name {
        "defaultPrepare" => njs_set_default_prepare,
        "evalSource" => njs_set_eval_source,
        _ => return false,
    };
    // SAFETY: the owning context retains and traces its own reference.
    unsafe { install(ctx.as_raw().as_ptr(), callback.as_raw()) };
    true
}

pub(super) fn rejection_stack<'js>(ctx: &Ctx<'js>) -> Value<'js> {
    raw_stack(ctx, None)
}

fn raw_stack<'js>(ctx: &Ctx<'js>, skip: Option<&Function<'js>>) -> Value<'js> {
    let skip = skip.map_or(qjs::JS_UNDEFINED, |f| f.as_raw());
    // SAFETY: the tracker preserves the pending exception and returns an owned
    // stack string or undefined on the runtime's owning thread.
    unsafe { Value::from_raw(ctx.clone(), njs_raw_stack(ctx.as_raw().as_ptr(), skip)) }
}

pub(super) struct Site {
    pub(super) file: String,
    pub(super) line: i32,
    pub(super) column: i32,
    pub(super) excerpt: Option<String>,
}

pub(super) fn take_site(ctx: &Ctx) -> Result<Option<Site>, EngineError> {
    let (mut line, mut column) = (0, 0);
    // SAFETY: the context owns the pending site. Its returned string is an owned value.
    let (value, excerpt) = unsafe {
        let mut excerpt = qjs::JS_UNDEFINED;
        let raw = njs_take_throw_site(ctx.as_raw().as_ptr(), &mut line, &mut column, &mut excerpt);
        let excerpt = Value::from_raw(ctx.clone(), excerpt);
        if qjs::JS_IsException(raw) {
            return Err(caught(ctx, Error::Exception));
        }
        (Value::from_raw(ctx.clone(), raw), excerpt)
    };
    let Some(file) = value.as_string() else {
        return Ok(None);
    };
    Ok(Some(Site {
        file: file.to_string().map_err(js_error)?,
        line,
        column,
        excerpt: excerpt
            .as_string()
            .map(|s| s.to_string())
            .transpose()
            .map_err(js_error)?,
    }))
}

#[rquickjs::function]
fn script_filename<'js>(ctx: Ctx<'js>) -> rquickjs::Result<Value<'js>> {
    origin(ctx, None)
}

fn origin<'js>(ctx: Ctx<'js>, position: Option<&mut (i32, i32)>) -> rquickjs::Result<Value<'js>> {
    let (line, column) = match position {
        Some((line, column)) => (line as *mut i32, column as *mut i32),
        None => (std::ptr::null_mut(), std::ptr::null_mut()),
    };
    // SAFETY: the active context owns the frame chain. The primitive
    // returns an owned JS value or leaves a pending QuickJS exception.
    unsafe {
        let value = njs_script_filename(ctx.as_raw().as_ptr(), line, column);
        if qjs::JS_IsException(value) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Value::from_raw(ctx, value))
    }
}

// The lightweight build only needs a single source position for test and
// assertion diagnostics. No stack, names, eval source or locals are exposed.
#[cfg(not(feature = "debug"))]
#[rquickjs::function]
fn source_position<'js>(ctx: Ctx<'js>) -> rquickjs::Result<Option<Object<'js>>> {
    let mut position = (0, 0);
    let file = origin(ctx.clone(), Some(&mut position))?;
    if file.is_undefined() || position.0 <= 0 {
        return Ok(None);
    }
    let point = Object::new_proto(ctx, None)?;
    point.set("scriptName", file)?;
    point.set("lineNumber", position.0)?;
    point.set("columnNumber", position.1)?;
    Ok(Some(point))
}

/// Capture a diagnostic at the point of emission. Keep an application's
/// Error formatting hooks separate from internal location collection.
#[rquickjs::function]
fn current_trace<'js>(
    ctx: Ctx<'js>,
    skip: rquickjs::function::Opt<Option<Function<'js>>>,
    internal: rquickjs::function::Opt<bool>,
) -> rquickjs::Result<String> {
    trace(&ctx, skip.0.flatten().as_ref(), internal.0.unwrap_or(false))
}

pub(crate) fn trace<'js>(
    ctx: &Ctx<'js>,
    _skip: Option<&Function<'js>>,
    _internal: bool,
) -> rquickjs::Result<String> {
    #[cfg(feature = "debug")]
    {
        use std::fmt::Write;
        let mut output = String::new();
        for frame in snapshot::collect(ctx, None, _internal)? {
            let name = frame
                .function_name
                .as_deref()
                .filter(|v| !v.is_empty())
                .unwrap_or("<anonymous>");
            let file = frame.script_name.as_deref().unwrap_or("<anonymous>");
            let prefix = if frame.is_constructor { "new " } else { "" };
            writeln!(
                &mut output,
                "    at {prefix}{name} ({file}:{}:{})",
                frame.line, frame.column
            )
            .expect("writing to a String");
        }
        Ok(output)
    }
    #[cfg(not(feature = "debug"))]
    {
        let trace = raw_stack(ctx, _skip);
        trace
            .as_string()
            .map(|s| s.to_string())
            .transpose()
            .map(Option::unwrap_or_default)
    }
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<Object<'js>> {
    let bridge = Object::new(ctx.clone())?;
    bridge.set("scriptFilename", js_script_filename)?;
    #[cfg(feature = "debug")]
    bridge.set("capture", snapshot::js_frames)?;
    #[cfg(not(feature = "debug"))]
    bridge.set("sourcePosition", js_source_position)?;
    #[cfg(not(feature = "debug"))]
    bridge.set("capture", rquickjs::Undefined)?;
    bridge.set("trace", js_current_trace)?;
    Ok(bridge)
}
