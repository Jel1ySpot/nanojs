//! Real worker threads for `node:worker_threads`.
//!
//! Every `Worker` owns an operating-system thread. That thread constructs its
//! own `rquickjs::Runtime`/`Context` through [`crate::engine::Engine`] and runs
//! its own event loop, so JavaScript values never cross a thread boundary.
//! Only owned payloads and transferable resources cross the thread boundary.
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
//! * Dropping the registry terminates and joins this engine’s workers.
//!

mod control;
mod locks;
mod message;
pub(crate) mod metrics;
mod stdio;
use super::handle::{CancelToken, HandleTable};
use message::Payload;
use message::SharedValue;
use rquickjs::IntoJs;
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use async_channel::{bounded, unbounded, Receiver, Sender};
use futures_util::future::{select, Either};
use rquickjs::{Array, Ctx, Exception, Object, Result, Value};

use crate::engine::event_loop::TaskDelivery;
use crate::engine::{Engine, EngineOptions, Format};

// A root engine and the workers it creates share a routing domain. Distinct
// roots can each address their own main thread as 0, even on the same OS thread.
type Receipt = Sender<(Option<String>, Option<String>)>;
#[derive(Default)]
struct WorkerGroup {
    unmanaged: super::fs::handles::FileOwner,
    workers: AtomicU64,
    ports: AtomicU64,
    channels: AtomicU64,
    tokens: AtomicU64,
    locks: Mutex<locks::Table>,
    broadcasts: Mutex<Vec<BroadcastEndpoint>>,
    routes: Mutex<HashMap<u64, Sender<ThreadMessage>>>,
    receipts: Mutex<HashMap<u64, Receipt>>,
}

fn next(counter: &AtomicU64) -> u64 {
    counter.fetch_add(1, Ordering::Relaxed) + 1
}

/// BroadcastChannel endpoints registered by all live threads.
struct BroadcastEndpoint {
    id: u64,
    name: String,
    tx: Sender<Payload>,
}

/// Per-thread inbox used by `postMessageToThread`.
struct ThreadMessage {
    transfers: Vec<(u64, Transfer)>,
    source: u64,
    data: Payload,
    token: u64,
}

// Remove an outstanding receipt when its sending engine exits or the
// timeout wins. Successful delivery removes it in finish_thread_message.
struct PendingAck(u64, Arc<WorkerGroup>);
impl Drop for PendingAck {
    fn drop(&mut self) {
        if let Ok(mut acks) = self.1.receipts.lock() {
            acks.remove(&self.0);
        }
    }
}

/// Worker-to-parent notifications, in wire order.
enum WorkerEvent {
    Dependency(String),
    Output(bool, Vec<u8>),
    Thrown(String),
    Online,
    Ports(Vec<(u64, Transfer)>),
    Message(Payload),
    Error(String),
    Exit(i32),
}

/// Parent-to-worker commands, in wire order.
enum WorkerCommand {
    Ports(Vec<(u64, Transfer)>),
    Message(Payload),
}

enum PortEvent {
    Ports(Vec<(u64, Transfer)>),
    Message(Payload),
    Close,
}

/// One endpoint of a `MessageChannel` pair.
///
/// `tx` carries messages to the peer; `rx` carries messages from the peer.
/// `cancel` stops the local receive task without touching the peer.
struct PortEndpoint {
    peer: u64,
    id: u64,
    tx: Sender<PortEvent>,
    rx: Receiver<PortEvent>,
    cancel: CancelToken,
}

enum Transfer {
    File(std::fs::File),
    Port(PortEndpoint),
    Network(super::node_net::transfer::Moved),
}
struct WorkerState {
    clock: metrics::SharedClock,
    control: Sender<control::Request>,
    stdin: Option<Sender<Vec<u8>>>,
    command_tx: Sender<WorkerCommand>,
    events: Receiver<WorkerEvent>,
    terminate_tx: Sender<()>,
    terminate: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
    wait_task: Option<u64>,
}

#[derive(Default)]
struct StartupTransfers {
    files: Vec<std::fs::File>,
    shared: Vec<SharedValue>,
    ports: Vec<(u64, Transfer)>,
}

/// Per-thread state for a worker that receives messages from the parent.
#[derive(Clone)]
struct WorkerContext {
    clock: metrics::SharedClock,
    control: Receiver<control::Request>,
    shared_env: Option<Arc<Mutex<HashMap<String, String>>>>,
    stdin: Option<Receiver<Vec<u8>>>,
    eval: bool,
    track_fds: bool,
    inbox: Receiver<ThreadMessage>,
    process_env: HashMap<String, String>,
    group: Arc<WorkerGroup>,
    environment: HashMap<String, Payload>,
    id: u64,
    name: Option<String>,
    worker_data: Option<String>,
    transfers: Arc<Mutex<StartupTransfers>>,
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
    rx: Receiver<Payload>,
    cancel: CancelToken,
    wait_task: Option<u64>,
}

// Startup data contains no JavaScript values.
unsafe impl<'js> rquickjs::JsLifetime<'js> for WorkerContext {
    type Changed<'to> = Self;
}

#[derive(Default)]
struct Workers {
    shared_env: OnceCell<Arc<Mutex<HashMap<String, String>>>>,
    group: OnceCell<Arc<WorkerGroup>>,
    environment: RefCell<HashMap<String, Payload>>,
    route: RefCell<Option<Sender<ThreadMessage>>>,
    workers: RefCell<HandleTable<WorkerState>>,
    ports: RefCell<HandleTable<PortSlot>>,
    broadcasts_local: RefCell<HandleTable<BroadcastSlot>>,
    thread_inbox: RefCell<Option<Receiver<ThreadMessage>>>,
    transfer_stage: RefCell<Vec<(u64, Transfer)>>,
    received_ports: RefCell<HandleTable<Transfer>>,
    worker_context: RefCell<Option<WorkerContext>>,
    parent_wait_task: Cell<u64>,
}

