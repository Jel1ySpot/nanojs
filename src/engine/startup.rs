use super::{caught, internal, Engine, EngineError, Shared};
use rquickjs::{Ctx, Function, Module};
use std::rc::Rc;

#[derive(Clone, Default)]
pub struct Startup {
    pub test_local: bool,
    pub test_force_exit: bool,
    pub test_destination: Option<String>,
    pub test_only: bool,
    pub test_randomize: bool,
    pub test_rerun_failures: Option<String>,
    pub test_random_seed: Option<u32>,
    pub test_timeout: Option<u32>,
    pub test_tags: Vec<String>,
    pub test_names: Vec<String>,
    pub test_skip: Vec<String>,
    pub test_reporter: Option<String>,
    pub permission: bool,
    pub permission_audit: bool,
    pub trace_warnings: bool,
    pub trace_uncaught: bool,
    pub no_extra_info_on_fatal_exception: bool,
    pub trace_exit: bool,
    pub trace_env: bool,
    pub expose_gc: bool,
    pub expose_internals: bool,
    pub diagnostic_dir: Option<String>,
    #[cfg(all(feature = "async-io", unix))]
    pub heapsnapshot_signal: Option<String>,
    pub trace_env_js_stack: bool,
    pub trace_env_native_stack: bool,
    pub stack_trace_limit: Option<u32>,
    pub use_strict: bool,
    pub inline_args: Vec<String>,
    pub inline_source: Option<String>,
    pub preserve_symlinks: bool,
    pub package_map: Option<String>,
    pub no_require_module: bool,
    pub module_mocks: bool,
    pub no_addons: bool,
    pub redirect_warnings: Option<String>,
    pub disable_warning: Vec<String>,
    pub disable_proto: Option<String>,
    pub title: Option<String>,
    pub set_title: Option<fn(String) -> String>,
    pub env_flags: Vec<String>,
    pub disable_eval: bool,
    pub frozen_intrinsics: bool,
    pub read: Vec<String>,
    pub write: Vec<String>,
    pub grants: Vec<(&'static str, &'static str)>,
    pub require: Vec<String>,
    pub import: Vec<String>,
    #[cfg(feature = "async-io")]
    pub loaders: Vec<String>,
    #[cfg(feature = "async-io")]
    pub internal_loader: bool,
    pub stream_iter: bool,
    #[cfg(feature = "wasm")]
    pub wasi_preview1: bool,
    pub no_sqlite: bool,
    pub web_storage: bool,
    pub local_storage_file: Option<String>,
    pub vm_modules: bool,
    pub shadow_realm: bool,
    pub source_phase: bool,
    pub inline_builtins: bool,
    pub no_warnings: bool,
    pub trace_sync_io: bool,
    pub debug_arraybuffer_allocations: bool,
    #[cfg(feature = "wasm")]
    pub fast_api_calls: Option<bool>,
    pub secure_heap: Option<usize>,
    pub secure_heap_min: Option<usize>,
    pub openssl_config: Option<String>,
    pub tls_min: Option<&'static str>,
    pub tls_max: Option<&'static str>,
    pub tls_ciphers: Option<String>,
    pub tls_keylog: Option<String>,
    pub max_http_header_size: Option<u32>,
    pub insecure_http_parser: bool,
    pub system_ca: Option<bool>,
    pub openssl_ca: bool,
    pub bundled_ca: bool,
    pub no_async_context_frame: bool,
    pub async_context_frame: bool,
    pub no_websocket: bool,
    #[cfg(feature = "winter-tc")]
    pub event_source: bool,
    pub udp_no_try_send: bool,
    pub no_auto_select_family: bool,
    pub auto_select_family_timeout: Option<u32>,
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
        #[cfg(not(feature = "icu4x"))]
        super::intl::configure_data(&options);
        crate::native::configure_crypto(&options)?;
        self.context.as_ref().unwrap().with(|ctx| {
            ctx.store_userdata(options)
                .map_err(|_| "cannot install startup options".to_string())?;
            Ok::<_, String>(())
        })?;
        Ok(self)
    }
}

impl Startup {
    pub(crate) fn tracing_env(&self) -> bool {
        self.trace_env || self.trace_env_js_stack || self.trace_env_native_stack
    }

    pub(crate) fn env(&self, key: &str) -> Option<std::ffi::OsString> {
        if self.tracing_env() {
            crate::native::env_trace::log("get", Some(key), self.trace_env_native_stack);
        }
        std::env::var_os(key)
    }

    pub(super) fn preload(&self, ctx: &Ctx, shared: &Rc<Shared>) -> Result<(), EngineError> {
        #[cfg(feature = "async-io")]
        if !self.loaders.is_empty() {
            let loader = super::loader_thread::LoaderThread::start(self, shared.argv[0].clone())?;
            shared
                .loader
                .set(loader)
                .map_err(|_| EngineError::new("loader thread already active"))?;
        }
        if self.disable_eval {
            crate::native::node_vm::disable_eval(ctx);
        }
        if self.require.is_empty() && self.import.is_empty() && !self.frozen_intrinsics {
            return Ok(());
        }
        let cwd = super::entry_directory()?;
        let filename = cwd.join("[preload]").to_string_lossy().into_owned();
        if !self.require.is_empty() {
            let result = internal::import(ctx, "node/module/preload.js")
                .and_then(|ns| ns.get::<_, Function>("preload"))
                .and_then(|load| {
                    load.call::<_, ()>((
                        filename.as_str(),
                        cwd.to_string_lossy().as_ref(),
                        self.require.as_slice(),
                    ))
                });
            if let Err(error) = result {
                if shared.exiting.get() {
                    return Ok(());
                }
                return Err(caught(ctx, error));
            }
        }
        if self.frozen_intrinsics {
            internal::import(ctx, "node/freeze.js")
                .and_then(|ns| ns.get::<_, Function>("freezeIntrinsics"))
                .and_then(|freeze| freeze.call::<_, ()>(()))
                .map_err(|err| caught(ctx, err))?;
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
