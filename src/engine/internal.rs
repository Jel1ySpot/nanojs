//! Private embedded modules. Public specifiers never enter this namespace.
use rquickjs::{Ctx, Error, Module, Object, Result, Value};
use std::ffi::CString;

const PREFIX: &str = "njs:internal/";

fn data(name: &str) -> Option<&'static [u8]> {
    include!(concat!(env!("OUT_DIR"), "/internal.rs"))
}

pub(super) fn resolve(base: &str, name: &str) -> Result<Option<String>> {
    let Some(path) = base.strip_prefix(PREFIX) else {
        return Ok(None);
    };
    if !name.starts_with("./") && !name.starts_with("../") {
        return Err(Error::new_resolving(base, name));
    }
    let mut parts: Vec<_> = path.split('/').collect();
    parts.pop();
    for part in name.split('/') {
        match part {
            "." | "" => (),
            ".." => {
                parts
                    .pop()
                    .ok_or_else(|| Error::new_resolving(base, name))?;
            }
            other => parts.push(other),
        }
    }
    let id = format!("{PREFIX}{}", parts.join("/"));
    data(&id).ok_or_else(|| Error::new_resolving(base, name))?;
    Ok(Some(id))
}

pub(super) fn load<'js>(ctx: &Ctx<'js>, name: &str) -> Result<Module<'js>> {
    let bytes = data(name).ok_or_else(|| Error::new_loading(name))?;
    #[cfg(nanojs_bytecode)]
    // SAFETY: only the build-time index supplies bytes. It uses the same
    // vendored engine and stores the same canonical name as the resolver.
    unsafe {
        Module::load(ctx.clone(), bytes)
    }
    #[cfg(not(nanojs_bytecode))]
    Module::declare(ctx.clone(), name, bytes)
}

extern "C" {
    fn njs_import_sync(
        ctx: *mut rquickjs_sys::JSContext,
        specifier: *const std::ffi::c_char,
    ) -> rquickjs_sys::JSValue;
}

pub(crate) fn import<'js>(ctx: &Ctx<'js>, path: &str) -> Result<Object<'js>> {
    let specifier = CString::new(format!("./{path}"))?;
    // SAFETY: the context and string stay live during the call. The helper
    // returns an owned namespace or leaves the exception on this context.
    unsafe {
        let raw = njs_import_sync(ctx.as_raw().as_ptr(), specifier.as_ptr());
        if rquickjs_sys::JS_IsException(raw) {
            return Err(Error::Exception);
        }
        Value::from_raw(ctx.clone(), raw)
            .into_object()
            .ok_or(Error::Unknown)
    }
}