impl Workers {
    fn group(&self) -> &Arc<WorkerGroup> {
        self.group.get_or_init(Default::default)
    }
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
    data: Option<Payload>,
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
        WorkerEvent::Output(stderr, bytes) => TaskDelivery::resolve(move |ctx| {
            let object = Object::new(ctx.clone())?;
            object.set("type", if stderr { "stderr" } else { "stdout" })?;
            object.set(
                "bytes",
                rquickjs::TypedArray::<u8>::new(ctx.clone(), bytes)?,
            )?;
            Ok(object.into_value())
        }),
        WorkerEvent::Dependency(file) => {
            TaskDelivery::resolve(move |ctx| event_value(ctx, "dependency", None, Some(file), None))
        }
        WorkerEvent::Thrown(error) => {
            TaskDelivery::resolve(move |ctx| event_value(ctx, "thrown", None, Some(error), None))
        }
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
            {
                super::state::<Workers>(&ctx)
                    .workers
                    .borrow_mut()
                    .remove(&worker_id);
            };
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

fn store_ports(owner: &Workers, ports: Vec<(u64, Transfer)>) {
    if ports.is_empty() {
        return;
    }
    {
        let mut map = owner.received_ports.borrow_mut();
        for (id, endpoint) in ports {
            map.insert(id, endpoint);
        }
    }
}

impl Drop for Workers {
    fn drop(&mut self) {
        let mut handles = Vec::new();
        for (_, mut state) in self.workers.get_mut().drain() {
            state.terminate.store(true, Ordering::SeqCst);
            let _ = state.terminate_tx.try_send(());
            if let Some(join) = state.join.take() {
                handles.push(join);
            }
        }
        let group = self.group().clone();
        let owner = self
            .worker_context
            .get_mut()
            .as_ref()
            .map_or(0, |info| info.id);
        group.locks.lock().unwrap().disconnect(owner);
        let local_broadcasts = self.broadcasts_local.get_mut();
        if let Ok(mut broadcasts) = group.broadcasts.lock() {
            broadcasts.retain(|endpoint| !local_broadcasts.contains_key(&endpoint.id));
        }
        if let Some(route) = self.route.get_mut().take() {
            if let Ok(mut routes) = group.routes.lock() {
                let id = self
                    .worker_context
                    .get_mut()
                    .as_ref()
                    .map_or(0, |info| info.id);
                if routes.get(&id).is_some_and(|tx| tx.same_channel(&route)) {
                    routes.remove(&id);
                }
            }
        }
        for handle in handles {
            let _ = handle.join();
        }
    }
}

pub(crate) fn process_env(ctx: &Ctx) -> Option<HashMap<String, String>> {
    ctx.userdata::<WorkerContext>()
        .map(|v| v.process_env.clone())
}
pub(crate) fn unmanaged_files(ctx: &Ctx) -> Arc<()> {
    super::state::<Workers>(ctx).group().unmanaged.0.clone()
}
pub(crate) fn eval_script(ctx: &Ctx) -> bool {
    ctx.userdata::<WorkerContext>()
        .is_some_and(|info| info.eval)
}
pub(crate) fn is_worker(ctx: &Ctx) -> bool {
    ctx.userdata::<WorkerContext>().is_some()
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let context = ctx.userdata::<WorkerContext>().map(|data| (*data).clone());
    super::state::<Workers>(ctx)
        .worker_context
        .replace(context.clone());
    let owner = super::state::<Workers>(ctx);
    if let Some(info) = &context {
        owner.group.set(info.group.clone()).map_err(|_| {
            Exception::throw_internal(ctx, "worker routing was already initialized")
        })?;
        owner.environment.replace(info.environment.clone());
    }
    let current_id = context.as_ref().map(|info| info.id).unwrap_or(0);
    let thread_rx = if let Some(info) = &context {
        info.inbox.clone()
    } else {
        let (thread_tx, thread_rx) = unbounded::<ThreadMessage>();
        if let Ok(mut routes) = owner.group().routes.lock() {
            super::state::<Workers>(ctx)
                .route
                .replace(Some(thread_tx.clone()));
            routes.insert(current_id, thread_tx);
        }
        thread_rx
    };
    *owner.thread_inbox.borrow_mut() = Some(thread_rx);

    let bridge = Object::new(ctx.clone())?;
    locks::install(&bridge)?;
    bridge.set("worker_mode", context.is_some())?;
    if let Some(heap) = super::shared(ctx)?.worker_heap.get() {
        bridge.set("heapLimitMb", heap.megabytes())?;
    }

    if let Some(info) = &context {
        bridge.set("worker_thread_id", info.id as f64)?;
        bridge.set("eval", info.eval)?;
        bridge.set("trackFds", info.track_fds)?;
        if let Some(env) = &info.shared_env {
            owner
                .shared_env
                .set(env.clone())
                .map_err(|_| Exception::throw_internal(ctx, "Environment already installed"))?;
            bridge.set("shareEnv", true)?;
        }
        bridge.set("hasStdin", info.stdin.is_some())?;
        super::shared(ctx)?.event_loop.borrow_mut().worker_clock = Some(info.clock.clone());
        bridge.set("readControl", control::js_read_control)?;
        bridge.set("readStdin", stdio::js_read_stdin)?;
        bridge.set("output", stdio::js_output)?;
        bridge.set("reportError", stdio::js_report_error)?;
        match &info.name {
            Some(name) => bridge.set("worker_name", name.clone())?,
            None => bridge.set("worker_name", Value::new_null(ctx.clone()))?,
        }
        match &info.worker_data {
            Some(data) => bridge.set("worker_data", data.clone())?,
            None => bridge.set("worker_data", Value::new_null(ctx.clone()))?,
        }

        let transfers =
            std::mem::take(&mut *info.transfers.lock().unwrap_or_else(|e| e.into_inner()));
        store_ports(&owner, transfers.ports);
        let files = Array::new(ctx.clone())?;
        for (index, file) in transfers.files.into_iter().enumerate() {
            files.set(index, super::fs::handles::register(ctx, "", file)?)?;
        }
        bridge.set("workerFiles", files)?;
        let shared = Array::new(ctx.clone())?;
        for (index, buffer) in transfers.shared.into_iter().enumerate() {
            shared.set(index, buffer.attach(ctx)?)?;
        }
        bridge.set("workerBuffers", shared)?;
        super::node_vm::set_worker_interrupt(ctx, info.terminate.clone());

        // Wake a worker blocked in its event loop. The task is unreferenced so
        // it never delays a worker that has otherwise finished.
        if let Some(terminate_rx) = info.terminate_rx.clone() {
            let shared_state = std::rc::Rc::downgrade(&super::shared(ctx)?);
            super::promise::spawn_promise(ctx, false, async move {
                let _ = terminate_rx.recv().await;
                if let Some(shared) = shared_state.upgrade() {
                    shared.exiting.set(true);
                }
                TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone())))
            })?;
        }
    }
    bridge.set("writeStdin", stdio::js_write_stdin)?;
    bridge.set("workerStats", metrics::js_stats)?;
    bridge.set("control", control::js_control)?;
    bridge.set("envGet", js_env_get)?;
    bridge.set("envKeys", js_env_keys)?;
    bridge.set("envSet", js_env_set)?;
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
    bridge.set("resetPortWait", js_reset_port_wait)?;
    bridge.set("takePort", js_take_port)?;
    bridge.set("stageFiles", message::js_stage_files)?;
    bridge.set("takeFile", message::js_take_file)?;
    bridge.set("discardTransfers", js_discard_transfers)?;
    bridge.set("moveNetwork", js_move_network)?;
    bridge.set("takeNetwork", js_take_network)?;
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
    Ok(bridge)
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
        if !filename.starts_with("./")
            && !filename.starts_with("../")
            && !(cfg!(windows) && (filename.starts_with(".\\") || filename.starts_with("..\\")))
        {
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
    if let Ok(canonical) = dunce::canonicalize(&path) {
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
    descriptors: Vec<u32>,
    buffers: Vec<Value<'js>>,
    process_env: HashMap<String, String>,
    flags: Option<Vec<String>>,
    stdin: bool,
    module_source: Option<String>,
    share_env: bool,
    format_error: Option<String>,
    track_fds: bool,
    memory_mb: Option<u32>,
) -> Result<f64> {
    let (mut entry, source) = if let Some(code) = module_source {
        (PathBuf::from("[worker data].mjs"), Some(code))
    } else if eval == Some(true) {
        let entry = if crate::cjs_exports::scan(&filename).module_syntax {
            "[worker eval].mjs"
        } else {
            "[worker eval]"
        };
        (PathBuf::from(entry), Some(filename))
    } else {
        (resolve_worker_path(&ctx, &filename)?, None)
    };

    let program = super::shared(&ctx)?.argv[0].clone();

    let owner = super::state::<Workers>(&ctx);
    let group = owner.group().clone();
    let environment = owner.environment.borrow().clone();
    let mut startup = ctx
        .userdata::<crate::engine::Startup>()
        .map(|s| (*s).clone())
        .unwrap_or_default();
    startup.inline_builtins = false;
    startup.inline_args.clear();
    startup.inline_source = None;
    startup.internal_loader = false;
    startup.diagnostics.abort_on_uncaught_exception = false;
    startup.preserve_symlinks |= process_env
        .get("NODE_PRESERVE_SYMLINKS")
        .is_some_and(|v| v == "1");
    if flags.is_some() {
        startup.conditions.clear();
    }
    // The child snapshot is authoritative, including a removed NODE_OPTIONS
    // or a nested worker restoring the host value.
    let options = process_env.get("NODE_OPTIONS");
    if flags.is_some() {
        startup.explicit_diagnostics.clear();
    }
    if options != startup.node_options.as_ref() || flags.is_some() {
        // Replacing execArgv must preserve diagnostics from unchanged NODE_OPTIONS.
        let inherited_env = if options == startup.node_options.as_ref() {
            crate::engine::node_options::split(options.map(String::as_str).unwrap_or(""))
                .map_err(|message| throw_code(&ctx, "ERR_WORKER_INVALID_EXEC_ARGV", message))?
        } else {
            Vec::new()
        };
        let explicit = |key: &str| {
            startup
                .explicit_diagnostics
                .iter()
                .chain(&inherited_env)
                .any(|v| v == key)
        };
        startup.diagnostics.trace_exit = explicit("--trace-exit");
        startup.diagnostics.trace_warnings = explicit("--trace-warnings");
        startup.diagnostics.no_warnings = explicit("--no-warnings");
        startup.diagnostics.zero_fill_buffers = explicit("--zero-fill-buffers");
        startup.diagnostics.pending_deprecation = explicit("--pending-deprecation");
        startup.diagnostics.enable_source_maps = explicit("--enable-source-maps");
    }
    if options != startup.node_options.as_ref() {
        startup.node_options = options.cloned();
        startup.env_conditions.clear();
        let options = options.map(String::as_str).unwrap_or("");
        let invalid = |message: String| throw_code(&ctx, "ERR_WORKER_INVALID_EXEC_ARGV", message);
        let mut options = crate::engine::node_options::split(options)
            .map_err(invalid)?
            .into_iter();
        while let Some(flag) = options.next() {
            match flag.as_str() {
                "-C" | "--conditions" => startup.env_conditions.push(
                    options
                        .next()
                        .ok_or_else(|| invalid(format!("Missing argument for {flag}")))?,
                ),
                _ if flag.starts_with("--conditions=") => startup
                    .env_conditions
                    .push(flag["--conditions=".len()..].into()),
                "--trace-exit" => startup.diagnostics.trace_exit = true,
                "--trace-warnings" => startup.diagnostics.trace_warnings = true,
                "--no-warnings" => startup.diagnostics.no_warnings = true,
                "--zero-fill-buffers" => startup.diagnostics.zero_fill_buffers = true,
                "--pending-deprecation" => startup.diagnostics.pending_deprecation = true,
                "--enable-source-maps" => startup.diagnostics.enable_source_maps = true,
                _ => {
                    return Err(invalid(format!(
                        "{flag} is not supported in worker NODE_OPTIONS"
                    )))
                }
            }
        }
    }
    let mut snapshots = 0;
    if let Some(flags) = flags {
        let mut flags = flags;
        if let Some(end) = flags.iter().position(|flag| flag == "--") {
            flags.truncate(end);
        }
        startup.require.clear();
        startup.import.clear();
        startup.frozen_intrinsics = false;
        startup.sqlite = None;
        startup.network.system_ca = None;
        startup.network.openssl_ca = false;
        startup.explicit_diagnostics.extend(
            flags
                .iter()
                .filter(|flag| {
                    crate::engine::node_options::WORKER_DIAGNOSTICS.contains(&flag.as_str())
                })
                .cloned(),
        );
        let mut flags = flags.into_iter();
        while let Some(flag) = flags.next() {
            match flag.as_str() {
                _ if flag.starts_with("--heapsnapshot-near-heap-limit=") => {
                    snapshots = flag.split_once('=').unwrap().1.parse::<u32>().ok()
                        .filter(|_| memory_mb.is_some()).ok_or_else(|| throw_code(&ctx,
                            "ERR_WORKER_INVALID_EXEC_ARGV", "Near-limit snapshots require a worker heap limit and a non-negative count"))?;
                }
                "--frozen-intrinsics" => startup.frozen_intrinsics = true,
                "--experimental-sqlite" => startup.sqlite = Some(true),
                "--no-experimental-sqlite" => startup.sqlite = Some(false),
                "--input-type=module" if eval == Some(true) => {
                    entry = PathBuf::from("[worker eval].mjs")
                }
                "--input-type=commonjs" if eval == Some(true) => {
                    entry = PathBuf::from("[worker eval]")
                }
                "--no-warnings" => startup.diagnostics.no_warnings = true,
                "--zero-fill-buffers" => startup.diagnostics.zero_fill_buffers = true,
                "--pending-deprecation" => startup.diagnostics.pending_deprecation = true,
                "--trace-warnings" => startup.diagnostics.trace_warnings = true,
                "--trace-exit" => startup.diagnostics.trace_exit = true,
                "--preserve-symlinks" => startup.preserve_symlinks = true,
                "--no-experimental-require-module" => startup.no_require_module = true,
                "--no-addons" => startup.no_addons = true,
                "--enable-source-maps" => startup.diagnostics.enable_source_maps = true,
                _ if flag.starts_with("--conditions=") => startup
                    .conditions
                    .push(flag["--conditions=".len()..].into()),
                "--import" | "--require" | "-r" | "--conditions" | "-C" => {
                    let Some(name) = flags.next() else {
                        return Err(throw_code(
                            &ctx,
                            "ERR_WORKER_INVALID_EXEC_ARGV",
                            format!("Missing argument for {flag}"),
                        ));
                    };
                    if flag == "--conditions" || flag == "-C" {
                        startup.conditions.push(name);
                    } else if flag == "--import" {
                        startup.import.push(name);
                    } else {
                        startup.require.push(name);
                    }
                }
                _ if flag.starts_with("--disable-warning=") => startup
                    .diagnostics
                    .disable_warning
                    .push(flag["--disable-warning=".len()..].into()),
                "--disable-proto=throw" | "--disable-proto=delete" => {
                    startup.disable_proto = Some(flag["--disable-proto=".len()..].to_owned())
                }
                "--use-system-ca" => startup.network.system_ca = Some(true),
                "--no-use-system-ca" => startup.network.system_ca = Some(false),
                "--use-openssl-ca" => startup.network.openssl_ca = true,
                "--use-bundled-ca" => startup.network.openssl_ca = false,
                _ => {
                    return Err(throw_code(
                        &ctx,
                        "ERR_WORKER_INVALID_EXEC_ARGV",
                        format!("Initiated Worker with invalid execArgv flags: {flag}"),
                    ))
                }
            }
        }
    }
    if startup.network.system_ca.is_none() {
        startup.network.system_ca = Some(
            process_env
                .get("NODE_USE_SYSTEM_CA")
                .is_some_and(|s| s == "1"),
        );
    }
    let id = next(&group.workers);
    let (command_tx, command_rx) = unbounded::<WorkerCommand>();
    let (event_tx, event_rx) = unbounded::<WorkerEvent>();
    let (terminate_tx, terminate_rx) = bounded::<()>(1);
    let (parent_cancel_tx, parent_cancel_rx) = bounded::<()>(1);
    let terminate = Arc::new(AtomicBool::new(false));

    let transfers = StartupTransfers {
        files: descriptors
            .into_iter()
            .map(|fd| {
                super::fs::handles::duplicate(fd)
                    .map_err(|_| Exception::throw_type(&ctx, "Invalid file descriptor"))
            })
            .collect::<Result<_>>()?,
        shared: buffers
            .into_iter()
            .map(|value| SharedValue::capture(&ctx, value))
            .collect::<Result<_>>()?,
        ports: std::mem::take(&mut *owner.transfer_stage.borrow_mut()),
    };
    let shared_env = share_env.then(|| {
        owner
            .shared_env
            .get_or_init(|| Arc::new(Mutex::new(process_env.clone())))
            .clone()
    });
    let (stdin_tx, stdin_rx) = if stdin {
        let (tx, rx) = unbounded();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    let (route, inbox) = unbounded();
    group
        .routes
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, route);
    let clock = metrics::SharedClock::default();
    let thread_clock = clock.clone();
    let (control, control_rx) = unbounded();
    let thread_terminate = terminate.clone();
    let thread_name = format!("nanojs-worker-{id}");
    let command_rx_for_thread = command_rx.clone();
    let event_tx_for_thread = event_tx.clone();
    let builder = std::thread::Builder::new().name(thread_name);
    #[cfg(windows)]
    let builder = builder.stack_size(8 * 1024 * 1024);
    let njc = crate::engine::bytecode::DiskModules::inherit(&ctx);
    let packages = ctx
        .userdata::<crate::engine::packages::Packages>()
        .map(|p| (*p).clone());
    let handle = builder
        .spawn(move || {
            worker_main(
                group.clone(),
                track_fds, memory_mb, snapshots, thread_clock,
                control_rx,
                format_error,
                shared_env,
                stdin_rx,
                inbox,
                process_env,
                startup,
                packages,
                njc,
                environment,
                id,
                entry,
                source,
                program,
                argv,
                worker_data,
                transfers,
                name,
                command_rx_for_thread,
                event_tx_for_thread,
                terminate_rx,
                parent_cancel_tx,
                parent_cancel_rx,
                thread_terminate,
            );
            group
                .routes
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
        })
        .map_err(|error| {
            owner.group().routes.lock().unwrap_or_else(|e|e.into_inner()).remove(&id);
            let failure=serde_json::json!({"type":"error","name":"Error","code":"ERR_WORKER_INIT_FAILED","message":format!("cannot start worker thread: {error}")});
            let _=event_tx.try_send(WorkerEvent::Thrown(failure.to_string()));
            let _=event_tx.try_send(WorkerEvent::Exit(1));
        }).ok();

    {
        super::state::<Workers>(&ctx).workers.borrow_mut().insert(
            id,
            WorkerState {
                clock,
                control,
                stdin: stdin_tx,
                command_tx,
                events: event_rx,
                terminate_tx,
                terminate,
                join: handle,
                wait_task: None,
            },
        );
    };
    Ok(id as f64)
}

#[allow(clippy::too_many_arguments)]
fn worker_main(
    group: Arc<WorkerGroup>,
    track_fds: bool,
    memory_mb: Option<u32>,
    snapshots: u32,
    clock: metrics::SharedClock,
    control: Receiver<control::Request>,
    format_error: Option<String>,
    shared_env: Option<Arc<Mutex<HashMap<String, String>>>>,
    stdin: Option<Receiver<Vec<u8>>>,
    inbox: Receiver<ThreadMessage>,
    process_env: HashMap<String, String>,
    startup: crate::engine::Startup,
    packages: Option<crate::engine::packages::Packages>,
    njc: Option<crate::engine::bytecode::DiskModules>,
    environment: HashMap<String, Payload>,
    id: u64,
    entry: PathBuf,
    source: Option<String>,
    program: String,
    argv: Vec<String>,
    worker_data: Option<String>,
    transfers: StartupTransfers,
    name: Option<String>,
    command_rx: Receiver<WorkerCommand>,
    event_tx: Sender<WorkerEvent>,
    terminate_rx: Receiver<()>,
    parent_cancel_tx: Sender<()>,
    parent_cancel_rx: Receiver<()>,
    terminate: Arc<AtomicBool>,
) {
    let context = WorkerContext {
        track_fds,
        clock,
        control,
        shared_env,
        stdin,
        eval: source.is_some() && format_for(&entry) == Format::Cjs,
        inbox,
        group,
        process_env,
        environment,
        id,
        name,
        worker_data,
        transfers: Arc::new(Mutex::new(transfers)),
        command_rx,
        event_tx: event_tx.clone(),
        terminate: terminate.clone(),
        terminate_rx: Some(terminate_rx),
        parent_cancel_tx,
        parent_cancel_rx,
    };

    // Node emits `online` when the worker thread is running, before the
    // entry module is resolved or evaluated. A missing script therefore
    // still produces online -> error -> exit.
    let _ = event_tx.send_blocking(WorkerEvent::Online);

    let exhausted = Rc::new(Cell::new(false));
    let result = catch_unwind(AssertUnwindSafe(|| {
        if let Some(message) = format_error {
            let error = serde_json::json!({"type":"error","name":"RangeError","code":"ERR_UNKNOWN_MODULE_FORMAT","message":message});
            let _ = event_tx.try_send(WorkerEvent::Thrown(error.to_string()));
            return Ok(1);
        }
        if source.is_none() && !entry.exists() {
            return Err(format!("Cannot find module '{}'", entry.display()));
        }
        let format = format_for(&entry);
        let options = EngineOptions {
            entry,
            args: argv,
            format,
            program,
        };
        let engine = match source {
            Some(code) => Engine::from_source(options, code),
            None if options.entry.extension().is_some_and(|ext| ext == "js") => {
                Engine::new(options).and_then(Engine::detect_entry_format)
            }
            None => Engine::new(options),
        }
        .map_err(|error| error.message().to_string())?;
        let engine = match njc {
            Some(njc) => engine.with_userdata(njc).map_err(|e| e.to_string())?,
            None => engine,
        };
        let engine = match packages {
            Some(pkgs) => engine.with_userdata(pkgs).map_err(|e| e.to_string())?,
            None => engine,
        };
        if let Some(mb) = memory_mb {
            engine.limit_worker_heap(mb, snapshots, exhausted.clone())?;
        }
        engine
            .with_userdata(startup)
            .map_err(|e| e.to_string())?
            .with_userdata(context)
            .map_err(|error| error.message().to_string())?
            .run()
            .map(|outcome| outcome.exit_code)
            .map_err(|error| error.message().to_string())
    }));

    let terminated = terminate.load(Ordering::SeqCst);
    let exit_code = if exhausted.get() && !terminated {
        let failure = serde_json::json!({"type":"error", "name":"Error", "code":"ERR_WORKER_OUT_OF_MEMORY", "message":"Worker terminated due to reaching memory limit: JS heap out of memory"});
        let _ = event_tx.send_blocking(WorkerEvent::Thrown(failure.to_string()));
        1
    } else {
        match result {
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
        }
    };
    let _ = event_tx.send_blocking(WorkerEvent::Exit(exit_code));
}

// ---------------------------------------------------------------------------
// Parent side: Worker
// ---------------------------------------------------------------------------

#[rquickjs::function]
fn post_worker<'js>(ctx: Ctx<'js>, worker_id: f64, data: Payload) -> Result<()> {
    let ports = std::mem::take(&mut *super::state::<Workers>(&ctx).transfer_stage.borrow_mut());
    let sender = {
        super::state::<Workers>(&ctx)
            .workers
            .borrow()
            .get(&(worker_id as u64))
            .map(|state| state.command_tx.clone())
    };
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
) -> Result<rquickjs::Promise<'js>> {
    let owner = super::state::<Workers>(&ctx);
    let id = worker_id as u64;
    let receiver = {
        let map = owner.workers.borrow();
        let state = map.get(&id).ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_WORKER_NOT_RUNNING",
                "The worker is no longer running",
            )
        })?;
        state.events.clone()
    };

    let (promise, task_id) = super::promise::spawn_tracked(&ctx, refed, async move {
        loop {
            match receiver.recv().await {
                Ok(WorkerEvent::Ports(ports)) => store_ports(&owner, ports),
                Ok(event) => return worker_event_delivery(id, event),
                Err(_) => {
                    // The channel closed without an Exit record (for
                    // example a panic while sending it). Report a normal
                    // failure exit instead of hanging the pump.
                    return worker_event_delivery(id, WorkerEvent::Exit(1));
                }
            }
        }
    })?;
    {
        if let Some(state) = super::state::<Workers>(&ctx)
            .workers
            .borrow_mut()
            .get_mut(&id)
        {
            state.wait_task = Some(task_id);
        }
    };
    Ok(promise)
}

