//! Native support for the WinterTC performance subset.
//!
//! URL primitives live in `native::url` because `node:url` needs the same
//! parsing implementation in node-only builds.

use std::rc::Rc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rquickjs::{Ctx, Function, Result};

use crate::engine::Shared;

pub(crate) fn install<'js>(ctx: &Ctx<'js>, _shared: &Rc<Shared>) -> Result<()> {
    let globals = ctx.globals();

    let start = Instant::now();
    globals.set(
        "__njs_perf_now",
        Function::new(ctx.clone(), move || start.elapsed().as_secs_f64() * 1000.0)?,
    )?;
    let origin = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    globals.set(
        "__njs_perf_time_origin",
        Function::new(ctx.clone(), move || origin)?,
    )?;
    Ok(())
}
