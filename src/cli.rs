//! Command syntax and validation, independent of the filesystem and runtime.
use clap::builder::{OsStringValueParser, TypedValueParser};
use clap::{ArgAction, Args, Parser, Subcommand, ValueEnum};
use nanojs::Format;
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "nanojs",
    bin_name = "nanojs",
    version,
    about = "A compact QuickJS runtime",
    args_conflicts_with_subcommands = true,
    disable_version_flag = true,
    propagate_version = true,
    after_help = "Formats:\n  .mjs       ES module\n  .js        Detect CommonJS or ES module\n  .cjs       CommonJS\n  .njc       Trusted QuickJS bytecode (signatures unverified)\n\nUse njx sync for locked packages. Trust the entry and its dependency archives."
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,
    #[command(flatten)]
    pub run: Run,
    /// Print version.
    #[arg(short = 'V', visible_short_alias = 'v', long, action = ArgAction::Version, global = true)]
    version: (),
    /// Print Bash completion for the available CLI options.
    #[arg(long)]
    pub completion_bash: bool,
    /// Print compiler metadata for njx.
    #[arg(long, global = true, hide = true)]
    pub compiler_info: bool,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Execute a script, read stdin or start an interactive session.
    Run(Run),
    /// Compile JavaScript to a trusted NJC bytecode file.
    Compile(Compile),
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ModuleFormat {
    Auto,
    #[value(alias = "module")]
    Esm,
    #[value(alias = "commonjs")]
    Cjs,
}

impl ModuleFormat {
    pub fn explicit(self) -> Option<Format> {
        match self {
            Self::Auto => None,
            Self::Esm => Some(Format::Esm),
            Self::Cjs => Some(Format::Cjs),
        }
    }
}

#[derive(Args, Debug)]
pub struct Run {
    #[command(flatten)]
    pub startup: Startup,
    /// Script or '-' for stdin, followed by script arguments. Omit for stdin or a TTY prompt.
    #[arg(num_args = 1.., trailing_var_arg = true, value_name = "ENTRY", value_parser = OsStringValueParser::new().map(PathBuf::from))]
    pub argv: Vec<PathBuf>,
    /// Override the source format.
    #[arg(long, visible_alias = "input-type", help_heading = "Execution")]
    pub format: Option<ModuleFormat>,
    /// Load a locked dependency index from DIR.
    #[arg(long, value_name = "DIR", help_heading = "Execution")]
    pub deps_dir: Option<PathBuf>,
    /// Set the original filename for source read from '-'.
    #[arg(long, value_name = "PATH", help_heading = "Execution")]
    pub entry_path: Option<PathBuf>,
    /// Evaluate inline JavaScript (CommonJS by default).
    #[arg(short, long, value_name = "SOURCE", num_args = 1, allow_hyphen_values = true, conflicts_with_all = ["print", "entry_path"], help_heading = "Execution")]
    pub eval: Vec<String>,
    /// Evaluate an expression and print the result.
    #[arg(
        short,
        long,
        value_name = "EXPR",
        num_args = 1,
        allow_hyphen_values = true,
        conflicts_with = "entry_path",
        help_heading = "Execution"
    )]
    pub print: Vec<String>,
    /// List or run a trusted package.json script. Forward arguments after --.
    #[cfg(all(feature = "node", feature = "async-io"))]
    #[arg(long="run",value_name="SCRIPT",num_args=0..=1,default_missing_value="",conflicts_with_all=["eval","print","test","check","interactive"])]
    pub run_script: Option<String>,
    /// Run JavaScript test files or discover tests in directories (default current directory).
    #[cfg(feature = "node")]
    #[arg(long, conflicts_with_all = ["eval", "print", "entry_path"], help_heading = "Testing")]
    pub test: bool,
    #[cfg(feature = "node")]
    /// Update node:test snapshots.
    #[arg(long, help_heading = "Testing")]
    pub test_update_snapshots: bool,
}

