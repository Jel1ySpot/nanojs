//! The nanojs event loop.
//!
//! Phase order per iteration is deliberately fixed:
//!
//! 1. Drain next ticks and the QuickJS FIFO job queue, then report outstanding
//!    rejections. The ESM driver finishes its initial microtasks before this.
//! 2. Deliver a bounded batch of ready I/O, yielding to queued immediates.
//! 3. Run the immediates that were queued at the start of this check phase,
//!    ordered by creation id.
//! 4. Dispatch socket close callbacks, then fire timers whose deadline has elapsed, ordered by `(deadline, id)`.
//! 5. Drain jobs after successful callbacks. A handled immediate exception
//!    resumes the original batch before its next checkpoint.
//! 6. Wait for one I/O completion or the nearest timer with
//!    `async_io::block_on`.
//!
//! Referenced timers, pending closes and I/O keep the loop alive.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::time::{Duration, Instant};

use futures_lite::future::poll_once;
use futures_util::future::{select, Either};
use futures_util::stream::FuturesUnordered;
use futures_util::StreamExt;
use rquickjs::promise::PromiseState;
use rquickjs::{Ctx, Function, Persistent, Promise, Value};

use super::jobs::{checkpoint, emit_natural_exit, EntryCheckpoint};
use super::{caught, js_error, EngineError, Shared};

/// A builder that converts an owned task payload into a JavaScript value on
/// the JS-owning thread. It never captures a `Ctx` or any other JS value.
pub type JsValueBuilder = Box<dyn for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<Value<'js>>>;

/// How a completed I/O task settles its JS promise.
#[allow(dead_code)]
pub enum TaskDelivery {
    Resolve(JsValueBuilder),
    Reject(JsValueBuilder),
}

#[allow(dead_code)]
impl TaskDelivery {
    pub fn resolve<F>(build: F) -> Self
    where
        F: for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<Value<'js>> + 'static,
    {
        Self::Resolve(Box::new(build))
    }

    pub fn reject<F>(build: F) -> Self
    where
        F: for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<Value<'js>> + 'static,
    {
        Self::Reject(Box::new(build))
    }
}

type TaskFuture = Pin<Box<dyn Future<Output = (u64, TaskDelivery)> + 'static>>;
type JsCallback = Persistent<Function<'static>>;

struct TimerRecord {
    deadline: Instant,
    delay: Duration,
    interval: Option<Duration>,
    callback: Option<JsCallback>,
    generation: u64,
    scheduled: bool,
    // `false` timers still fire while other work keeps the loop alive, but
    // they do not keep the process alive by themselves.
    refed: bool,
}

pub struct DueTimer {
    pub id: u64,
    pub callback: JsCallback,
    pub interval: Option<Duration>,
}

/// Snapshot of the event loop clock used by `perf_hooks`.
#[derive(Clone, Copy, Debug, Default)]
pub struct LoopStats {
    pub started: bool,
    pub exited: bool,
    pub elapsed_ms: f64,
    pub idle_ms: f64,
    pub exit_offset_ms: f64,
    pub loop_count: u64,
    pub events: u64,
    pub events_waiting: u64,
}

struct EldState {
    enabled: bool,
    sample_per_iteration: bool,
    resolution: Duration,
    last_sample: Option<Instant>,
    samples: Vec<f64>,
}

impl Default for EldState {
    fn default() -> Self {
        Self {
            enabled: false,
            sample_per_iteration: false,
            resolution: Duration::from_millis(10),
            last_sample: None,
            samples: Vec::new(),
        }
    }
}

