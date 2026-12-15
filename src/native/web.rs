//! Native support for the WinterTC performance subset.
//!
//! URL primitives live in `native::url` because `node:url` needs the same
//! parsing implementation in node-only builds.

use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rquickjs::{Ctx, Function};

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = rquickjs::Object::new(ctx.clone())?;

    let start = Instant::now();
    bridge.set(
        "perf_now",
        Function::new(ctx.clone(), move || start.elapsed().as_secs_f64() * 1000.0)?,
    )?;
    let origin = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    bridge.set(
        "perf_time_origin",
        Function::new(ctx.clone(), move || origin)?,
    )?;
    Ok(bridge)
}