#[rquickjs::function]
fn terminate_worker(ctx: Ctx<'_>, worker_id: f64) {
    {
        if let Some(state) = super::state::<Workers>(&ctx)
            .workers
            .borrow()
            .get(&(worker_id as u64))
        {
            state.terminate.store(true, Ordering::SeqCst);
            let _ = state.terminate_tx.try_send(());
        }
    };
}

#[rquickjs::function]
fn set_worker_ref<'js>(ctx: Ctx<'js>, worker_id: f64, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    {
        if let Some(state) = super::state::<Workers>(&ctx)
            .workers
            .borrow_mut()
            .get_mut(&(worker_id as u64))
        {
            if let Some(task_id) = state.wait_task {
                shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
            }
        }
    };
    Ok(())
}

// ---------------------------------------------------------------------------
// MessagePort
// ---------------------------------------------------------------------------

fn port_pair(group: &WorkerGroup) -> (PortEndpoint, PortEndpoint) {
    let (a_tx, a_rx) = unbounded::<PortEvent>();
    let (b_tx, b_rx) = unbounded::<PortEvent>();
    let a = next(&group.ports);
    let b = next(&group.ports);
    (
        PortEndpoint {
            id: a,
            peer: b,
            tx: a_tx,
            rx: b_rx,
            cancel: CancelToken::new(),
        },
        PortEndpoint {
            id: b,
            peer: a,
            tx: b_tx,
            rx: a_rx,
            cancel: CancelToken::new(),
        },
    )
}

