//! Real worker threads for `node:worker_threads`.
//!
//! Every `Worker` owns an operating-system thread. That thread constructs its
//! own `rquickjs::Runtime`/`Context` through [`crate::engine::Engine`] and runs
//! its own event loop, so JavaScript values never cross a thread boundary.
//! The only values that cross are owned strings (the JSON wire format), port
//! ids, and `async_channel` endpoints; all are `Send`.
//!
//! # Lifecycle
//!
//! * `createWorker` resolves the script, spawns the thread, and returns a
//!   numeric worker id. The worker sends `Online` before evaluating its entry.
//! * Parent-to-worker traffic uses one `async_channel`; worker-to-parent
//!   traffic uses another. Attached `MessagePort` endpoints travelling with a
//!   message are sent as a `Ports` record immediately before the `Message`, so
//!   the worker can resolve port placeholders synchronously when it decodes
//!   the message.
//! * A worker that fails sends `Error` then `Exit(1)`; `terminate` sends an
//!   interrupt flag plus a wake-up notification and always reports exit code 1,
//!   matching Node.
//! * A dedicated, unreferenced event-loop task observes the termination
//!   channel. It sets `Shared::exiting`, so a worker blocked in the event loop
//!   wakes up and exits without needing a polling timer. CPU-bound JavaScript
//!   is stopped by QuickJS's interrupt handler.
//! * `shutdown` (called by the engine after its loop finishes) terminates and
//!   joins every worker owned by the current thread.
//!
//! # Data model
//!
//! The native layer is deliberately JSON-agnostic: JavaScript performs the
//! validation and encoding, and only strings are transported. See
//! `src/js/node/worker_threads.js` for the supported serialization subset.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use async_channel::{bounded, unbounded, Receiver, Sender};
use futures_util::future::{select, Either};
use rquickjs::{qjs, Array, Ctx, Exception, Function, Object, Result, Value};

use crate::engine::event_loop::TaskDelivery;
use crate::engine::{Engine, EngineOptions, Format, Shared};

static NEXT_WORKER_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_PORT_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_BROADCAST_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_THREAD_TOKEN: AtomicU64 = AtomicU64::new(1);

/// Environment data shared by every worker thread in this process.  Values
/// cross threads only as serialized JSON text, matching the worker message
/// wire format.
static ENVIRONMENT_DATA: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// BroadcastChannel endpoints registered by all live threads.
struct BroadcastEndpoint {
    id: u64,
    name: String,
    tx: Sender<String>,
}

static BROADCASTS: Mutex<Vec<BroadcastEndpoint>> = Mutex::new(Vec::new());

/// Per-thread inbox used by `postMessageToThread`.
struct ThreadMessage {
    source: u64,
    data: String,
    token: u64,
}

static THREAD_ROUTES: LazyLock<Mutex<HashMap<u64, Sender<ThreadMessage>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static THREAD_ACKS: LazyLock<Mutex<HashMap<u64, Sender<(Option<String>, Option<String>)>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Worker-to-parent notifications, in wire order.
enum WorkerEvent {
    Online,
    Ports(Vec<(u64, PortEndpoint)>),
    Message(String),
    Error(String),
    Exit(i32),
}

/// Parent-to-worker commands, in wire order.
enum WorkerCommand {
    Ports(Vec<(u64, PortEndpoint)>),
    Message(String),
}

enum PortEvent {
    Ports(Vec<(u64, PortEndpoint)>),
    Message(String),
    Close,
}

/// One endpoint of a `MessageChannel` pair.
///
/// `tx` carries messages to the peer; `rx` carries messages from the peer.
/// `cancel_tx` stops the local receive task without touching the peer.
struct PortEndpoint {
    id: u64,
    tx: Sender<PortEvent>,
    rx: Receiver<PortEvent>,
    cancel_tx: Sender<()>,
    cancel_rx: Receiver<()>,
}

/// Per-worker state owned by the thread that created the worker.
struct WorkerState {
    command_tx: Sender<WorkerCommand>,
    events: Receiver<WorkerEvent>,
    terminate_tx: Sender<()>,
    terminate: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
    wait_task: Option<u64>,
}

/// Per-thread state for a worker that receives messages from the parent.
#[derive(Clone)]
struct WorkerContext {
    id: u64,
    name: Option<String>,
    worker_data: Option<String>,
    command_rx: Receiver<WorkerCommand>,
    event_tx: Sender<WorkerEvent>,
    terminate: Arc<AtomicBool>,
    terminate_rx: Option<Receiver<()>>,
    parent_cancel_tx: Sender<()>,
    parent_cancel_rx: Receiver<()>,
}

/// One local `MessagePort` endpoint registered in the current thread.
struct PortSlot {
    endpoint: Option<PortEndpoint>,
    wait_task: Option<u64>,
}

/// One local `BroadcastChannel` endpoint registered in the current thread.
struct BroadcastSlot {
    rx: Receiver<String>,
    cancel_tx: Sender<()>,
    cancel_rx: Receiver<()>,
    wait_task: Option<u64>,
}

thread_local! {
    static WORKERS: RefCell<HashMap<u64, WorkerState>> = RefCell::new(HashMap::new());
    static PORTS: RefCell<HashMap<u64, PortSlot>> = RefCell::new(HashMap::new());
    static BROADCASTS_LOCAL: RefCell<HashMap<u64, BroadcastSlot>> = RefCell::new(HashMap::new());
    static THREAD_INBOX: RefCell<Option<Receiver<ThreadMessage>>> = const { RefCell::new(None) };
    static THREAD_WAIT_TASK: Cell<u64> = const { Cell::new(0) };
    // Endpoints detached by the next `post*` call. JavaScript detaches each
    // port immediately before calling the native post function.
    static TRANSFER_STAGE: RefCell<Vec<(u64, PortEndpoint)>> = const { RefCell::new(Vec::new()) };
    // Endpoints received with the most recent `Ports` record. `takePort` moves
    // one into `PORTS` when JavaScript decodes its placeholder.
    static RECEIVED_PORTS: RefCell<HashMap<u64, PortEndpoint>> = RefCell::new(HashMap::new());
    static WORKER_CONTEXT: RefCell<Option<WorkerContext>> = const { RefCell::new(None) };
    static PARENT_WAIT_TASK: Cell<u64> = const { Cell::new(0) };
}

