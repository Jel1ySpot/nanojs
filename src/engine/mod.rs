//! Engine construction, bootstrap, and entry execution.

#[cfg(feature = "async-io")]
#[path = "loop.rs"]
pub(crate) mod event_loop;
#[cfg(any(feature = "node", feature = "winter-tc"))]
#[path = "../native/intl/mod.rs"]
pub(crate) mod intl;
pub mod loader;

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::rc::Rc;

use rquickjs::{
    CaughtError, Context, Ctx, Error as JsError, Function, Persistent, Promise, Runtime, Value,
};

/// Module format chosen for the entry point.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Esm,
    Cjs,
}

/// Inputs for one engine run.
#[derive(Clone, Debug)]
pub struct EngineOptions {
    /// Absolute path to the entry module.
    pub entry: PathBuf,
    /// Arguments exposed to the script.
    pub args: Vec<String>,
    /// Format used to interpret the entry.
    pub format: Format,
    /// Executable path used as `argv[0]`.
    pub program: String,
}

/// Successful process result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RunOutcome {
    pub exit_code: i32,
}

/// A failure that should be printed to stderr by the CLI.
#[derive(Debug)]
pub struct EngineError {
    message: String,
}

impl EngineError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for EngineError {}

/// A `process.nextTick` callback. Node drains this FIFO completely before
/// Promise microtasks, so it cannot share QuickJS's job queue.
#[cfg_attr(not(feature = "async-io"), allow(dead_code))]
pub(crate) struct NextTick {
    pub callback: Persistent<Function<'static>>,
    pub args: Vec<Persistent<Value<'static>>>,
}

/// One rejected promise that has not been handled yet.
#[cfg_attr(not(feature = "async-io"), allow(dead_code))]
pub(crate) struct UnhandledRejection {
    pub message: String,
    pub reason: Persistent<Value<'static>>,
    pub promise: Persistent<Value<'static>>,
}

/// State shared by the engine, native bridges, and the event loop.
pub(crate) struct Shared {
    pub entry_display: String,
    pub argv: Vec<String>,
    pub exit_code: Cell<i32>,
    pub exiting: Cell<bool>,
    pub next_ticks: RefCell<VecDeque<NextTick>>,
    pub unhandled: Rc<RefCell<Vec<UnhandledRejection>>>,
    #[cfg(feature = "async-io")]
    pub event_loop: RefCell<event_loop::EventLoop>,
}

impl Shared {
    fn new(
        options: &EngineOptions,
        entry_display: String,
        unhandled: Rc<RefCell<Vec<UnhandledRejection>>>,
    ) -> Self {
        let mut argv = Vec::with_capacity(options.args.len() + 2);
        argv.push(options.program.clone());
        argv.push(entry_display.clone());
        argv.extend(options.args.iter().cloned());
        Self {
            entry_display,
            argv,
            exit_code: Cell::new(0),
            exiting: Cell::new(false),
            next_ticks: RefCell::new(VecDeque::new()),
            unhandled,
            #[cfg(feature = "async-io")]
            event_loop: RefCell::new(event_loop::EventLoop::new()),
        }
    }

    #[cfg(feature = "std-api")]
    pub fn set_exit_code(&self, code: i32) {
        self.exit_code.set(code);
    }
}

/// A single-threaded QuickJS engine. All JS values stay on the thread that
/// constructed the engine.
pub struct Engine {
    options: EngineOptions,
    // Drop order matters: JS-owning context before the runtime, and the shared
    // state (which may retain Persistent callbacks) is explicitly cleared.
    shared: Option<Rc<Shared>>,
    context: Option<Context>,
    runtime: Option<Runtime>,
}

impl Engine {
    pub fn new(options: EngineOptions) -> Result<Self, EngineError> {
        let entry = std::fs::canonicalize(&options.entry).map_err(|error| {
            EngineError::new(format!(
                "cannot open entry '{}': {error}",
                options.entry.display()
            ))
        })?;
        if std::fs::metadata(&entry)
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
        {
            return Err(EngineError::new(format!(
                "entry '{}' is a directory",
                entry.display()
            )));
        }
        let mut options = options;
        options.entry = entry.clone();

        let runtime = Runtime::new().map_err(js_error)?;
        runtime.set_loader(loader::NanoResolver, loader::NanoLoader);

        let unhandled: Rc<RefCell<Vec<UnhandledRejection>>> = Rc::new(RefCell::new(Vec::new()));
        let tracker = unhandled.clone();
        runtime.set_host_promise_rejection_tracker(Some(Box::new(
            move |ctx, promise, reason, handled| {
                let message = format_thrown(&ctx, reason.clone());
                let mut list = tracker.borrow_mut();
                if handled {
                    if let Some(index) = list.iter().position(|item| item.message == message) {
                        list.remove(index);
                    }
                } else if !list.iter().any(|item| item.message == message) {
                    let reason = Persistent::save(&ctx, reason);
                    let promise = Persistent::save(&ctx, promise);
                    list.push(UnhandledRejection {
                        message,
                        reason,
                        promise,
                    });
                }
            },
        )));

        let context = Context::full(&runtime).map_err(js_error)?;

        let entry_display = entry.to_string_lossy().into_owned();
        let shared = Rc::new(Shared::new(&options, entry_display, unhandled));

        Ok(Self {
            options,
            shared: Some(shared),
            context: Some(context),
            runtime: Some(runtime),
        })
    }

