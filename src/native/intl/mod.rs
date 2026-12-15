//! Per-realm ECMA-402 bindings. Only ordinary Rust data is shared across realms.
mod data;
mod date;
mod locale;
mod names;
mod number;
mod parts;
mod text;

use icu::locale::Locale;
use rquickjs::{Ctx, Exception};
use serde_json::{json, Value};

type Result<T = Value> = std::result::Result<T, &'static str>;
fn parse(tag: &str) -> Result<Locale> {
    tag.parse()
        .map_err(|_| "Incorrect locale information provided")
}

// JS strings can contain lone surrogates. Keep these as UTF-16 code units
// through segmentation, list interpolation and case conversion.
fn utf16(hex: &str) -> Result<Vec<u16>> {
    if !hex.is_ascii() || hex.len() % 4 != 0 {
        return Err("Invalid UTF-16");
    }
    (0..hex.len())
        .step_by(4)
        .map(|i| u16::from_str_radix(&hex[i..i + 4], 16).map_err(|_| "Invalid UTF-16"))
        .collect()
}

#[rquickjs::function]
fn intl_call(
    ctx: Ctx<'_>,
    group: String,
    op: String,
    args: Vec<String>,
) -> rquickjs::Result<String> {
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    let handler = match group.as_str() {
        "locale" => locale::call,
        "number" => number::call,
        "date" => date::call,
        "names" => names::call,
        "text" => text::call,
        _ => return Err(Exception::throw_internal(&ctx, "Unknown Intl service")),
    };
    handler(&op, &args)
        .map(|value| value.to_string())
        .map_err(|message| Exception::throw_range(&ctx, message))
}

pub(crate) fn install(ctx: &Ctx<'_>) -> rquickjs::Result<()> {
    ctx.globals().set("__njs_intl_call", js_intl_call)?;
    crate::engine::internal::import(ctx, "intl/index.js").map(|_| ())
}