#[rquickjs::function]
fn create_channel<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let (first, second) = port_pair(super::state::<Workers>(&ctx).group());
    let output = Array::new(ctx.clone())?;
    for (index, endpoint) in [first, second].into_iter().enumerate() {
        let id = endpoint.id;
        {
            super::state::<Workers>(&ctx).ports.borrow_mut().insert(
                id,
                PortSlot {
                    endpoint: Some(endpoint),
                    wait_task: None,
                },
            );
        };
        output.set(index, id as f64)?;
    }
    Ok(output)
}

fn port_endpoint<'js>(ctx: &Ctx<'js>, port_id: u64) -> Result<(Receiver<PortEvent>, Receiver<()>)> {
    {
        let storage = super::state::<Workers>(ctx);
        let map = storage.ports.borrow();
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
        Ok((endpoint.rx.clone(), endpoint.cancel.rx.clone()))
    }
}

#[rquickjs::function]
fn discard_transfers(ctx: Ctx<'_>) {
    super::state::<Workers>(&ctx)
        .transfer_stage
        .borrow_mut()
        .clear();
}

#[rquickjs::function]
fn post_port<'js>(ctx: Ctx<'js>, port_id: f64, data: Payload) -> Result<bool> {
    let sender = {
        super::state::<Workers>(&ctx)
            .ports
            .borrow()
            .get(&(port_id as u64))
            .and_then(|entry| entry.endpoint.as_ref())
            .map(|endpoint| (endpoint.tx.clone(), endpoint.peer))
    };
    let Some((sender, peer)) = sender else {
        return Err(throw_code(
            &ctx,
            "ERR_INVALID_STATE",
            "The MessagePort is detached or closed",
        ));
    };
    let ports = std::mem::take(&mut *super::state::<Workers>(&ctx).transfer_stage.borrow_mut());
    if ports.iter().any(|(id, _)| *id == peer) {
        return Ok(false);
    }
    if !ports.is_empty() {
        let _ = sender.try_send(PortEvent::Ports(ports));
    }
    // A closed peer is not an error for postMessage.
    let _ = sender.try_send(PortEvent::Message(data));
    Ok(true)
}