    pub fn run(mut self) -> Result<RunOutcome, EngineError> {
        let shared = self
            .shared
            .clone()
            .ok_or_else(|| EngineError::new("engine was already consumed"))?;
        let context = self
            .context
            .take()
            .ok_or_else(|| EngineError::new("engine has no context"))?;

        let mut result = context.with(|ctx| self.run_in_context(&ctx, &shared));

        if result.is_ok() && !shared.exiting.get() {
            let messages = shared
                .unhandled
                .borrow()
                .iter()
                .map(|item| format!("Unhandled promise rejection: {}", item.message))
                .collect::<Vec<_>>();
            if !messages.is_empty() {
                result = Err(EngineError::new(messages.join("\n")));
            }
        }

        shared.next_ticks.borrow_mut().clear();
        shared.unhandled.borrow_mut().clear();
        #[cfg(feature = "async-io")]
        shared.event_loop.borrow_mut().clear();

        #[cfg(all(feature = "node", feature = "async-io"))]
        crate::native::node_worker_threads::shutdown();

        #[cfg(feature = "node")]
        crate::native::node_sqlite::shutdown();

        // Drop JS-owning state before the runtime.
        self.context = None;
        self.shared = None;
        drop(context);
        self.runtime = None;

        result.map(|exit_code| RunOutcome { exit_code })
    }

