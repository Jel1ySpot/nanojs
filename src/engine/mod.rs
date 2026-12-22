//! Engine construction, bootstrap, and entry execution.

pub mod bytecode;
#[cfg(any(feature = "node", feature = "winter-tc"))]
pub(crate) mod clock;
pub(crate) mod commonjs;
#[cfg(feature = "debug")]
pub mod debug;
#[cfg(all(feature = "node", not(feature = "debug")))]
pub(crate) mod debug;
#[cfg(feature = "node")]
mod diagnostic;
#[cfg(feature = "node")]
pub mod dotenv;
#[cfg(feature = "async-io")]
#[path = "loop.rs"]
pub(crate) mod event_loop;
mod expression;
pub(crate) mod internal;
#[cfg(any(feature = "node", feature = "winter-tc"))]
#[path = "../native/intl/mod.rs"]
pub(crate) mod intl;
mod jobs;
pub mod loader;
#[cfg(all(feature = "node", feature = "async-io"))]
mod loader_thread;
#[cfg(feature = "node")]
pub mod node_options;
pub(crate) mod packages;
mod specifier;
#[cfg(feature = "node")]
mod startup;
#[cfg(all(feature = "node", feature = "async-io"))]
pub(crate) mod worker_heap;
#[cfg(feature = "node")]
pub use startup::{CryptoOptions, Diagnostics, NetworkOptions, Startup, TestOptions};
#[cfg(feature = "node")]
pub(crate) const NODE_COMPATIBILITY_VERSION: &str = env!("NJS_NODE_COMPAT");
#[cfg(all(test, feature = "node", feature = "async-io"))]
mod tests;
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

pub use nanojs_format::Format;
use nanojs_package_json::PackageType;

pub(crate) fn detect_source_format(source: &str) -> Format {
    if crate::cjs_exports::scan(source).module_syntax {
        Format::Esm
    } else {
        Format::Cjs
    }
}

/// Apply extension and scope rules before consulting syntax.
pub fn determine_js_format(
    path: &std::path::Path,
    source: &str,
    pkg_type: Option<PackageType>,
) -> Format {
    match path.extension().and_then(|s| s.to_str()) {
        Some("mjs") => Format::Esm,
        Some("cjs") => Format::Cjs,
        _ => match pkg_type {
            Some(PackageType::Module) => Format::Esm,
            Some(PackageType::CommonJs) => Format::Cjs,
            None => detect_source_format(source),
        },
    }
}

#[cfg(feature = "node")]
fn scoped_format(ctx: &Ctx, name: &str, source: &str) -> rquickjs::Result<Format> {
    let kind = match crate::native::hook(ctx, "packageType")? {
        Some(check) => check.call::<_, Option<String>>((name,))?,
        None => None,
    };
    let package_type = match kind.as_deref() {
        Some("module") => Some(PackageType::Module),
        Some("commonjs") => Some(PackageType::CommonJs),
        _ => None,
    };
    Ok(determine_js_format(name.as_ref(), source, package_type))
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
    diagnostic_status: Option<i32>,
}

