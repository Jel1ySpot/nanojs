//! Engine construction, bootstrap, and entry execution.

pub mod bytecode;
mod commonjs;
#[cfg(feature = "async-io")]
#[path = "loop.rs"]
pub(crate) mod event_loop;
pub(crate) mod internal;
#[cfg(any(feature = "node", feature = "winter-tc"))]
#[path = "../native/intl/mod.rs"]
pub(crate) mod intl;
mod jobs;
pub mod loader;
mod packages;
#[cfg(feature = "wasm")]
pub(crate) mod wasm;
pub use packages::ArchiveBytes;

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
pub(crate) struct NextTick {
    pub callback: Persistent<Function<'static>>,
    pub args: Vec<Persistent<Value<'static>>>,
}

/// One rejected promise that has not been handled yet.
pub(crate) struct UnhandledRejection {
    pub reason: Persistent<Value<'static>>,
    pub promise: Persistent<Value<'static>>,
}

/// State shared by the engine, native bridges, and the event loop.
pub(crate) struct Shared {
    #[cfg(all(feature = "wasm", not(feature = "async-io")))]
    compilations: RefCell<VecDeque<wasm::Pending>>,
    #[cfg(feature = "std-api")]
    pub files: crate::native::fs::handles::FileOwner,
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
            #[cfg(feature = "std-api")]
            files: Default::default(),
            #[cfg(all(feature = "wasm", not(feature = "async-io")))]
            compilations: Default::default(),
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
    source: Option<String>,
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