    fn run_in_context(&self, ctx: &Ctx, shared: &Rc<Shared>) -> Result<i32, EngineError> {
        let globals = ctx.globals();
        globals
            .set("__njs_argv", shared.argv.clone())
            .map_err(js_error)?;
        globals
            .set("__njs_entry_identifier", shared.entry_display.clone())
            .map_err(js_error)?;
        globals
            .set("__njs_package_version", env!("CARGO_PKG_VERSION"))
            .map_err(js_error)?;

        #[cfg(any(feature = "std-api", feature = "winter-tc"))]
        crate::native::install(ctx, shared).map_err(|error| caught(ctx, error))?;

        eval_bootstrap(ctx, include_str!("../js/core.js"), "nanojs:core")?;

        #[cfg(any(feature = "std-api", feature = "winter-tc"))]
        eval_bootstrap(ctx, include_str!("../js/codec.js"), "nanojs:codec")?;

        #[cfg(any(feature = "node", feature = "winter-tc"))]
        eval_bootstrap(ctx, include_str!("../js/webcrypto.js"), "nanojs:webcrypto")?;

        #[cfg(any(feature = "node", feature = "winter-tc"))]
        eval_bootstrap(ctx, include_str!("../js/url.js"), "nanojs:url")?;

        // Intl is an engine global for both Node and WinterTC builds.  The
        // installer also evaluates the ICU group wrappers present in the
        // tree, so Node-only and Winter-only builds share one data path.
        #[cfg(any(feature = "node", feature = "winter-tc"))]
        intl::install(ctx).map_err(|error| caught(ctx, error))?;

        #[cfg(feature = "std-api")]
        eval_bootstrap(ctx, include_str!("../js/std_api.js"), "nanojs:std-api")?;

        #[cfg(feature = "winter-tc")]
        eval_bootstrap(ctx, include_str!("../js/wintertc.js"), "nanojs:winter-tc")?;

        #[cfg(feature = "node")]
        {
            eval_bootstrap(ctx, include_str!("../js/node.js"), "nanojs:node")?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/querystring.js"),
                "nanojs:node:querystring",
            )?;
            eval_bootstrap(ctx, include_str!("../js/node/url.js"), "nanojs:node:url")?;
            eval_bootstrap(ctx, include_str!("../js/node/util.js"), "nanojs:node:util")?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/util_types.js"),
                "nanojs:node:util/types",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/console.js"),
                "nanojs:node:console",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/events.js"),
                "nanojs:node:events",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/async_hooks.js"),
                "nanojs:node:async-hooks",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/diagnostics_channel.js"),
                "nanojs:node:diagnostics-channel",
            )?;
            #[cfg(feature = "async-io")]
            {
                eval_bootstrap(
                    ctx,
                    include_str!("../js/node/timer_refs.js"),
                    "nanojs:node:timer-refs",
                )?;
                #[cfg(target_os = "linux")]
                eval_bootstrap(
                    ctx,
                    include_str!("../js/node/fs_watch.js"),
                    "nanojs:node:fs-watch",
                )?;
            }
            eval_bootstrap(
                ctx,
                include_str!("../js/node/assert.js"),
                "nanojs:node:assert",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/stream.js"),
                "nanojs:node:stream",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/compat_buffer.js"),
                "nanojs:node:compat-buffer",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/compat_module.js"),
                "nanojs:node:compat-module",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/path_win32.js"),
                "nanojs:node:path-win32",
            )?;
            eval_bootstrap(ctx, include_str!("../js/node/v8.js"), "nanojs:node:v8")?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/perf_hooks.js"),
                "nanojs:node:perf_hooks",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/crypto_dh_groups.js"),
                "nanojs:node:crypto:dh-groups",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/crypto.js"),
                "nanojs:node:crypto",
            )?;
            eval_bootstrap(ctx, include_str!("../js/node/zlib.js"), "nanojs:node:zlib")?;
            eval_bootstrap(ctx, include_str!("../js/node/vm.js"), "nanojs:node:vm")?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/readline.js"),
                "nanojs:node:readline",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/readline_promises.js"),
                "nanojs:node:readline/promises",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/sqlite.js"),
                "nanojs:node:sqlite",
            )?;
            eval_bootstrap(ctx, include_str!("../js/node/test.js"), "nanojs:node:test")?;
            #[cfg(feature = "async-io")]
            {
                eval_bootstrap(ctx, include_str!("../js/node/net.js"), "nanojs:node:net")?;
                eval_bootstrap(
                    ctx,
                    include_str!("../js/node/dgram.js"),
                    "nanojs:node:dgram",
                )?;
                eval_bootstrap(ctx, include_str!("../js/node/tls.js"), "nanojs:node:tls")?;
                eval_bootstrap(ctx, include_str!("../js/node/http.js"), "nanojs:node:http")?;
                eval_bootstrap(
                    ctx,
                    include_str!("../js/node/https.js"),
                    "nanojs:node:https",
                )?;
                eval_bootstrap(
                    ctx,
                    include_str!("../js/node/child_process.js"),
                    "nanojs:node:child_process",
                )?;
                eval_bootstrap(ctx, include_str!("../js/node/dns.js"), "nanojs:node:dns")?;
                eval_bootstrap(
                    ctx,
                    include_str!("../js/node/http2.js"),
                    "nanojs:node:http2",
                )?;
                eval_bootstrap(ctx, include_str!("../js/node/tty.js"), "nanojs:node:tty")?;
                eval_bootstrap(
                    ctx,
                    include_str!("../js/node/worker_threads.js"),
                    "nanojs:node:worker_threads",
                )?;
            }
            globals
                .set("__njs_expose_web_globals", cfg!(feature = "winter-tc"))
                .map_err(js_error)?;
            eval_bootstrap(
                ctx,
                include_str!("../js/web_streams.js"),
                "nanojs:web-streams",
            )?;
            eval_bootstrap(ctx, include_str!("../js/blob.js"), "nanojs:blob")?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/stream_web.js"),
                "nanojs:node:stream-web",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/stream_consumers.js"),
                "nanojs:node:stream-consumers",
            )?;
            eval_bootstrap(
                ctx,
                include_str!("../js/node/string_decoder.js"),
                "nanojs:node:string-decoder",
            )?;
            eval_bootstrap(
                ctx,
                "globalThis.__njs_finalize_builtins();",
                "nanojs:node:finalize",
            )?;
            // The legacy constants object reads the extended fs/os tables that
            // the finalize hook installs, so build it after finalization.
            eval_bootstrap(
                ctx,
                include_str!("../js/node/constants.js"),
                "nanojs:node:constants",
            )?;
        }

        #[cfg(all(feature = "winter-tc", not(feature = "node")))]
        {
            globals
                .set("__njs_expose_web_globals", true)
                .map_err(js_error)?;
            eval_bootstrap(
                ctx,
                include_str!("../js/web_streams.js"),
                "nanojs:web-streams",
            )?;
            eval_bootstrap(ctx, include_str!("../js/blob.js"), "nanojs:blob")?;
        }

        // FormData wraps the shared Blob/File classes, so both feature paths
        // install it after their Blob bootstrap and before the entry runs.
        #[cfg(feature = "winter-tc")]
        eval_bootstrap(
            ctx,
            include_str!("../js/web_form_data.js"),
            "nanojs:web-form-data",
        )?;

        match self.options.format {
            Format::Esm => self.run_esm(ctx, shared),
            Format::Cjs => self.run_cjs(ctx, shared),
        }
    }

    fn run_esm(&self, ctx: &Ctx, shared: &Rc<Shared>) -> Result<i32, EngineError> {
        let source = std::fs::read(&self.options.entry).map_err(|error| {
            EngineError::new(format!(
                "cannot read entry '{}': {error}",
                self.options.entry.display()
            ))
        })?;
        let source = String::from_utf8(source).map_err(|error| {
            EngineError::new(format!(
                "entry '{}' is not valid UTF-8: {error}",
                self.options.entry.display()
            ))
        })?;
        let source = source.strip_prefix('\u{feff}').unwrap_or(&source);
        let name = self.options.entry.to_string_lossy().into_owned();

        #[cfg(feature = "node")]
        let evaluated = loader::evaluate_file_module(ctx, &name, source.to_string());
        #[cfg(not(feature = "node"))]
        let evaluated = rquickjs::Module::evaluate(ctx.clone(), name.clone(), source.to_string());

        let promise = match evaluated {
            Ok(promise) => promise,
            Err(error) => {
                if shared.exiting.get() {
                    return Ok(shared.exit_code.get());
                }
                return Err(caught(ctx, error));
            }
        };

        self.drive_entry(ctx, shared, &promise)
    }

    fn run_cjs(&self, ctx: &Ctx, shared: &Rc<Shared>) -> Result<i32, EngineError> {
        let source = std::fs::read(&self.options.entry).map_err(|error| {
            EngineError::new(format!(
                "cannot read entry '{}': {error}",
                self.options.entry.display()
            ))
        })?;
        let source = String::from_utf8(source).map_err(|error| {
            EngineError::new(format!(
                "entry '{}' is not valid UTF-8: {error}",
                self.options.entry.display()
            ))
        })?;
        let source = source
            .strip_prefix('\u{feff}')
            .unwrap_or(&source)
            .to_string();
        let filename = self.options.entry.to_string_lossy().into_owned();

        let execute: Function = ctx
            .globals()
            .get("__njs_cjs_execute")
            .map_err(|error| caught(ctx, error))?;
        if let Err(error) = execute.call::<_, Value>((source, filename.clone(), true)) {
            if shared.exiting.get() {
                return Ok(shared.exit_code.get());
            }
            return Err(caught(ctx, error));
        }

        let promise: Promise = ctx
            .eval("Promise.resolve()")
            .map_err(|error| caught(ctx, error))?;
        self.drive_entry(ctx, shared, &promise)
    }

    fn drive_entry(
        &self,
        ctx: &Ctx,
        shared: &Rc<Shared>,
        promise: &Promise,
    ) -> Result<i32, EngineError> {
        #[cfg(feature = "async-io")]
        {
            let result = event_loop::run(ctx, shared, promise);
            shared.event_loop.borrow_mut().clear();
            result
        }
        #[cfg(not(feature = "async-io"))]
        {
            run_without_event_loop(ctx, shared, promise)
        }
    }
}

