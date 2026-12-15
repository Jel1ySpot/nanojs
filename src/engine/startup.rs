use super::{caught, internal, Engine, EngineError, Shared};
use rquickjs::{Ctx, Function, Module, Value};
use std::rc::Rc;

#[derive(Default)]
pub struct Startup {
    pub require: Vec<String>,
    pub import: Vec<String>,
    pub stream_iter: bool,
    pub vm_modules: bool,
    pub inline_builtins: bool,
    pub no_warnings: bool,
    pub enable_source_maps: bool,
    pub abort_on_uncaught_exception: bool,
    pub unhandled_rejections: Option<String>,
}

// SAFETY: startup options contain only owned Rust data.
unsafe impl<'js> rquickjs::JsLifetime<'js> for Startup {
    type Changed<'to> = Self;
}

impl Engine {
    pub fn with_startup(self, options: Startup) -> Result<Self, String> {
        self.context.as_ref().unwrap().with(|ctx| {
            ctx.store_userdata(options)
                .map_err(|_| "cannot install startup options".to_string())?;
            Ok::<_, String>(())
        })?;
        Ok(self)
    }
}

impl Startup {
    pub(super) fn preload(&self, ctx: &Ctx, shared: &Rc<Shared>) -> Result<(), EngineError> {
        if self.require.is_empty() && self.import.is_empty() {
            return Ok(());
        }
        let cwd = std::env::current_dir().map_err(|e| EngineError::new(e.to_string()))?;
        let filename = cwd.join("[preload]").to_string_lossy().into_owned();
        if !self.require.is_empty() {
            let require: Function = internal::import(ctx, "core.js")
                .and_then(|ns| ns.get::<_, Function>("cjsMakeRequire"))
                .and_then(|make| make.call((filename.as_str(), cwd.to_string_lossy().as_ref())))
                .map_err(|error| caught(ctx, error))?;
            for name in &self.require {
                if let Err(error) = require.call::<_, Value>((name.as_str(),)) {
                    if shared.exiting.get() {
                        return Ok(());
                    }
                    return Err(caught(ctx, error));
                }
            }
        }
        if !self.import.is_empty() {
            let mut source = String::new();
            for name in &self.import {
                source.push_str("await import(");
                source.push_str(&super::loader::js_string(name));
                source.push_str(");\n");
            }
            let entry = Module::evaluate(ctx.clone(), filename, source)
                .map_err(|error| caught(ctx, error))?;
            #[cfg(feature = "async-io")]
            super::event_loop::drive(ctx, shared, &entry, true)?;
            #[cfg(not(feature = "async-io"))]
            if let super::jobs::EntryCheckpoint::Pending =
                super::jobs::checkpoint(ctx, shared, &entry)?
            {
                return Err(EngineError::new(
                    "preload is still pending without an event loop",
                ));
            }
        }
        Ok(())
    }
}