fn next_worker_id() -> u64 {
    let id = NEXT_WORKER_ID.fetch_add(1, Ordering::SeqCst);
    if id == 0 {
        NEXT_WORKER_ID.fetch_add(1, Ordering::SeqCst)
    } else {
        id
    }
}

fn next_port_id() -> u64 {
    let id = NEXT_PORT_ID.fetch_add(1, Ordering::SeqCst);
    if id == 0 {
        NEXT_PORT_ID.fetch_add(1, Ordering::SeqCst)
    } else {
        id
    }
}

unsafe extern "C" fn interrupt_trampoline(
    _runtime: *mut qjs::JSRuntime,
    opaque: *mut std::ffi::c_void,
) -> std::ffi::c_int {
    // `opaque` always points at the `AtomicBool` inside an `Arc` that
    // outlives the runtime on this thread.
    let terminate = unsafe { &*(opaque as *const AtomicBool) };
    i32::from(terminate.load(Ordering::SeqCst))
}

fn throw_code<'js>(
    ctx: &Ctx<'js>,
    code: &'static str,
    message: impl Into<String>,
) -> rquickjs::Error {
    let message = message.into();
    match Exception::from_message(ctx.clone(), &message) {
        Ok(exception) => {
            let _ = exception.as_object().set("code", code);
            exception.throw()
        }
        Err(error) => error,
    }
}

fn event_value<'js>(
    ctx: &Ctx<'js>,
    kind: &'static str,
    data: Option<String>,
    message: Option<String>,
    code: Option<i32>,
) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("type", kind)?;
    if let Some(data) = data {
        object.set("data", data)?;
    }
    if let Some(message) = message {
        object.set("message", message)?;
    }
    if let Some(code) = code {
        object.set("code", code as f64)?;
    }
    Ok(object.into_value())
}

fn worker_event_delivery(worker_id: u64, event: WorkerEvent) -> TaskDelivery {
    match event {
        WorkerEvent::Online => {
            TaskDelivery::resolve(|ctx| event_value(ctx, "online", None, None, None))
        }
        WorkerEvent::Message(data) => {
            TaskDelivery::resolve(move |ctx| event_value(ctx, "message", Some(data), None, None))
        }
        WorkerEvent::Error(message) => {
            TaskDelivery::resolve(move |ctx| event_value(ctx, "error", None, Some(message), None))
        }
        WorkerEvent::Exit(code) => TaskDelivery::resolve(move |ctx| {
            // The worker is finished: release its channels and join handle
            // before JavaScript observes the exit event.
            WORKERS.with(|slot| {
                slot.borrow_mut().remove(&worker_id);
            });
            event_value(ctx, "exit", None, None, Some(code))
        }),
        WorkerEvent::Ports(_) => {
            // `next_worker_event` consumes Ports records before resolving.
            TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone())))
        }
    }
}

fn port_event_delivery(event: PortEvent) -> TaskDelivery {
    match event {
        PortEvent::Message(data) => {
            TaskDelivery::resolve(move |ctx| event_value(ctx, "message", Some(data), None, None))
        }
        PortEvent::Close => {
            TaskDelivery::resolve(|ctx| event_value(ctx, "close", None, None, None))
        }
        PortEvent::Ports(_) => {
            // Ports records are consumed by the receive loops before an event
            // is delivered to JavaScript.
            TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone())))
        }
    }
}

fn store_ports(ports: Vec<(u64, PortEndpoint)>) {
    if ports.is_empty() {
        return;
    }
    RECEIVED_PORTS.with(|slot| {
        let mut map = slot.borrow_mut();
        for (id, endpoint) in ports {
            map.insert(id, endpoint);
        }
    });
}

