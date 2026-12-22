//! Shared built-in module catalog and native ESM facades.
mod catalog;
pub use catalog::BUILTINS;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resolution {
    NotBuiltin,
    Unknown,
    Enabled(&'static str),
    Unsupported(&'static str),
}

pub(crate) fn catalog(ctx: &rquickjs::Ctx<'_>) -> impl Iterator<Item = &'static catalog::Builtin> {
    #[cfg(feature = "node")]
    let (stream_iter, no_sqlite) = ctx
        .userdata::<crate::engine::Startup>()
        .map(|options| (options.stream_iter, options.sqlite == Some(false)))
        .unwrap_or_default();
    #[cfg(not(feature = "node"))]
    let (stream_iter, no_sqlite) = {
        let _ = ctx;
        (false, false)
    };
    BUILTINS.iter().filter(move |spec| {
        if no_sqlite && spec.id == "node:sqlite" {
            return false;
        }
        stream_iter || !matches!(spec.id, "node:stream/iter" | "node:zlib/iter")
    })
}

pub fn resolve(ctx: &rquickjs::Ctx<'_>, specifier: &str) -> Resolution {
    let spec = catalog(ctx).find(|s| s.name == specifier || s.id == specifier);
    match spec {
        None if !specifier.starts_with("node:") => Resolution::NotBuiltin,
        Some(s) if s.enabled() => Resolution::Enabled(s.id),
        Some(s) if s.id.starts_with("nanojs:") => {
            Resolution::Unsupported("this built-in module requires the `std-api` feature")
        }
        _ if !cfg!(feature = "node") => {
            Resolution::Unsupported("Node built-in modules require the `node` feature")
        }
        None => Resolution::Unknown,
        Some(_) => {
            Resolution::Unsupported("this Node built-in module requires the `async-io` feature")
        }
    }
}

#[cfg(feature = "std-api")]
pub(crate) mod facade {
    use crate::engine::internal;
    use rquickjs::{
        module::{Declarations, Exports, ModuleDef},
        Array, Ctx, Error, Function, Module, Object, Result, Value,
    };
    use std::ffi::CString;

    pub fn catalog<'js>(ctx: &Ctx<'js>) -> Result<Array<'js>> {
        let catalog = Array::new(ctx.clone())?;
        for (index, spec) in super::catalog(ctx)
            .filter(|s| cfg!(feature = "node") || s.enabled())
            .enumerate()
        {
            let entry = Object::new(ctx.clone())?;
            entry.set("id", spec.id)?;
            entry.set("name", spec.name)?;
            entry.set("entry", spec.entry)?;
            entry.set("binding", spec.binding)?;
            entry.set("enabled", spec.enabled())?;
            catalog.set(index, entry)?;
        }
        Ok(catalog)
    }

    pub struct Builtin;

    fn record<'js>(module: &Module<'js>) -> Result<Object<'js>> {
        let name: String = module.name()?;
        let id = name.strip_prefix("njs:builtin:").ok_or(Error::Unknown)?;
        let registry = internal::import(module.ctx(), "registry.js")?;
        registry.get::<_, Function>("publicRecord")?.call((id,))
    }

    impl ModuleDef for Builtin {
        fn declare<'js>(decl: &Declarations<'js>) -> Result<()> {
            let record = record(decl.module())?;
            decl.declare("default")?;
            for key in record.get::<_, Vec<String>>("keys")? {
                decl.declare(key)?;
            }
            Ok(())
        }

        fn evaluate<'js>(_ctx: &Ctx<'js>, exports: &Exports<'js>) -> Result<()> {
            let record = record(exports.module())?;
            let object: Object = record.get("value")?;
            let read: Function = record.get("read")?;
            exports.export("default", object)?;
            for key in record.get::<_, Vec<String>>("keys")? {
                let value: Value = read.call((key.as_str(),))?;
                exports.export(key, value)?;
            }
            record.set("facade", true)?;
            Ok(())
        }
    }

    extern "C" {
        fn njs_sync_builtin(
            ctx: *mut rquickjs_sys::JSContext,
            name: *const std::ffi::c_char,
            exports: rquickjs_sys::JSValue,
        ) -> i32;
    }

    #[rquickjs::function]
    pub fn sync_builtin<'js>(ctx: Ctx<'js>, id: String, object: Object<'js>) -> Result<()> {
        let name = CString::new(format!("njs:builtin:{id}"))?;
        // SAFETY: both handles are borrowed from the active context. The
        // helper checks module kind and state, and retains neither handle.
        if unsafe { njs_sync_builtin(ctx.as_raw().as_ptr(), name.as_ptr(), object.as_raw()) } < 0 {
            return Err(Error::Exception);
        }
        Ok(())
    }
}