#[allow(dead_code)]
pub struct EventLoop {
    #[cfg(feature = "node")]
    pub(crate) worker_clock: Option<crate::native::node_worker_threads::metrics::SharedClock>,
    timers: BTreeMap<u64, TimerRecord>,
    timer_heap: BinaryHeap<Reverse<(Instant, u64, u64)>>,
    // `setImmediate` lives in the check phase: always ready, ordered by id,
    // and never conflated with a zero-delay timeout.
    immediates: BTreeMap<u64, TimerRecord>,
    closing: VecDeque<JsCallback>,
    next_timer_id: u64,
    tasks: FuturesUnordered<TaskFuture>,
    task_callbacks: HashMap<u64, (JsCallback, JsCallback)>,
    // `false` tasks keep running while the loop is alive for other work, but
    // they do not keep it alive by themselves. `net` uses this for unref'd
    // handles.
    task_refs: HashMap<u64, bool>,
    next_task_id: u64,
    // Real loop instrumentation for `perf_hooks.eventLoopUtilization()`,
    // `performance.nodeTiming`, and `monitorEventLoopDelay()`.
    loop_start: Option<Instant>,
    loop_idle: Duration,
    loop_exit: Option<Duration>,
    loop_count: u64,
    events_processed: u64,
    eld: EldState,
}

impl Default for EventLoop {
    fn default() -> Self {
        Self::new()
    }
}

#[allow(dead_code)]
impl EventLoop {
    pub fn new() -> Self {
        Self {
            #[cfg(feature = "node")]
            worker_clock: None,
            timers: BTreeMap::new(),
            timer_heap: BinaryHeap::new(),
            immediates: BTreeMap::new(),
            closing: VecDeque::new(),
            next_timer_id: 1,
            tasks: FuturesUnordered::new(),
            task_callbacks: HashMap::new(),
            task_refs: HashMap::new(),
            next_task_id: 1,
            loop_start: None,
            loop_idle: Duration::ZERO,
            loop_exit: None,
            loop_count: 0,
            events_processed: 0,
            eld: EldState::default(),
        }
    }

    pub fn clear(&mut self) {
        self.timers.clear();
        self.timer_heap.clear();
        self.immediates.clear();
        self.closing.clear();
        self.task_callbacks.clear();
        self.task_refs.clear();
        self.tasks = FuturesUnordered::new();
        self.loop_start = None;
        self.loop_idle = Duration::ZERO;
        self.loop_exit = None;
        self.loop_count = 0;
        self.events_processed = 0;
        self.eld = EldState::default();
    }

    /// Mark the beginning of the event-loop lifetime. Called once by
    /// `event_loop::run` before the first iteration.
    pub fn begin_run(&mut self) {
        if self.loop_start.is_some() && self.loop_exit.is_none() {
            return;
        }
        self.loop_start = Some(Instant::now());
        #[cfg(feature = "node")]
        if let Some(clock) = &self.worker_clock {
            let mut clock = clock.lock().unwrap_or_else(|e| e.into_inner());
            clock.start = self.loop_start;
            clock.idle = Duration::ZERO;
            clock.waiting = None;
        }
        self.loop_idle = Duration::ZERO;
        self.loop_exit = None;
        self.loop_count = 0;
        self.events_processed = 0;
    }

    /// Freeze the loop timestamps when the driver returns.
    pub fn finish_run(&mut self) {
        if let (Some(start), None) = (self.loop_start, self.loop_exit) {
            self.loop_exit = Some(start.elapsed());
        }
    }

    /// Add time spent blocked waiting for I/O or a timer.
    pub fn add_idle(&mut self, idle: Duration) {
        self.loop_idle += idle;
        #[cfg(feature = "node")]
        if let Some(clock) = &self.worker_clock {
            let mut clock = clock.lock().unwrap_or_else(|e| e.into_inner());
            clock.idle = self.loop_idle;
            clock.waiting = None;
        }
    }

    #[cfg(feature = "node")]
    pub fn start_timestamp(&self) -> f64 {
        self.loop_start.map(super::clock::timestamp).unwrap_or(-1.0)
    }
    pub fn loop_stats(&self) -> LoopStats {
        let Some(start) = self.loop_start else {
            return LoopStats::default();
        };
        let exit = self.loop_exit;
        let elapsed = exit.unwrap_or_else(|| start.elapsed());
        LoopStats {
            started: true,
            exited: exit.is_some(),
            elapsed_ms: elapsed.as_secs_f64() * 1000.0,
            idle_ms: self.loop_idle.as_secs_f64() * 1000.0,
            exit_offset_ms: exit
                .map(|value| value.as_secs_f64() * 1000.0)
                .unwrap_or(-1.0),
            loop_count: self.loop_count,
            events: self.events_processed,
            events_waiting: self.tasks.len() as u64,
        }
    }

