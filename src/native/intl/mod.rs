//! Shared per-realm bindings for the selected ECMA-402 backend.
use rquickjs::Ctx;

#[cfg_attr(feature = "icu4x", path = "icu4x/mod.rs")]
#[cfg_attr(not(feature = "icu4x"), path = "icu4c/mod.rs")]
mod backend;

#[cfg(all(feature = "node", not(feature = "icu4x")))]
pub(crate) use backend::versions;

#[cfg(all(feature = "node", not(feature = "icu4x")))]
pub(super) fn configure_data(options: &crate::engine::Startup) {
    backend::configure_data(options);
}

#[rquickjs::function]
fn intl_call(
    ctx: Ctx<'_>,
    group: String,
    op: String,
    args: Vec<String>,
) -> rquickjs::Result<String> {
    backend::call(ctx, group, op, args)
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = rquickjs::Object::new(ctx.clone())?;
    bridge.set("intl_call", js_intl_call)?;
    Ok(bridge)
}

pub(crate) fn install(ctx: &Ctx<'_>) -> rquickjs::Result<()> {
    crate::engine::internal::import(ctx, "intl/index.js").map(|_| ())
}
