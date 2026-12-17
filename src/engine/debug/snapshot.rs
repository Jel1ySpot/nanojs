use rquickjs::{qjs, Array, Ctx, Error, Object, Result, Value};

extern "C" {
    fn njs_capture_stack_frames(ctx: *mut qjs::JSContext, limit: u32, source: bool)
        -> qjs::JSValue;
}

/// A detached copy of a synchronous script frame. Positions are one-based
/// when available. No pointers, receivers or executable values are retained.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    pub script_name: Option<String>,
    pub function_name: Option<String>,
    pub line: i32,
    pub column: i32,
    pub is_eval: bool,
    pub is_constructor: bool,
}

/// Inspect the calling scripts on the context's own thread, innermost first.
/// Returns an empty vector outside a JS invocation.
pub fn capture(ctx: &Ctx<'_>, limit: u32) -> Result<Vec<Frame>> {
    let array = frames(ctx.clone(), limit, false)?;
    array
        .iter::<Object>()
        .map(|obj| {
            let obj = obj?;
            Ok(Frame {
                script_name: obj.get("scriptName")?,
                function_name: obj.get("functionName")?,
                line: obj.get("lineNumber")?,
                column: obj.get("columnNumber")?,
                is_eval: obj.get("isEval")?,
                is_constructor: obj.get("isConstructor")?,
            })
        })
        .collect()
}

#[rquickjs::function]
pub(super) fn frames<'js>(ctx: Ctx<'js>, limit: u32, source: bool) -> Result<Array<'js>> {
    // SAFETY: only the owning thread walks the live frames. QuickJS returns
    // an owned array or a pending exception, never a borrowed frame handle.
    unsafe {
        let raw = njs_capture_stack_frames(ctx.as_raw().as_ptr(), limit, source);
        if qjs::JS_IsException(raw) {
            return Err(Error::Exception);
        }
        Value::from_raw(ctx, raw).into_array().ok_or(Error::Unknown)
    }
}