#[derive(Args, Clone, Debug)]
pub struct Startup {
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub inline_builtins: bool,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_only: bool,
    /// Randomize the execution order of test files and siblings.
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_randomize: bool,
    /// Select a reproducible unsigned 32-bit seed.
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing", allow_negative_numbers = true)]
    pub test_random_seed: Option<i64>,
    #[cfg(feature = "node")]
    #[arg(
        long, action = ArgAction::Set, num_args = 0..=1,
        default_missing_value = "true", default_value_t = false, require_equals = true,
        overrides_with = "watch", conflicts_with_all = ["eval", "print", "interactive", "check"]
    )]
    pub watch: bool,
    #[cfg(all(
        feature = "node",
        feature = "async-io",
        any(windows, target_os = "linux")
    ))]
    #[arg(long, alias = "watch_path", value_name = "PATH")]
    pub watch_path: Vec<String>,
    #[cfg(all(
        feature = "node",
        feature = "async-io",
        any(windows, target_os = "linux")
    ))]
    #[arg(
        long,
        alias = "watch_kill_signal",
        default_value = "SIGTERM",
        overrides_with = "watch_kill_signal"
    )]
    pub watch_kill_signal: String,
    /// Keep terminal output across watch restarts.
    #[cfg(all(
        feature = "node",
        feature = "async-io",
        any(windows, target_os = "linux")
    ))]
    #[arg(
        long, alias = "watch_preserve_output", action = ArgAction::Set, num_args = 0..=1,
        default_missing_value = "true", default_value_t = false, require_equals = true,
        overrides_with = "watch_preserve_output"
    )]
    pub watch_preserve_output: bool,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing", value_name = "FILE")]
    pub test_rerun_failures: Option<String>,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_name_pattern: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_skip_pattern: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub experimental_test_tag_filter: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_timeout: Option<u32>,
    #[cfg(feature = "node")]
    #[arg(long,help_heading="Testing",value_parser=clap::value_parser!(u32).range(1..))]
    pub test_concurrency: Option<u32>,
    #[cfg(feature = "node")]
    #[arg(long,help_heading="Testing",value_parser=["process","none"])]
    pub test_isolation: Option<String>,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_reporter: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_global_setup: Option<String>,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_force_exit: bool,
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub test_reporter_destination: Vec<String>,
    /// Start the interactive prompt even with piped input.
    #[arg(short, long, conflicts_with_all = ["argv", "print"])]
    #[cfg_attr(
        not(all(feature = "node", feature = "async-io")),
        arg(conflicts_with = "eval")
    )]
    pub interactive: bool,
    /// Parse the entry without running it.
    #[arg(short, long, conflicts_with_all = ["interactive", "eval", "print"])]
    pub check: bool,
    /// Load a CommonJS module before the entry.
    #[cfg(feature = "node")]
    #[arg(short, long, value_name = "MODULE")]
    pub require: Vec<String>,
    /// Import an ES module after CommonJS preloads.
    #[cfg(feature = "node")]
    #[arg(long, value_name = "MODULE")]
    pub import: Vec<String>,
    #[cfg(all(feature = "node", feature = "async-io"))]
    #[arg(
        long = "experimental-loader",
        visible_alias = "loader",
        value_name = "MODULE"
    )]
    pub loaders: Vec<String>,
    /// Suppress default warning output.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_warnings: bool,
    /// Enable default warning output.
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "no_warnings")]
    pub warnings: bool,
    /// Trace synchronous I/O after the event loop starts.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub trace_sync_io: bool,
    /// Clear unsafe Buffer allocations before returning them.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub zero_fill_buffers: bool,
    /// Check that ArrayBuffer allocations balance at runtime shutdown.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub debug_arraybuffer_allocations: bool,
    /// Prebind WASI system calls instead of looking up names on each invocation.
    #[cfg(all(feature = "node", feature = "wasm"))]
    #[arg(long, overrides_with = "no_turbo_fast_api_calls")]
    pub turbo_fast_api_calls: bool,
    /// Use generic WASI dispatch.
    #[cfg(all(feature = "node", feature = "wasm"))]
    #[arg(long, overrides_with = "turbo_fast_api_calls")]
    pub no_turbo_fast_api_calls: bool,
    /// Reserve bytes for OpenSSL's secure heap.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub secure_heap: Option<usize>,
    /// Minimum allocation in the secure heap.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub secure_heap_min: Option<usize>,
    /// Load the nodejs_conf section of an OpenSSL configuration.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub openssl_config: Option<String>,
    #[cfg(feature = "node")]
    #[arg(long = "tls-min-v1.0")]
    pub tls_min_v1_0: bool,
    #[cfg(feature = "node")]
    #[arg(long = "tls-min-v1.1")]
    pub tls_min_v1_1: bool,
    #[cfg(feature = "node")]
    #[arg(long = "tls-min-v1.2")]
    pub tls_min_v1_2: bool,
    #[cfg(feature = "node")]
    #[arg(long = "tls-min-v1.3")]
    pub tls_min_v1_3: bool,
    #[cfg(feature = "node")]
    #[arg(long = "tls-max-v1.2")]
    pub tls_max_v1_2: bool,
    #[cfg(feature = "node")]
    #[arg(long = "tls-max-v1.3")]
    pub tls_max_v1_3: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub tls_cipher_list: Option<String>,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub tls_keylog: Option<String>,
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "max_http_header_size")]
    pub max_http_header_size: Option<u32>,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub insecure_http_parser: bool,
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "no_use_system_ca")]
    pub use_system_ca: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_use_system_ca: bool,
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "no_use_openssl_ca")]
    pub use_openssl_ca: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_use_openssl_ca: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub use_bundled_ca: bool,
    /// Use promise continuations for async context propagation.
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "async_context_frame")]
    pub no_async_context_frame: bool,
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "no_async_context_frame")]
    pub async_context_frame: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_experimental_websocket: bool,
    /// Enable the EventSource client.
    #[cfg(all(feature = "node", feature = "winter-tc"))]
    #[arg(long)]
    pub experimental_eventsource: bool,
    #[cfg(feature = "node")]
    #[arg(long, hide = true)]
    pub test_udp_no_try_send: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_network_family_autoselection: bool,
    #[cfg(feature = "node")]
    #[arg(long,value_name="MS",value_parser=clap::value_parser!(u32).range(1..))]
    pub network_family_autoselection_attempt_timeout: Option<u32>,
    /// Select how to report unhandled promise rejections.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub unhandled_rejections: Option<String>,
    /// Collect source maps when loading CommonJS modules.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub enable_source_maps: bool,
    /// Abort instead of exiting on an uncaught exception.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub abort_on_uncaught_exception: bool,
    /// Request VM module support (already enabled in Node builds).
    #[cfg(feature = "node")]
    #[arg(long)]
    pub experimental_vm_modules: bool,
    /// Enable ShadowRealm evaluation and independent module graphs.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub experimental_shadow_realm: bool,
    /// Parse source-phase requests in VM modules.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub js_source_phase_imports: bool,
    /// Enable the experimental stream/iter module.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub experimental_stream_iter: bool,
    /// Enable the built-in SQLite module (enabled by default).
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "no_experimental_sqlite")]
    pub experimental_sqlite: bool,
    /// Disable the built-in SQLite module.
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "experimental_sqlite")]
    pub no_experimental_sqlite: bool,
    /// Enable the Web Storage globals.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub experimental_webstorage: bool,
    /// SQLite database used by localStorage.
    #[cfg(feature = "node")]
    #[arg(long, value_name = "FILE")]
    pub localstorage_file: Option<String>,
    /// Restrict access to filesystem and process capabilities.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub permission: bool,
    /// Record permission denials without blocking operations.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub permission_audit: bool,
    /// Print the throw location for uncaught exceptions.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub trace_uncaught: bool,
    /// Omit the version footer from fatal exceptions.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_extra_info_on_fatal_exception: bool,
    /// Also warn for deprecated Buffer construction in dependencies.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub pending_deprecation: bool,
    /// Include warning call sites.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub trace_warnings: bool,
    /// Expose QuickJS cycle collection as global.gc().
    #[cfg(feature = "node")]
    #[arg(long, alias = "expose_gc")]
    pub expose_gc: bool,
    /// Write a heap snapshot on receipt of this signal.
    #[cfg(all(feature = "node", feature = "async-io", unix))]
    #[arg(long)]
    pub heapsnapshot_signal: Option<String>,
    /// Directory for automatically named diagnostic files.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub diagnostic_dir: Option<String>,
    /// Trace environment accesses without printing values.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub trace_env: bool,
    /// Include JavaScript call sites in environment traces.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub trace_env_js_stack: bool,
    /// Include native call sites in environment traces.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub trace_env_native_stack: bool,
    /// Print a stack trace on explicit process exit.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub trace_exit: bool,
    /// Set the maximum number of JavaScript stack frames.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub stack_trace_limit: Option<u32>,
    /// Apply strict mode to CommonJS scripts.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub use_strict: bool,
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub inline_args: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub inline_source: Option<String>,
    /// Add a condition for package exports and imports. May be repeated.
    #[cfg(feature = "node")]
    #[arg(long, short = 'C', value_name = "NAME")]
    pub conditions: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub env_conditions: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub explicit_diagnostics: Vec<String>,
    /// Keep symbolic links when resolving imported modules.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub preserve_symlinks: bool,
    /// Resolve dependencies through a package map.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub experimental_package_map: Option<String>,
    /// Require dynamic import for ES modules.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_experimental_require_module: bool,
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "no_experimental_require_module")]
    pub experimental_require_module: bool,
    /// Enable module mocking in node:test.
    #[cfg(feature = "node")]
    #[arg(long, help_heading = "Testing")]
    pub experimental_test_module_mocks: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub no_addons: bool,
    /// Write a diagnostic report for fatal native addon errors.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub report_on_fatalerror: bool,
    /// Route uncaught native callback exceptions to uncaughtException.
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "no_force_node_api_uncaught_exceptions_policy")]
    pub force_node_api_uncaught_exceptions_policy: bool,
    /// Use legacy exception delivery for pre-v10 addons.
    #[cfg(feature = "node")]
    #[arg(long, overrides_with = "force_node_api_uncaught_exceptions_policy")]
    pub no_force_node_api_uncaught_exceptions_policy: bool,
    /// Append warnings to a file.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub redirect_warnings: Option<String>,
    /// Suppress warnings by name or code.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub disable_warning: Vec<String>,
    /// Delete or reject access to Object.prototype.__proto__.
    #[cfg(feature = "node")]
    #[arg(long,value_parser=["delete","throw"])]
    pub disable_proto: Option<String>,
    /// Request transparent huge pages for executable code.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub use_largepages: Option<String>,
    /// Set the process title.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub title: Option<String>,
    /// Load environment variables from a file.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub env_file: Vec<String>,
    /// Load environment variables if the file exists.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub env_file_if_exists: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub env_flags: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(skip)]
    pub env_file_keys: Vec<String>,
    /// Disable eval and Function constructors in the main realm.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub disallow_code_generation_from_strings: bool,
    /// Freeze JavaScript intrinsics after CommonJS preloads.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub frozen_intrinsics: bool,
    /// Read Node permission options from JSON.
    #[cfg(feature = "node")]
    #[arg(long)]
    pub config_file: Option<PathBuf>,
    #[cfg(feature = "node")]
    #[arg(long, value_name = "PATH")]
    pub allow_fs_read: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(long, value_name = "PATH")]
    pub allow_fs_write: Vec<String>,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub allow_child_process: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub allow_worker: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub allow_wasi: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub allow_addons: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub allow_inspector: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub allow_net: bool,
    #[cfg(feature = "node")]
    #[arg(long)]
    pub allow_openssl_store: bool,
}