/// Terminate and join every worker created by the current thread.
///
/// The engine calls this after its event loop has stopped; `install` also
/// calls it at startup so a reused thread never inherits a live worker.
pub(crate) fn shutdown() {
    let mut handles = Vec::new();
    WORKERS.with(|slot| {
        let mut map = slot.borrow_mut();
        for state in map.values_mut() {
            state.terminate.store(true, Ordering::SeqCst);
            let _ = state.terminate_tx.try_send(());
            if let Some(handle) = state.join.take() {
                handles.push(handle);
            }
        }
        map.clear();
    });
    PORTS.with(|slot| slot.borrow_mut().clear());
    let local_broadcasts = BROADCASTS_LOCAL.with(|slot| std::mem::take(&mut *slot.borrow_mut()));
    if let Ok(mut broadcasts) = BROADCASTS.lock() {
        broadcasts.retain(|endpoint| !local_broadcasts.contains_key(&endpoint.id));
    }
    RECEIVED_PORTS.with(|slot| slot.borrow_mut().clear());
    TRANSFER_STAGE.with(|slot| slot.borrow_mut().clear());
    for handle in handles {
        let _ = handle.join();
    }
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>, shared: &Rc<Shared>) -> Result<()> {
    // A previous engine on this thread must not leave workers running.
    shutdown();

    let context = WORKER_CONTEXT.with(|slot| slot.borrow().clone());
    let current_id = context.as_ref().map(|info| info.id).unwrap_or(0);
    let (thread_tx, thread_rx) = unbounded::<ThreadMessage>();
    if let Ok(mut routes) = THREAD_ROUTES.lock() {
        routes.insert(current_id, thread_tx);
    }
    THREAD_INBOX.with(|slot| *slot.borrow_mut() = Some(thread_rx));

    let globals = ctx.globals();
    globals.set("__njs_worker_mode", context.is_some())?;

    if let Some(info) = &context {
        globals.set("__njs_worker_thread_id", info.id as f64)?;
        match &info.name {
            Some(name) => globals.set("__njs_worker_name", name.clone())?,
            None => globals.set("__njs_worker_name", Value::new_null(ctx.clone()))?,
        }
        match &info.worker_data {
            Some(data) => globals.set("__njs_worker_data", data.clone())?,
            None => globals.set("__njs_worker_data", Value::new_null(ctx.clone()))?,
        }

        // QuickJS checks this from bytecode loops. Returning true raises an
        // uncatchable exception, which the engine reports as a run error; the
        // worker thread deliberately suppresses that error when the terminate
        // flag is set. `Ctx` does not expose its `Runtime`, so install the C
        // callback directly. The opaque pointer targets the `AtomicBool`
        // owned by the `Arc` kept alive in both WorkerContext and WorkerState.
        let runtime = unsafe { qjs::JS_GetRuntime(ctx.as_raw().as_ptr()) };
        let terminate = info.terminate.clone();
        let opaque = Arc::as_ptr(&terminate) as *mut std::ffi::c_void;
        unsafe {
            qjs::JS_SetInterruptHandler(runtime, Some(interrupt_trampoline), opaque);
        }

        // Wake a worker blocked in its event loop. The task is unreferenced so
        // it never delays a worker that has otherwise finished.
        if let Some(terminate_rx) = info.terminate_rx.clone() {
            let shared_state = shared.clone();
            let resolve = Function::new(ctx.clone(), || {})?;
            let reject = Function::new(ctx.clone(), || {})?;
            let mut event_loop = shared.event_loop.borrow_mut();
            event_loop.spawn_task_with_ref(
                ctx,
                resolve,
                reject,
                async move {
                    let _ = terminate_rx.recv().await;
                    shared_state.exiting.set(true);
                    TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone())))
                },
                false,
            )?;
            drop(event_loop);
        }
    }

    let bridge = Object::new(ctx.clone())?;
    bridge.set("createWorker", js_create_worker)?;
    bridge.set("postWorker", js_post_worker)?;
    bridge.set("nextWorkerEvent", js_next_worker_event)?;
    bridge.set("terminateWorker", js_terminate_worker)?;
    bridge.set("setWorkerRef", js_set_worker_ref)?;
    bridge.set("createChannel", js_create_channel)?;
    bridge.set("postPort", js_post_port)?;
    bridge.set("nextPortEvent", js_next_port_event)?;
    bridge.set("closePort", js_close_port)?;
    bridge.set("detachPort", js_detach_port)?;
    bridge.set("takePort", js_take_port)?;
    bridge.set("setPortRef", js_set_port_ref)?;
    bridge.set("parentPost", js_parent_post)?;
    bridge.set("nextParentEvent", js_next_parent_event)?;
    bridge.set("closeParent", js_close_parent)?;
    bridge.set("setParentRef", js_set_parent_ref)?;
    bridge.set("tryReceivePort", js_try_receive_port)?;
    bridge.set("tryReceiveParent", js_try_receive_parent)?;
    bridge.set("setEnvironmentData", js_set_environment_data)?;
    bridge.set("getEnvironmentData", js_get_environment_data)?;
    bridge.set("createBroadcast", js_create_broadcast)?;
    bridge.set("postBroadcast", js_post_broadcast)?;
    bridge.set("nextBroadcastEvent", js_next_broadcast_event)?;
    bridge.set("closeBroadcast", js_close_broadcast)?;
    bridge.set("setBroadcastRef", js_set_broadcast_ref)?;
    bridge.set("tryReceiveBroadcast", js_try_receive_broadcast)?;
    bridge.set("nextThreadMessage", js_next_thread_message)?;
    bridge.set("finishThreadMessage", js_finish_thread_message)?;
    bridge.set("postThreadMessage", js_post_thread_message)?;
    njs.set("workerThreads", bridge)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Worker creation
// ---------------------------------------------------------------------------

fn resolve_worker_path(ctx: &Ctx<'_>, filename: &str) -> Result<PathBuf> {
    if filename.is_empty() {
        return Err(throw_code(
            ctx,
            "ERR_WORKER_PATH",
            "The worker script path must not be empty",
        ));
    }
    let candidate = if filename.starts_with("file://") {
        crate::node_url::to_file_path(filename)
            .map_err(|error| throw_code(ctx, error.code(), error.message()))?
    } else if filename.contains("://") {
        return Err(throw_code(
            ctx,
            "ERR_WORKER_PATH",
            "nanojs workers accept filesystem paths and file: URLs; data: workers are not supported",
        ));
    } else {
        PathBuf::from(filename)
    };
    if !candidate.is_absolute() {
        // Node accepts bare relative paths only when they are explicitly
        // relative (`./` or `../`); otherwise a typo would silently depend on
        // the process working directory.
        if !filename.starts_with("./") && !filename.starts_with("../") {
            return Err(throw_code(
                ctx,
                "ERR_WORKER_PATH",
                "The worker filename must be an absolute path, a file: URL, or a relative path starting with ./ or ../",
            ));
        }
        let cwd = std::env::current_dir().map_err(|error| {
            throw_code(
                ctx,
                "ERR_WORKER_PATH",
                format!("cannot resolve the worker path: {error}"),
            )
        })?;
        return Ok(resolve_lexical(cwd.join(candidate)));
    }
    // Existence is checked on the worker thread: Node reports a missing
    // script through the Worker's `error`/`exit` events, not synchronously
    // from the constructor.
    Ok(resolve_lexical(candidate))
}