#[rquickjs::function]
fn next_port_event<'js>(
    ctx: Ctx<'js>,
    port_id: f64,
    refed: bool,
) -> Result<rquickjs::Promise<'js>> {
    let owner = super::state::<Workers>(&ctx);
    let id = port_id as u64;
    let (receiver, cancel) = port_endpoint(&ctx, id)?;
    let (promise, task_id) = super::promise::spawn_tracked(&ctx, refed, async move {
        loop {
            // A transferred endpoint can have both a pending message and a
            // cancelled wait. Leave that message queued for the new owner.
            match select(Box::pin(cancel.recv()), Box::pin(receiver.recv())).await {
                Either::Left(_) | Either::Right((Err(_), _)) => {
                    return port_event_delivery(PortEvent::Close);
                }
                Either::Right((Ok(PortEvent::Ports(ports)), _)) => store_ports(&owner, ports),
                Either::Right((Ok(event), _)) => return port_event_delivery(event),
            }
        }
    })?;
    {
        if let Some(entry) = super::state::<Workers>(&ctx)
            .ports
            .borrow_mut()
            .get_mut(&id)
        {
            entry.wait_task = Some(task_id);
        }
    };
    Ok(promise)
}

#[rquickjs::function]
fn close_port(ctx: Ctx<'_>, port_id: f64) {
    let endpoint = super::state::<Workers>(&ctx)
        .ports
        .borrow_mut()
        .remove(&(port_id as u64));
    if let Some(endpoint) = endpoint.and_then(|entry| entry.endpoint) {
        // Stop the local receive task and tell the peer through the normal
        // ordered message channel.
        let _ = endpoint.cancel.tx.try_send(());
        let _ = endpoint.tx.try_send(PortEvent::Close);
    }
}

