//! Node-API addons use the public QuickJS C API on the owning JS thread.
pub(crate) mod report;
#[cfg(feature = "async-io")]
mod uv_shim;
use rquickjs::{qjs, Ctx, Exception, Function, Result, Value};
use std::{
    ffi::{c_char, CString},
    path::Path,
};

extern "C" {
    fn njs_addon_open(
        ctx: *mut qjs::JSContext,
        path: *const c_char,
        url: *const c_char,
        flags: i32,
        exports: *const qjs::JSValue,
        factory: *const qjs::JSValue,
        result: *mut qjs::JSValue,
    ) -> i32;
    fn njs_addon_flush(ctx: *mut qjs::JSContext) -> i32;
    fn njs_addon_cleanup(ctx: *mut qjs::JSContext);
}

pub(super) fn open<'js>(
    ctx: Ctx<'js>,
    filename: String,
    flags: i32,
    exports: Value<'js>,
    factory: Function<'js>,
) -> Result<Value<'js>> {
    let path = std::path::absolute(Path::new(&filename))
        .map_err(|_| Exception::throw_message(&ctx, "Invalid addon path"))?;
    if std::fs::metadata(&path).is_ok_and(|meta| meta.is_file() && meta.len() < 16) {
        let error = Exception::from_message(ctx.clone(), &format!("{filename}: file too short"))?;
        error.as_object().set("code", "ERR_DLOPEN_FAILED")?;
        return Err(error.throw());
    }
    let url = CString::new(
        crate::node_url::from_file_path(&path)
            .map_err(|e| Exception::throw_message(&ctx, e.message()))?,
    )?;
    let file = CString::new(path.to_string_lossy().as_bytes())?;
    let mut result = qjs::JS_UNDEFINED;
    // SAFETY: the input handles and strings are borrowed for this call. The
    // bridge duplicates retained values and transfers one owned result.
    let status = unsafe {
        njs_addon_open(
            ctx.as_raw().as_ptr(),
            file.as_ptr(),
            url.as_ptr(),
            flags,
            &exports.as_raw(),
            &factory.as_value().as_raw(),
            &mut result,
        )
    };
    if status != 0 {
        return Err(rquickjs::Error::Exception);
    }
    report::loaded(&ctx, filename);
    Ok(unsafe { Value::from_raw(ctx, result) })
}

pub(crate) fn flush(ctx: &Ctx) -> Result<()> {
    // SAFETY: callbacks are drained only on their owning thread, outside GC.
    if unsafe { njs_addon_flush(ctx.as_raw().as_ptr()) } < 0 {
        return Err(rquickjs::Error::Exception);
    }
    Ok(())
}

pub(crate) fn cleanup(ctx: &Ctx) {
    // SAFETY: engine execution has stopped and the context is still alive.
    unsafe { njs_addon_cleanup(ctx.as_raw().as_ptr()) }
    report::clear(ctx);
}
