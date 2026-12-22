//! Native system layer.
//!
//! `std-api` exposes the public `globalThis.njs` object. WinterTC-only builds
//! use the same private primitives without exposing `njs`.

#[cfg(feature = "std-api")]
mod compile;
#[cfg(feature = "std-api")]
pub mod fs;
#[cfg(feature = "std-api")]
pub mod heap;
#[cfg(feature = "std-api")]
pub mod process;
#[cfg(all(windows, any(feature = "std-api", feature = "winter-tc")))]
mod windows;

#[cfg(all(feature = "async-io", feature = "std-api"))]
mod async_fs;
#[cfg(feature = "node")]
pub(crate) mod compile_cache;
#[cfg(any(feature = "node", feature = "winter-tc"))]
mod crypto;
#[cfg(feature = "node")]
pub(crate) mod env_trace;
#[cfg(feature = "winter-tc")]
mod fetch;
#[cfg(feature = "node")]
pub(crate) mod napi;
#[cfg(feature = "node")]
mod node_async_hooks;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_child_process;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_cluster;
#[cfg(feature = "node")]
mod node_constants;
#[cfg(any(feature = "node", feature = "winter-tc"))]
mod node_crypto;
#[cfg(feature = "node")]
mod node_versions;
#[cfg(feature = "node")]
pub(crate) use node_crypto::configure_crypto;
#[cfg(feature = "node")]
mod node_crypto_extra;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_dgram;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_dns;
#[cfg(all(
    feature = "node",
    feature = "async-io",
    any(windows, target_os = "linux")
))]
mod node_fs_watch;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_http;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_http2;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_net;
#[cfg(feature = "node")]
mod node_perf;
#[cfg(feature = "node")]
mod node_sqlite;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_tls;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_tty;
#[cfg(feature = "node")]
mod node_v8;
#[cfg(feature = "node")]
pub(crate) mod node_vm;
#[cfg(any(feature = "node", feature = "winter-tc"))]
mod node_webcrypto;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(crate) mod node_worker_threads;
#[cfg(feature = "node")]
mod node_zlib;
#[cfg(all(feature = "node", feature = "async-io"))]
mod shared_buffer;
#[cfg(all(feature = "node", feature = "async-io", unix))]
pub(crate) mod signals;
#[cfg(all(feature = "node", feature = "async-io", windows))]
#[path = "windows/signals.rs"]
pub(crate) mod signals;
#[cfg(all(feature = "node", feature = "async-io"))]
mod socket_addr;
#[cfg(any(feature = "winter-tc", feature = "node"))]
mod text_decoder;
#[cfg(feature = "async-io")]
mod timers;
#[cfg(any(feature = "node", feature = "winter-tc"))]
mod url;
#[cfg(feature = "winter-tc")]
mod web;

#[cfg(feature = "winter-tc")]
use std::io::{self, Write};
use std::rc::Rc;

#[cfg(feature = "node")]
mod registry;
#[cfg(any(feature = "winter-tc", feature = "node"))]
use rquickjs::Function;
use rquickjs::Object;
#[cfg(feature = "node")]
use rquickjs::Value;
use rquickjs::{Ctx, Exception, Result, TypedArray};

use crate::engine::Shared;

#[cfg(any(feature = "node", feature = "winter-tc"))]
mod handle;
#[cfg(all(
    feature = "async-io",
    any(feature = "std-api", feature = "winter-tc", feature = "wasm")
))]
pub(crate) mod promise;
#[cfg(feature = "winter-tc")]
pub mod tls_config;