// A transferred port retains its receive queue but starts with no listener.
// Cancel the old owner's wait independently of the new endpoint's waits.
#[rquickjs::function]
fn reset_port_wait(ctx: Ctx<'_>, port_id: f64) {
    let owner = super::state::<Workers>(&ctx);
    let mut ports = owner.ports.borrow_mut();
    if let Some(slot) = ports.get_mut(&(port_id as u64)) {
        slot.wait_task = None;
        if let Some(endpoint) = &mut slot.endpoint {
            let _ = endpoint.cancel.tx.try_send(());
            endpoint.cancel = CancelToken::new();
        }
    }
}

#[rquickjs::function]
fn detach_port<'js>(ctx: Ctx<'js>, port_id: f64, pump_active: bool) -> Result<f64> {
    let entry = super::state::<Workers>(&ctx)
        .ports
        .borrow_mut()
        .remove(&(port_id as u64));
    let mut endpoint = entry.and_then(|entry| entry.endpoint).ok_or_else(|| {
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
        let _ = endpoint.cancel.tx.try_send(());
        endpoint.cancel = CancelToken::new();
    }
    super::state::<Workers>(&ctx)
        .transfer_stage
        .borrow_mut()
        .push((id, Transfer::Port(endpoint)));
    Ok(id as f64)
}

#[rquickjs::function]
fn move_network(ctx: Ctx<'_>, kind: String, handle: u64) -> Result<u64> {
    let owner = super::state::<Workers>(&ctx);
    let token = next(&owner.group().ports);
    let moved = super::node_net::transfer::take_handle(&ctx, &kind, handle)?;
    owner
        .transfer_stage
        .borrow_mut()
        .push((token, Transfer::Network(moved)));
    Ok(token)
}
#[rquickjs::function]
fn take_network<'js>(ctx: Ctx<'js>, token: u64) -> Result<Object<'js>> {
    let Some(Transfer::Network(moved)) = super::state::<Workers>(&ctx)
        .received_ports
        .borrow_mut()
        .remove(&token)
    else {
        return Err(Exception::throw_type(&ctx, "missing transferred socket"));
    };
    super::node_net::transfer::received(&ctx, moved)
}
#[rquickjs::function]
fn take_port<'js>(ctx: Ctx<'js>, port_id: f64) -> Result<f64> {
    let endpoint = super::state::<Workers>(&ctx)
        .received_ports
        .borrow_mut()
        .remove(&(port_id as u64))
        .ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_MISSING_TRANSFERABLE",
                "The transferred MessagePort was not delivered",
            )
        })?;
    let Transfer::Port(endpoint) = endpoint else {
        return Err(Exception::throw_type(&ctx, "expected a MessagePort"));
    };
    let id = endpoint.id;
    {
        super::state::<Workers>(&ctx).ports.borrow_mut().insert(
            id,
            PortSlot {
                endpoint: Some(endpoint),
                wait_task: None,
            },
        );
    };
    Ok(id as f64)
}

