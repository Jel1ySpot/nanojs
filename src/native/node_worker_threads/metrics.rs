use super::Workers;
use crate::native::state;
use rquickjs::{Ctx, Object, Result};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(crate) struct Clock {
    pub(crate) start: Option<Instant>,
    pub(crate) idle: Duration,
    pub(crate) waiting: Option<Instant>,
}
pub(crate) type SharedClock = Arc<Mutex<Clock>>;

#[rquickjs::function]
pub(super) fn stats<'js>(ctx: Ctx<'js>, id: u64) -> Result<Object<'js>> {
    let result = Object::new(ctx.clone())?;
    let owner = state::<Workers>(&ctx);
    let workers = owner.workers.borrow();
    let Some(worker) = workers.get(&id) else {
        return Ok(result);
    };
    let clock = worker.clock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(start) = clock.start {
        let now = Instant::now();
        let idle = clock.idle
            + clock
                .waiting
                .map(|t| now.duration_since(t))
                .unwrap_or_default();
        result.set("started", true)?;
        result.set("elapsed", now.duration_since(start).as_secs_f64() * 1000.)?;
        result.set("idle", idle.as_secs_f64() * 1000.)?;
    }
    Ok(result)
}