impl Startup {
    /// Options from the environment precede command-line options in clap.
    /// Keep the two sources separate when workers replace execArgv.
    #[cfg(feature = "node")]
    pub fn separate_env_conditions(&mut self, conditions: Vec<String>) {
        self.conditions.drain(..conditions.len());
        self.env_conditions = conditions;
    }

    pub fn configure(&self, engine: nanojs::Engine) -> Result<nanojs::Engine, String> {
        #[cfg(feature = "node")]
        let engine = engine.with_startup(nanojs::engine::Startup {
            require: self.require.clone(),
            diagnostics: nanojs::engine::Diagnostics {
                trace_warnings: self.trace_warnings,
                trace_uncaught: self.trace_uncaught,
                no_extra_info_on_fatal_exception: self.no_extra_info_on_fatal_exception,
                trace_exit: self.trace_exit,
                trace_env: self.trace_env,
                trace_env_js_stack: self.trace_env_js_stack,
                trace_env_native_stack: self.trace_env_native_stack,
                stack_trace_limit: self.stack_trace_limit,
                diagnostic_dir: self.diagnostic_dir.clone(),
                #[cfg(all(feature = "async-io", unix))]
                heapsnapshot_signal: self.heapsnapshot_signal.clone(),
                redirect_warnings: self.redirect_warnings.clone(),
                disable_warning: self.disable_warning.clone(),
                no_warnings: self.no_warnings,
                pending_deprecation: self.pending_deprecation,
                trace_sync_io: self.trace_sync_io,
                zero_fill_buffers: self.zero_fill_buffers,
                debug_arraybuffer_allocations: self.debug_arraybuffer_allocations,
                enable_source_maps: self.enable_source_maps,
                abort_on_uncaught_exception: self.abort_on_uncaught_exception,
                unhandled_rejections: self.unhandled_rejections.clone(),
            },
            network: nanojs::engine::NetworkOptions {
                tls_min: if self.tls_min_v1_0 {
                    Some("TLSv1")
                } else if self.tls_min_v1_1 {
                    Some("TLSv1.1")
                } else if self.tls_min_v1_2 {
                    Some("TLSv1.2")
                } else if self.tls_min_v1_3 {
                    Some("TLSv1.3")
                } else {
                    None
                },
                tls_max: if self.tls_max_v1_2 {
                    Some("TLSv1.2")
                } else if self.tls_max_v1_3 {
                    Some("TLSv1.3")
                } else {
                    None
                },
                tls_ciphers: self.tls_cipher_list.clone(),
                tls_keylog: self.tls_keylog.clone(),
                system_ca: if self.use_system_ca {
                    Some(true)
                } else if self.no_use_system_ca {
                    Some(false)
                } else {
                    None
                },
                bundled_ca: self.use_bundled_ca,
                openssl_ca: self.use_openssl_ca,
                max_http_header_size: self.max_http_header_size,
                insecure_http_parser: self.insecure_http_parser,
                no_auto_select_family: self.no_network_family_autoselection,
                auto_select_family_timeout: self.network_family_autoselection_attempt_timeout,
                no_websocket: self.no_experimental_websocket,
                udp_no_try_send: self.test_udp_no_try_send,
            },
            crypto: nanojs::engine::CryptoOptions {
                secure_heap: self.secure_heap,
                secure_heap_min: self.secure_heap_min,
                openssl_config: self.openssl_config.clone(),
            },
            test: nanojs::engine::TestOptions {
                local: self.test_isolation.as_deref() == Some("none"),
                force_exit: self.test_force_exit,
                destination: self.test_reporter_destination.first().cloned(),
                only: self.test_only,
                randomize: self.test_randomize,
                rerun_failures: self.test_rerun_failures.clone(),
                random_seed: self
                    .test_random_seed
                    .map(u32::try_from)
                    .transpose()
                    .map_err(|_| "Invalid test seed")?,
                timeout: self.test_timeout,
                tags: self.experimental_test_tag_filter.clone(),
                names: self.test_name_pattern.clone(),
                skip: self.test_skip_pattern.clone(),
                reporter: self.test_reporter.first().cloned(),
            },
            permission: self.permission || self.permission_audit,
            permission_audit: self.permission_audit,
            expose_gc: self.expose_gc,
            use_strict: self.use_strict,
            inline_args: self.inline_args.clone(),
            inline_source: self.inline_source.clone(),
            conditions: self.conditions.clone(),
            env_conditions: self.env_conditions.clone(),
            node_options: std::env::var("NODE_OPTIONS").ok(),
            explicit_diagnostics: self.explicit_diagnostics.clone(),
            preserve_symlinks: self.preserve_symlinks
                || std::env::var_os("NODE_PRESERVE_SYMLINKS").is_some_and(|v| v == "1"),
            no_require_module: self.no_experimental_require_module,
            module_mocks: self.experimental_test_module_mocks,
            no_addons: self.no_addons,
            report_on_fatalerror: self.report_on_fatalerror,
            force_napi_exceptions: if self.force_node_api_uncaught_exceptions_policy {
                Some(true)
            } else if self.no_force_node_api_uncaught_exceptions_policy {
                Some(false)
            } else {
                None
            },
            package_map: self.experimental_package_map.clone(),
            disable_proto: self.disable_proto.clone(),
            title: self.title.clone(),
            #[cfg(all(target_os = "linux", target_env = "gnu"))]
            set_title: Some(crate::process_title::set),
            #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
            set_title: None,
            env_flags: self.env_flags.clone(),
            disable_eval: self.disallow_code_generation_from_strings,
            frozen_intrinsics: self.frozen_intrinsics,
            read: self.allow_fs_read.clone(),
            write: self.allow_fs_write.clone(),
            grants: [
                (self.allow_child_process, "child", "--allow-child-process"),
                (self.allow_worker, "worker", "--allow-worker"),
                (self.allow_wasi, "wasi", "--allow-wasi"),
                (self.allow_addons, "addon", "--allow-addons"),
                (self.allow_inspector, "inspector", "--allow-inspector"),
                (self.allow_net, "net", "--allow-net"),
                (
                    self.allow_openssl_store,
                    "openssl.store",
                    "--allow-openssl-store",
                ),
            ]
            .into_iter()
            .filter_map(|(enabled, scope, flag)| enabled.then_some((scope, flag)))
            .collect(),
            import: self.import.clone(),
            #[cfg(feature = "async-io")]
            loaders: self.loaders.clone(),
            #[cfg(feature = "async-io")]
            internal_loader: false,
            #[cfg(feature = "wasm")]
            fast_api_calls: if self.turbo_fast_api_calls {
                Some(true)
            } else if self.no_turbo_fast_api_calls {
                Some(false)
            } else {
                None
            },
            no_async_context_frame: self.no_async_context_frame,
            async_context_frame: self.async_context_frame,
            #[cfg(feature = "winter-tc")]
            event_source: self.experimental_eventsource,
            stream_iter: self.experimental_stream_iter,
            sqlite: (self.experimental_sqlite || self.no_experimental_sqlite)
                .then_some(self.experimental_sqlite),
            web_storage: self.experimental_webstorage,
            local_storage_file: self.localstorage_file.clone(),
            vm_modules: self.experimental_vm_modules,
            shadow_realm: self.experimental_shadow_realm,
            source_phase: self.js_source_phase_imports,
            inline_builtins: self.inline_builtins,
        })?;
        Ok(engine)
    }
}