impl EngineError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            diagnostic_status: None,
        }
    }

    fn diagnostic(message: String) -> Self {
        Self {
            message,
            diagnostic_status: Some(1),
        }
    }

    pub fn is_diagnostic(&self) -> bool {
        self.diagnostic_status.is_some()
    }

    pub fn diagnostic_status(&self) -> Option<i32> {
        self.diagnostic_status
    }

    fn pending_await(_ctx: &Ctx, message: impl Into<String>) -> Self {
        let mut error = Self::new(message);
        #[cfg(feature = "node")]
        {
            let status = crate::native::hook(_ctx, "pendingAwaitStatus")
                .and_then(|hook| hook.map(|get| get.call::<_, i32>(())).transpose());
            match status {
                Ok(code) => error.diagnostic_status = Some(code.unwrap_or(13)),
                Err(err) => return caught(_ctx, err),
            }
        }
        error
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

/// A rejected promise, or a late handler notification when the reason is absent.
pub(crate) struct UnhandledRejection {
    pub reason: Option<Persistent<Value<'static>>>,
    pub promise: Persistent<Value<'static>>,
    #[cfg(feature = "node")]
    pub handled_stack: Option<Persistent<Value<'static>>>,
}

/// State shared by the engine, native bridges, and the event loop.
pub(crate) struct Shared {
    #[cfg(feature = "node")]
    pub milestones: clock::Milestones,
    #[cfg(all(feature = "node", feature = "async-io"))]
    loader: std::cell::OnceCell<loader_thread::LoaderThread>,
    #[cfg(all(feature = "wasm", not(feature = "async-io")))]
    compilations: RefCell<VecDeque<wasm::Pending>>,
    #[cfg(feature = "std-api")]
    pub files: crate::native::fs::handles::FileOwner,
    #[cfg(all(feature = "node", feature = "async-io"))]
    pub worker_heap: std::cell::OnceCell<worker_heap::Budget>,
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
            #[cfg(feature = "node")]
            milestones: Default::default(),
            #[cfg(all(feature = "node", feature = "async-io"))]
            loader: Default::default(),
            #[cfg(all(feature = "wasm", not(feature = "async-io")))]
            compilations: Default::default(),
            #[cfg(all(feature = "node", feature = "async-io"))]
            worker_heap: Default::default(),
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
    #[cfg(feature = "node")]
    check_package_type: bool,
    options: EngineOptions,
    // Drop order matters: JS-owning context before the runtime, and the shared
    // state (which may retain Persistent callbacks) is explicitly cleared.
    shared: Option<Rc<Shared>>,
    context: Option<Context>,
    runtime: Option<Runtime>,
}

fn entry_directory() -> Result<PathBuf, EngineError> {
    let cwd = std::env::current_dir();
    #[cfg(feature = "node")]
    if matches!(&cwd,Err(e) if e.kind()==std::io::ErrorKind::NotFound) {
        let mut executable =
            std::env::current_exe().map_err(|e| EngineError::new(e.to_string()))?;
        executable.pop();
        return Ok(executable);
    }
    cwd.map_err(|e| EngineError::new(e.to_string()))
}

impl Engine {
    pub fn new(options: EngineOptions) -> Result<Self, EngineError> {
        let entry = dunce::canonicalize(&options.entry).map_err(|error| {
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

    /// Use the same source for format detection and evaluation. Unlike an
    /// inline source, a file keeps its canonical filename in argv.
    pub fn detect_entry_format(mut self) -> Result<Self, EngineError> {
        let source = self.entry_source()?;
        #[cfg(feature = "node")]
        {
            self.check_package_type = true;
        }
        #[cfg(not(feature = "node"))]
        {
            self.options.format = determine_js_format(&self.options.entry, &source, None);
        }
        self.source = Some(source);
        Ok(self)
    }

    /// Run source supplied by the caller with a virtual filename relative to cwd.
    pub fn from_source(mut options: EngineOptions, source: String) -> Result<Self, EngineError> {
        if options.entry.is_relative() {
            options.entry = entry_directory()?.join(&options.entry);
        }
        Self::initialize(options, Some(source))
    }

    fn initialize(options: EngineOptions, source: Option<String>) -> Result<Self, EngineError> {
        let entry = &options.entry;
        #[cfg(any(feature = "node", feature = "winter-tc"))]
        clock::initialize();
        #[cfg(feature = "node")]
        let node_start = clock::now();
        let runtime = Runtime::new().map_err(js_error)?;
        #[cfg(feature = "node")]
        let engine_start = clock::now();
        #[cfg(all(feature = "node", any(target_os = "linux", windows)))]
        configure_stack(&runtime);
        runtime.set_loader(loader::NanoResolver, loader::NanoLoader);

        let unhandled: Rc<RefCell<Vec<UnhandledRejection>>> = Rc::new(RefCell::new(Vec::new()));
        let tracker = unhandled.clone();
        runtime.set_host_promise_rejection_tracker(Some(Box::new(
            move |ctx, promise, reason, handled| {
                let promise = Persistent::save(&ctx, promise);
                let mut list = tracker.borrow_mut();
                if handled {
                    if let Some(index) = list.iter().position(|item| item.promise == promise) {
                        list.remove(index);
                    } else if cfg!(feature = "node") {
                        list.push(UnhandledRejection {
                            promise,
                            reason: None,
                            #[cfg(feature = "node")]
                            handled_stack: ctx
                                .userdata::<Startup>()
                                .filter(|s| s.diagnostics.trace_warnings)
                                .map(|_| Persistent::save(&ctx, debug::rejection_stack(&ctx))),
                        });
                    }
                } else if !list.iter().any(|item| item.promise == promise) {
                    list.push(UnhandledRejection {
                        reason: Some(Persistent::save(&ctx, reason)),
                        promise,
                        #[cfg(feature = "node")]
                        handled_stack: None,
                    });
                }
            },
        )));

        let context = Context::full(&runtime).map_err(js_error)?;
        #[cfg(windows)]
        context.with(|ctx| timezone::install(&ctx));

        let entry_display = entry.to_string_lossy().into_owned();
        let mut shared = Shared::new(&options, entry_display, unhandled);
        #[cfg(feature = "node")]
        {
            shared.milestones.node_start = node_start;
            shared.milestones.engine_start = engine_start;
            shared.milestones.environment = clock::now();
        }
        if source.is_some() {
            shared.argv.remove(1);
        }
        let shared = Rc::new(shared);

        Ok(Self {
            source,
            #[cfg(feature = "node")]
            check_package_type: false,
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
    /// Enable loading standalone NJC dependencies from disk.
    ///
    /// # Safety
    /// Every reachable .njc file (including in workers and loaders) must be
    /// trusted compiler output. NJC integrity checks do not authenticate it.
    pub unsafe fn with_trusted_njc(self) -> Result<Self, EngineError> {
        self.with_userdata(bytecode::DiskModules::default())
    }

    pub(crate) fn with_userdata<
        T: 'static + for<'js> rquickjs::JsLifetime<'js, Changed<'static> = T>,
    >(
        self,
        data: T,
    ) -> Result<Self, EngineError> {
        self.context.as_ref().unwrap().with(|ctx| {
            ctx.store_userdata(data)
                .map_err(|_| EngineError::new("cannot install engine context data"))
        })?;
        Ok(self)
    }
    pub fn run(self) -> Result<RunOutcome, EngineError> {
        self.run_entry(None, None)
    }

    /// Execute a precompiled entry using the configured path and format.
    ///
    /// # Safety
    /// Supply trusted bytes produced by bytecode::compile with this engine.
    /// A checksum or a version match alone cannot establish trust.
    pub unsafe fn run_compiled(self, bytes: &[u8]) -> Result<RunOutcome, EngineError> {
        self.run_entry(Some(bytes), None)
    }

    fn run_entry(
        mut self,
        bytes: Option<&[u8]>,
        output: Option<&mut Option<String>>,
    ) -> Result<RunOutcome, EngineError> {
        let shared = self
            .shared
            .clone()
            .ok_or_else(|| EngineError::new("engine was already consumed"))?;
        let context = self
            .context
            .take()
            .ok_or_else(|| EngineError::new("engine has no context"))?;

        let result = context.with(|ctx| {
            let result = self.run_in_context(&ctx, &shared, bytes, output);
            #[cfg(feature = "node")]
            crate::native::napi::cleanup(&ctx);
            #[cfg(all(feature = "node", feature = "async-io"))]
            if let Some(budget) = shared.worker_heap.get() {
                budget.finish(&ctx)?;
            }
            result
        });

        #[cfg(all(feature = "wasm", not(feature = "async-io")))]
        shared.compilations.borrow_mut().clear();
        shared.next_ticks.borrow_mut().clear();
        shared.unhandled.borrow_mut().clear();
        #[cfg(feature = "async-io")]
        shared.event_loop.borrow_mut().clear();

        // Drop JS-owning state before the runtime.
        self.context = None;
        self.shared = None;
        drop(context);
        self.runtime = None;

        result.map(|exit_code| RunOutcome { exit_code })
    }

    fn run_in_context(
        &mut self,
        ctx: &Ctx,
        shared: &Rc<Shared>,
        bytes: Option<&[u8]>,
        output: Option<&mut Option<String>>,
    ) -> Result<i32, EngineError> {
        crate::native::install(ctx, shared).map_err(|error| caught(ctx, error))?;
        bootstrap(ctx).map_err(|error| caught(ctx, error))?;
        #[cfg(feature = "node")]
        if self.check_package_type {
            self.options.format =
                scoped_format(ctx, &shared.entry_display, self.source.as_deref().unwrap())
                    .map_err(|e| caught(ctx, e))?;
        }
        #[cfg(feature = "node")]
        shared.milestones.bootstrap.set(clock::now());
        #[cfg(all(feature = "node", feature = "async-io"))]
        if crate::native::node_worker_threads::is_worker(ctx) {
            shared.event_loop.borrow_mut().begin_run();
        }
        #[cfg(feature = "node")]
        if let Some(startup) = ctx.userdata::<Startup>() {
            startup.preload(ctx, shared)?;
            if shared.exiting.get() {
                return Ok(shared.exit_code.get());
            }
        }
        #[cfg(feature = "node")]
        if bytes.is_none()
            && output.is_none()
            && ctx
                .userdata::<Startup>()
                .is_some_and(|s| !s.require.is_empty() || !s.import.is_empty())
        {
            if let Some(run) = crate::native::hook(ctx, "runMain").map_err(|e| caught(ctx, e))? {
                if run
                    .call::<_, bool>((shared.entry_display.as_str(),))
                    .map_err(|e| caught(ctx, e))?
                {
                    return self.finish_entry(ctx, shared, ctx.eval("Promise.resolve()"));
                }
            }
        }
        if let Some(output) = output {
            return self.expression(ctx, shared, output);
        }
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
                #[cfg(all(feature = "node", feature = "async-io"))]
                if crate::native::node_worker_threads::is_worker(ctx) {
                    jobs::uncaught(ctx, error)?;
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

        let promise: Promise = ctx
            .eval("Promise.resolve()")
            .map_err(|error| caught(ctx, error))?;
        #[cfg(all(feature = "node", feature = "async-io"))]
        if crate::native::node_worker_threads::eval_script(ctx) {
            let mut options = rquickjs::context::EvalOptions::default();
            options.strict = false;
            options.filename = Some("[worker eval]".into());
            if let Err(error) = ctx.eval_with_options::<Value, _>(source, options) {
                if shared.exiting.get() {
                    return Ok(shared.exit_code.get());
                }
                jobs::uncaught(ctx, error)?;
            }
            return self.drive_entry(ctx, shared, &promise);
        }
        let execute: Function = internal::import(ctx, "core.js")
            .and_then(|ns| ns.get("cjsExecuteEntry"))
            .map_err(|error| caught(ctx, error))?;
        if let Err(error) = execute.call::<_, Value>((source, filename.clone(), true)) {
            if shared.exiting.get() {
                return Ok(shared.exit_code.get());
            }
            jobs::uncaught(ctx, error)?;
        }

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

#[cfg(windows)]
mod timezone;

#[cfg(all(feature = "node", windows))]
fn configure_stack(runtime: &Runtime) {
    let (mut low, mut high) = (0, 0);
    // SAFETY: both out parameters point to writable stack bounds.
    unsafe {
        windows_sys::Win32::System::Threading::GetCurrentThreadStackLimits(&mut low, &mut high)
    };
    let here = std::ptr::addr_of!(low) as usize;
    let available = here.min(high).saturating_sub(low);
    const RESERVED: usize = 1024 * 1024;
    if available > 2 * RESERVED {
        runtime.set_max_stack_size((available - RESERVED).min(8 * RESERVED));
    }
}

#[cfg(all(feature = "node", target_os = "linux"))]
fn configure_stack(runtime: &Runtime) {
    const RESERVED: usize = 1024 * 1024;
    const MAX_JS_STACK: usize = 8 * 1024 * 1024;
    // Leave headroom for Rust callbacks and smaller worker thread stacks.
    unsafe {
        let mut attr = std::mem::MaybeUninit::uninit();
        if libc::pthread_getattr_np(libc::pthread_self(), attr.as_mut_ptr()) != 0 {
            return;
        }
        let mut attr = attr.assume_init();
        let mut base = std::ptr::null_mut();
        let mut size = 0;
        let rc = libc::pthread_attr_getstack(&attr, &mut base, &mut size);
        libc::pthread_attr_destroy(&mut attr);
        if rc == 0 {
            let here = std::ptr::addr_of!(size) as usize;
            let available = here.saturating_sub(base as usize).min(size);
            if available > 2 * RESERVED {
                runtime.set_max_stack_size((available - RESERVED).min(MAX_JS_STACK));
            }
        }
    }
}

fn bootstrap(ctx: &Ctx) -> rquickjs::Result<()> {
    use internal::import;
    import(ctx, "core.js")?;
    // Both the standalone CommonJS resolver and Node use native path syntax.
    #[cfg(all(target_os = "windows", feature = "std-api"))]
    import(ctx, "node/path_win32.js")?;
    #[cfg(feature = "wasm")]
    import(ctx, "wasm.js")?
        .get::<_, Function>("install")?
        .call::<_, ()>(())?;
    #[cfg(any(feature = "node", feature = "winter-tc"))]
    {
        import(ctx, "web_platform.js")?;
        intl::install(ctx)?;
    }
    #[cfg(feature = "std-api")]
    import(ctx, "std_api.js")?;
    #[cfg(feature = "winter-tc")]
    import(ctx, "wintertc.js")?;
    #[cfg(feature = "node")]
    {
        import(ctx, "node/bootstrap.js")?;
        #[cfg(feature = "async-io")]
        {
            import(ctx, "node/bootstrap_io.js")?;
            if crate::native::node_worker_threads::is_worker(ctx) {
                import(ctx, "node/worker_threads.js")?;
            }
        }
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
            jobs::EntryCheckpoint::Pending => Err(EngineError::pending_await(
                ctx,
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
        CaughtError::Exception(exception) => {
            let mut description = exception.to_string();
            if let Ok(name) = exception.as_object().get::<_, String>("name") {
                if !name.is_empty() && name != "Error" && description.starts_with("Error:") {
                    description.replace_range(..5, &name);
                }
            }
            #[cfg(feature = "node")]
            if description.contains("(njs:internal/node/") {
                description = description.replace("(njs:internal/node/", "(node:internal/");
            }
            EngineError::new(description)
        }
        CaughtError::Value(value) => EngineError::new(format_thrown(ctx, value)),
        CaughtError::Error(error) => EngineError::new(error.to_string()),
    }
}

pub(crate) fn js_error(error: JsError) -> EngineError {
    EngineError::new(error.to_string())
}

#[cfg(feature = "node")]
pub(crate) fn after_ticks(ctx: Ctx) -> rquickjs::Result<Option<String>> {
    let shared = crate::native::shared(&ctx)?;
    Ok(jobs::drain_microtasks(&ctx, &shared)
        .err()
        .map(|error| error.to_string()))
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
        if crate::native::shared(ctx).map_err(js_error)?.exiting.get()
            || jobs::dispatch_uncaught(ctx, &value)?
        {
            return Ok(true);
        }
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
                    if value.is_error() && stack.trim_start().starts_with("at ") {
                        if let Ok(name) = object.get::<_, String>("name") {
                            if !name.is_empty() {
                                return format!("{name}: {message}\n{stack}");
                            }
                        }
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
pub(crate) fn wasm_interrupted(_ctx: &Ctx) -> bool {
    #[cfg(all(feature = "node", feature = "async-io"))]
    if crate::native::node_worker_threads::terminating(_ctx) {
        return true;
    }
    #[cfg(feature = "node")]
    if crate::native::node_vm::timed_out(_ctx) {
        return true;
    }
    false
}