#[cfg(not(feature = "async-io"))]
fn run_without_event_loop(
    ctx: &Ctx,
    shared: &Rc<Shared>,
    promise: &Promise,
) -> Result<i32, EngineError> {
    loop {
        if shared.exiting.get() {
            return Ok(shared.exit_code.get());
        }
        match promise.state() {
            rquickjs::promise::PromiseState::Resolved => {
                let _ = promise.result::<Value>();
                break;
            }
            rquickjs::promise::PromiseState::Rejected => {
                if shared.exiting.get() {
                    return Ok(shared.exit_code.get());
                }
                return Err(rejection_error(ctx, promise));
            }
            rquickjs::promise::PromiseState::Pending => {}
        }
        match execute_pending_job(ctx) {
            Ok(true) => {}
            Ok(false) => {
                if shared.exiting.get() {
                    return Ok(shared.exit_code.get());
                }
                return Err(EngineError::new(
                    "top-level await is still pending and this build has no async event loop",
                ));
            }
            Err(error) => {
                if shared.exiting.get() {
                    return Ok(shared.exit_code.get());
                }
                return Err(error);
            }
        }
    }
    loop {
        match execute_pending_job(ctx) {
            Ok(true) => {}
            Ok(false) => break,
            Err(error) => {
                if shared.exiting.get() {
                    return Ok(shared.exit_code.get());
                }
                return Err(error);
            }
        }
    }
    Ok(shared.exit_code.get())
}

