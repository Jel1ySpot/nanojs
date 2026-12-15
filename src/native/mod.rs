//! Native system layer.
//!
//! `std-api` exposes the public `globalThis.njs` object. WinterTC-only builds
//! use the same private primitives without exposing `njs`.

#[cfg(feature = "std-api")]
pub mod fs;
#[cfg(feature = "std-api")]
pub mod heap;
#[cfg(feature = "std-api")]
pub mod process;

#[cfg(all(feature = "async-io", feature = "std-api"))]
mod async_fs;
#[cfg(any(feature = "node", feature = "winter-tc"))]
mod crypto;
#[cfg(feature = "winter-tc")]
mod fetch;
#[cfg(feature = "node")]
mod node_async_hooks;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_child_process;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_cluster;
#[cfg(feature = "node")]
mod node_constants;
#[cfg(feature = "node")]
mod node_crypto;
#[cfg(feature = "node")]
mod node_crypto_extra;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_dgram;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_dns;
#[cfg(all(feature = "node", feature = "async-io", target_os = "linux"))]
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
#[cfg(all(feature = "node", feature = "async-io", unix))]
mod signals;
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
#[cfg(feature = "winter-tc")]
use rquickjs::Function;
use rquickjs::Object;
use rquickjs::{Ctx, Exception, Result, TypedArray};

use crate::engine::Shared;

#[cfg(any(feature = "node", feature = "winter-tc"))]
mod handle;
#[cfg(all(
    feature = "async-io",
    any(feature = "std-api", feature = "winter-tc", feature = "wasm")
))]
pub(crate) mod promise;
#[cfg(all(feature = "async-io", any(feature = "node", feature = "winter-tc")))]
pub mod tls_config;

// Native ES modules are evaluated by QuickJS on the first private import.
// Optional bridges used in both sync and async implementations export undefined
// when their feature is disabled.
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>, name: &str) -> Result<Option<Object<'js>>> {
    let object = match name {
        "runtime" => {
            let obj = Object::new(ctx.clone())?;
            obj.set("load", js_load_internal)?;
            #[cfg(any(feature = "node", feature = "winter-tc"))]
            obj.set("isProxy", js_is_proxy)?;
            obj.set("setHook", state::js_set_hook)?;
            let shared = shared(ctx)?;
            obj.set("argv", shared.argv.clone())?;
            #[cfg(feature = "node")]
            if let Some(options) = ctx.userdata::<crate::engine::Startup>() {
                obj.set("noWarnings", options.no_warnings)?;
                obj.set("inlineBuiltins", options.inline_builtins)?;
                obj.set("enableSourceMaps", options.enable_source_maps)?;
                obj.set(
                    "abortOnUncaughtException",
                    options.abort_on_uncaught_exception,
                )?;
                obj.set(
                    "unhandledRejections",
                    options.unhandled_rejections.as_deref(),
                )?;
                let mut flags = Vec::new();
                if options.enable_source_maps {
                    flags.push("--enable-source-maps".to_owned());
                }
                if options.abort_on_uncaught_exception {
                    flags.push("--abort-on-uncaught-exception".to_owned());
                }
                if options.vm_modules {
                    flags.push("--experimental-vm-modules".to_owned());
                }
                if options.stream_iter {
                    flags.push("--experimental-stream-iter".to_owned());
                }
                if options.no_warnings {
                    flags.push("--no-warnings".to_owned());
                }
                if let Some(mode) = &options.unhandled_rejections {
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
                obj.set("execArgv", flags)?;
            }
            obj.set("entry", shared.entry_display.clone())?;
            obj.set("version", env!("CARGO_PKG_VERSION"))?;
            #[cfg(feature = "node")]
            obj.set("sqliteVersion", rusqlite::version())?;
            obj.set("web", cfg!(feature = "winter-tc"))?;
            obj.set("io", cfg!(feature = "async-io"))?;
            obj.set("node", cfg!(feature = "node"))?;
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
            #[cfg(feature = "node")]
            nanojs_wasm::wasi::install(ctx, &obj, fs::handles::duplicate_for_wasi)?;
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
        #[cfg(feature = "node")]
        "registry" => registry::bindings(ctx)?,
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
        #[cfg(all(feature = "node", feature = "async-io", unix))]
        "signals" => signals::bindings(ctx)?,
        #[cfg(all(feature = "node", feature = "async-io", target_os = "linux"))]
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
pub fn file_url_to_path<'js>(ctx: Ctx<'js>, href: String) -> Result<Object<'js>> {
    let output = Object::new(ctx)?;
    match crate::node_url::to_file_path(&href) {
        Ok(path) => {
            output.set("ok", true)?;
            output.set("path", path.to_string_lossy().into_owned())?;
        }
        Err(error) => {
            output.set("ok", false)?;
            output.set("code", error.code())?;
            output.set("message", error.message())?;
        }
    }
    Ok(output)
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
    let bytes = copy_typed_bytes(&data);
    let bytes = if !ignore_bom && bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        &bytes[..]
    };
    match String::from_utf8(bytes.to_vec()) {
        Ok(text) => Ok(text),
        Err(error) if fatal => Err(Exception::throw_type(
            &ctx,
            &format!("The encoded data was not valid UTF-8: {error}"),
        )),
        Err(error) => Ok(String::from_utf8_lossy(error.as_bytes()).into_owned()),
    }
}

#[rquickjs::function]
fn load_internal<'js>(ctx: Ctx<'js>, path: String) -> Result<Object<'js>> {
    crate::engine::internal::import(&ctx, &path)
}
