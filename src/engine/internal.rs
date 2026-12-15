//! Private embedded modules. Public specifiers never enter this namespace.
use rquickjs::{Ctx, Error, Module, Object, Result, Value};
use std::ffi::CString;

use super::specifier::{self, INTERNAL, NATIVE};

fn data(name: &str) -> Option<&'static [u8]> {
    include!(concat!(env!("OUT_DIR"), "/internal.rs"))
}

pub(super) fn resolve(base: &str, name: &str) -> Result<Option<String>> {
    if !base.starts_with(INTERNAL) {
        return if name.starts_with(NATIVE)
            || name.starts_with(INTERNAL)
            || name.starts_with("njs:builtin:")
        {
            Err(Error::new_resolving(base, name))
        } else {
            Ok(None)
        };
    }
    let id = specifier::resolve(base, name)
        .filter(|id| id.starts_with(NATIVE) || data(id).is_some())
        .ok_or_else(|| Error::new_resolving(base, name))?;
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

pub(super) struct Native;
impl rquickjs::module::ModuleDef for Native {
    fn declare<'js>(decl: &rquickjs::module::Declarations<'js>) -> Result<()> {
        decl.declare("default")?;
        Ok(())
    }
    fn evaluate<'js>(ctx: &Ctx<'js>, exports: &rquickjs::module::Exports<'js>) -> Result<()> {
        let name: String = exports.module().name()?;
        let subsystem = name
            .strip_prefix("njs:native/")
            .ok_or_else(|| Error::new_loading(&name))?;
        exports.export("default", crate::native::bindings(ctx, subsystem)?)?;
        Ok(())
    }
}