fn resolve_lexical(path: PathBuf) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(&path) {
        return canonical;
    }
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if !output.pop() {
                    output.push(component.as_os_str());
                }
            }
            other => output.push(other.as_os_str()),
        }
    }
    output
}

fn format_for(path: &std::path::Path) -> Format {
    match path.extension().and_then(|extension| extension.to_str()) {
        Some("cjs") => Format::Cjs,
        Some("js")
            if std::fs::read_to_string(path)
                .is_ok_and(|text| crate::engine::is_commonjs(&text)) =>
        {
            Format::Cjs
        }
        Some("mjs") | Some("js") => Format::Esm,
        _ => Format::Cjs,
    }
}

#[rquickjs::function]
fn create_worker<'js>(
    ctx: Ctx<'js>,
    filename: String,
    worker_data: Option<String>,
    name: Option<String>,
    argv: Vec<String>,
    eval: Option<bool>,
) -> Result<f64> {
    let (entry, source) = if eval == Some(true) {
        (PathBuf::from("[worker eval]"), Some(filename))
    } else {
        (resolve_worker_path(&ctx, &filename)?, None)
    };

    let program = std::env::args()
        .next()
        .unwrap_or_else(|| "nanojs".to_string());

    let id = next_worker_id();
    let (command_tx, command_rx) = unbounded::<WorkerCommand>();
    let (event_tx, event_rx) = unbounded::<WorkerEvent>();
    let (terminate_tx, terminate_rx) = bounded::<()>(1);
    let (parent_cancel_tx, parent_cancel_rx) = bounded::<()>(1);
    let terminate = Arc::new(AtomicBool::new(false));

    let thread_terminate = terminate.clone();
    let thread_name = format!("nanojs-worker-{id}");
    let command_rx_for_thread = command_rx.clone();
    let event_tx_for_thread = event_tx.clone();
    let handle = std::thread::Builder::new()
        .name(thread_name)
        .spawn(move || {
            worker_main(
                id,
                entry,
                source,
                program,
                argv,
                worker_data,
                name,
                command_rx_for_thread,
                event_tx_for_thread,
                terminate_rx,
                parent_cancel_tx,
                parent_cancel_rx,
                thread_terminate,
            );
        })
        .map_err(|error| {
            throw_code(
                &ctx,
                "ERR_WORKER_INIT_FAILED",
                format!("cannot start worker thread: {error}"),
            )
        })?;

    WORKERS.with(|slot| {
        slot.borrow_mut().insert(
            id,
            WorkerState {
                command_tx,
                events: event_rx,
                terminate_tx,
                terminate,
                join: Some(handle),
                wait_task: None,
            },
        );
    });
    Ok(id as f64)
}

#[allow(clippy::too_many_arguments)]
fn worker_main(
    id: u64,
    entry: PathBuf,
    source: Option<String>,
    program: String,
    argv: Vec<String>,
    worker_data: Option<String>,
    name: Option<String>,
    command_rx: Receiver<WorkerCommand>,
    event_tx: Sender<WorkerEvent>,
    terminate_rx: Receiver<()>,
    parent_cancel_tx: Sender<()>,
    parent_cancel_rx: Receiver<()>,
    terminate: Arc<AtomicBool>,
) {
    WORKER_CONTEXT.with(|slot| {
        *slot.borrow_mut() = Some(WorkerContext {
            id,
            name,
            worker_data,
            command_rx,
            event_tx: event_tx.clone(),
            terminate: terminate.clone(),
            terminate_rx: Some(terminate_rx),
            parent_cancel_tx,
            parent_cancel_rx,
        });
    });

    // Node emits `online` when the worker thread is running, before the
    // entry module is resolved or evaluated. A missing script therefore
    // still produces online -> error -> exit.
    let _ = event_tx.send_blocking(WorkerEvent::Online);

    let result = catch_unwind(AssertUnwindSafe(|| {
        let format = format_for(&entry);
        let options = EngineOptions {
            entry,
            args: argv,
            format,
            program,
        };
        let engine = match source {
            Some(code) => Engine::from_source(options, code),
            None => Engine::new(options),
        }
        .map_err(|error| error.message().to_string())?;
        engine
            .run()
            .map(|outcome| outcome.exit_code)
            .map_err(|error| error.message().to_string())
    }));

    let terminated = terminate.load(Ordering::SeqCst);
    let exit_code = match result {
        Ok(Ok(code)) => {
            if terminated {
                1
            } else {
                code
            }
        }
        Ok(Err(message)) => {
            if !terminated {
                let _ = event_tx.send_blocking(WorkerEvent::Error(message));
            }
            1
        }
        Err(_) => {
            if !terminated {
                let _ = event_tx.send_blocking(WorkerEvent::Error(
                    "worker thread panicked while running JavaScript".to_string(),
                ));
            }
            1
        }
    };
    let _ = event_tx.send_blocking(WorkerEvent::Exit(exit_code));
    if let Ok(mut routes) = THREAD_ROUTES.lock() {
        routes.remove(&id);
    }
    THREAD_INBOX.with(|slot| *slot.borrow_mut() = None);
    WORKER_CONTEXT.with(|slot| {
        *slot.borrow_mut() = None;
    });
}

// ---------------------------------------------------------------------------
// Parent side: Worker
// ---------------------------------------------------------------------------

#[rquickjs::function]
fn post_worker<'js>(_ctx: Ctx<'js>, worker_id: f64, data: String) -> Result<()> {
    let ports = TRANSFER_STAGE.with(|slot| std::mem::take(&mut *slot.borrow_mut()));
    let sender = WORKERS.with(|slot| {
        slot.borrow()
            .get(&(worker_id as u64))
            .map(|state| state.command_tx.clone())
    });
    // Node silently drops messages posted after exit.
    if let Some(sender) = sender {
        if !ports.is_empty() {
            let _ = sender.try_send(WorkerCommand::Ports(ports));
        }
        let _ = sender.try_send(WorkerCommand::Message(data));
    }
    Ok(())
}