#[rquickjs::function]
fn set_port_ref<'js>(ctx: Ctx<'js>, port_id: f64, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    {
        if let Some(entry) = super::state::<Workers>(&ctx)
            .ports
            .borrow_mut()
            .get_mut(&(port_id as u64))
        {
            if let Some(task_id) = entry.wait_task {
                shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
            }
        }
    };
    Ok(())
}

// ---------------------------------------------------------------------------
// Worker side: parentPort
// ---------------------------------------------------------------------------

fn worker_context_event_sender<'js>(ctx: &Ctx<'js>) -> Result<Sender<WorkerEvent>> {
    ctx.userdata::<WorkerContext>()
        .map(|info| info.event_tx.clone())
        .ok_or_else(|| {
            throw_code(
                ctx,
                "ERR_WORKER_NOT_RUNNING",
                "parentPort is only available inside a Worker",
            )
        })
}

#[rquickjs::function]
pub(super) fn report_dependency(ctx: Ctx<'_>, file: String) -> Result<()> {
    let sender = worker_context_event_sender(&ctx)?;
    let _ = sender.try_send(WorkerEvent::Dependency(file));
    Ok(())
}
#[rquickjs::function]
fn parent_post<'js>(ctx: Ctx<'js>, data: Payload) -> Result<()> {
    let ports = std::mem::take(&mut *super::state::<Workers>(&ctx).transfer_stage.borrow_mut());
    let sender = worker_context_event_sender(&ctx)?;
    if !ports.is_empty() {
        let _ = sender.try_send(WorkerEvent::Ports(ports));
    }
    let _ = sender.try_send(WorkerEvent::Message(data));
    Ok(())
}

#[rquickjs::function]
fn next_parent_event<'js>(ctx: Ctx<'js>, refed: bool) -> Result<rquickjs::Promise<'js>> {
    let owner = super::state::<Workers>(&ctx);
    let (receiver, cancel) = {
        super::state::<Workers>(&ctx)
            .worker_context
            .borrow()
            .as_ref()
            .map(|info| (info.command_rx.clone(), info.parent_cancel_rx.clone()))
    }
    .ok_or_else(|| {
        throw_code(
            &ctx,
            "ERR_WORKER_NOT_RUNNING",
            "parentPort is only available inside a Worker",
        )
    })?;
    let (promise, task_id) = super::promise::spawn_tracked(&ctx, refed, async move {
        loop {
            match select(Box::pin(receiver.recv()), Box::pin(cancel.recv())).await {
                Either::Left((Ok(WorkerCommand::Ports(ports)), _)) => store_ports(&owner, ports),
                Either::Left((Ok(WorkerCommand::Message(data)), _)) => {
                    return port_event_delivery(PortEvent::Message(data));
                }
                Either::Left((Err(_), _)) => {
                    return port_event_delivery(PortEvent::Close);
                }
                Either::Right((_, _)) => return port_event_delivery(PortEvent::Close),
            }
        }
    })?;
    super::state::<Workers>(&ctx).parent_wait_task.set(task_id);
    Ok(promise)
}

#[rquickjs::function]
fn close_parent(ctx: Ctx<'_>) {
    {
        if let Some(info) = super::state::<Workers>(&ctx)
            .worker_context
            .borrow()
            .as_ref()
        {
            let _ = info.parent_cancel_tx.try_send(());
        }
    };
}

#[rquickjs::function]
fn set_parent_ref<'js>(ctx: Ctx<'js>, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let task_id = super::state::<Workers>(&ctx).parent_wait_task.get();
    if task_id != 0 {
        shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Synchronous receive, environment data and BroadcastChannel
// ---------------------------------------------------------------------------

#[rquickjs::function]
fn try_receive_port(ctx: Ctx<'_>, port_id: f64) -> Result<Option<Payload>> {
    let owner = super::state::<Workers>(&ctx);
    let receiver = {
        super::state::<Workers>(&ctx)
            .ports
            .borrow()
            .get(&(port_id as u64))
            .and_then(|entry| entry.endpoint.as_ref())
            .map(|endpoint| endpoint.rx.clone())
    };
    let Some(receiver) = receiver else {
        return Ok(None);
    };
    loop {
        match receiver.try_recv() {
            Ok(PortEvent::Ports(ports)) => store_ports(&owner, ports),
            Ok(PortEvent::Message(data)) => return Ok(Some(data)),
            Ok(PortEvent::Close) | Err(_) => return Ok(None),
        }
    }
}

#[rquickjs::function]
fn try_receive_parent(ctx: Ctx<'_>) -> Result<Option<Payload>> {
    let owner = super::state::<Workers>(&ctx);
    let receiver = super::state::<Workers>(&ctx)
        .worker_context
        .borrow()
        .as_ref()
        .map(|info| info.command_rx.clone());
    let Some(receiver) = receiver else {
        return Ok(None);
    };
    loop {
        match receiver.try_recv() {
            Ok(WorkerCommand::Ports(ports)) => store_ports(&owner, ports),
            Ok(WorkerCommand::Message(data)) => return Ok(Some(data)),
            Err(_) => return Ok(None),
        }
    }
}

#[rquickjs::function]
fn env_get(ctx: Ctx<'_>, key: String) -> Option<String> {
    let owner = super::state::<Workers>(&ctx);
    let env = owner
        .shared_env
        .get()?
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    env.get(&key).cloned()
}
#[rquickjs::function]
fn env_keys(ctx: Ctx<'_>) -> Vec<String> {
    let owner = super::state::<Workers>(&ctx);
    let env = owner
        .shared_env
        .get()
        .unwrap()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    env.keys().cloned().collect()
}
#[rquickjs::function]
fn env_set(ctx: Ctx<'_>, key: String, value: Option<String>) {
    let owner = super::state::<Workers>(&ctx);
    let mut env = owner
        .shared_env
        .get()
        .unwrap()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(value) = value {
        env.insert(key, value);
    } else {
        env.remove(&key);
    }
}
#[rquickjs::function]
fn set_environment_data(ctx: Ctx<'_>, key: String, data: Option<Payload>) {
    let owner = super::state::<Workers>(&ctx);
    let mut env = owner.environment.borrow_mut();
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
fn get_environment_data(ctx: Ctx<'_>, key: String) -> Option<Payload> {
    super::state::<Workers>(&ctx)
        .environment
        .borrow()
        .get(&key)
        .cloned()
}

fn broadcast_close_delivery() -> TaskDelivery {
    TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())))
}