    pub fn start_eld(&mut self, resolution_ms: f64, sample_per_iteration: bool) {
        self.eld.enabled = true;
        self.eld.sample_per_iteration = sample_per_iteration;
        self.eld.resolution = Duration::from_secs_f64((resolution_ms.max(1.0)) / 1000.0);
        self.eld.last_sample = Some(Instant::now());
    }

    pub fn stop_eld(&mut self) {
        self.eld.enabled = false;
        self.eld.last_sample = None;
    }

    pub fn take_eld_samples(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.eld.samples)
    }

    /// Sample the interval between event-loop turns, matching Node's
    /// `monitorEventLoopDelay`: a sample is the elapsed wall time since the
    /// previous sample (nanoseconds), gated by the resolution unless
    /// `samplePerIteration` was requested.
    pub fn maybe_record_eld(&mut self, now: Instant) {
        if !self.eld.enabled {
            return;
        }
        let last = self.eld.last_sample.unwrap_or(now);
        let elapsed = now.saturating_duration_since(last);
        if self.eld.sample_per_iteration || elapsed >= self.eld.resolution {
            let nanos = elapsed.as_secs_f64() * 1_000_000_000.0;
            self.eld.samples.push(nanos.max(1.0));
            self.eld.last_sample = Some(now);
        }
    }

    pub fn set_timer<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        kind: i32,
        delay_ms: f64,
        callback: Function<'js>,
    ) -> rquickjs::Result<u64> {
        let interval = match kind {
            0 => None,
            1 => Some(Duration::from_millis(normalize_delay(delay_ms))),
            2 => None,
            _ => return Err(rquickjs::Exception::throw_type(ctx, "invalid timer kind")),
        };
        let delay = interval.unwrap_or_else(|| Duration::from_millis(normalize_delay(delay_ms)));
        let id = self.next_timer_id;
        self.next_timer_id = self.next_timer_id.wrapping_add(1).max(1);
        let deadline = Instant::now() + delay;
        let callback = Persistent::save(ctx, callback);
        let record = TimerRecord {
            deadline,
            delay,
            interval,
            callback: Some(callback),
            generation: 0,
            scheduled: true,
            refed: true,
        };
        if kind == 2 {
            self.immediates.insert(id, record);
        } else {
            self.timer_heap.push(Reverse((deadline, id, 0)));
            self.timers.insert(id, record);
        }
        Ok(id)
    }

    pub fn clear_timer(&mut self, id: u64) {
        self.timers.remove(&id);
        self.immediates.remove(&id);
    }

    /// Flip a timer's event-loop liveness. Node's `unref()` keeps the timer
    /// dispatchable while other work is alive but lets the process exit when
    /// nothing else holds it.
    pub fn set_timer_ref(&mut self, id: u64, refed: bool) -> bool {
        let record = self
            .timers
            .get_mut(&id)
            .or_else(|| self.immediates.get_mut(&id));
        match record {
            Some(record) => {
                record.refed = refed;
                true
            }
            None => false,
        }
    }

    pub fn timer_has_ref(&self, id: u64) -> bool {
        self.timers
            .get(&id)
            .or_else(|| self.immediates.get(&id))
            .map(|record| record.refed)
            .unwrap_or(false)
    }

    /// Restart a timeout or interval from now, reusing its numeric handle id.
    /// A fired one-shot timeout can be restored from the callback and state
    /// retained by its JavaScript Timeout object.
    pub fn refresh_timer<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        id: u64,
        kind: i32,
        delay_ms: f64,
        callback: Function<'js>,
        refed: bool,
    ) -> bool {
        if id == 0 || kind < 0 || kind > 1 {
            return false;
        }
        let delay = Duration::from_millis(normalize_delay(delay_ms));
        let deadline = Instant::now() + delay;
        let callback = Persistent::save(ctx, callback);
        let record = self.timers.entry(id).or_insert_with(|| TimerRecord {
            deadline,
            delay,
            interval: (kind == 1).then_some(delay),
            callback: None,
            generation: 0,
            scheduled: false,
            refed,
        });
        record.deadline = deadline;
        record.delay = delay;
        record.interval = (kind == 1).then_some(delay);
        record.callback.get_or_insert(callback);
        record.generation = record.generation.wrapping_add(1);
        record.scheduled = true;
        record.refed = refed;
        let key = (record.deadline, id, record.generation);
        self.timer_heap.push(Reverse(key));
        true
    }

    /// Spawn a task with explicit event-loop liveness. A `false` task is
    /// polled whenever the loop is alive, but does not by itself keep the
    /// process running. `set_task_ref` can flip a pending task later.
    pub fn spawn_task_with_ref<'js, F>(
        &mut self,
        ctx: &Ctx<'js>,
        resolve: Function<'js>,
        reject: Function<'js>,
        future: F,
        refed: bool,
    ) -> rquickjs::Result<u64>
    where
        F: Future<Output = TaskDelivery> + 'static,
    {
        let id = self.next_task_id;
        self.next_task_id = self.next_task_id.wrapping_add(1).max(1);
        self.task_callbacks.insert(
            id,
            (
                Persistent::save(ctx, resolve),
                Persistent::save(ctx, reject),
            ),
        );
        self.task_refs.insert(id, refed);
        self.tasks.push(Box::pin(async move { (id, future.await) }));
        Ok(id)
    }

    pub fn set_task_ref(&mut self, id: u64, refed: bool) {
        if let Some(value) = self.task_refs.get_mut(&id) {
            *value = refed;
        }
    }

    pub fn has_task(&self, id: u64) -> bool {
        self.task_callbacks.contains_key(&id)
    }

    fn has_ref_task(&self) -> bool {
        self.task_refs.values().any(|refed| *refed)
    }

    fn timer_is_live(&self, key: &(Instant, u64, u64)) -> bool {
        self.timers
            .get(&key.1)
            .map(|record| record.scheduled && record.generation == key.2)
            .unwrap_or(false)
    }

    fn has_ref_timer(&self) -> bool {
        self.timers
            .values()
            .any(|record| record.refed && record.scheduled)
            || self
                .immediates
                .values()
                .any(|record| record.refed && record.scheduled)
    }

    pub fn next_deadline(&mut self) -> Option<Instant> {
        loop {
            let key = self.timer_heap.peek()?.0;
            if self.timer_is_live(&key) {
                return Some(key.0);
            }
            self.timer_heap.pop();
        }
    }

    /// Remove and return the next due timer at or before `now`.
    ///
    /// The cutoff is fixed by the caller for one timer round, so callbacks
    /// added during the round cannot extend it. Liveness is rechecked after
    /// popping: a timer cleared by an earlier callback in the same round is
    /// skipped instead of dispatched from a stale batch.
    pub fn take_next_due(&mut self, now: Instant) -> Option<DueTimer> {
        loop {
            let key = match self.timer_heap.peek() {
                Some(Reverse(key)) if key.0 <= now => *key,
                _ => return None,
            };
            self.timer_heap.pop();
            if !self.timer_is_live(&key) {
                continue;
            }
            let Some(record) = self.timers.get_mut(&key.1) else {
                continue;
            };
            if record.interval.is_none() {
                record.scheduled = false;
                record.generation = record.generation.wrapping_add(1);
                let callback = record.callback.take()?;
                self.timers.remove(&key.1);
                return Some(DueTimer {
                    id: key.1,
                    callback,
                    interval: None,
                });
            }
            record.scheduled = false;
            record.generation = record.generation.wrapping_add(1);
            let callback = record.callback.as_ref()?.clone();
            let interval = record.interval;
            return Some(DueTimer {
                id: key.1,
                callback,
                interval,
            });
        }
    }

    /// Remove one ready immediate in creation order. Immediates are one-shot
    /// and are removed before their callbacks are invoked.
    pub fn has_immediate(&self) -> bool {
        !self.immediates.is_empty()
    }

    pub fn last_immediate_id(&self) -> Option<u64> {
        self.immediates.keys().next_back().copied()
    }

    pub fn take_next_immediate(&mut self, cutoff: u64) -> Option<DueTimer> {
        let id = *self.immediates.range(..=cutoff).next()?.0;
        let mut record = self.immediates.remove(&id)?;
        if !record.scheduled {
            return None;
        }
        record.scheduled = false;
        return Some(DueTimer {
            id,
            callback: record.callback.take()?,
            interval: None,
        });
    }

    pub fn reschedule_interval(&mut self, id: u64, interval: Duration) {
        let Some(record) = self.timers.get_mut(&id) else {
            return;
        };
        if record.scheduled {
            return;
        }
        record.deadline = Instant::now() + interval;
        record.generation = record.generation.wrapping_add(1);
        record.scheduled = true;
        let key = (record.deadline, id, record.generation);
        self.timer_heap.push(Reverse(key));
    }

    pub async fn poll_ready(&mut self) -> Option<(u64, TaskDelivery)> {
        poll_once(self.tasks.next()).await.flatten()
    }

    fn take_task_callbacks(&mut self, id: u64) -> Option<(JsCallback, JsCallback)> {
        self.task_refs.remove(&id);
        self.task_callbacks.remove(&id)
    }

    #[cfg(feature = "node")]
    pub(crate) fn queue_close<'js>(&mut self, ctx: &Ctx<'js>, callback: Function<'js>) {
        self.closing.push_back(Persistent::save(ctx, callback));
    }
    pub(super) fn has_work(&mut self) -> bool {
        !self.closing.is_empty() || self.has_ref_task() || self.has_ref_timer()
    }

    /// True when pending tasks exist only to observe handles the user has
    /// unreferenced. They are still polled while other work keeps the loop
    /// alive, but they must not delay exit on their own.
    fn only_unref_tasks(&mut self) -> bool {
        !self.tasks.is_empty() && !self.has_ref_task() && self.next_deadline().is_none()
    }
}

