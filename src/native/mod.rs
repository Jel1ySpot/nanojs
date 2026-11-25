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
#[cfg(feature = "winter-tc")]
mod fetch;
#[cfg(feature = "node")]
mod node_async_hooks;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_child_process;
#[cfg(feature = "node")]
mod node_constants;
#[cfg(any(feature = "node", feature = "winter-tc"))]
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
pub(crate) mod node_sqlite;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_tls;
#[cfg(all(feature = "node", feature = "async-io"))]
mod node_tty;
#[cfg(feature = "node")]
mod node_v8;
#[cfg(feature = "node")]
mod node_vm;
#[cfg(any(feature = "node", feature = "winter-tc"))]
mod node_webcrypto;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(crate) mod node_worker_threads;
#[cfg(feature = "node")]
mod node_zlib;
#[cfg(all(feature = "node", feature = "async-io", unix))]
mod signals;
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
use rquickjs::Array;
#[cfg(any(feature = "node", feature = "winter-tc"))]
use rquickjs::Function;
#[cfg(feature = "std-api")]
use rquickjs::Object;
use rquickjs::{Ctx, Exception, Result, TypedArray};

use crate::engine::Shared;

#[cfg(feature = "async-io")]
pub(crate) struct SharedData(pub Rc<Shared>);

#[cfg(feature = "async-io")]
// SharedData contains no JavaScript values; it is always safe to outlive a
// context so long as the pointers themselves are not accessed after drop.
unsafe impl<'js> rquickjs::JsLifetime<'js> for SharedData {
    type Changed<'to> = SharedData;
}

#[cfg(feature = "async-io")]
pub(crate) fn shared(ctx: &Ctx) -> Result<Rc<Shared>> {
    ctx.userdata::<SharedData>()
        .map(|data| data.0.clone())
        .ok_or_else(|| Exception::throw_internal(ctx, "native shared state is missing"))
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, shared: &Rc<Shared>) -> Result<()> {
    #[cfg(feature = "async-io")]
    ctx.store_userdata(SharedData(shared.clone()))
        .map_err(|_| Exception::throw_internal(ctx, "native shared state already installed"))?;

    let globals = ctx.globals();
    globals.set("__njs_utf8_encode", js_utf8_encode)?;
    globals.set("__njs_utf8_decode", js_utf8_decode)?;

    #[cfg(feature = "node")]
    {
        globals.set("__njs_is_proxy", Function::new(ctx.clone(), js_is_proxy)?)?;
        let bridge = Object::new(ctx.clone())?;
        bridge.set("fileUrlToPath", js_file_url_to_path)?;
        let aliases = Array::new(ctx.clone())?;
        for (index, (alias, canonical)) in crate::builtins::ALIASES.iter().enumerate() {
            let pair = Array::new(ctx.clone())?;
            pair.set(0, *alias)?;
            pair.set(1, *canonical)?;
            aliases.set(index, pair)?;
        }
        bridge.set("builtinAliases", aliases)?;
        globals.set("__njs_node_bridge", bridge)?;
    }

    #[cfg(any(feature = "node", feature = "winter-tc"))]
    url::install(ctx)?;

    #[cfg(any(feature = "node", feature = "winter-tc"))]
    node_webcrypto::install(ctx)?;

    #[cfg(feature = "async-io")]
    timers::install(ctx)?;
    #[cfg(all(feature = "node", feature = "async-io", unix))]
    signals::install(ctx)?;
    #[cfg(feature = "winter-tc")]
    {
        globals.set("__njs_defer", js_defer)?;
        globals.set("__njs_stdout_write", js_stdout_write)?;
        globals.set("__njs_stderr_write", js_stderr_write)?;
        web::install(ctx, shared)?;
        fetch::install(ctx, shared)?;
    }

    #[cfg(feature = "std-api")]
    {
        let njs = Object::new(ctx.clone())?;
        let fs_object = Object::new(ctx.clone())?;
        fs_object.set("readFileSync", fs::js_read_file_sync)?;
        fs_object.set("readTextFileSync", fs::js_read_text_file_sync)?;
        fs_object.set("writeFileSync", fs::js_write_file_sync)?;
        fs_object.set("appendFileSync", fs::js_append_file_sync)?;
        fs_object.set("readdirSync", fs::js_readdir_sync)?;
        fs_object.set("mkdirSync", fs::js_mkdir_sync)?;
        fs_object.set("removeSync", fs::js_remove_sync)?;
        fs_object.set("renameSync", fs::js_rename_sync)?;
        fs_object.set("copyFileSync", fs::js_copy_file_sync)?;
        fs_object.set("statSync", fs::js_stat_sync)?;
        fs_object.set("realpathSync", fs::js_realpath_sync)?;
        fs_object.set("accessSync", fs::js_access_sync)?;
        njs.set("fs", fs_object.clone())?;
        heap::install(ctx, &njs)?;
        process::install(ctx, &njs, shared)?;
        #[cfg(feature = "async-io")]
        async_fs::install(ctx, &njs, shared)?;
        #[cfg(feature = "node")]
        {
            fs::handles::install(ctx, &fs_object)?;
            node_constants::install(ctx)?;
            node_perf::install(ctx, &njs)?;
            node_crypto::install(ctx, &njs)?;
            node_async_hooks::install(ctx, &njs)?;
            node_sqlite::install(ctx, &njs)?;
            node_v8::install(ctx, &njs)?;
            node_vm::install(ctx, &njs)?;
            node_zlib::install(ctx, &njs)?;
        }
        #[cfg(all(feature = "node", feature = "async-io"))]
        {
            node_net::install(ctx, &njs)?;
            node_dgram::install(ctx, &njs)?;
            node_tls::install(ctx, &njs)?;
            node_http::install(ctx, &njs)?;
            node_http2::install(ctx, &njs)?;
            node_dns::install(ctx, &njs)?;
            node_tty::install(ctx, &njs)?;
            node_child_process::install(ctx, &njs, shared)?;
            node_worker_threads::install(ctx, &njs, shared)?;
            #[cfg(target_os = "linux")]
            node_fs_watch::install(ctx)?;
        }
        globals.set("njs", njs)?;
    }

    Ok(())
}

#[cfg(feature = "node")]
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