#[rquickjs::function]
fn next_worker_event<'js>(
    ctx: Ctx<'js>,
    worker_id: f64,
    refed: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = worker_id as u64;
    let receiver = WORKERS.with(|slot| -> Result<Receiver<WorkerEvent>> {
        let mut map = slot.borrow_mut();
        let state = map.get_mut(&id).ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_WORKER_NOT_RUNNING",
                "The worker is no longer running",
            )
        })?;
        Ok(state.events.clone())
    })?;

    let shared = super::shared(&ctx)?;
    let task_id = shared.event_loop.borrow_mut().spawn_task_with_ref(
        &ctx,
        resolve,
        reject,
        async move {
            loop {
                match receiver.recv().await {
                    Ok(WorkerEvent::Ports(ports)) => store_ports(ports),
                    Ok(event) => return worker_event_delivery(id, event),
                    Err(_) => {
                        // The channel closed without an Exit record (for
                        // example a panic while sending it). Report a normal
                        // failure exit instead of hanging the pump.
                        WORKERS.with(|slot| {
                            slot.borrow_mut().remove(&id);
                        });
                        return TaskDelivery::resolve(|ctx| {
                            event_value(ctx, "exit", None, None, Some(1))
                        });
                    }
                }
            }
        },
        refed,
    )?;
    WORKERS.with(|slot| {
        if let Some(state) = slot.borrow_mut().get_mut(&id) {
            state.wait_task = Some(task_id);
        }
    });
    Ok(())
}

#[rquickjs::function]
fn terminate_worker(worker_id: f64) {
    WORKERS.with(|slot| {
        if let Some(state) = slot.borrow().get(&(worker_id as u64)) {
            state.terminate.store(true, Ordering::SeqCst);
            let _ = state.terminate_tx.try_send(());
        }
    });
}

#[rquickjs::function]
fn set_worker_ref<'js>(ctx: Ctx<'js>, worker_id: f64, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    WORKERS.with(|slot| {
        if let Some(state) = slot.borrow_mut().get_mut(&(worker_id as u64)) {
            if let Some(task_id) = state.wait_task {
                shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
            }
        }
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// MessagePort
// ---------------------------------------------------------------------------

fn port_pair() -> (PortEndpoint, PortEndpoint) {
    let (a_tx, a_rx) = unbounded::<PortEvent>();
    let (b_tx, b_rx) = unbounded::<PortEvent>();
    let (cancel_a_tx, cancel_a_rx) = bounded::<()>(1);
    let (cancel_b_tx, cancel_b_rx) = bounded::<()>(1);
    (
        PortEndpoint {
            id: next_port_id(),
            tx: a_tx,
            rx: b_rx,
            cancel_tx: cancel_a_tx,
            cancel_rx: cancel_a_rx,
        },
        PortEndpoint {
            id: next_port_id(),
            tx: b_tx,
            rx: a_rx,
            cancel_tx: cancel_b_tx,
            cancel_rx: cancel_b_rx,
        },
    )
}

#[rquickjs::function]
fn create_channel<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let (first, second) = port_pair();
    let output = Array::new(ctx.clone())?;
    for (index, endpoint) in [first, second].into_iter().enumerate() {
        let id = endpoint.id;
        PORTS.with(|slot| {
            slot.borrow_mut().insert(
                id,
                PortSlot {
                    endpoint: Some(endpoint),
                    wait_task: None,
                },
            );
        });
        output.set(index, id as f64)?;
    }
    Ok(output)
}

fn port_endpoint<'js>(ctx: &Ctx<'js>, port_id: u64) -> Result<(Receiver<PortEvent>, Receiver<()>)> {
    PORTS.with(|slot| {
        let map = slot.borrow();
        let endpoint = map
            .get(&port_id)
            .and_then(|entry| entry.endpoint.as_ref())
            .ok_or_else(|| {
                throw_code(
                    ctx,
                    "ERR_INVALID_STATE",
                    "The MessagePort is detached or closed",
                )
            })?;
        Ok((endpoint.rx.clone(), endpoint.cancel_rx.clone()))
    })
}

#[rquickjs::function]
fn post_port<'js>(ctx: Ctx<'js>, port_id: f64, data: String) -> Result<()> {
    let sender = PORTS.with(|slot| {
        slot.borrow()
            .get(&(port_id as u64))
            .and_then(|entry| entry.endpoint.as_ref())
            .map(|endpoint| endpoint.tx.clone())
    });
    let Some(sender) = sender else {
        return Err(throw_code(
            &ctx,
            "ERR_INVALID_STATE",
            "The MessagePort is detached or closed",
        ));
    };
    let ports = TRANSFER_STAGE.with(|slot| std::mem::take(&mut *slot.borrow_mut()));
    if !ports.is_empty() {
        let _ = sender.try_send(PortEvent::Ports(ports));
    }
    // A closed peer is not an error for postMessage.
    let _ = sender.try_send(PortEvent::Message(data));
    Ok(())
}

#[rquickjs::function]
fn next_port_event<'js>(
    ctx: Ctx<'js>,
    port_id: f64,
    refed: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = port_id as u64;
    let (receiver, cancel) = port_endpoint(&ctx, id)?;
    let shared = super::shared(&ctx)?;
    let task_id = shared.event_loop.borrow_mut().spawn_task_with_ref(
        &ctx,
        resolve,
        reject,
        async move {
            loop {
                let received = select(Box::pin(receiver.recv()), Box::pin(cancel.recv())).await;
                match received {
                    Either::Left((Ok(PortEvent::Ports(ports)), _)) => {
                        store_ports(ports);
                    }
                    Either::Left((Ok(PortEvent::Message(data)), _)) => {
                        return port_event_delivery(PortEvent::Message(data));
                    }
                    Either::Left((Ok(PortEvent::Close), _)) => {
                        return port_event_delivery(PortEvent::Close);
                    }
                    Either::Left((Err(_), _)) => {
                        return port_event_delivery(PortEvent::Close);
                    }
                    Either::Right((_, _)) => return port_event_delivery(PortEvent::Close),
                }
            }
        },
        refed,
    )?;
    PORTS.with(|slot| {
        if let Some(entry) = slot.borrow_mut().get_mut(&id) {
            entry.wait_task = Some(task_id);
        }
    });
    Ok(())
}