enum WaitEvent {
    Task(u64, TaskDelivery),
    Timer,
    Idle,
}

async fn wait_for_event(shared: &Rc<Shared>) -> WaitEvent {
    let mut state = shared.event_loop.borrow_mut();
    if !state.closing.is_empty() || state.has_immediate() || state.only_unref_tasks() {
        return WaitEvent::Idle;
    }
    if state.tasks.is_empty() {
        if let Some(deadline) = state.next_deadline() {
            async_io::Timer::at(deadline).await;
            WaitEvent::Timer
        } else {
            WaitEvent::Idle
        }
    } else if let Some(deadline) = state.next_deadline() {
        let timer = async_io::Timer::at(deadline);
        let tasks = &mut state.tasks;
        let task_next = std::pin::pin!(tasks.next());
        let timer = std::pin::pin!(timer);
        match select(task_next, timer).await {
            Either::Left((Some((id, delivery)), _)) => WaitEvent::Task(id, delivery),
            Either::Left((None, _)) => WaitEvent::Timer,
            Either::Right((_, _)) => WaitEvent::Timer,
        }
    } else {
        match state.tasks.next().await {
            Some((id, delivery)) => WaitEvent::Task(id, delivery),
            None => WaitEvent::Idle,
        }
    }
}

fn pending_without_work(_ctx: &Ctx, shared: &Shared) -> Result<i32, EngineError> {
    #[cfg(feature = "node")]
    if crate::native::node_worker_threads::is_worker(_ctx) {
        return Ok(13);
    }
    Err(EngineError::pending_await(_ctx,format!(
        "top-level await is still pending, but no timers, I/O operations, or Promise jobs remain (entry: {})",
        shared.entry_display
    )))
}

