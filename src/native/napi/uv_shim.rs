//! Minimal addon loop. Only the C ABI prefixes are exposed to addons. The
//! tables, task liveness and delivery queue belong to the owning JS thread.
use crate::engine::event_loop::TaskDelivery;
use rquickjs::{qjs, Ctx, Function, Value};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, VecDeque},
    ffi::c_void,
    ptr::NonNull,
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering::*},
        Arc, LazyLock, Mutex,
    },
};

type Call = unsafe extern "C" fn(*mut c_void);
type After = unsafe extern "C" fn(*mut c_void, i32);
enum Event {
    Async(Arc<Wake>),
    Work(usize),
    Close(usize),
}
struct Wake {
    tx: async_channel::Sender<Event>,
    key: usize,
    pending: AtomicBool,
}
struct Handle {
    wake: Arc<Wake>,
    callback: Call,
    close: Option<Call>,
    closing: bool,
    referenced: bool,
}
struct Request {
    key: usize,
    state: Arc<AtomicU8>,
    execute: Call,
    complete: Option<After>,
}
#[cfg(windows)]
const INVALID: i32 = -4071;
#[cfg(windows)]
const BUSY: i32 = -4082;
#[cfg(windows)]
const NO_MEMORY: i32 = -4057;
#[cfg(unix)]
const INVALID: i32 = -libc::EINVAL;
#[cfg(unix)]
const BUSY: i32 = -libc::EBUSY;
#[cfg(unix)]
const NO_MEMORY: i32 = -libc::ENOMEM;
const QUEUED: u8 = 0;
const RUNNING: u8 = 1;
const CANCELLED: u8 = 2;
const DONE: u8 = 3;
static SIGNALS: LazyLock<Mutex<HashMap<usize, Arc<Wake>>>> = LazyLock::new(Default::default);
static REQUESTS: LazyLock<Mutex<HashMap<usize, Arc<AtomicU8>>>> = LazyLock::new(Default::default);

struct UvLoopShim {
    ctx: NonNull<qjs::JSContext>,
    tx: async_channel::Sender<Event>,
    rx: async_channel::Receiver<Event>,
    handles: RefCell<HashMap<usize, Handle>>,
    requests: RefCell<HashMap<usize, Arc<Request>>>,
    waiting: RefCell<VecDeque<Arc<Request>>>,
    task: Cell<Option<u64>>,
    draining: Cell<bool>,
    active: Cell<usize>,
    limit: usize,
}
#[no_mangle]
unsafe extern "C" fn njs_uv_new(ctx: NonNull<qjs::JSContext>) -> *mut UvLoopShim {
    let (tx, rx) = async_channel::unbounded();
    Box::into_raw(Box::new(UvLoopShim {
        ctx,
        tx,
        rx,
        handles: Default::default(),
        requests: Default::default(),
        waiting: Default::default(),
        task: Cell::new(None),
        draining: Cell::new(false),
        active: Cell::new(0),
        limit: std::env::var("UV_THREADPOOL_SIZE")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(4usize)
            .clamp(1, 1024),
    }))
}