        Self::initialize(options, None)
    }

    /// Run source supplied by the caller with a virtual filename relative to cwd.
    pub fn from_source(mut options: EngineOptions, source: String) -> Result<Self, EngineError> {
        options.entry = std::env::current_dir()
            .map_err(|e| EngineError::new(e.to_string()))?
            .join(&options.entry);
        Self::initialize(options, Some(source))
    }

    fn initialize(options: EngineOptions, source: Option<String>) -> Result<Self, EngineError> {
        let entry = &options.entry;
        let runtime = Runtime::new().map_err(js_error)?;
        runtime.set_loader(loader::NanoResolver, loader::NanoLoader);

        let unhandled: Rc<RefCell<Vec<UnhandledRejection>>> = Rc::new(RefCell::new(Vec::new()));
        let tracker = unhandled.clone();
        runtime.set_host_promise_rejection_tracker(Some(Box::new(
            move |ctx, promise, reason, handled| {
                let promise = Persistent::save(&ctx, promise);
                let mut list = tracker.borrow_mut();
                if handled {
                    list.retain(|item| item.promise != promise);
                } else if !list.iter().any(|item| item.promise == promise) {
                    list.push(UnhandledRejection {
                        reason: Persistent::save(&ctx, reason),
                        promise,
                    });
                }
            },
        )));

        let context = Context::full(&runtime).map_err(js_error)?;

        let entry_display = entry.to_string_lossy().into_owned();
        let mut shared = Shared::new(&options, entry_display, unhandled);
        if source.is_some() {
            shared.argv.remove(1);
        }
        let shared = Rc::new(shared);

        Ok(Self {
            source,
            options,
            shared: Some(shared),
            context: Some(context),
            runtime: Some(runtime),
        })
    }

    /// Install a local project index or a self-contained application.
    /// # Safety
    /// Every archive must be trusted output of the matching QuickJS compiler.
    /// Files must remain immutable until the engine is dropped.
    pub unsafe fn with_packages(
        self,
        dir: &std::path::Path,
        index: &[u8],
        blobs: Option<std::collections::HashMap<String, ArchiveBytes>>,
    ) -> Result<Self, String> {
        let data = packages::Packages::read(dir, index, blobs)?;
        self.context.as_ref().unwrap().with(|ctx| {
            ctx.store_userdata(data)
                .map_err(|_| "cannot install packages")
        })?;
        Ok(self)
    }
    pub fn run(self) -> Result<RunOutcome, EngineError> {
        self.run_entry(None)
    }

    /// Execute a precompiled entry using the configured path and format.
    ///
    /// # Safety
    /// Supply trusted bytes produced by bytecode::compile with this engine.
    /// A checksum or a version match alone cannot establish trust.
    pub unsafe fn run_compiled(self, bytes: &[u8]) -> Result<RunOutcome, EngineError> {
        self.run_entry(Some(bytes))
    }

    fn run_entry(mut self, bytes: Option<&[u8]>) -> Result<RunOutcome, EngineError> {
        let shared = self
            .shared
            .clone()
            .ok_or_else(|| EngineError::new("engine was already consumed"))?;
        let context = self
            .context
            .take()
            .ok_or_else(|| EngineError::new("engine has no context"))?;

        let result = context.with(|ctx| self.run_in_context(&ctx, &shared, bytes));

        #[cfg(all(feature = "wasm", not(feature = "async-io")))]
        shared.compilations.borrow_mut().clear();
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

    fn run_in_context(
        &self,
        ctx: &Ctx,
        shared: &Rc<Shared>,
        bytes: Option<&[u8]>,
    ) -> Result<i32, EngineError> {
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

        #[cfg(feature = "wasm")]
        ctx.store_userdata(wasm::Compiler(Rc::downgrade(shared)))
            .map_err(|_| EngineError::new("cannot install WebAssembly compiler"))?;
        bootstrap(ctx).map_err(|error| caught(ctx, error))?;

        if let Some(bytes) = bytes {
            // SAFETY: only run_compiled supplies bytecode.
            let evaluated = unsafe {
                bytecode::evaluate(ctx, &shared.entry_display, self.options.format, bytes)
            };
            return self.finish_entry(ctx, shared, evaluated);
        }
        match self.options.format {
            Format::Esm => self.run_esm(ctx, shared),
            Format::Cjs => self.run_cjs(ctx, shared),
        }
    }

    fn entry_source(&self) -> Result<String, EngineError> {
        if let Some(source) = &self.source {
            return Ok(source.clone());
        }
        let source = std::fs::read(&self.options.entry).map_err(|error| {
            EngineError::new(format!(
                "cannot read entry '{}': {error}",
                self.options.entry.display()
            ))
        })?;
        String::from_utf8(source).map_err(|error| {
            EngineError::new(format!(
                "entry '{}' is not valid UTF-8: {error}",
                self.options.entry.display()
            ))
        })
    }

    fn run_esm(&self, ctx: &Ctx, shared: &Rc<Shared>) -> Result<i32, EngineError> {
        let source = self.entry_source()?;
        let source = source.strip_prefix('\u{feff}').unwrap_or(&source);
        let name = self.options.entry.to_string_lossy().into_owned();

        #[cfg(feature = "node")]
        let evaluated = loader::evaluate_file_module(ctx, &name, source.to_string());
        #[cfg(not(feature = "node"))]
        let evaluated = rquickjs::Module::evaluate(ctx.clone(), name.clone(), source.to_string());

        self.finish_entry(ctx, shared, evaluated)
    }

    fn finish_entry(
        &self,
        ctx: &Ctx,
        shared: &Rc<Shared>,
        evaluated: rquickjs::Result<Promise>,
    ) -> Result<i32, EngineError> {
        let promise = match evaluated {
            Ok(promise) => promise,
            Err(error) => {
                if shared.exiting.get() {
                    return Ok(shared.exit_code.get());
                }
                return Err(caught(ctx, error));
            }
        };

        // ESM evaluation is already part of a microtask checkpoint. Finish
        // that queue before the first nextTick drain. CJS starts synchronously.
        if self.options.format == Format::Esm {
            jobs::drain_microtasks(ctx, shared)?;
        }
        self.drive_entry(ctx, shared, &promise)
    }

    fn run_cjs(&self, ctx: &Ctx, shared: &Rc<Shared>) -> Result<i32, EngineError> {
        let source = self.entry_source()?;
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

fn bootstrap(ctx: &Ctx) -> rquickjs::Result<()> {
    use internal::import;
    let hooks: rquickjs::Object = import(ctx, "core.js")?.get("cjsHooks")?;
    if ctx.userdata::<packages::Packages>().is_some() {
        hooks.set(
            "packageResolve",
            Function::new(ctx.clone(), |ctx: Ctx, base: String, name: String| {
                if !matches!(
                    crate::builtins::resolve(&name),
                    crate::builtins::Resolution::NotBuiltin
                ) {
                    return Ok(None);
                }
                packages::resolve(&ctx, &base, &name, true)
            })?,
        )?;
        hooks.set(
            "packageDebugName",
            Function::new(ctx.clone(), |ctx: Ctx, name: String| {
                ctx.userdata::<packages::Packages>()
                    .map(|p| p.debug_name(&name))
            })?,
        )?;
        hooks.set(
            "packageRead",
            Function::new(ctx.clone(), packages::cjs_read)?,
        )?;
    }
    hooks.set("compile", Function::new(ctx.clone(), commonjs::compile)?)?;
    #[cfg(feature = "wasm")]
    {
        let bindings = nanojs_wasm::bindings(ctx, wasm_interrupted, wasm::schedule)?;
        #[cfg(feature = "node")]
        nanojs_wasm::wasi::install(
            ctx,
            &bindings,
            crate::native::fs::handles::duplicate_for_wasi,
        )?;
        import(ctx, "wasm.js")?
            .get::<_, Function>("install")?
            .call::<_, ()>((bindings,))?;
    }
    #[cfg(any(feature = "node", feature = "winter-tc"))]
    {
        ctx.globals()
            .set("__njs_expose_web_globals", cfg!(feature = "winter-tc"))?;
        import(ctx, "webcrypto.js")?;
        intl::install(ctx)?;
    }
    #[cfg(feature = "std-api")]
    import(ctx, "std_api.js")?;
    #[cfg(feature = "winter-tc")]
    import(ctx, "wintertc.js")?;

    // Only modules that install globals, hooks or extend shared objects
    // must run before the entry point. The registry loads the rest on demand.
    #[cfg(feature = "node")]
    {
        import(ctx, "node.js")?;
        import(ctx, "node/console.js")?;
        import(ctx, "node/async_hooks.js")?;
        #[cfg(feature = "async-io")]
        {
            import(ctx, "node/timer_refs.js")?;
            #[cfg(target_os = "linux")]
            import(ctx, "node/fs_watch.js")?;
        }
        import(ctx, "node/compat_buffer.js")?;
        import(ctx, "node/compat_module.js")?;
        import(ctx, "node/path_win32.js")?;
        #[cfg(feature = "async-io")]
        {
            import(ctx, "node/tty.js")?;
            import(ctx, "node/process_ipc.js")?;
            if ctx.globals().get::<_, Option<bool>>("__njs_worker_mode")? == Some(true) {
                import(ctx, "node/worker_threads.js")?;
            }
        }
    }
    #[cfg(any(feature = "node", feature = "winter-tc"))]
    {
        let globals = ctx.globals();
        #[cfg(feature = "node")]
        {
            import(ctx, "node/platform_extra.js")?;
            import(ctx, "node/fs_copy.js")?;
        }
        #[cfg(feature = "winter-tc")]
        import(ctx, "web_form_data.js")?;
        globals.remove("__njs_expose_web_globals")?;
    }
    Ok(())
}

#[cfg(not(feature = "async-io"))]
fn run_without_event_loop(
    ctx: &Ctx,
    shared: &Rc<Shared>,
    promise: &Promise,
) -> Result<i32, EngineError> {
    loop {
        let state = jobs::checkpoint(ctx, shared, promise)?;
        #[cfg(feature = "wasm")]
        if !shared.exiting.get() && wasm::deliver(ctx, shared).map_err(|e| caught(ctx, e))? {
            continue;
        }
        return match state {
            jobs::EntryCheckpoint::Exited => Ok(shared.exit_code.get()),
            jobs::EntryCheckpoint::Pending => Err(EngineError::new(
                "top-level await is still pending and this build has no async event loop",
            )),
            jobs::EntryCheckpoint::Resolved => {
                if jobs::emit_natural_exit(ctx, shared, promise)?.is_none() {
                    continue;
                }
                Ok(shared.exit_code.get())
            }
        };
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

/// Detect CommonJS entry scripts with explicit require or exports syntax.
pub fn is_commonjs(source: &str) -> bool {
    commonjs::exports(source).0
}

#[cfg(feature = "wasm")]
pub(crate) fn wasm_interrupted() -> bool {
    #[cfg(all(feature = "node", feature = "async-io"))]
    if crate::native::node_worker_threads::terminating() {
        return true;
    }
    #[cfg(feature = "node")]
    if crate::native::node_vm::timed_out() {
        return true;
    }
    false
}