/// Keep pending records in the live map so exception handlers and ticks can
/// still cancel them. The cutoff never includes work scheduled during resume.
struct ImmediateBatch {
    cutoff: u64,
}

enum BatchResult {
    Complete,
    Exited,
    Threw(rquickjs::Error),
}

impl ImmediateBatch {
    fn resume(
        &self,
        ctx: &Ctx,
        shared: &Shared,
        entry: &Promise,
    ) -> Result<BatchResult, EngineError> {
        // Each invocation starts with a callback, including after a handled
        // exception. Checkpoint between successful callbacks and at the end,
        // even if an exception handler cancelled the rest of the batch.
        let mut first = true;
        loop {
            let timer = {
                let mut state = shared.event_loop.borrow_mut();
                let timer = state.take_next_immediate(self.cutoff);
                if timer.is_some() {
                    state.events_processed = state.events_processed.saturating_add(1);
                }
                timer
            };
            let Some(timer) = timer else {
                if first && matches!(checkpoint(ctx, shared, entry)?, EntryCheckpoint::Exited) {
                    return Ok(BatchResult::Exited);
                }
                return Ok(BatchResult::Complete);
            };
            first = false;
            {
                let callback = timer.callback.restore(ctx).map_err(js_error)?;
                if let Err(error) = callback.call::<_, ()>(()) {
                    return Ok(if shared.exiting.get() {
                        BatchResult::Exited
                    } else {
                        BatchResult::Threw(error)
                    });
                }
            }
            if let EntryCheckpoint::Exited = checkpoint(ctx, shared, entry)? {
                return Ok(BatchResult::Exited);
            }
        }
    }
}