#[rquickjs::function]
fn create_broadcast<'js>(ctx: Ctx<'js>, name: String) -> Result<f64> {
    let owner = super::state::<Workers>(&ctx);
    let id = next(&owner.group().channels);
    let (tx, rx) = unbounded::<Payload>();
    if let Ok(mut broadcasts) = owner.group().broadcasts.lock() {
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
    {
        super::state::<Workers>(&ctx)
            .broadcasts_local
            .borrow_mut()
            .insert(
                id,
                BroadcastSlot {
                    rx,
                    cancel: CancelToken::new(),
                    wait_task: None,
                },
            );
    };
    Ok(id as f64)
}

#[rquickjs::function]
fn post_broadcast(ctx: Ctx<'_>, id: f64, data: Payload) {
    let owner = super::state::<Workers>(&ctx);
    let Ok(mut broadcasts) = owner.group().broadcasts.lock() else {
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
) -> Result<rquickjs::Promise<'js>> {
    let (receiver, cancel) = {
        super::state::<Workers>(&ctx)
            .broadcasts_local
            .borrow()
            .get(&(id as u64))
            .map(|entry| (entry.rx.clone(), entry.cancel.rx.clone()))
    }
    .ok_or_else(|| throw_code(&ctx, "ERR_INVALID_STATE", "The BroadcastChannel is closed"))?;
    let (promise, task_id) = super::promise::spawn_tracked(&ctx, refed, async move {
        match select(Box::pin(receiver.recv()), Box::pin(cancel.recv())).await {
            Either::Left((Ok(data), _)) => TaskDelivery::resolve(move |ctx| data.into_js(&ctx)),
            Either::Left((Err(_), _)) | Either::Right((_, _)) => broadcast_close_delivery(),
        }
    })?;
    {
        if let Some(entry) = super::state::<Workers>(&ctx)
            .broadcasts_local
            .borrow_mut()
            .get_mut(&(id as u64))
        {
            entry.wait_task = Some(task_id);
        }
    };
    Ok(promise)
}

#[rquickjs::function]
fn close_broadcast(ctx: Ctx<'_>, id: f64) {
    let slot = super::state::<Workers>(&ctx)
        .broadcasts_local
        .borrow_mut()
        .remove(&(id as u64));
    if let Some(slot) = slot {
        let _ = slot.cancel.tx.try_send(());
    }
    if let Ok(mut broadcasts) = super::state::<Workers>(&ctx).group().broadcasts.lock() {
        broadcasts.retain(|endpoint| endpoint.id != (id as u64));
    }
}

#[rquickjs::function]
fn set_broadcast_ref<'js>(ctx: Ctx<'js>, id: f64, refed: bool) -> Result<()> {
    let shared = super::shared(&ctx)?;
    {
        if let Some(entry) = super::state::<Workers>(&ctx)
            .broadcasts_local
            .borrow_mut()
            .get_mut(&(id as u64))
        {
            if let Some(task_id) = entry.wait_task {
                shared.event_loop.borrow_mut().set_task_ref(task_id, refed);
            }
        }
    };
    Ok(())
}

#[rquickjs::function]
fn try_receive_broadcast(ctx: Ctx<'_>, id: f64) -> Option<Payload> {
    {
        let state = super::state::<Workers>(&ctx);
        let entries = state.broadcasts_local.borrow();
        let entry = entries.get(&(id as u64))?;
        entry.rx.try_recv().ok()
    }
}

// ---------------------------------------------------------------------------
// postMessageToThread
// ---------------------------------------------------------------------------

fn current_thread_id(ctx: &Ctx) -> u64 {
    super::state::<Workers>(&ctx)
        .worker_context
        .borrow()
        .as_ref()
        .map(|info| info.id)
        .unwrap_or(0)
}

#[rquickjs::function]
fn next_thread_message<'js>(ctx: Ctx<'js>, refed: bool) -> Result<rquickjs::Promise<'js>> {
    let receiver = super::state::<Workers>(&ctx)
        .thread_inbox
        .borrow()
        .clone()
        .ok_or_else(|| {
            throw_code(
                &ctx,
                "ERR_WORKER_MESSAGING_FAILED",
                "This thread has no worker message inbox",
            )
        })?;
    super::promise::spawn_promise(&ctx, refed, async move {
        match receiver.recv().await {
            Ok(message) => TaskDelivery::resolve(move |ctx| {
                store_ports(&super::state::<Workers>(&ctx), message.transfers);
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
    })
}

#[rquickjs::function]
fn finish_thread_message(ctx: Ctx<'_>, token: f64, code: Option<String>, message: Option<String>) {
    let sender = super::state::<Workers>(&ctx)
        .group()
        .receipts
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
    data: Payload,
    timeout_ms: f64,
) -> Result<rquickjs::Promise<'js>> {
    if !target.is_finite() || target < 0.0 || target.fract() != 0.0 {
        return Err(throw_code(
            &ctx,
            "ERR_INVALID_ARG_VALUE",
            "threadId must be a non-negative integer",
        ));
    }
    let transfers = std::mem::take(&mut *super::state::<Workers>(&ctx).transfer_stage.borrow_mut());
    let source = current_thread_id(&ctx);
    let target = target as u64;
    if source == target {
        return Err(throw_code(
            &ctx,
            "ERR_WORKER_MESSAGING_SAME_THREAD",
            "Cannot send a message to the current thread",
        ));
    }
    let group = super::state::<Workers>(&ctx).group().clone();
    let route = group
        .routes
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
    let token = next(&group.tokens);
    let (ack_tx, ack_rx) = bounded::<(Option<String>, Option<String>)>(1);
    if let Ok(mut acks) = group.receipts.lock() {
        acks.insert(token, ack_tx);
    }
    let pending = PendingAck(token, group);
    if route
        .try_send(ThreadMessage {
            transfers,
            source,
            data,
            token,
        })
        .is_err()
    {
        return Err(throw_code(
            &ctx,
            "ERR_WORKER_MESSAGING_FAILED",
            "The destination thread is not available",
        ));
    }

    super::promise::spawn_promise(&ctx, true, async move {
        let _pending = pending;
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
            None => TaskDelivery::reject(move |ctx| {
                Err(throw_code(
                    ctx,
                    "ERR_WORKER_MESSAGING_TIMEOUT",
                    format!("The message was not processed within {timeout_ms}ms"),
                ))
            }),
        }
    })
}

pub(crate) fn terminating(ctx: &Ctx) -> bool {
    {
        ctx.userdata::<WorkerContext>()
            .is_some_and(|info| info.terminate.load(Ordering::SeqCst))
    }
}