impl UvLoopShim {
    // SAFETY: only the owner thread calls these methods. A single outstanding
    // receive borrows the loop until the event loop stops. Teardown does not
    // run ordinary JS tasks and clears the queued callbacks before runtime drop.
    unsafe fn refresh(&self) -> rquickjs::Result<()> {
        if self.draining.get() {
            return Ok(());
        }
        let ctx = Ctx::from_raw(self.ctx);
        let shared = crate::native::shared(&ctx)?;
        let referenced = !self.requests.borrow().is_empty()
            || self
                .handles
                .borrow()
                .values()
                .any(|h| h.referenced && !h.closing);
        if let Some(id) = self.task.get() {
            shared.event_loop.borrow_mut().set_task_ref(id, referenced);
            return Ok(());
        }
        if self.handles.borrow().is_empty() && self.requests.borrow().is_empty() {
            return Ok(());
        }
        let receiver = self.rx.clone();
        let raw = self as *const Self;
        let callback = Function::new(ctx.clone(), move |ctx: Ctx| -> rquickjs::Result<()> {
            let owner = &*raw;
            owner.task.set(None);
            owner.refresh()?;
            if qjs::JS_HasException(ctx.as_raw().as_ptr()) {
                let error = ctx.catch();
                if let Some(handler) = crate::native::hook(&ctx, "uncaughtException")? {
                    if handler.call::<_, bool>((error.clone(),))? {
                        return Ok(());
                    }
                }
                return Err(ctx.throw(error));
            }
            Ok(())
        })?;
        let id = shared.event_loop.borrow_mut().spawn_task_with_ref(
            &ctx,
            callback.clone(),
            callback,
            async move {
                let event = receiver.recv().await.ok();
                TaskDelivery::resolve(move |ctx| {
                    if let Some(event) = event {
                        (*raw).dispatch(event);
                    }
                    Ok(Value::new_undefined(ctx.clone()))
                })
            },
            referenced,
        )?;
        self.task.set(Some(id));
        Ok(())
    }
    fn pump(&self) {
        while self.active.get() < self.limit {
            let Some(job) = self.waiting.borrow_mut().pop_front() else {
                break;
            };
            self.active.set(self.active.get() + 1);
            let tx = self.tx.clone();
            blocking::unblock(move || {
                if job
                    .state
                    .compare_exchange(QUEUED, RUNNING, AcqRel, Acquire)
                    .is_ok()
                {
                    // Only the addon worker function runs off-thread.
                    unsafe { (job.execute)(job.key as *mut c_void) };
                    job.state.store(DONE, Release);
                }
                let _ = tx.try_send(Event::Work(job.key));
            })
            .detach();
        }
    }
    unsafe fn dispatch(&self, event: Event) {
        match event {
            Event::Async(wake) => {
                let callback = self
                    .handles
                    .borrow()
                    .get(&wake.key)
                    .filter(|h| !h.closing && Arc::ptr_eq(&h.wake, &wake))
                    .map(|h| h.callback);
                if let Some(call) = callback {
                    wake.pending.store(false, Release);
                    call(wake.key as *mut c_void);
                }
            }
            Event::Work(key) => {
                let Some(job) = self.requests.borrow_mut().remove(&key) else {
                    return;
                };
                REQUESTS.lock().unwrap().remove(&key);
                self.active.set(self.active.get() - 1);
                self.pump();
                if let Some(done) = job.complete {
                    let status = if job.state.load(Acquire) == CANCELLED {
                        cancel_code()
                    } else {
                        0
                    };
                    done(key as *mut c_void, status);
                }
            }
            Event::Close(key) => self.finish_close(key),
        }
    }
    unsafe fn finish_close(&self, key: usize) {
        let Some(handle) = self.handles.borrow_mut().remove(&key) else {
            return;
        };
        SIGNALS.lock().unwrap().remove(&key);
        if let Some(close) = handle.close {
            close(key as *mut c_void);
        }
    }
}
#[cfg(windows)]
fn cancel_code() -> i32 {
    -4081
}
#[cfg(unix)]
fn cancel_code() -> i32 {
    -libc::ECANCELED
}