/// Drive the module promise to completion, then drain timers and I/O until
/// the loop is quiescent. Returns the process exit code.
pub(crate) fn run(ctx: &Ctx, shared: &Rc<Shared>, entry: &Promise) -> Result<i32, EngineError> {
    drive(ctx, shared, entry, false)
}

pub(super) fn drive(
    ctx: &Ctx,
    shared: &Rc<Shared>,
    entry: &Promise,
    preload: bool,
) -> Result<i32, EngineError> {
    shared.event_loop.borrow_mut().begin_run();
    let mut driver = std::pin::pin!(async {
        loop {
            {
                let mut event_loop = shared.event_loop.borrow_mut();
                event_loop.loop_count = event_loop.loop_count.saturating_add(1);
                event_loop.maybe_record_eld(Instant::now());
            }
            match checkpoint(ctx, shared, entry)? {
                EntryCheckpoint::Exited => return Ok(shared.exit_code.get()),
                EntryCheckpoint::Resolved if preload => return Ok(shared.exit_code.get()),
                EntryCheckpoint::Pending | EntryCheckpoint::Resolved => {}
            }

            #[cfg(all(feature = "node", any(unix, windows)))]
            let delivering_signals =
                shared.event_loop.borrow().loop_count > 1 && crate::native::signals::pending(ctx);
            #[cfg(not(all(feature = "node", any(unix, windows))))]
            let delivering_signals = false;
            if !delivering_signals
                && !shared.event_loop.borrow_mut().has_work()
                && entry.state() == PromiseState::Resolved
            {
                if let Some(code) = emit_natural_exit(ctx, shared, entry)? {
                    return Ok(code);
                }
                continue;
            }

            // Bound the ready batch so chained completions cannot starve check and timers.
            let ready_budget = shared.event_loop.borrow().tasks.len();
            for _ in 0..ready_budget {
                let ready = {
                    let mut event_loop = shared.event_loop.borrow_mut();
                    event_loop.poll_ready().await
                };
                let Some((id, delivery)) = ready else {
                    break;
                };
                let callbacks = {
                    let mut event_loop = shared.event_loop.borrow_mut();
                    let callbacks = event_loop.take_task_callbacks(id);
                    if callbacks.is_some() {
                        event_loop.events_processed = event_loop.events_processed.saturating_add(1);
                    }
                    callbacks
                };
                if let Some((resolve, reject)) = callbacks {
                    deliver(ctx, shared, delivery, resolve, reject)?;
                }
                if let EntryCheckpoint::Exited = checkpoint(ctx, shared, entry)? {
                    return Ok(shared.exit_code.get());
                }
            }

            let cutoff = shared.event_loop.borrow().last_immediate_id();
            if let Some(cutoff) = cutoff {
                let batch = ImmediateBatch { cutoff };
                loop {
                    match batch.resume(ctx, shared, entry)? {
                        BatchResult::Complete => break,
                        BatchResult::Exited => return Ok(shared.exit_code.get()),
                        BatchResult::Threw(error) => {
                            super::jobs::uncaught(ctx, error)?;
                            if shared.exiting.get() {
                                return Ok(shared.exit_code.get());
                            }
                        }
                    }
                }
            }

            let closing = shared.event_loop.borrow().closing.len();
            for _ in 0..closing {
                let callback = shared
                    .event_loop
                    .borrow_mut()
                    .closing
                    .pop_front()
                    .unwrap()
                    .restore(ctx)
                    .map_err(js_error)?;
                if let Err(error) = callback.call::<_, ()>(()) {
                    if shared.exiting.get() {
                        return Ok(shared.exit_code.get());
                    }
                    super::jobs::uncaught(ctx, error)?;
                }
                if let EntryCheckpoint::Exited = checkpoint(ctx, shared, entry)? {
                    return Ok(shared.exit_code.get());
                }
            }
            // Phase 4: due timers in stable (deadline, id) order. The cutoff
            // is fixed for this round, and each callback is dispatched one at
            // a time so cancellation from an earlier callback takes effect.
            let now = Instant::now();
            loop {
                let timer = {
                    let mut event_loop = shared.event_loop.borrow_mut();
                    event_loop.take_next_due(now)
                };
                let Some(timer) = timer else {
                    break;
                };
                {
                    let mut event_loop = shared.event_loop.borrow_mut();
                    event_loop.events_processed = event_loop.events_processed.saturating_add(1);
                }
                let callback = timer.callback.restore(ctx).map_err(js_error)?;
                match callback.call::<_, ()>(()) {
                    Ok(()) => {}
                    Err(error) => {
                        if shared.exiting.get() {
                            return Ok(shared.exit_code.get());
                        }
                        super::jobs::uncaught(ctx, error)?;
                    }
                }
                if let EntryCheckpoint::Exited = checkpoint(ctx, shared, entry)? {
                    return Ok(shared.exit_code.get());
                }
                if let Some(interval) = timer.interval {
                    shared
                        .event_loop
                        .borrow_mut()
                        .reschedule_interval(timer.id, interval);
                }
            }

            // Confirm the entry state once more before deciding whether the
            // process may exit or must wait.
            let status = checkpoint(ctx, shared, entry)?;
            if preload && matches!(status, EntryCheckpoint::Resolved) {
                return Ok(shared.exit_code.get());
            }
            if let EntryCheckpoint::Exited = status {
                return Ok(shared.exit_code.get());
            }
            let has_work = {
                let mut event_loop = shared.event_loop.borrow_mut();
                event_loop.has_work()
            };
            if !has_work {
                #[cfg(all(feature = "node", any(unix, windows)))]
                if crate::native::signals::pending(ctx) {
                    std::thread::yield_now();
                    continue;
                }
                return match status {
                    EntryCheckpoint::Pending => pending_without_work(ctx, shared),
                    EntryCheckpoint::Resolved | EntryCheckpoint::Exited => {
                        if let Some(code) = emit_natural_exit(ctx, shared, entry)? {
                            return Ok(code);
                        }
                        continue;
                    }
                };
            }

            let idle_started = Instant::now();
            #[cfg(feature = "node")]
            if let Some(clock) = &shared.event_loop.borrow().worker_clock {
                clock.lock().unwrap_or_else(|e| e.into_inner()).waiting = Some(idle_started);
            }
            let event = wait_for_event(shared).await;
            shared
                .event_loop
                .borrow_mut()
                .add_idle(idle_started.elapsed());
            match event {
                WaitEvent::Task(id, delivery) => {
                    let callbacks = {
                        let mut event_loop = shared.event_loop.borrow_mut();
                        let callbacks = event_loop.take_task_callbacks(id);
                        if callbacks.is_some() {
                            event_loop.events_processed =
                                event_loop.events_processed.saturating_add(1);
                        }
                        callbacks
                    };
                    if let Some((resolve, reject)) = callbacks {
                        deliver(ctx, shared, delivery, resolve, reject)?;
                    }
                    if let EntryCheckpoint::Exited = checkpoint(ctx, shared, entry)? {
                        return Ok(shared.exit_code.get());
                    }
                }
                WaitEvent::Timer => {}
                WaitEvent::Idle => {
                    let status = checkpoint(ctx, shared, entry)?;
                    if preload && matches!(status, EntryCheckpoint::Resolved) {
                        return Ok(shared.exit_code.get());
                    }
                    if let EntryCheckpoint::Exited = status {
                        return Ok(shared.exit_code.get());
                    }
                    let has_work = {
                        let mut event_loop = shared.event_loop.borrow_mut();
                        event_loop.has_work()
                    };
                    if !has_work {
                        match status {
                            EntryCheckpoint::Pending => return pending_without_work(ctx, shared),
                            EntryCheckpoint::Resolved | EntryCheckpoint::Exited => {
                                if let Some(code) = emit_natural_exit(ctx, shared, entry)? {
                                    return Ok(code);
                                }
                                continue;
                            }
                        }
                    }
                }
            }
        }
    });
    // A synchronous entry can finish even when no reactor descriptors remain.
    let result = futures_lite::future::block_on(poll_once(driver.as_mut()))
        .unwrap_or_else(|| async_io::block_on(driver));
    shared.event_loop.borrow_mut().finish_run();
    result
}