// Native ES modules are evaluated by QuickJS on the first private import.
// Optional bridges used in both sync and async implementations export undefined
// when their feature is disabled.
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>, name: &str) -> Result<Option<Object<'js>>> {
    let object = match name {
        "runtime" => {
            let obj = Object::new(ctx.clone())?;
            obj.set("load", js_load_internal)?;
            #[cfg(feature = "node")]
            {
                obj.set("dlopen", Function::new(ctx.clone(), napi::open)?)?;
                obj.set(
                    "addonReport",
                    Function::new(ctx.clone(), napi::report::configure)?,
                )?;
            }
            #[cfg(all(feature = "node", feature = "async-io"))]
            obj.set("sharedView", shared_buffer::js_shared_view)?;
            #[cfg(any(feature = "node", feature = "winter-tc"))]
            obj.set("isProxy", js_is_proxy)?;
            obj.set("setHook", state::js_set_hook)?;
            let shared = shared(ctx)?;
            obj.set("argv", shared.argv.clone())?;
            #[cfg(all(feature = "node", feature = "async-io"))]
            if let Some(env) = node_worker_threads::process_env(ctx) {
                obj.set("workerEnv", env)?;
                obj.set(
                    "reportDependency",
                    node_worker_threads::js_report_dependency,
                )?;
                obj.set("cwdCounter", shared_buffer::cwd_counter(ctx)?)?;
            }
            #[cfg(feature = "node")]
            if let Some(options) = ctx.userdata::<crate::engine::Startup>() {
                #[cfg(feature = "async-io")]
                if options.internal_loader {
                    obj.set("internalLoader", true)?;
                }
                if options.test != Default::default() {
                    let test = Object::new(ctx.clone())?;
                    test.set("local", options.test.local)?;
                    test.set("forceExit", options.test.force_exit)?;
                    test.set("destination", options.test.destination.as_deref())?;
                    test.set("only", options.test.only)?;
                    test.set("randomize", options.test.randomize)?;
                    if let Some(path) = &options.test.rerun_failures {
                        test.set("rerunFailuresFilePath", path.as_str())?;
                    }
                    if let Some(seed) = options.test.random_seed {
                        test.set("randomSeed", f64::from(seed))?;
                    }
                    if let Some(timeout) = options.test.timeout {
                        test.set("timeout", timeout)?;
                    }
                    test.set("tags", options.test.tags.clone())?;
                    test.set("testNamePatterns", options.test.names.clone())?;
                    test.set("testSkipPatterns", options.test.skip.clone())?;
                    test.set("reporter", options.test.reporter.as_deref())?;
                    obj.set("testOptions", test)?;
                }
                obj.set("noWarnings", options.diagnostics.no_warnings)?;
                obj.set("title", options.title.as_deref())?;
                if let Some(set_title) = options.set_title {
                    obj.set("setTitle", rquickjs::Function::new(ctx.clone(), set_title)?)?;
                }
                obj.set("traceWarnings", options.diagnostics.trace_warnings)?;
                obj.set("traceExit", options.diagnostics.trace_exit)?;
                obj.set("preserveSymlinks", options.preserve_symlinks)?;
                obj.set("packageMap", options.package_map.as_deref())?;
                obj.set("noRequireModule", options.no_require_module)?;
                obj.set(
                    "redirectWarnings",
                    options.diagnostics.redirect_warnings.as_deref(),
                )?;
                obj.set(
                    "disableWarnings",
                    options.diagnostics.disable_warning.clone(),
                )?;
                obj.set("disableProto", options.disable_proto.as_deref())?;
                obj.set("tlsMin", options.network.tls_min)?;
                obj.set("tlsMax", options.network.tls_max)?;
                obj.set("tlsCiphers", options.network.tls_ciphers.as_deref())?;
                obj.set("noAsyncContextFrame", options.no_async_context_frame)?;
                obj.set("inlineBuiltins", options.inline_builtins)?;
                obj.set("enableSourceMaps", options.diagnostics.enable_source_maps)?;
                obj.set(
                    "abortOnUncaughtException",
                    options.diagnostics.abort_on_uncaught_exception,
                )?;
                obj.set(
                    "unhandledRejections",
                    options.diagnostics.unhandled_rejections.as_deref(),
                )?;
                let mut flags = options.env_flags.clone();
                if options.frozen_intrinsics {
                    flags.push("--frozen-intrinsics".to_owned());
                }
                if options.disable_eval {
                    flags.push("--disallow-code-generation-from-strings".to_owned());
                }
                if let Some(file) = &options.package_map {
                    flags.extend(["--experimental-package-map".to_owned(), file.clone()]);
                }
                obj.set(
                    "conditions",
                    options.package_conditions().collect::<Vec<_>>(),
                )?;
                for condition in &options.conditions {
                    flags.push(format!("--conditions={condition}"));
                }
                if options.preserve_symlinks {
                    flags.push("--preserve-symlinks".to_owned());
                }
                if let Some(force) = options.force_napi_exceptions {
                    obj.set("forceNapiExceptions", force)?;
                    flags.push(
                        if force {
                            "--force-node-api-uncaught-exceptions-policy"
                        } else {
                            "--no-force-node-api-uncaught-exceptions-policy"
                        }
                        .into(),
                    );
                }
                if options.report_on_fatalerror {
                    obj.set("reportOnFatalError", true)?;
                    flags.push("--report-on-fatalerror".into());
                }
                if options.no_addons {
                    obj.set("noAddons", true)?;
                    flags.push("--no-addons".into());
                }
                #[cfg(feature = "async-io")]
                for loader in &options.loaders {
                    flags.push(format!("--experimental-loader={loader}"));
                }
                if options.module_mocks {
                    obj.set("moduleMocks", true)?;
                    flags.push("--experimental-test-module-mocks".to_owned());
                }
                if options.no_require_module {
                    flags.push("--no-experimental-require-module".to_owned());
                }
                if let Some(limit) = options.diagnostics.stack_trace_limit {
                    obj.set("stackTraceLimit", limit)?;
                    flags.push(format!("--stack-trace-limit={limit}"));
                }
                if options.use_strict {
                    flags.push("--use-strict".to_owned());
                }
                if options.expose_gc {
                    obj.set(
                        "collectCycles",
                        rquickjs::Function::new(ctx.clone(), |ctx: Ctx| ctx.run_gc())?,
                    )?;
                    flags.push("--expose-gc".into());
                }
                if let Some(dir) = &options.diagnostics.diagnostic_dir {
                    obj.set("diagnosticDir", dir.as_str())?;
                    flags.push(format!("--diagnostic-dir={dir}"));
                }
                #[cfg(all(feature = "async-io", unix))]
                if let Some(signal) = &options.diagnostics.heapsnapshot_signal {
                    obj.set("heapSnapshotSignal", signal.as_str())?;
                    flags.push(format!("--heapsnapshot-signal={signal}"));
                }
                if options.tracing_env() {
                    env_trace::install(ctx, &obj, &options, &mut flags)?;
                }
                if options.diagnostics.trace_uncaught {
                    flags.push("--trace-uncaught".into());
                }
                if options.diagnostics.no_extra_info_on_fatal_exception {
                    flags.push("--no-extra-info-on-fatal-exception".into());
                }
                if options.diagnostics.trace_exit {
                    flags.push("--trace-exit".to_owned());
                }
                if options.diagnostics.trace_warnings {
                    flags.push("--trace-warnings".to_owned());
                }
                if let Some(size) = options.network.max_http_header_size {
                    obj.set("maxHttpHeaderSize", size)?;
                    flags.push(format!("--max-http-header-size={size}"));
                }
                if options.network.insecure_http_parser {
                    obj.set("insecureHTTPParser", true)?;
                    flags.push("--insecure-http-parser".to_owned());
                }
                if let Some(file) = &options.network.tls_keylog {
                    obj.set("tlsKeylog", file.as_str())?;
                    flags.push(format!("--tls-keylog={file}"));
                }
                #[cfg(feature = "wasm")]
                if let Some(fast) = options.fast_api_calls {
                    flags.push(
                        if fast {
                            "--turbo-fast-api-calls"
                        } else {
                            "--no-turbo-fast-api-calls"
                        }
                        .to_owned(),
                    );
                }
                if options.diagnostics.zero_fill_buffers {
                    obj.set("zeroFillBuffers", true)?;
                    flags.push("--zero-fill-buffers".to_owned());
                }
                if options.diagnostics.debug_arraybuffer_allocations {
                    flags.push("--debug-arraybuffer-allocations".to_owned());
                }
                if options.diagnostics.trace_sync_io {
                    flags.push("--trace-sync-io".to_owned());
                    #[cfg(feature = "async-io")]
                    obj.set(
                        "traceSyncIo",
                        rquickjs::Function::new(ctx.clone(), |ctx: Ctx| -> Result<()> {
                            if self::shared(&ctx)?
                                .event_loop
                                .borrow()
                                .loop_stats()
                                .loop_count
                                > 0
                            {
                                let err = rquickjs::Exception::from_message(
                                    ctx.clone(),
                                    "Detected use of sync API",
                                )?;
                                eprintln!(
                                    "(nanojs:{}) WARNING: Detected use of sync API\n{}",
                                    std::process::id(),
                                    err.stack().unwrap_or_default()
                                );
                            }
                            Ok(())
                        })?,
                    )?;
                }
                if let Some(size) = options.crypto.secure_heap {
                    flags.push(format!("--secure-heap={size}"));
                }
                if let Some(min) = options.crypto.secure_heap_min {
                    flags.push(format!("--secure-heap-min={min}"));
                }
                if let Some(path) = &options.crypto.openssl_config {
                    flags.push(format!("--openssl-config={path}"));
                }
                if options.permission {
                    let policy = Object::new(ctx.clone())?;
                    policy.set("audit", options.permission_audit)?;
                    policy.set("preloads", options.require.clone())?;
                    policy.set("read", options.read.clone())?;
                    policy.set("write", options.write.clone())?;
                    policy.set(
                        "scopes",
                        options
                            .grants
                            .iter()
                            .map(|(scope, _)| *scope)
                            .collect::<Vec<_>>(),
                    )?;
                    obj.set("permissions", policy)?;
                    flags.push(
                        if options.permission_audit {
                            "--permission-audit"
                        } else {
                            "--permission"
                        }
                        .to_owned(),
                    );
                    for (access, values) in [("read", &options.read), ("write", &options.write)] {
                        flags.extend(values.iter().map(|v| format!("--allow-fs-{access}={v}")));
                    }
                    flags.extend(options.grants.iter().map(|(_, flag)| flag.to_string()));
                }
                if options.diagnostics.enable_source_maps {
                    flags.push("--enable-source-maps".to_owned());
                }
                if options.diagnostics.abort_on_uncaught_exception {
                    flags.push("--abort-on-uncaught-exception".to_owned());
                }
                if options.source_phase {
                    flags.push("--js-source-phase-imports".to_owned());
                }
                if options.shadow_realm {
                    obj.set("shadowRealm", true)?;
                    flags.push("--experimental-shadow-realm".to_owned());
                }
                if options.vm_modules {
                    flags.push("--experimental-vm-modules".to_owned());
                }
                if options.web_storage {
                    flags.push("--experimental-webstorage".to_owned());
                    obj.set("webStorage", options.sqlite != Some(false))?;
                    if let Some(path) = &options.local_storage_file {
                        flags.push(format!("--localstorage-file={path}"));
                        obj.set("localStorageFile", path.as_str())?;
                    }
                }
                if let Some(enabled) = options.sqlite {
                    flags.push(
                        if enabled {
                            "--experimental-sqlite"
                        } else {
                            "--no-experimental-sqlite"
                        }
                        .to_owned(),
                    );
                }
                if options.stream_iter {
                    flags.push("--experimental-stream-iter".to_owned());
                }
                if options.network.no_auto_select_family {
                    obj.set("noAutoSelectFamily", true)?;
                    flags.push("--no-network-family-autoselection".to_owned());
                }
                if let Some(timeout) = options.network.auto_select_family_timeout {
                    obj.set("autoSelectFamilyTimeout", timeout.max(10))?;
                    flags.push(format!(
                        "--network-family-autoselection-attempt-timeout={timeout}"
                    ));
                }
                if options.network.udp_no_try_send {
                    obj.set("udpNoTrySend", true)?;
                    flags.push("--test-udp-no-try-send".to_string());
                }
                #[cfg(feature = "winter-tc")]
                if options.event_source {
                    obj.set("eventSource", true)?;
                    flags.push("--experimental-eventsource".into());
                }
                if options.network.no_websocket {
                    obj.set("noWebsocket", true)?;
                    flags.push("--no-experimental-websocket".to_owned());
                }
                if options.async_context_frame {
                    flags.push("--async-context-frame".to_owned());
                }
                if options.no_async_context_frame {
                    flags.push("--no-async-context-frame".to_owned());
                }
                if let Some(mode) = &options.disable_proto {
                    flags.push(format!("--disable-proto={mode}"));
                }
                if options.diagnostics.pending_deprecation {
                    obj.set("pendingDeprecation", true)?;
                    flags.push("--pending-deprecation".to_owned());
                }
                if options.diagnostics.no_warnings {
                    flags.push("--no-warnings".to_owned());
                }
                if let Some(mode) = &options.diagnostics.unhandled_rejections {
                    flags.push(format!("--unhandled-rejections={mode}"));
                }
                for (flag, names) in [
                    ("--require", &options.require),
                    ("--import", &options.import),
                ] {
                    for name in names {
                        flags.extend([flag.to_owned(), name.clone()]);
                    }
                }
                if options.inline_args.is_empty() {
                    obj.set("execArgv", flags)?;
                } else {
                    obj.set("forkExecArgv", flags)?;
                    obj.set("execArgv", options.inline_args.as_slice())?;
                }
            }
            obj.set("entry", shared.entry_display.clone())?;
            #[cfg(feature = "node")]
            node_versions::install(&obj)?;
            #[cfg(feature = "node")]
            obj.set(
                "environmentFlags",
                crate::engine::node_options::ALLOWED.to_vec(),
            )?;
            obj.set("web", cfg!(feature = "winter-tc"))?;
            obj.set("io", cfg!(feature = "async-io"))?;
            #[cfg(all(feature = "node", feature = "async-io"))]
            obj.set("activeNetResources", node_net::js_active_resources)?;
            obj.set("node", cfg!(feature = "node"))?;
            #[cfg(feature = "node")]
            obj.set(
                "drainMicrotasks",
                rquickjs::Function::new(ctx.clone(), crate::engine::after_ticks)?,
            )?;
            #[cfg(any(feature = "node", feature = "winter-tc"))]
            obj.set("isPromisePending", js_is_promise_pending)?;
            #[cfg(feature = "node")]
            obj.set("promiseDetails", js_promise_details)?;
            #[cfg(feature = "node")]
            obj.set("importMain", js_import_main)?;
            obj
        }
        "codec" => {
            let obj = Object::new(ctx.clone())?;
            obj.set("encode", js_utf8_encode)?;
            obj.set("decode", js_utf8_decode)?;
            #[cfg(any(feature = "winter-tc", feature = "node"))]
            obj.set("decoder", text_decoder::js_decoder)?;
            #[cfg(feature = "node")]
            obj.set("stringLength", js_utf8_length)?;
            obj
        }
        "commonjs" => crate::engine::commonjs::bindings(ctx)?,
        #[cfg(feature = "std-api")]
        "std" => {
            let obj = Object::new(ctx.clone())?;
            let native_fs = fs::install(ctx, &obj)?;
            #[cfg(feature = "async-io")]
            async_fs::install(&native_fs)?;
            obj.set("nativeFs", native_fs)?;
            obj.set("compile", compile::js_compile)?;
            heap::install(ctx, &obj)?;
            process::install(ctx, &obj, &shared(ctx)?)?;
            obj
        }
        #[cfg(feature = "wasm")]
        "wasm" => {
            let obj = nanojs_wasm::bindings(
                ctx,
                crate::engine::wasm_interrupted,
                crate::engine::wasm::schedule,
            )?;
            #[cfg(all(feature = "node", feature = "async-io"))]
            {
                obj.set("sharedView", shared_buffer::js_shared_view)?;
                obj.set("wasmStorage", shared_buffer::js_wasm_storage)?;
                obj.set("wasmPrefix", shared_buffer::js_wasm_prefix)?;
            }
            #[cfg(feature = "node")]
            nanojs_wasm::wasi::install(
                ctx,
                &obj,
                fs::handles::duplicate,
                ctx.userdata::<crate::engine::Startup>()
                    .and_then(|s| s.fast_api_calls)
                    .unwrap_or(true),
            )?;
            obj
        }
        #[cfg(feature = "winter-tc")]
        "web" => {
            let obj = web::bindings(ctx)?;
            obj.set("defer", js_defer)?;
            obj.set("stdout_write", js_stdout_write)?;
            obj.set("stderr_write", js_stderr_write)?;
            obj
        }
        #[cfg(feature = "winter-tc")]
        "fetch" => fetch::bindings(ctx)?,
        #[cfg(feature = "async-io")]
        "timers" => timers::bindings(ctx)?,
        #[cfg(any(feature = "winter-tc", feature = "node"))]
        "url" => url::bindings(ctx)?,
        #[cfg(any(feature = "winter-tc", feature = "node"))]
        "webcrypto" => node_webcrypto::bindings(ctx)?,
        #[cfg(any(feature = "winter-tc", feature = "node"))]
        "intl" => crate::engine::intl::bindings(ctx)?,
        #[cfg(feature = "std-api")]
        "registry" => {
            let bridge = Object::new(ctx.clone())?;
            #[cfg(feature = "node")]
            registry::install(&bridge)?;
            bridge.set("catalog", crate::builtins::facade::catalog(ctx)?)?;
            bridge.set("load", js_load_internal)?;
            bridge.set("sync", crate::builtins::facade::js_sync_builtin)?;
            bridge
        }
        #[cfg(feature = "node")]
        "stack" => crate::engine::debug::bindings(ctx)?,
        #[cfg(feature = "node")]
        "constants" => node_constants::bindings(ctx)?,
        #[cfg(feature = "node")]
        "perf" => node_perf::bindings(ctx)?,
        #[cfg(feature = "node")]
        "crypto" => node_crypto::bindings(ctx)?,
        #[cfg(feature = "node")]
        "async_hooks" => node_async_hooks::bindings(ctx)?,
        #[cfg(feature = "node")]
        "sqlite" => node_sqlite::bindings(ctx)?,
        #[cfg(feature = "node")]
        "v8" => node_v8::bindings(ctx)?,
        #[cfg(feature = "node")]
        "vm" => node_vm::bindings(ctx)?,
        #[cfg(feature = "node")]
        "zlib" => node_zlib::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "net" => node_net::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "dgram" => node_dgram::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "tls" => node_tls::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "http" => node_http::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "http2" => node_http2::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "dns" => node_dns::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "tty" => node_tty::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "child_process" => node_child_process::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "cluster" => node_cluster::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io"))]
        "worker_threads" => node_worker_threads::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io", any(unix, windows)))]
        "signals" => signals::bindings(ctx)?,
        #[cfg(all(
            feature = "node",
            feature = "async-io",
            any(windows, target_os = "linux")
        ))]
        "fs_watch" => node_fs_watch::bindings(ctx)?,
        #[allow(unreachable_patterns)]
        "std" | "signals" | "timers" | "fs_watch" | "web" | "child_process" => return Ok(None),
        _ => return Err(rquickjs::Error::new_loading(name)),
    };
    Ok(Some(object))
}

