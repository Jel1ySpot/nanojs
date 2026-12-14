//! QuickJS entry bytecode. Keep the unsafe reader separate from source loading.
use super::{caught, js_error, EngineError, Format};
use rquickjs::{qjs, Context, Ctx, Exception, Function, Promise, Runtime, Value};
use std::ffi::{c_char, CString};

extern "C" {
    fn njs_read_entry(
        ctx: *mut qjs::JSContext,
        buf: *const u8,
        len: qjs::size_t,
        filename: *const c_char,
    ) -> qjs::JSValue;
}

/// Compile only the entry. Dependencies resolve at the deployment path.
pub fn compile(source: &str, format: Format) -> Result<Vec<u8>, EngineError> {
    let runtime = Runtime::new().map_err(js_error)?;
    let context = Context::full(&runtime).map_err(js_error)?;
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let (mut input, flags) = match format {
        // Vendored NJS_EVAL_FLAG_SKIP_MODULE_RESOLVE, also used by vm.SourceTextModule.
        Format::Esm => (source.to_owned(), qjs::JS_EVAL_TYPE_MODULE | (1 << 30)),
        Format::Cjs => {
            let mut body = source.to_owned();
            if body.starts_with("#!") {
                body.replace_range(..2, "//");
            }
            (
                format!(
                    "(function(exports, require, module, __filename, __dirname){{\n{body}\n}})"
                ),
                qjs::JS_EVAL_TYPE_GLOBAL,
            )
        }
    };
    input.push('\0');
    context.with(|ctx| {
        let raw = ctx.as_raw().as_ptr();
        // SAFETY: input has the required trailing NUL. The compile-only result
        // belongs to this context and the writer returns a separate allocation.
        unsafe {
            let obj = qjs::JS_Eval(
                raw,
                input.as_ptr().cast(),
                (input.len() - 1) as _,
                c"<entry>".as_ptr(),
                (flags | qjs::JS_EVAL_FLAG_COMPILE_ONLY) as _,
            );
            if qjs::JS_IsException(obj) {
                return Err(caught(&ctx, rquickjs::Error::Exception));
            }
            let mut len = 0;
            let buf = qjs::JS_WriteObject(
                raw,
                &mut len,
                obj,
                (qjs::JS_WRITE_OBJ_BYTECODE | qjs::JS_WRITE_OBJ_STRIP_SOURCE) as _,
            );
            qjs::JS_FreeValue(raw, obj);
            if buf.is_null() {
                return Err(caught(&ctx, rquickjs::Error::Exception));
            }
            let bytes = std::slice::from_raw_parts(buf, len as usize).to_vec();
            qjs::js_free(raw, buf.cast());
            Ok(bytes)
        }
    })
}

// SAFETY: caller guarantees trusted bytecode from the matching engine.
pub(super) unsafe fn evaluate<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    format: Format,
    bytes: &[u8],
) -> rquickjs::Result<Promise<'js>> {
    let raw = ctx.as_raw().as_ptr();
    let filename = CString::new(name)?;
    let obj = njs_read_entry(raw, bytes.as_ptr(), bytes.len() as _, filename.as_ptr());
    if qjs::JS_IsException(obj) {
        return Err(rquickjs::Error::Exception);
    }
    let obj = Value::from_raw(ctx.clone(), obj);
    let expected = match format {
        Format::Esm => qjs::JS_TAG_MODULE,
        Format::Cjs => qjs::JS_TAG_FUNCTION_BYTECODE,
    };
    if qjs::JS_VALUE_GET_TAG(obj.as_raw()) != expected {
        return Err(Exception::throw_message(ctx, "NJC entry format mismatch"));
    }
    #[cfg(feature = "node")]
    if format == Format::Esm {
        let ptr = qjs::JS_VALUE_GET_PTR(obj.as_raw()).cast();
        let meta = qjs::JS_GetImportMeta(raw, ptr);
        if qjs::JS_IsException(meta) {
            return Err(rquickjs::Error::Exception);
        }
        let meta = Value::from_raw(ctx.clone(), meta);
        let url = crate::node_url::from_file_path(std::path::Path::new(name))
            .map_err(|e| Exception::throw_message(ctx, e.message()))?;
        meta.as_object()
            .ok_or(rquickjs::Error::Unknown)?
            .set("url", url)?;
    }
    // JS_EvalFunction consumes the duplicate even on exception.
    let result = qjs::JS_EvalFunction(raw, qjs::JS_DupValue(raw, obj.as_raw()));
    if qjs::JS_IsException(result) {
        return Err(rquickjs::Error::Exception);
    }
    let value = Value::from_raw(ctx.clone(), result);
    match format {
        Format::Esm => value.get(),
        Format::Cjs => {
            let wrapper: Function = value.get()?;
            let execute: Function = ctx.globals().get("__njs_cjs_execute")?;
            execute.call::<_, Value>((wrapper, name, true))?;
            ctx.eval("Promise.resolve()")
        }
    }
}