fn eval_bootstrap(ctx: &Ctx, source: &str, filename: &str) -> Result<(), EngineError> {
    let mut options = rquickjs::context::EvalOptions::default();
    options.global = true;
    options.strict = true;
    options.filename = Some(filename.to_string());
    match ctx.eval_with_options::<Value, _>(source.to_string(), options) {
        Ok(_) => Ok(()),
        Err(error) => Err(caught(ctx, error)),
    }
}

pub(crate) fn caught(ctx: &Ctx, error: JsError) -> EngineError {
    match CaughtError::from_error(ctx, error) {
        CaughtError::Exception(exception) => EngineError::new(exception.to_string()),
        CaughtError::Value(value) => EngineError::new(format_thrown(ctx, value)),
        CaughtError::Error(error) => EngineError::new(error.to_string()),
    }
}

pub(crate) fn js_error(error: JsError) -> EngineError {
    EngineError::new(error.to_string())
}

/// Execute one QuickJS job without silently swallowing its exception.
///
/// `Ctx::execute_pending_job` deliberately clears job exceptions, which would
/// turn a throwing Promise reaction into a pending Promise plus a confusing
/// "no work remains" error. The engine therefore uses the raw entry point and
/// converts the pending exception itself.
pub(crate) fn execute_pending_job(ctx: &Ctx) -> Result<bool, EngineError> {
    let mut job_ctx: *mut rquickjs_sys::JSContext = std::ptr::null_mut();
    let runtime = unsafe { rquickjs_sys::JS_GetRuntime(ctx.as_raw().as_ptr()) };
    let result = unsafe { rquickjs_sys::JS_ExecutePendingJob(runtime, &mut job_ctx) };
    if result < 0 {
        // A vm realm job reports its exception on that realm's context, not
        // on the main context that drives the loop. Read (and clear) it from
        // the owning context; `from_raw` duplicates the context and the
        // resulting guard releases only that duplicate.
        if !job_ctx.is_null() && job_ctx != ctx.as_raw().as_ptr() {
            let raw = unsafe { std::ptr::NonNull::new_unchecked(job_ctx) };
            let job_context = unsafe { Ctx::from_raw(raw) };
            let value = job_context.catch();
            return Err(EngineError::new(format!(
                "Uncaught exception in a Promise job:\n{}",
                format_thrown(&job_context, value)
            )));
        }
        let value = ctx.catch();
        return Err(EngineError::new(format!(
            "Uncaught exception in a Promise job:\n{}",
            format_thrown(ctx, value)
        )));
    }
    Ok(result != 0)
}

pub(crate) fn format_thrown(ctx: &Ctx, value: Value) -> String {
    if let Some(object) = value.as_object() {
        let message = object
            .get::<_, Option<String>>("message")
            .ok()
            .flatten()
            .filter(|message| !message.is_empty());
        if let Ok(Some(stack)) = object.get::<_, Option<String>>("stack") {
            if !stack.is_empty() {
                if let Some(message) = message {
                    // QuickJS usually reports only frames in `stack`, but
                    // some errors include the headline. Keep the message
                    // exactly once either way.
                    let headline = stack.lines().next().unwrap_or("");
                    let has_message = if message.contains('\n') {
                        stack.starts_with(message.as_str())
                    } else {
                        headline == message
                            || headline
                                .strip_suffix(message.as_str())
                                .is_some_and(|prefix| prefix.ends_with(": "))
                    };
                    if has_message {
                        return stack;
                    }
                    return format!("{message}\n{stack}");
                }
                return stack;
            }
        }
        if let Some(message) = message {
            return message;
        }
    }
    if let Some(string) = value.as_string() {
        return string
            .to_string()
            .unwrap_or_else(|_| "<unprintable string>".to_string());
    }
    let _ = ctx;
    format!("{value:?}")
}

#[cfg(not(feature = "async-io"))]
fn rejection_error(ctx: &Ctx, promise: &Promise) -> EngineError {
    let _ = promise.result::<Value>();
    let value = ctx.catch();
    EngineError::new(format!(
        "Uncaught exception while evaluating entry module:\n{}",
        format_thrown(ctx, value)
    ))
}
