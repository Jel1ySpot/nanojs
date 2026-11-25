//! Native event-loop instrumentation for `node:perf_hooks`.
//!
//! The JavaScript layer exposes `performance.eventLoopUtilization()`,
//! `performance.nodeTiming`, and `monitorEventLoopDelay()` over these
//! primitives.  All values come from the real event loop in `engine::loop`;
//! nothing is synthesised when the async loop is compiled out, in which case
//! the loop is reported as not started.

use rquickjs::{Array, Ctx, Function, Object, Result};

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    let perf = Object::new(ctx.clone())?;
    perf.set("loopStats", Function::new(ctx.clone(), js_loop_stats)?)?;
    perf.set(
        "startEventLoopDelay",
        Function::new(ctx.clone(), js_start_eld)?,
    )?;
    perf.set(
        "stopEventLoopDelay",
        Function::new(ctx.clone(), js_stop_eld)?,
    )?;
    perf.set(
        "takeEventLoopDelaySamples",
        Function::new(ctx.clone(), js_take_eld)?,
    )?;
    njs.set("_perf", perf)?;
    Ok(())
}

#[rquickjs::function]
fn js_loop_stats<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let stats = Object::new(ctx.clone())?;
    #[cfg(feature = "async-io")]
    {
        let shared = super::shared(&ctx)?;
        let stats_value = shared.event_loop.borrow().loop_stats();
        stats.set("started", stats_value.started)?;
        stats.set("exited", stats_value.exited)?;
        stats.set("elapsed", stats_value.elapsed_ms)?;
        stats.set("idle", stats_value.idle_ms)?;
        stats.set("exitOffset", stats_value.exit_offset_ms)?;
        stats.set("loopCount", stats_value.loop_count)?;
        stats.set("events", stats_value.events)?;
        stats.set("eventsWaiting", stats_value.events_waiting)?;
    }
    #[cfg(not(feature = "async-io"))]
    {
        stats.set("started", false)?;
        stats.set("exited", false)?;
        stats.set("elapsed", 0.0f64)?;
        stats.set("idle", 0.0f64)?;
        stats.set("exitOffset", -1.0f64)?;
        stats.set("loopCount", 0u64)?;
        stats.set("events", 0u64)?;
        stats.set("eventsWaiting", 0u64)?;
    }
    Ok(stats)
}

#[rquickjs::function]
fn js_start_eld(ctx: Ctx<'_>, resolution_ms: f64, sample_per_iteration: bool) -> Result<bool> {
    #[cfg(feature = "async-io")]
    {
        let shared = super::shared(&ctx)?;
        shared
            .event_loop
            .borrow_mut()
            .start_eld(resolution_ms, sample_per_iteration);
        return Ok(true);
    }
    #[cfg(not(feature = "async-io"))]
    {
        let _ = (ctx, resolution_ms, sample_per_iteration);
        Ok(false)
    }
}

#[rquickjs::function]
fn js_stop_eld(ctx: Ctx<'_>) -> Result<bool> {
    #[cfg(feature = "async-io")]
    {
        let shared = super::shared(&ctx)?;
        shared.event_loop.borrow_mut().stop_eld();
        return Ok(true);
    }
    #[cfg(not(feature = "async-io"))]
    {
        let _ = ctx;
        Ok(false)
    }
}

#[rquickjs::function]
fn js_take_eld<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let output = Array::new(ctx.clone())?;
    #[cfg(feature = "async-io")]
    {
        let shared = super::shared(&ctx)?;
        let samples = shared.event_loop.borrow_mut().take_eld_samples();
        for (index, sample) in samples.iter().enumerate() {
            output.set(index, *sample)?;
        }
    }
    Ok(output)
}
