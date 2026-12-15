//! Shared per-realm bindings for the selected ECMA-402 backend.
use rquickjs::Ctx;

#[cfg_attr(feature = "icu4x", path = "icu4x/mod.rs")]
#[cfg_attr(not(feature = "icu4x"), path = "icu4c/mod.rs")]
mod backend;

#[rquickjs::function]
fn intl_call(
    ctx: Ctx<'_>,
    group: String,
    op: String,
    args: Vec<String>,
) -> rquickjs::Result<String> {
    backend::call(ctx, group, op, args)
}

pub(crate) fn install(ctx: &Ctx<'_>) -> rquickjs::Result<()> {
    ctx.globals().set("__njs_intl_call", js_intl_call)?;
    crate::engine::internal::import(ctx, "intl/index.js").map(|_| ())
}
