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
            || name.starts_with("njs:mock:")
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
    let module = unsafe { Module::load(ctx.clone(), bytes)? };
    #[cfg(not(nanojs_bytecode))]
    let module = Module::declare(ctx.clone(), name, bytes)?;
    let public = name.strip_prefix(INTERNAL).is_some_and(|path| {
        crate::builtins::BUILTINS
            .iter()
            .any(|spec| spec.enabled() && spec.entry == path)
    });
    let name = CString::new(name)?;
    // SAFETY: the newly registered module and its bytecode belong to ctx.
    if unsafe { njs_mark_internal_module(ctx.as_raw().as_ptr(), name.as_ptr(), public) } < 0 {
        return Err(Error::Exception);
    }
    Ok(module)
}

extern "C" {
    fn njs_mark_internal_module(
        ctx: *mut rquickjs_sys::JSContext,
        name: *const std::ffi::c_char,
        public: bool,
    ) -> i32;
    fn njs_import_sync(
        ctx: *mut rquickjs_sys::JSContext,
        specifier: *const std::ffi::c_char,
        user_module: std::ffi::c_int,
    ) -> rquickjs_sys::JSValue;
}

pub(crate) fn import<'js>(ctx: &Ctx<'js>, path: &str) -> Result<Object<'js>> {
    import_sync(ctx, CString::new(format!("./{path}"))?, false)
}

pub(super) fn require_esm<'js>(
    ctx: Ctx<'js>,
    path: String,
    source: Option<String>,
) -> Result<Object<'js>> {
    #[cfg(feature = "node")]
    {
        // Resolution and synchronous hooks already ran in the require call.
        // Hand the canonical ID and optional transformed text to the native
        // loader only for the duration of this synchronous import.
        let id = super::loader::require_id(&ctx, path, source.is_some())?;
        let specifier = CString::new(id.as_str())?;
        let pending = crate::native::state::<super::loader::RequireInput>(&ctx);
        let previous = pending.0.replace(Some((id, source)));
        let result = import_sync(&ctx, specifier, true);
        pending.0.replace(previous);
        result
    }
    #[cfg(not(feature = "node"))]
    {
        let _ = source;
        if !std::path::Path::new(&path).is_absolute() {
            return Err(Error::new_loading(&path));
        }
        import_sync(&ctx, CString::new(path)?, true)
    }
}
fn import_sync<'js>(ctx: &Ctx<'js>, specifier: CString, user: bool) -> Result<Object<'js>> {
    // SAFETY: the context and string stay live during the call. The helper
    // returns an owned namespace or leaves the exception on this context.
    unsafe {
        let raw = njs_import_sync(ctx.as_raw().as_ptr(), specifier.as_ptr(), i32::from(user));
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
