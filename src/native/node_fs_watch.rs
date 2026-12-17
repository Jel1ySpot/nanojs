//! Shared watcher lifecycle, cancellation and event-loop delivery.
use std::cell::RefCell;
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::rc::Rc;

#[cfg(target_os = "linux")]
#[path = "linux_fs_watch.rs"]
mod backend;
#[cfg(windows)]
#[path = "windows/watch.rs"]
mod backend;
use super::handle::CancelToken;
use backend::{read_batch, start_watcher, WatchIo, WatchState};
use futures_util::future::{select, Either};
use rquickjs::{Array, Ctx, Object, Result, TypedArray, Value};

use crate::engine::event_loop::TaskDelivery;

use super::fs::SysError;

struct WatcherEntry {
    state: Rc<RefCell<WatchState>>,
    io: Rc<WatchIo>,
    cancel: CancelToken,
    refed: bool,
    tasks: super::handle::HandleTasks,
}

type Registry = RefCell<super::handle::HandleTable<WatcherEntry>>;

impl Drop for WatcherEntry {
    fn drop(&mut self) {
        self.cancel.close();
    }
}

#[derive(Clone)]
struct RawEvent {
    event_type: &'static str,
    filename: Vec<u8>,
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = rquickjs::Object::new(ctx.clone())?;
    bridge.set("fs_watch_start", js_watch_start)?;
    bridge.set("fs_watch_next", js_watch_next)?;
    bridge.set("fs_watch_close", js_watch_close)?;
    bridge.set("fs_watch_set_ref", js_watch_set_ref)?;
    bridge.set("fs_watch_has_ref", js_watch_has_ref)?;
    bridge.set("activeCount", js_active_count)?;
    Ok(bridge)
}

#[rquickjs::function]
fn active_count(ctx: Ctx<'_>) -> usize {
    super::state::<Registry>(&ctx)
        .borrow()
        .values()
        .filter(|entry| entry.refed)
        .map(|entry| entry.state.borrow().count())
        .sum()
}

#[rquickjs::function]
pub fn watch_start(ctx: Ctx<'_>, path: String, recursive: bool, refed: bool) -> Result<f64> {
    match start_watcher(&ctx, &path, recursive, refed) {
        Ok(id) => Ok(id as f64),
        Err(error) => Err(super::fs::throw(&ctx, error)),
    }
}

#[rquickjs::function]
pub fn watch_next<'js>(ctx: Ctx<'js>, id: f64) -> Result<rquickjs::Promise<'js>> {
    let id = parse_id(&ctx, id)?;
    let (state, io, cancel, refed) = {
        let state = super::state::<Registry>(&ctx);
        let state = state.borrow();
        let entry = state.get(&id).ok_or_else(|| {
            rquickjs::Exception::throw_type(&ctx, "watch handle is not registered")
        })?;
        (
            entry.state.clone(),
            entry.io.clone(),
            entry.cancel.clone(),
            entry.refed,
        )
    };

    let future = async move {
        match cancellable(&cancel, read_batch(&state, &io)).await {
            None => TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone()))),
            Some(Ok(events)) => TaskDelivery::resolve(move |ctx| events_array(ctx, &events)),
            Some(Err(error)) => {
                let target = state.borrow().target.to_string_lossy().into_owned();
                let error = SysError::io("watch", &target, error);
                TaskDelivery::reject(move |ctx| error.to_js_value(ctx))
            }
        }
    };
    let (promise, task) = super::promise::spawn_tracked(&ctx, refed, future)?;
    if let Some(entry) = super::state::<Registry>(&ctx).borrow_mut().get_mut(&id) {
        entry.tasks.track(&ctx, task)?;
    }
    Ok(promise)
}

#[rquickjs::function]
pub fn watch_close(ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    super::state::<Registry>(&ctx)
        .borrow_mut()
        .remove(&(id as u64));
}

#[rquickjs::function]
pub fn watch_set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> bool {
    if !id.is_finite() || id <= 0.0 {
        return false;
    }
    let state = super::state::<Registry>(&ctx);
    let mut watchers = state.borrow_mut();
    let Some(entry) = watchers.get_mut(&(id as u64)) else {
        return false;
    };
    entry.refed = refed;
    entry.tasks.set_ref(&ctx, refed).is_ok()
}

#[rquickjs::function]
pub fn watch_has_ref(ctx: Ctx<'_>, id: f64) -> bool {
    if !id.is_finite() || id <= 0.0 {
        return false;
    }
    {
        super::state::<Registry>(&ctx)
            .borrow()
            .get(&(id as u64))
            .map(|entry| entry.refed)
            .unwrap_or(false)
    }
}

fn parse_id(ctx: &Ctx<'_>, id: f64) -> Result<u64> {
    if !id.is_finite() || id <= 0.0 {
        return Err(rquickjs::Exception::throw_type(ctx, "invalid watch handle"));
    }
    Ok(id as u64)
}

async fn cancellable<T, F>(cancel: &CancelToken, future: F) -> Option<T>
where
    F: Future<Output = T>,
{
    let future = Box::pin(future);
    let closed = Box::pin(cancel.cancelled());
    match select(future, closed).await {
        Either::Left((value, _)) => Some(value),
        Either::Right((_, _)) => None,
    }
}

fn events_array<'js>(ctx: &Ctx<'js>, events: &[RawEvent]) -> Result<Value<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, event) in events.iter().enumerate() {
        let object = Object::new(ctx.clone())?;
        object.set("eventType", event.event_type)?;
        let filename = TypedArray::new(ctx.clone(), event.filename.clone())?;
        object.set("filename", filename)?;
        array.set(index, object)?;
    }
    Ok(array.into_value())
}