impl Run {
    pub fn validate(&self) -> Result<(), String> {
        #[cfg(feature = "node")]
        if self.startup.tls_min_v1_3 && self.startup.tls_max_v1_2 {
            return Err("either --tls-min-v1.3 or --tls-max-v1.2 can be used, not both".into());
        }
        #[cfg(feature = "node")]
        if self.test && (self.startup.check || self.startup.interactive) {
            return Err("--test conflicts with --check and --interactive".into());
        }
        if self.entry_path.is_some() && !self.argv.first().is_some_and(|p| p.as_os_str() == "-") {
            return Err("--entry-path requires '-' as the entry".into());
        }
        Ok(())
    }
}

#[derive(Args, Debug)]
pub struct Compile {
    /// JavaScript source file.
    #[arg(required_unless_present = "stdio")]
    pub source: Option<PathBuf>,
    /// Write bytecode to FILE (default source with .njc extension).
    #[arg(short, long, value_name = "FILE")]
    pub output: Option<PathBuf>,
    /// Override the source format.
    #[arg(long)]
    pub format: Option<ModuleFormat>,
    /// Serve framed compiler requests over standard input and output.
    #[arg(long, exclusive = true)]
    pub stdio: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argument_boundaries() {
        use clap::CommandFactory;
        Cli::command().debug_assert();
        let cli = Cli::try_parse_from(["nanojs", "app.js", "--help", "--", "-v"]).unwrap();
        assert_eq!(
            cli.run.argv,
            ["app.js", "--help", "--", "-v"].map(PathBuf::from)
        );
        let cli = Cli::try_parse_from(["nanojs", "-p", "-1", "--", "--version"]).unwrap();
        assert_eq!(cli.run.print, ["-1"]);
        assert_eq!(cli.run.argv, [PathBuf::from("--version")]);
        let cli = Cli::try_parse_from(["nanojs", "--entry-path", "a.ts", "-", "--help"]).unwrap();
        cli.run.validate().unwrap();
        assert_eq!(cli.run.argv, ["-", "--help"].map(PathBuf::from));
        let cli = Cli::try_parse_from(["nanojs", "run", "app.njc", "--help"]).unwrap();
        let Some(Command::Run(run)) = cli.command else {
            panic!()
        };
        assert_eq!(run.argv, ["app.njc", "--help"].map(PathBuf::from));
        Cli::try_parse_from(["nanojs", "compile", "--stdio"]).unwrap();
        assert!(Cli::try_parse_from(["nanojs", "compile", "--stdio", "x.js"]).is_err());
    }

    #[test]
    fn help_and_version() {
        use clap::error::ErrorKind;
        for flag in ["-v", "-V", "--version"] {
            assert_eq!(
                Cli::try_parse_from(["nanojs", flag]).unwrap_err().kind(),
                ErrorKind::DisplayVersion
            );
        }
        for cmd in ["run", "compile"] {
            assert_eq!(
                Cli::try_parse_from(["nanojs", cmd, "--help"])
                    .unwrap_err()
                    .kind(),
                ErrorKind::DisplayHelp
            );
        }
    }
}