#[no_mangle]
unsafe extern "C" fn njs_uv_init(owner: &UvLoopShim, key: usize, callback: Call) -> i32 {
    let wake = Arc::new(Wake {
        tx: owner.tx.clone(),
        key,
        pending: AtomicBool::new(false),
    });
    {
        let mut table = SIGNALS.lock().unwrap();
        if table.contains_key(&key) {
            return BUSY;
        }
        table.insert(key, wake.clone());
    }
    owner.handles.borrow_mut().insert(
        key,
        Handle {
            wake,
            callback,
            close: None,
            closing: false,
            referenced: true,
        },
    );
    if owner.refresh().is_err() {
        owner.finish_close(key);
        return NO_MEMORY;
    }
    0
}
#[no_mangle]
extern "C" fn njs_uv_send(key: usize) -> i32 {
    let Some(wake) = SIGNALS.lock().unwrap().get(&key).cloned() else {
        return INVALID;
    };
    if !wake.pending.swap(true, AcqRel) && wake.tx.try_send(Event::Async(wake.clone())).is_err() {
        return INVALID;
    }
    0
}
#[no_mangle]
unsafe extern "C" fn njs_uv_ref(owner: &UvLoopShim, key: usize, mode: i32) -> i32 {
    let mut handles = owner.handles.borrow_mut();
    let Some(handle) = handles.get_mut(&key) else {
        return 0;
    };
    if mode < 0 {
        return i32::from(handle.closing);
    }
    handle.referenced = mode != 0;
    drop(handles);
    if owner.refresh().is_err() {
        return NO_MEMORY;
    }
    0
}
#[no_mangle]
unsafe extern "C" fn njs_uv_close(owner: &UvLoopShim, key: usize, close: Option<Call>) {
    {
        let mut handles = owner.handles.borrow_mut();
        let Some(h) = handles.get_mut(&key) else {
            return;
        };
        if h.closing {
            return;
        }
        h.closing = true;
        h.close = close;
    }
    if owner.draining.get() {
        let _ = owner.tx.try_send(Event::Close(key));
        return;
    }
    let raw = owner as *const UvLoopShim;
    let ctx = Ctx::from_raw(owner.ctx);
    let queued = (|| -> rquickjs::Result<()> {
        let f = Function::new(ctx.clone(), move || {
            (*raw).finish_close(key);
        })?;
        crate::native::shared(&ctx)?
            .event_loop
            .borrow_mut()
            .queue_close(&ctx, f);
        owner.refresh()
    })();
    if queued.is_err() {
        let _ = owner.tx.try_send(Event::Close(key));
    }
}
#[no_mangle]
unsafe extern "C" fn njs_uv_work(
    owner: &UvLoopShim,
    key: usize,
    execute: Call,
    complete: Option<After>,
) -> i32 {
    let state = Arc::new(AtomicU8::new(QUEUED));
    {
        let mut table = REQUESTS.lock().unwrap();
        if table.contains_key(&key) {
            return BUSY;
        }
        table.insert(key, state.clone());
    }
    let job = Arc::new(Request {
        key,
        state,
        execute,
        complete,
    });
    owner.requests.borrow_mut().insert(key, job.clone());
    if owner.refresh().is_err() {
        owner.requests.borrow_mut().remove(&key);
        REQUESTS.lock().unwrap().remove(&key);
        return NO_MEMORY;
    }
    owner.waiting.borrow_mut().push_back(job);
    owner.pump();
    0
}
#[no_mangle]
extern "C" fn njs_uv_cancel(key: usize) -> i32 {
    let table = REQUESTS.lock().unwrap();
    let Some(state) = table.get(&key) else {
        return INVALID;
    };
    if state
        .compare_exchange(QUEUED, CANCELLED, AcqRel, Acquire)
        .is_ok()
    {
        0
    } else {
        BUSY
    }
}

#[no_mangle]
unsafe extern "C" fn njs_uv_begin_shutdown(owner: &UvLoopShim) {
    owner.draining.set(true);
    // The JS close queue is no longer pumped after process exit.
    let keys: Vec<_> = owner
        .handles
        .borrow()
        .iter()
        .filter(|(_, h)| h.closing)
        .map(|(k, _)| *k)
        .collect();
    for key in keys {
        owner.finish_close(key);
    }
}
#[no_mangle]
unsafe extern "C" fn njs_uv_drain(owner: &UvLoopShim, wait: bool) {
    owner.draining.set(true);
    if wait {
        if let Ok(event) = owner.rx.recv_blocking() {
            owner.dispatch(event);
        }
    } else {
        while let Ok(event) = owner.rx.try_recv() {
            owner.dispatch(event);
        }
    }
}
#[no_mangle]
unsafe extern "C" fn njs_uv_finish_work(owner: &UvLoopShim) {
    while !owner.requests.borrow().is_empty() {
        njs_uv_drain(owner, true);
    }
    njs_uv_drain(owner, false);
}

#[no_mangle]
unsafe extern "C" fn njs_uv_drop(raw: *mut UvLoopShim) {
    let owner = Box::from_raw(raw);
    owner.draining.set(true);
    while !owner.requests.borrow().is_empty() {
        njs_uv_drain(&owner, true);
    }
    let keys: Vec<_> = owner.handles.borrow().keys().copied().collect();
    for key in keys {
        owner.finish_close(key);
    }
}
#[no_mangle]
extern "C" fn njs_uv_hrtime() -> u64 {
    (crate::engine::clock::now() * 1e6) as u64
}
