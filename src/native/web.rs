//! Native support for the WinterTC performance subset.
//!
//! URL primitives live in `native::url` because `node:url` needs the same
//! parsing implementation in node-only builds.

use crate::engine::clock;

use rquickjs::{Ctx, Function};

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = rquickjs::Object::new(ctx.clone())?;

    bridge.set("perf_now", Function::new(ctx.clone(), clock::now)?)?;
    bridge.set(
        "perf_time_origin",
        Function::new(ctx.clone(), clock::origin)?,
    )?;
    Ok(bridge)
}