#[rquickjs::function]
fn close_port(port_id: f64) {
    let endpoint = PORTS.with(|slot| slot.borrow_mut().remove(&(port_id as u64)));
    if let Some(endpoint) = endpoint.and_then(|entry| entry.endpoint) {
        // Stop the local receive task and tell the peer through the normal
        // ordered message channel.
        let _ = endpoint.cancel_tx.try_send(());
        let _ = endpoint.tx.try_send(PortEvent::Close);
    }
}

#[rquickjs::function]
fn detach_port<'js>(ctx: Ctx<'js>, port_id: f64, pump_active: bool) -> Result<f64> {
    let entry = PORTS.with(|slot| slot.borrow_mut().remove(&(port_id as u64)));
    let endpoint = entry.and_then(|entry| entry.endpoint).ok_or_else(|| {
        throw_code(
            &ctx,
            "ERR_INVALID_STATE",
            "The MessagePort is detached or closed",
        )
    })?;
    let id = endpoint.id;
    // Only stop an existing receive task. A cancellation left in the channel
    // of an unstarted port would immediately close the receiver after the
    // endpoint is transferred to another thread.
    if pump_active {
        let _ = endpoint.cancel_tx.try_send(());
    }
    TRANSFER_STAGE.with(|slot| slot.borrow_mut().push((id, endpoint)));
    Ok(id as f64)
}

#[rquickjs::function]
fn take_port<'js>(ctx: Ctx<'js>, port_id: f64) -> Result<f64> {
    let endpoint = RECEIVED_PORTS
        .with(|slot| slot.borrow_mut().remove(&(port_id as u64)))
        .ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_MISSING_TRANSFERABLE",
                "The transferred MessagePort was not delivered",
            )
        })?;
    let id = endpoint.id;
    PORTS.with(|slot| {
        slot.borrow_mut().insert(
            id,
            PortSlot {
                endpoint: Some(endpoint),
                wait_task: None,
            },
        );
    });
    Ok(id as f64)
}

#[rquickjs::function]
fn set_port_ref<'js>(ctx: Ctx<'js>, port_id: f64, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    PORTS.with(|slot| {
        if let Some(entry) = slot.borrow_mut().get_mut(&(port_id as u64)) {
            if let Some(task_id) = entry.wait_task {
                shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
            }
        }
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Worker side: parentPort
// ---------------------------------------------------------------------------

fn worker_context_event_sender<'js>(ctx: &Ctx<'js>) -> Result<Sender<WorkerEvent>> {
    WORKER_CONTEXT
        .with(|slot| slot.borrow().as_ref().map(|info| info.event_tx.clone()))
        .ok_or_else(|| {
            throw_code(
                ctx,
                "ERR_WORKER_NOT_RUNNING",
                "parentPort is only available inside a Worker",
            )
        })
}

#[rquickjs::function]
fn parent_post<'js>(ctx: Ctx<'js>, data: String) -> Result<()> {
    let ports = TRANSFER_STAGE.with(|slot| std::mem::take(&mut *slot.borrow_mut()));
    let sender = worker_context_event_sender(&ctx)?;
    if !ports.is_empty() {
        let _ = sender.try_send(WorkerEvent::Ports(ports));
    }
    let _ = sender.try_send(WorkerEvent::Message(data));
    Ok(())
}

#[rquickjs::function]
fn next_parent_event<'js>(
    ctx: Ctx<'js>,
    refed: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let (receiver, cancel) = WORKER_CONTEXT
        .with(|slot| {
            slot.borrow()
                .as_ref()
                .map(|info| (info.command_rx.clone(), info.parent_cancel_rx.clone()))
        })
        .ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_WORKER_NOT_RUNNING",
                "parentPort is only available inside a Worker",
            )
        })?;
    let shared = super::shared(&ctx)?;
    let task_id = shared.event_loop.borrow_mut().spawn_task_with_ref(
        &ctx,
        resolve,
        reject,
        async move {
            loop {
                match select(Box::pin(receiver.recv()), Box::pin(cancel.recv())).await {
                    Either::Left((Ok(WorkerCommand::Ports(ports)), _)) => store_ports(ports),
                    Either::Left((Ok(WorkerCommand::Message(data)), _)) => {
                        return port_event_delivery(PortEvent::Message(data));
                    }
                    Either::Left((Err(_), _)) => {
                        return port_event_delivery(PortEvent::Close);
                    }
                    Either::Right((_, _)) => return port_event_delivery(PortEvent::Close),
                }
            }
        },
        refed,
    )?;
    PARENT_WAIT_TASK.with(|slot| slot.set(task_id));
    Ok(())
}

#[rquickjs::function]
fn close_parent() {
    WORKER_CONTEXT.with(|slot| {
        if let Some(info) = slot.borrow().as_ref() {
            let _ = info.parent_cancel_tx.try_send(());
        }
    });
}