fn deliver(
    ctx: &Ctx,
    shared: &Shared,
    delivery: TaskDelivery,
    resolve: JsCallback,
    reject: JsCallback,
) -> Result<(), EngineError> {
    let (builder, success) = match delivery {
        TaskDelivery::Resolve(build) => (build, true),
        TaskDelivery::Reject(build) => (build, false),
    };
    // A builder can throw while converting a native result to a JS value.
    // Deliver that exception to the same promise as a native failure.
    let (value, function, label) = match builder(ctx) {
        Ok(value) if success => (value, resolve, "resolve"),
        Ok(value) => (value, reject, "reject"),
        Err(_) if shared.exiting.get() => return Ok(()),
        Err(rquickjs::Error::Exception) => (ctx.catch(), reject, "reject"),
        Err(error) => return Err(caught(ctx, error)),
    };
    let function = function.restore(ctx).map_err(js_error)?;
    if let Err(error) = function.call::<_, ()>((value,)) {
        // `process.exit()` unwinds the current JavaScript frame with a
        // sentinel exception. A completion callback may invoke it (for
        // example an IPC send callback), and that must terminate the
        // process with the requested code instead of becoming a failed
        // promise-delivery diagnostic.
        if shared.exiting.get() {
            return Ok(());
        }
        let detail = caught(ctx, error);
        return Err(EngineError::new(format!(
            "Promise {label} callback failed: {detail}"
        )));
    }
    Ok(())
}

#[allow(dead_code)]
fn normalize_delay(delay_ms: f64) -> u64 {
    if !delay_ms.is_finite() || delay_ms <= 0.0 {
        0
    } else if delay_ms >= i32::MAX as f64 {
        i32::MAX as u64
    } else {
        delay_ms as u64
    }
}