mod state;
pub(crate) use state::hook;
#[cfg(any(feature = "node", feature = "winter-tc"))]
pub(crate) use state::state;
pub(crate) struct SharedData(pub Rc<Shared>);

// SAFETY: SharedData contains only Rust-owned values and rquickjs Persistent
// handles, which have no borrowed `'js` lifetime. The handles belong to the
// runtime that owns this userdata. Engine::run clears the queues containing
// those handles before dropping the context and runtime.
unsafe impl<'js> rquickjs::JsLifetime<'js> for SharedData {
    type Changed<'to> = SharedData;
}

pub(crate) fn shared(ctx: &Ctx) -> Result<Rc<Shared>> {
    ctx.userdata::<SharedData>()
        .map(|data| data.0.clone())
        .ok_or_else(|| Exception::throw_internal(ctx, "native shared state is missing"))
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, shared: &Rc<Shared>) -> Result<()> {
    #[cfg(feature = "node")]
    if ctx
        .userdata::<crate::engine::Startup>()
        .is_some_and(|s| s.diagnostics.debug_arraybuffer_allocations)
    {
        extern "C" {
            fn njs_debug_arraybuffers(ctx: *mut rquickjs::qjs::JSContext);
        }
        // The counter belongs to the owning runtime and is checked at teardown.
        unsafe { njs_debug_arraybuffers(ctx.as_raw().as_ptr()) };
    }
    #[cfg(all(feature = "node", feature = "async-io"))]
    shared_buffer::install(ctx);
    ctx.store_userdata(state::States::default())
        .map_err(|_| Exception::throw_internal(ctx, "cannot install engine states"))?;
    ctx.store_userdata(SharedData(shared.clone()))
        .map_err(|_| Exception::throw_internal(ctx, "native shared state already installed"))?;

    // Snapshot the trust policy before application code can change the environment.
    #[cfg(all(feature = "node", feature = "async-io"))]
    node_tls::initialize(ctx);
    #[cfg(all(feature = "winter-tc", not(feature = "node")))]
    fetch::initialize(ctx);
    Ok(())
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
#[rquickjs::function]
pub fn is_proxy(value: rquickjs::Value<'_>) -> bool {
    unsafe { rquickjs::qjs::JS_IsProxy(value.as_raw()) }
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn import_main<'js>(ctx: Ctx<'js>, specifier: String, attrs: Value<'js>) -> Result<Value<'js>> {
    let filename = shared(&ctx)?.entry_display.clone();
    let mut options = rquickjs::context::EvalOptions::default();
    options.filename = Some(filename);
    let import: Function =
        ctx.eval_with_options("(name,attributes)=>import(name,{with:attributes})", options)?;
    import.call((specifier, attrs))
}
#[cfg(feature = "node")]
#[rquickjs::function]
fn promise_details<'js>(ctx: Ctx<'js>, value: Value<'js>) -> Result<rquickjs::Array<'js>> {
    use rquickjs::qjs;
    let info = rquickjs::Array::new(ctx.clone())?;
    let raw = ctx.as_raw().as_ptr();
    // JS_PromiseResult duplicates the result without registering a handler.
    unsafe {
        let state = qjs::JS_PromiseState(raw, value.as_raw());
        if state == qjs::JSPromiseStateEnum_JS_PROMISE_FULFILLED
            || state == qjs::JSPromiseStateEnum_JS_PROMISE_REJECTED
        {
            info.set(0, state == qjs::JSPromiseStateEnum_JS_PROMISE_REJECTED)?;
            info.set(
                1,
                Value::from_raw(ctx.clone(), qjs::JS_PromiseResult(raw, value.as_raw())),
            )?;
        }
    }
    Ok(info)
}
#[cfg(any(feature = "node", feature = "winter-tc"))]
#[rquickjs::function]
fn is_promise_pending(promise: rquickjs::Promise<'_>) -> bool {
    promise.state() == rquickjs::promise::PromiseState::Pending
}

#[cfg(feature = "winter-tc")]
#[rquickjs::function]
pub fn defer<'js>(callback: Function<'js>) -> Result<()> {
    callback.defer(())?;
    Ok(())
}

#[cfg(feature = "winter-tc")]
#[rquickjs::function]
pub fn stdout_write(value: String) -> Result<()> {
    let mut stdout = io::stdout().lock();
    stdout.write_all(value.as_bytes())?;
    stdout.flush()?;
    Ok(())
}

#[cfg(feature = "winter-tc")]
#[rquickjs::function]
pub fn stderr_write(value: String) -> Result<()> {
    let mut stderr = io::stderr().lock();
    stderr.write_all(value.as_bytes())?;
    stderr.flush()?;
    Ok(())
}

pub(crate) fn copy_typed_bytes(data: &TypedArray<u8>) -> Vec<u8> {
    // as_bytes aliases QuickJS memory; copy before running any JS or dropping
    // the array.
    unsafe { data.as_bytes() }
        .map(|bytes| bytes.to_vec())
        .unwrap_or_default()
}

#[rquickjs::function]
pub fn utf8_encode<'js>(ctx: Ctx<'js>, value: String) -> Result<TypedArray<'js, u8>> {
    TypedArray::new(ctx, value.into_bytes())
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn utf8_length(data: TypedArray<'_, u8>) -> usize {
    // SAFETY: the view is borrowed only while no JS can execute.
    let mut input = unsafe { data.as_bytes() }.unwrap_or_default();
    if input.is_ascii() {
        return input.len();
    }
    let mut units = 0;
    while !input.is_empty() {
        match std::str::from_utf8(input) {
            Ok(text) => {
                units += text.encode_utf16().count();
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                // SAFETY: from_utf8 validated this prefix.
                let prefix = unsafe { std::str::from_utf8_unchecked(&input[..valid]) };
                units += prefix.encode_utf16().count() + 1;
                let Some(skip) = error.error_len() else {
                    break;
                };
                input = &input[valid + skip..];
            }
        }
    }
    units
}