#[rquickjs::function]
fn set_parent_ref<'js>(ctx: Ctx<'js>, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let task_id = PARENT_WAIT_TASK.with(|slot| slot.get());
    if task_id != 0 {
        shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Synchronous receive, environment data and BroadcastChannel
// ---------------------------------------------------------------------------

#[rquickjs::function]
fn try_receive_port(ctx: Ctx<'_>, port_id: f64) -> Result<Option<String>> {
    let receiver = PORTS.with(|slot| {
        slot.borrow()
            .get(&(port_id as u64))
            .and_then(|entry| entry.endpoint.as_ref())
            .map(|endpoint| endpoint.rx.clone())
    });
    let Some(receiver) = receiver else {
        let _ = ctx;
        return Ok(None);
    };
    loop {
        match receiver.try_recv() {
            Ok(PortEvent::Ports(ports)) => store_ports(ports),
            Ok(PortEvent::Message(data)) => return Ok(Some(data)),
            Ok(PortEvent::Close) | Err(_) => return Ok(None),
        }
    }
}

#[rquickjs::function]
fn try_receive_parent() -> Result<Option<String>> {
    let receiver =
        WORKER_CONTEXT.with(|slot| slot.borrow().as_ref().map(|info| info.command_rx.clone()));
    let Some(receiver) = receiver else {
        return Ok(None);
    };
    loop {
        match receiver.try_recv() {
            Ok(WorkerCommand::Ports(ports)) => store_ports(ports),
            Ok(WorkerCommand::Message(data)) => return Ok(Some(data)),
            Err(_) => return Ok(None),
        }
    }
}

#[rquickjs::function]
fn set_environment_data(key: String, data: Option<String>) {
    let Ok(mut env) = ENVIRONMENT_DATA.lock() else {
        return;
    };
    match data {
        Some(value) => {
            env.insert(key, value);
        }
        None => {
            env.remove(&key);
        }
    }
}

#[rquickjs::function]
fn get_environment_data(key: String) -> Option<String> {
    ENVIRONMENT_DATA
        .lock()
        .ok()
        .and_then(|env| env.get(&key).cloned())
}

fn broadcast_close_delivery() -> TaskDelivery {
    TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())))
}

#[rquickjs::function]
fn create_broadcast<'js>(ctx: Ctx<'js>, name: String) -> Result<f64> {
    let id = NEXT_BROADCAST_ID.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = unbounded::<String>();
    let (cancel_tx, cancel_rx) = bounded::<()>(1);
    if let Ok(mut broadcasts) = BROADCASTS.lock() {
        broadcasts.push(BroadcastEndpoint {
            id,
            name: name.clone(),
            tx,
        });
    } else {
        return Err(throw_code(
            &ctx,
            "ERR_NANOJS_BROADCAST",
            "cannot register the BroadcastChannel",
        ));
    }
    BROADCASTS_LOCAL.with(|slot| {
        slot.borrow_mut().insert(
            id,
            BroadcastSlot {
                rx,
                cancel_tx,
                cancel_rx,
                wait_task: None,
            },
        );
    });
    Ok(id as f64)
}

#[rquickjs::function]
fn post_broadcast(id: f64, data: String) {
    let Ok(mut broadcasts) = BROADCASTS.lock() else {
        return;
    };
    let Some(name) = broadcasts
        .iter()
        .find(|endpoint| endpoint.id == (id as u64))
        .map(|endpoint| endpoint.name.clone())
    else {
        return;
    };
    let mut closed = Vec::new();
    for endpoint in broadcasts
        .iter()
        .filter(|endpoint| endpoint.name == name && endpoint.id != (id as u64))
    {
        if endpoint.tx.try_send(data.clone()).is_err() {
            closed.push(endpoint.id);
        }
    }
    if !closed.is_empty() {
        broadcasts.retain(|endpoint| !closed.contains(&endpoint.id));
    }
}

#[rquickjs::function]
fn next_broadcast_event<'js>(
    ctx: Ctx<'js>,
    id: f64,
    refed: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let (receiver, cancel) = BROADCASTS_LOCAL
        .with(|slot| {
            slot.borrow()
                .get(&(id as u64))
                .map(|entry| (entry.rx.clone(), entry.cancel_rx.clone()))
        })
        .ok_or_else(|| throw_code(&ctx, "ERR_INVALID_STATE", "The BroadcastChannel is closed"))?;
    let shared = super::shared(&ctx)?;
    let task_id = shared.event_loop.borrow_mut().spawn_task_with_ref(
        &ctx,
        resolve,
        reject,
        async move {
            match select(Box::pin(receiver.recv()), Box::pin(cancel.recv())).await {
                Either::Left((Ok(data), _)) => TaskDelivery::resolve(move |ctx| {
                    Ok(rquickjs::String::from_str(ctx.clone(), &data)?.into_value())
                }),
                Either::Left((Err(_), _)) | Either::Right((_, _)) => broadcast_close_delivery(),
            }
        },
        refed,
    )?;
    BROADCASTS_LOCAL.with(|slot| {
        if let Some(entry) = slot.borrow_mut().get_mut(&(id as u64)) {
            entry.wait_task = Some(task_id);
        }
    });
    Ok(())
}

#[rquickjs::function]
fn close_broadcast(id: f64) {
    let slot = BROADCASTS_LOCAL.with(|slot| slot.borrow_mut().remove(&(id as u64)));
    if let Some(slot) = slot {
        let _ = slot.cancel_tx.try_send(());
    }
    if let Ok(mut broadcasts) = BROADCASTS.lock() {
        broadcasts.retain(|endpoint| endpoint.id != (id as u64));
    }
}

#[rquickjs::function]
fn set_broadcast_ref<'js>(ctx: Ctx<'js>, id: f64, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    BROADCASTS_LOCAL.with(|slot| {
        if let Some(entry) = slot.borrow_mut().get_mut(&(id as u64)) {
            if let Some(task_id) = entry.wait_task {
                shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
            }
        }
    });
    Ok(())
}

#[rquickjs::function]
fn try_receive_broadcast(id: f64) -> Option<String> {
    BROADCASTS_LOCAL.with(|slot| {
        let slot = slot.borrow();
        let entry = slot.get(&(id as u64))?;
        entry.rx.try_recv().ok()
    })
}

