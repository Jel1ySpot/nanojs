//! ICU-backed ECMA-402 integration.
//!
//! The C++ archive compiled by `build.rs` exposes one dispatcher.  JavaScript
//! owns all option handling and error raising; this module only copies the
//! call across the FFI boundary and installs the per-realm bootstrap.
//!
//! The module is declared from `engine` so it is available for both Node and
//! WinterTC builds without adding feature gates to the generic native layer.

use std::ffi::CString;
use std::os::raw::c_char;

use rquickjs::context::EvalOptions;
use rquickjs::{Array, Ctx, Exception, Result, Value};

extern "C" {
    fn njs_intl_call(
        group: *const c_char,
        group_len: usize,
        op: *const c_char,
        op_len: usize,
        args: *const *const c_char,
        arg_lens: *const usize,
        argc: usize,
        out_len: *mut usize,
    ) -> *const c_char;
    fn njs_intl_free(pointer: *const c_char);
}

#[rquickjs::function]
fn intl_call<'js>(ctx: Ctx<'js>, group: String, op: String, args: Array<'js>) -> Result<String> {
    let group_c = CString::new(group)
        .map_err(|_| Exception::throw_type(&ctx, "Intl bridge group must not contain NUL"))?;
    let op_c = CString::new(op)
        .map_err(|_| Exception::throw_type(&ctx, "Intl bridge operation must not contain NUL"))?;

    let mut owned = Vec::with_capacity(args.len());
    for index in 0..args.len() {
        let value: Value = args.get(index)?;
        let Some(string) = value.as_string() else {
            return Err(Exception::throw_type(
                &ctx,
                "Intl bridge arguments must be strings",
            ));
        };
        let text = string.to_string()?;
        owned.push(CString::new(text).map_err(|_| {
            Exception::throw_type(&ctx, "Intl bridge arguments must not contain NUL")
        })?);
    }

    let mut pointers = Vec::with_capacity(owned.len());
    let mut lengths = Vec::with_capacity(owned.len());
    for value in &owned {
        pointers.push(value.as_ptr());
        lengths.push(value.as_bytes().len());
    }
    let mut out_len = 0usize;
    // SAFETY: the pointers and lengths stay valid for the duration of the
    // call.  The dispatcher copies its result into a malloc-owned buffer.
    let pointer = unsafe {
        njs_intl_call(
            group_c.as_ptr(),
            group_c.as_bytes().len(),
            op_c.as_ptr(),
            op_c.as_bytes().len(),
            pointers.as_ptr(),
            lengths.as_ptr(),
            owned.len(),
            &mut out_len,
        )
    };
    if pointer.is_null() {
        return Err(Exception::throw_message(
            &ctx,
            "Intl backend did not return a response",
        ));
    }
    let bytes = unsafe { std::slice::from_raw_parts(pointer as *const u8, out_len) }.to_vec();
    unsafe { njs_intl_free(pointer) };
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn eval(ctx: &Ctx<'_>, source: &str, filename: &str) -> Result<()> {
    let mut options = EvalOptions::default();
    options.global = true;
    options.strict = true;
    options.filename = Some(filename.to_string());
    ctx.eval_with_options::<Value, _>(source.to_string(), options)?;
    Ok(())
}

/// Install Intl into a QuickJS realm.
///
/// Used by the main engine bootstrap and by every `node:vm` context; each
/// realm gets independent constructors and WeakMap slots.
pub(crate) fn install(ctx: &Ctx<'_>) -> Result<()> {
    ctx.globals().set("__njs_intl_call", js_intl_call)?;
    eval(
        ctx,
        include_str!("../../js/intl/core.js"),
        "nanojs:Intl:core",
    )?;
    // All backends are always present.  Locale hooks are installed after the
    // constructors so they can capture the internal implementations.
    eval(
        ctx,
        include_str!("../../js/intl/number.js"),
        "nanojs:Intl:number",
    )?;
    eval(
        ctx,
        include_str!("../../js/intl/date.js"),
        "nanojs:Intl:date",
    )?;
    eval(
        ctx,
        include_str!("../../js/intl/text.js"),
        "nanojs:Intl:text",
    )?;
    eval(
        ctx,
        include_str!("../../js/intl/names.js"),
        "nanojs:Intl:names",
    )?;
    eval(
        ctx,
        include_str!("../../js/intl/duration.js"),
        "nanojs:Intl:duration",
    )?;
    eval(
        ctx,
        include_str!("../../js/intl/locale_hooks.js"),
        "nanojs:Intl:locale-hooks",
    )?;
    // Backends and hooks have captured the helper object.  Do not leave the
    // callable bridge or shared helpers reachable from user code.
    ctx.globals().remove("__njs_intl_call")?;
    ctx.globals().remove("__njs_intl")?;
    Ok(())
}