#[rquickjs::function]
pub fn utf8_decode<'js>(
    ctx: Ctx<'js>,
    data: TypedArray<'js, u8>,
    fatal: bool,
    ignore_bom: bool,
) -> Result<String> {
    // Borrow only while decoding. No JS runs until the borrow ends.
    let bytes = unsafe { data.as_bytes() }.unwrap_or_default();
    let bytes = if ignore_bom {
        bytes
    } else {
        bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes)
    };
    let mut text = String::new();
    let allocation_error = |_| Exception::throw_range(&ctx, "String allocation failed");
    text.try_reserve_exact(bytes.len())
        .map_err(allocation_error)?;
    for chunk in bytes.utf8_chunks() {
        let invalid = !chunk.invalid().is_empty();
        if fatal && invalid {
            return Err(Exception::throw_type(
                &ctx,
                "The encoded data was not valid UTF-8",
            ));
        }
        let replacement = if invalid { "\u{fffd}" } else { "" };
        text.try_reserve(chunk.valid().len() + replacement.len())
            .map_err(allocation_error)?;
        text.push_str(chunk.valid());
        text.push_str(replacement);
    }
    Ok(text)
}

#[rquickjs::function]
fn load_internal<'js>(ctx: Ctx<'js>, path: String) -> Result<Object<'js>> {
    crate::engine::internal::import(&ctx, &path)
}
