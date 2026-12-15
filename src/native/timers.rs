//! Native timer bridge shared by the WinterTC timers and `node:timers`.
//!
//! Timers carry an explicit event-loop reference flag. `unref()` keeps a timer
//! dispatchable while other work is alive, but lets the process exit when no
//! referenced handle remains. The JS Node handles and `timers/promises` use the
//! same flag through these entry points.

use rquickjs::{Ctx, Function, Result};

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = rquickjs::Object::new(ctx.clone())?;
    bridge.set("timer_start", js_timer_start)?;
    bridge.set("timer_clear", js_timer_clear)?;
    bridge.set("timer_set_ref", js_timer_set_ref)?;
    bridge.set("timer_has_ref", js_timer_has_ref)?;
    bridge.set("timer_refresh", js_timer_refresh)?;
    Ok(bridge)
}

#[rquickjs::function]
pub fn timer_start<'js>(
    ctx: Ctx<'js>,
    kind: i32,
    delay: f64,
    callback: Function<'js>,
) -> Result<u64> {
    let shared = super::shared(&ctx)?;
    let id = shared
        .event_loop
        .borrow_mut()
        .set_timer(&ctx, kind, delay, callback)?;
    Ok(id)
}

#[rquickjs::function]
pub fn timer_clear(ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    if let Ok(shared) = super::shared(&ctx) {
        shared.event_loop.borrow_mut().clear_timer(id as u64);
    }
}

/// Flip liveness for an active timer. Returns whether the handle still exists,
/// so a JS `Timeout` can report `hasRef()` without keeping parallel state.
#[rquickjs::function]
pub fn timer_set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> bool {
    if !id.is_finite() || id <= 0.0 {
        return false;
    }
    match super::shared(&ctx) {
        Ok(shared) => shared
            .event_loop
            .borrow_mut()
            .set_timer_ref(id as u64, refed),
        Err(_) => false,
    }
}

#[rquickjs::function]
pub fn timer_has_ref(ctx: Ctx<'_>, id: f64) -> bool {
    if !id.is_finite() || id <= 0.0 {
        return false;
    }
    match super::shared(&ctx) {
        Ok(shared) => shared.event_loop.borrow().timer_has_ref(id as u64),
        Err(_) => false,
    }
}

/// Restart a timeout or interval from now, including a fired Timeout handle.
#[rquickjs::function]
pub fn timer_refresh<'js>(
    ctx: Ctx<'js>,
    id: f64,
    kind: i32,
    delay: f64,
    callback: Function<'js>,
    refed: bool,
) -> bool {
    if !id.is_finite() || id <= 0.0 {
        return false;
    }
    match super::shared(&ctx) {
        Ok(shared) => shared
            .event_loop
            .borrow_mut()
            .refresh_timer(&ctx, id as u64, kind, delay, callback, refed),
        Err(_) => false,
    }
}