// ---------------------------------------------------------------------------
// postMessageToThread
// ---------------------------------------------------------------------------

fn current_thread_id() -> u64 {
    WORKER_CONTEXT.with(|slot| slot.borrow().as_ref().map(|info| info.id).unwrap_or(0))
}

#[rquickjs::function]
fn next_thread_message<'js>(
    ctx: Ctx<'js>,
    refed: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let receiver = THREAD_INBOX
        .with(|slot| slot.borrow().clone())
        .ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_WORKER_MESSAGING_FAILED",
                "This thread has no worker message inbox",
            )
        })?;
    let shared = super::shared(&ctx)?;
    let task_id = shared.event_loop.borrow_mut().spawn_task_with_ref(
        &ctx,
        resolve,
        reject,
        async move {
            match receiver.recv().await {
                Ok(message) => TaskDelivery::resolve(move |ctx| {
                    let output = Object::new(ctx.clone())?;
                    output.set("source", message.source as f64)?;
                    output.set("data", message.data)?;
                    output.set("token", message.token as f64)?;
                    Ok(output.into_value())
                }),
                Err(_) => TaskDelivery::reject(|ctx| {
                    Err(throw_code(
                        ctx,
                        "ERR_WORKER_MESSAGING_FAILED",
                        "The thread message inbox is closed",
                    ))
                }),
            }
        },
        refed,
    )?;
    THREAD_WAIT_TASK.with(|slot| slot.set(task_id));
    Ok(())
}

#[rquickjs::function]
fn finish_thread_message(token: f64, code: Option<String>, message: Option<String>) {
    let sender = THREAD_ACKS
        .lock()
        .ok()
        .and_then(|mut acks| acks.remove(&(token as u64)));
    if let Some(sender) = sender {
        let _ = sender.try_send((code, message));
    }
}

#[rquickjs::function]
fn post_thread_message<'js>(
    ctx: Ctx<'js>,
    target: f64,
    data: String,
    resolve: Function<'js>,
    reject: Function<'js>,
    timeout_ms: f64,
) -> Result<()> {
    if !target.is_finite() || target < 0.0 || target.fract() != 0.0 {
        return Err(throw_code(
            &ctx,
            "ERR_INVALID_ARG_VALUE",
            "threadId must be a non-negative integer",
        ));
    }
    let source = current_thread_id();
    let target = target as u64;
    if source == target {
        return Err(throw_code(
            &ctx,
            "ERR_WORKER_MESSAGING_SAME_THREAD",
            "Cannot send a message to the current thread",
        ));
    }
    let route = THREAD_ROUTES
        .lock()
        .ok()
        .and_then(|routes| routes.get(&target).cloned())
        .ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_WORKER_MESSAGING_FAILED",
                "The destination thread is not available",
            )
        })?;
    let token = NEXT_THREAD_TOKEN.fetch_add(1, Ordering::SeqCst);
    let (ack_tx, ack_rx) = bounded::<(Option<String>, Option<String>)>(1);
    if let Ok(mut acks) = THREAD_ACKS.lock() {
        acks.insert(token, ack_tx);
    }
    if route
        .try_send(ThreadMessage {
            source,
            data,
            token,
        })
        .is_err()
    {
        if let Ok(mut acks) = THREAD_ACKS.lock() {
            acks.remove(&token);
        }
        return Err(throw_code(
            &ctx,
            "ERR_WORKER_MESSAGING_FAILED",
            "The destination thread is not available",
        ));
    }

    let shared = super::shared(&ctx)?;
    shared.event_loop.borrow_mut().spawn_task_with_ref(
        &ctx,
        resolve,
        reject,
        async move {
            let timeout = if timeout_ms.is_finite() && timeout_ms > 0.0 {
                Some(Duration::from_millis(timeout_ms.min(u32::MAX as f64) as u64))
            } else {
                None
            };
            let outcome = if let Some(duration) = timeout {
                match select(
                    Box::pin(ack_rx.recv()),
                    Box::pin(async_io::Timer::after(duration)),
                )
                .await
                {
                    Either::Left((result, _)) => Some(result),
                    Either::Right((_, _)) => None,
                }
            } else {
                Some(ack_rx.recv().await)
            };
            match outcome {
                Some(Ok((None, None))) => {
                    TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone())))
                }
                Some(Ok((code, message))) => {
                    let code = code.unwrap_or_else(|| String::from("ERR_WORKER_MESSAGING_ERRORED"));
                    let message = message.unwrap_or_else(|| {
                        String::from("The destination thread failed to process the message")
                    });
                    TaskDelivery::reject(move |ctx| {
                        let exception = Exception::from_message(ctx.clone(), &message)?;
                        exception.as_object().set("code", code)?;
                        Err(exception.throw())
                    })
                }
                Some(Err(_)) => TaskDelivery::reject(|ctx| {
                    Err(throw_code(
                        ctx,
                        "ERR_WORKER_MESSAGING_FAILED",
                        "The destination thread did not acknowledge the message",
                    ))
                }),
                None => {
                    if let Ok(mut acks) = THREAD_ACKS.lock() {
                        acks.remove(&token);
                    }
                    TaskDelivery::reject(move |ctx| {
                        Err(throw_code(
                            ctx,
                            "ERR_WORKER_MESSAGING_TIMEOUT",
                            format!("The message was not processed within {timeout_ms}ms"),
                        ))
                    })
                }
            }
        },
        true,
    )?;
    Ok(())
}

#[cfg(feature = "wasm")]
pub(crate) fn terminating() -> bool {
    WORKER_CONTEXT.with(|slot| {
        slot.borrow()
            .as_ref()
            .is_some_and(|info| info.terminate.load(Ordering::SeqCst))
    })
}
