use super::{current_thread_id, next, Workers};
use crate::engine::event_loop::TaskDelivery;
use crate::native::{promise::spawn_promise, state};
use async_channel::{bounded, Sender};
use rquickjs::{Array, Ctx, IntoJs, Object, Result};
use std::collections::{HashMap, VecDeque};

struct Request {
    token: u64,
    owner: u64,
    shared: bool,
    granted: Option<Sender<bool>>,
    stolen: Sender<bool>,
}
#[derive(Default)]
struct Queue {
    held: Vec<Request>,
    waiting: VecDeque<Request>,
}
impl Queue {
    fn available(&self, shared: bool) -> bool {
        self.held.is_empty() || (shared && self.held[0].shared)
    }
    fn drain(&mut self) {
        while self
            .waiting
            .front()
            .is_some_and(|r| self.available(r.shared))
        {
            let mut request = self.waiting.pop_front().unwrap();
            if request.granted.take().unwrap().try_send(true).is_ok() {
                self.held.push(request);
            }
        }
    }
    fn remove(&mut self, keep: impl Fn(&Request) -> bool) -> bool {
        self.held.retain(&keep);
        self.waiting.retain(keep);
        self.drain();
        !self.held.is_empty() || !self.waiting.is_empty()
    }
}

#[derive(Default)]
pub(super) struct Table(HashMap<String, Queue>);
impl Table {
    pub(super) fn disconnect(&mut self, owner: u64) {
        self.0.retain(|_, queue| queue.remove(|r| r.owner != owner));
    }
}

#[rquickjs::function]
fn request<'js>(
    ctx: Ctx<'js>,
    name: String,
    shared: bool,
    optional: bool,
    steal: bool,
) -> Result<Option<Object<'js>>> {
    let workers = state::<Workers>(&ctx);
    let group = workers.group();
    let owner = current_thread_id(&ctx);
    let token = next(&group.tokens);
    let (tx, rx) = bounded(1);
    let (stolen, loss) = bounded(1);
    let immediate = {
        let mut table = group.locks.lock().unwrap();
        let queue = table.0.entry(name.clone()).or_default();
        let immediate = steal || (queue.waiting.is_empty() && queue.available(shared));
        if !immediate && optional {
            return Ok(None);
        }
        if steal {
            for previous in queue.held.drain(..) {
                let _ = previous.stolen.try_send(true);
            }
        }
        let request = Request {
            token,
            owner,
            shared,
            granted: (!immediate).then_some(tx),
            stolen,
        };
        if immediate {
            queue.held.push(request);
        } else {
            queue.waiting.push_back(request);
        }
        immediate
    };
    // No JavaScript or event loop work under the group mutex.
    let result = (|| {
        let result = Object::new(ctx.clone())?;
        result.set("token", token)?;
        if !immediate {
            result.set(
                "ready",
                spawn_promise(&ctx, true, async move {
                    let granted = rx.recv().await.is_ok();
                    TaskDelivery::resolve(move |ctx| granted.into_js(ctx))
                })?,
            )?;
        }
        result.set(
            "loss",
            spawn_promise(&ctx, false, async move {
                let stolen = loss.recv().await.is_ok();
                TaskDelivery::resolve(move |ctx| stolen.into_js(ctx))
            })?,
        )?;
        Ok(Some(result))
    })();
    if result.is_err() {
        release(ctx, name, token);
    }
    result
}

#[rquickjs::function]
fn release(ctx: Ctx<'_>, name: String, token: u64) -> bool {
    let workers = state::<Workers>(&ctx);
    let mut table = workers.group().locks.lock().unwrap();
    let Some(queue) = table.0.get_mut(&name) else {
        return false;
    };
    // A steal can precede delivery of its async notification. Check ownership
    // and release under the same mutex before settling the holder's promise.
    let held = queue.held.iter().any(|r| r.token == token);
    if !queue.remove(|r| r.token != token) {
        table.0.remove(&name);
    }
    held
}

#[rquickjs::function]
fn query<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let workers = state::<Workers>(&ctx);
    let owner = current_thread_id(&ctx);
    let mut rows = Vec::new();
    {
        let table = workers.group().locks.lock().unwrap();
        for (name, queue) in &table.0 {
            for r in queue.held.iter().chain(&queue.waiting) {
                rows.push((
                    r.granted.is_some(),
                    r.owner != owner,
                    r.token,
                    name.clone(),
                    r.shared,
                    r.owner,
                ));
            }
        }
    }
    rows.sort_unstable_by_key(|r| (r.0, r.1, r.2));
    let held = Array::new(ctx.clone())?;
    let pending = Array::new(ctx.clone())?;
    for (waiting, _, _, name, shared, thread) in rows {
        let info = Object::new(ctx.clone())?;
        info.set("name", name)?;
        info.set("mode", if shared { "shared" } else { "exclusive" })?;
        info.set("clientId", format!("node-{}-{thread}", std::process::id()))?;
        let target = if waiting { &pending } else { &held };
        target.set(target.len(), info)?;
    }
    let result = Object::new(ctx)?;
    result.set("held", held)?;
    result.set("pending", pending)?;
    Ok(result)
}

pub(super) fn install(bridge: &Object) -> Result<()> {
    bridge.set("lockRequest", js_request)?;
    bridge.set("lockRelease", js_release)?;
    bridge.set("lockQuery", js_query)
}
