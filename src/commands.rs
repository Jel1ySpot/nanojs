use crate::{
    batch,
    cli::{Cli, Command, Compile, ModuleFormat, Run, Startup},
    executable, njc, repl,
};
#[cfg(feature = "node")]
mod env_files;
mod help;
#[cfg(feature = "node")]
mod large_pages;
#[cfg(all(
    feature = "node",
    feature = "async-io",
    any(windows, target_os = "linux")
))]
mod watch;
use clap::{CommandFactory, FromArgMatches};
use nanojs::{Engine, EngineOptions, Format};
use std::{
    fs,
    io::{self, IsTerminal},
    path::{Path, PathBuf},
};

// Option diagnostics use the host's line terminator, including when
// redirected. JS streams and exception reports keep their own formatting.
macro_rules! option_error {
    ($($arg:tt)*) => {
        eprint!("{}{}",format_args!($($arg)*), if cfg!(windows) {"\r\n"} else {"\n"})
    };
}

// Only the Node short forms need normalization. Clap owns option arity and aliases.
fn separate_value(command: &clap::Command, flag: &str) -> bool {
    command.get_arguments().any(|arg| {
        if arg.is_require_equals_set() || !arg.get_action().takes_values() {
            return false;
        }
        if let Some(name) = flag.strip_prefix("--") {
            return arg.get_long() == Some(name)
                || arg.get_all_aliases().is_some_and(|a| a.contains(&name));
        }
        flag.strip_prefix('-')
            .filter(|s| s.len() == 1)
            .is_some_and(|s| {
                let ch = s.as_bytes()[0] as char;
                arg.get_short() == Some(ch)
                    || arg.get_all_short_aliases().is_some_and(|a| a.contains(&ch))
            })
    })
}

/// Standalone programs own their argv. Consume only complete, documented
/// condition flags at the front, preserving the first program argument.
#[cfg(feature = "node")]
fn app_conditions(
    args: &mut std::iter::Peekable<impl Iterator<Item = std::ffi::OsString>>,
) -> Result<Vec<std::ffi::OsString>, String> {
    let mut flags = Vec::new();
    while let Some(flag) = args.peek().and_then(|v| v.to_str()) {
        let separate = matches!(flag, "-C" | "--conditions");
        if !separate && !flag.starts_with("--conditions=") {
            break;
        }
        flags.push(args.next().unwrap());
        if separate {
            flags.push(args.next().ok_or("missing condition name")?);
        }
    }
    Ok(flags)
}

pub fn run() -> Result<i32, String> {
    let mut args = std::env::args_os();
    let program = args
        .next()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let runtime = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    let executable = Path::new("/proc/self/exe");
    #[cfg(not(target_os = "linux"))]
    let executable = runtime.as_path();
    if let Some(app) = executable::application(executable).map_err(|e| e.to_string())? {
        #[cfg(feature = "node")]
        let mut args = args.peekable();
        #[cfg(feature = "node")]
        let startup_args = app_conditions(&mut args)?;
        let mut argv = vec![runtime.to_string_lossy().into_owned()];
        argv.extend(args.map(|v| v.to_string_lossy().into_owned()));
        let engine = Engine::from_source(
            EngineOptions {
                program,
                entry: runtime,
                format: Format::Esm,
                args: argv,
            },
            "import 'njx-root'".into(),
        )
        .map_err(|e| e.to_string())?;
        // SAFETY: embedded archives belong to the trusted executable.
        let engine = unsafe {
            engine.with_packages(std::path::Path::new("."), &app.index, Some(app.blobs))?
        };
        let mut args = app.startup_args;
        nanojs_format::index::expand_grants(&mut args)?;
        let mut argv: Vec<std::ffi::OsString> = std::iter::once("nanojs".into())
            .chain(args.into_iter().map(Into::into))
            .collect();
        #[cfg(feature = "node")]
        let env_options = {
            argv.extend(startup_args);
            env_files::node_options(&mut argv, 1)?
        };
        let engine = if argv.len() == 1 {
            engine
        } else {
            #[cfg(feature = "node")]
            let (options, env_conditions) = match env_options {
                Some(parsed) => parsed,
                None => (
                    Cli::command()
                        .try_get_matches_from(argv)
                        .map_err(|e| e.to_string())?,
                    Vec::new(),
                ),
            };
            #[cfg(not(feature = "node"))]
            let options = Cli::command()
                .try_get_matches_from(argv)
                .map_err(|e| e.to_string())?;
            let mut startup = Cli::from_arg_matches(&options)
                .map_err(|e| e.to_string())?
                .run
                .startup;
            #[cfg(feature = "node")]
            {
                startup.separate_env_conditions(env_conditions);
                apply_permissions(&mut startup)?;
            }
            startup.configure(engine)?
        };
        return engine.run().map(|v| v.exit_code).map_err(|e| e.to_string());
    }
    // Clap treats the e in -pe as the value of -p. Stop at the script boundary.
    let mut args = std::env::args_os().peekable();
    let mut prefix = Vec::new();
    prefix.extend(args.next());
    let command = Cli::command();
    let explicit_run = args.peek().is_some_and(|arg| arg == "run");
    if explicit_run {
        prefix.extend(args.next());
    }
    #[cfg(feature = "node")]
    let first_option = prefix.len();
    let mut inline = Vec::new();
    while let Some(arg) = args.peek() {
        let Some(flag) = arg.to_str() else {
            break;
        };
        if !flag.starts_with('-') || matches!(flag, "-" | "--") {
            break;
        }
        if let Some((name, source)) = flag
            .split_once('=')
            .filter(|(name, _)| matches!(*name, "--eval" | "--print"))
        {
            inline.push(arg.clone());
            prefix.push(name.into());
            prefix.push(source.into());
            args.next();
            continue;
        }
        #[cfg(feature = "node")]
        if let Some(id) = flag.strip_prefix("--security-revert=") {
            option_error!("{program}: Error: Attempt to revert an unknown CVE [{id}]");
            return Ok(12);
        }
        let combined = matches!(flag, "-pe" | "-ep");
        let takes_value = separate_value(&command, flag);
        let expression = combined || matches!(flag, "-e" | "--eval" | "-p" | "--print");
        let original = args.next().unwrap();
        inline.push(original.clone());
        if !expression {
            prefix.push(original);
            if takes_value {
                if let Some(value) = args.next() {
                    inline.push(value.clone());
                    prefix.push(value);
                }
            }
            continue;
        }
        let flag = if combined { "-p".into() } else { original };
        #[cfg(feature = "node")]
        if (flag == "-e" || flag == "--eval")
            && prefix.iter().any(|arg| arg == "--check" || arg == "-c")
        {
            option_error!(
                "{}: either --check or --eval can be used, not both",
                runtime.display()
            );
            return Ok(9);
        }
        let mut source = args.next();
        inline.extend(source.iter().cloned());
        if source.is_none() && (flag == "-e" || flag == "--eval") {
            option_error!(
                "{}: {} requires an argument",
                runtime.display(),
                flag.to_string_lossy()
            );
            return Ok(9);
        }
        if flag == "-p" || flag == "--print" {
            if source.as_ref().is_some_and(|s| s == "-e" || s == "--eval") {
                source = args.next();
                inline.extend(source.iter().cloned());
            }
            if let Some(text) = source.as_ref().and_then(|s| s.to_str()) {
                if let Some(value) = text
                    .strip_prefix("--eval=")
                    .or_else(|| text.strip_prefix('\\').filter(|v| v.starts_with('-')))
                {
                    source = Some(value.into());
                }
            }
        } else if source.as_ref().is_some_and(|s| s == "-p" || s == "--print") {
            option_error!(
                "{}: {} requires an argument",
                runtime.display(),
                flag.to_string_lossy()
            );
            return Ok(9);
        }
        prefix.push(flag);
        prefix.extend(source);
    }
    prefix.extend(args);
    let mut matches = match command.try_get_matches_from(&prefix) {
        Ok(matches) => matches,
        Err(error) => {
            #[cfg(feature = "node")]
            if error.kind() == clap::error::ErrorKind::DisplayHelp {
                help::print(&error.to_string());
                return Ok(0);
            }
            #[cfg(feature = "node")]
            if error.kind() == clap::error::ErrorKind::UnknownArgument {
                if let Some(flag) = error.get(clap::error::ContextKind::InvalidArg) {
                    let name = flag.to_string();
                    if let Some(positive) = name.strip_prefix("--no-") {
                        if Cli::command().get_arguments().any(|arg| {
                            arg.get_long() == Some(positive) && arg.get_action().takes_values()
                        }) {
                            option_error!("{program}: {flag} is an invalid negation because it is not a boolean option");
                            return Ok(9);
                        }
                    }
                    option_error!("{program}: bad option: {flag}");
                    return Ok(9);
                }
            }
            error.exit();
        }
    };
    #[cfg(feature = "node")]
    let (env_flags, env_file_keys) = match env_files::load(&matches) {
        Ok(flags) => flags,
        Err(message) => {
            option_error!("{program}: {message}");
            return Ok(9);
        }
    };
    #[cfg(feature = "node")]
    let explicit_diagnostics = {
        let cli = matches.subcommand_matches("run").unwrap_or(&matches);
        nanojs::engine::node_options::WORKER_DIAGNOSTICS
            .iter()
            .filter(|flag| {
                cli.try_get_one::<bool>(&flag[2..].replace('-', "_"))
                    .ok()
                    .flatten()
                    == Some(&true)
            })
            .map(|flag| flag.to_string())
            .collect()
    };
    #[cfg(feature = "node")]
    let mut env_conditions = Vec::new();
    #[cfg(feature = "node")]
    if matches.subcommand_name() != Some("compile") {
        match env_files::node_options(&mut prefix, first_option) {
            Ok(Some((parsed, conditions))) => {
                matches = parsed;
                env_conditions = conditions;
            }
            Ok(None) => {}
            Err(error) => {
                option_error!("{program}: {error}");
                return Ok(9);
            }
        }
    }
    let cli = Cli::from_arg_matches_mut(&mut matches).unwrap_or_else(|e| e.exit());
    #[cfg(feature = "node")]
    let cli = {
        let mut cli = cli;
        let run = match &mut cli.command {
            Some(Command::Run(run)) => run,
            _ => &mut cli.run,
        };
        run.startup.env_flags = env_flags;
        run.startup.env_file_keys = env_file_keys;
        run.startup.explicit_diagnostics = explicit_diagnostics;
        run.startup.separate_env_conditions(env_conditions);
        if let Some(source) = run.eval.last().or_else(|| run.print.last()) {
            let inline_args: Vec<_> = inline
                .into_iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
            if !run.print.is_empty()
                && matches!(run.format, Some(ModuleFormat::Esm))
                && inline_args
                    .iter()
                    .any(|s| s == "--input-type" || s.starts_with("--input-type="))
            {
                return Err(
                    "Error [ERR_EVAL_ESM_CANNOT_PRINT]: --print cannot be used with ESM input"
                        .into(),
                );
            }
            run.startup.inline_args = inline_args;
            run.startup.inline_source = Some(source.clone());
        }
        match run.startup.use_largepages.as_deref() {
            None | Some("off") => {}
            Some(mode @ ("on" | "silent")) => {
                if let Err(error) = large_pages::enable() {
                    if mode == "on" {
                        option_error!("{program}: Cannot map executable to large pages: {error}");
                    }
                }
            }
            Some(_) => {
                option_error!("{program}: invalid value for --use-largepages");
                return Ok(9);
            }
        }
        cli
    };
    if cli.completion_bash {
        help::completion();
        return Ok(0);
    }
    if cli.compiler_info {
        println!(
            "{}",
            serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "features": nanojs::info::runtime_info::features(),
                "fingerprint": njc::ENGINE,
                "app_startup": cfg!(feature="node"),
            })
        );
        return Ok(0);
    }
    match cli.command {
        Some(Command::Compile(options)) => compile_command(options),
        Some(Command::Run(options)) => execute(program, options),
        None => execute(program, cli.run),
    }
}

fn compile_command(options: Compile) -> Result<i32, String> {
    if options.stdio {
        return batch::serve().map(|_| 0).map_err(|e| e.to_string());
    }
    let entry = options.source.ok_or("missing source file")?;
    if entry.extension().is_some_and(|ext| ext == "njc") {
        return Err("compile expects JavaScript source".into());
    }
    let source = read(&entry)?;
    let format = match options.format.and_then(ModuleFormat::explicit) {
        Some(format) => format,
        None if entry.extension().is_none_or(|ext| ext == "js") => {
            let text = std::str::from_utf8(&source).map_err(|e| e.to_string())?;
            let scope = dunce::canonicalize(&entry).map_err(|e| e.to_string())?;
            let manifest = scope
                .ancestors()
                .skip(1)
                .take_while(|dir| !dir.ends_with("node_modules"))
                .find_map(|dir| {
                    ["nano.toml", "package.json"]
                        .into_iter()
                        .map(|name| dir.join(name))
                        .find(|p| p.is_file())
                });
            let ty = if let Some(path) = manifest {
                if path.ends_with("nano.toml") {
                    let bytes = read(&path)?;
                    nanojs_package_json::nano_scope(
                        std::str::from_utf8(&bytes).map_err(|e| e.to_string())?,
                    )
                    .map_err(|e| format!("{e}: {}", path.display()))?;
                    None
                } else {
                    nanojs_package_json::PackageJson::parse(&read(&path)?)
                        .map_err(|e| format!("{e}: {}", path.display()))?
                        .package_type
                }
            } else {
                None
            };
            nanojs::engine::determine_js_format(&entry, text, ty)
        }
        None => infer_format(&entry)?,
    };
    let bytes = compile(&source, format)?;
    let output = options
        .output
        .unwrap_or_else(|| entry.with_extension("njc"));
    executable::write(&output, &bytes)
        .map_err(|e| format!("cannot write '{}': {e}", output.display()))?;
    Ok(0)
}

pub(super) fn compile(source: &[u8], format: Format) -> Result<Vec<u8>, String> {
    let text = std::str::from_utf8(source).map_err(|e| e.to_string())?;
    nanojs::engine::bytecode::compile(text, format)
        .map(|payload| njc::encode(format, &payload))
        .map_err(|e| e.to_string())
}

fn infer_format(entry: &Path) -> Result<Format, String> {
    match entry.extension().and_then(|extension| extension.to_str()) {
        Some("mjs") | Some("js") => Ok(Format::Esm),
        Some("cjs") => Ok(Format::Cjs),
        _ => Err(format!(
            "cannot infer module format for '{}'; use --format esm or --format cjs",
            entry.display()
        )),
    }
}

fn read(path: &Path) -> Result<Vec<u8>, String> {
    fs::read(path).map_err(|e| format!("{}: {e}", path.display()))
}

#[cfg(feature = "node")]
fn apply_permissions(startup: &mut Startup) -> Result<(), String> {
    if let Some(path) = &startup.config_file {
        let bytes = read(path)?;
        let config: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
        if let Some(policy) = config.get("permission") {
            for (name, value) in policy.as_object().ok_or("permission must be an object")? {
                let target = match name.as_str() {
                    "permission" => &mut startup.permission,
                    "allow-child-process" => &mut startup.allow_child_process,
                    "allow-worker" => &mut startup.allow_worker,
                    "allow-net" => &mut startup.allow_net,
                    "allow-inspector" => &mut startup.allow_inspector,
                    "allow-openssl-store" => &mut startup.allow_openssl_store,
                    "allow-addons" => &mut startup.allow_addons,
                    "allow-wasi" => &mut startup.allow_wasi,
                    "allow-fs-read" | "allow-fs-write" => {
                        let paths = if name == "allow-fs-read" {
                            &mut startup.allow_fs_read
                        } else {
                            &mut startup.allow_fs_write
                        };
                        for path in value.as_array().ok_or("filesystem grants must be arrays")? {
                            paths.push(
                                path.as_str()
                                    .ok_or("filesystem grants must be strings")?
                                    .to_owned(),
                            );
                        }
                        continue;
                    }
                    _ => return Err(format!("unknown permission key: {name}")),
                };
                *target |= value
                    .as_bool()
                    .ok_or_else(|| format!("{name} must be a boolean"))?;
            }
        }
    }
    Ok(())
}

fn execute(program: String, mut options: Run) -> Result<i32, String> {
    options.validate()?;
    #[cfg(feature = "node")]
    if options.test_update_snapshots {
        std::env::set_var("NANOJS_TEST_UPDATE_SNAPSHOTS", "1");
    }
    let format = options.format.and_then(ModuleFormat::explicit);
    let deps = options.deps_dir.as_deref();
    let startup = &mut options.startup;
    #[cfg(feature = "node")]
    {
        if let Some(mode) = startup.unhandled_rejections.as_deref() {
            if !matches!(
                mode,
                "throw" | "strict" | "warn" | "warn-with-error-code" | "none"
            ) {
                return Err(format!("invalid value for --unhandled-rejections: {mode}"));
            }
        }
        if let Some(seed) = startup.test_random_seed {
            if u32::try_from(seed).is_err() {
                return Err(format!(
                    r#"The value of "--test-random-seed" is out of range. It must be >= 0 && <= 4294967295. Received {seed}"#
                ));
            }
        }
        if startup.watch || startup.test_rerun_failures.is_some() {
            let mode = if startup.watch {
                "watch"
            } else {
                "rerun failures"
            };
            if startup.test_randomize || startup.test_random_seed.is_some() {
                let key = if startup.test_randomize {
                    "randomize"
                } else {
                    "randomSeed"
                };
                return Err(format!(
                    "The property 'options.{key}' is not supported with {mode} mode."
                ));
            }
            #[cfg(not(all(feature = "async-io", any(windows, target_os = "linux"))))]
            if startup.watch {
                return Err(format!("{mode} mode is unavailable in this build"));
            }
        }
        if startup.use_openssl_ca && (startup.use_system_ca || startup.use_bundled_ca) {
            let other = if startup.use_system_ca {
                "--use-system-ca"
            } else {
                "--use-bundled-ca"
            };
            option_error!(
                "{}: either --use-openssl-ca or {other} can be used, not both",
                std::env::current_exe()
                    .map_err(|e| e.to_string())?
                    .display()
            );
            return Ok(9);
        }
        apply_permissions(startup)?;
        startup.inline_builtins = !options.print.is_empty() || !options.eval.is_empty();
    }
    #[cfg(all(
        feature = "node",
        feature = "async-io",
        any(windows, target_os = "linux")
    ))]
    if startup.watch || !startup.watch_path.is_empty() {
        return watch::run(program, &options);
    }
    #[cfg(all(feature = "node", feature = "async-io"))]
    if let Some(script) = options.run_script {
        let mut args = vec![script];
        args.extend(std::env::args().skip_while(|value| value != "--").skip(1));
        return source_entry(
            EngineOptions {
                program,
                entry: "[run]".into(),
                format: Format::Cjs,
                args,
            },
            include_str!("commands/run_script.js").into(),
            deps,
            false,
            startup,
        );
    }
    if startup.check {
        let source = match options.argv.first() {
            Some(path) if path.as_os_str() != "-" => {
                let candidate = if path.extension().is_none() && !path.exists() {
                    path.with_extension("js")
                } else {
                    path.clone()
                };
                match fs::read_to_string(&candidate) {
                    Ok(text) => text,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        eprintln!("Error: Cannot find module '{}'", path.display());
                        return Ok(1);
                    }
                    Err(error) => return Err(format!("{}: {error}", candidate.display())),
                }
            }
            _ => io::read_to_string(io::stdin()).map_err(|e| e.to_string())?,
        };
        let format = format.unwrap_or_else(|| {
            match options
                .argv
                .first()
                .and_then(|p| p.extension())
                .and_then(|s| s.to_str())
            {
                Some("mjs") => Format::Esm,
                Some("cjs") => Format::Cjs,
                _ => detect(&source),
            }
        });
        #[cfg(feature = "node")]
        if format == Format::Cjs && (!startup.require.is_empty() || !startup.import.is_empty()) {
            let filename = options
                .argv
                .first()
                .filter(|p| p.as_os_str() != "-")
                .map_or_else(|| "[stdin]".to_owned(), |p| p.display().to_string());
            let script = format!(
                r#"import {{Script}} from 'node:vm';import Module from 'node:module';
                const code={code};const filename={filename};
                try{{new Script(Module.wrap(code.replace(/^#!/,'//')),{{filename}});}}
                catch(error){{process.stderr.write(filename+'\n'+String(error)+'\n');process.exitCode=1;}}"#,
                code = serde_json::json!(source),
                filename = serde_json::json!(filename)
            );
            return source_entry(
                EngineOptions {
                    program,
                    entry: "[check]".into(),
                    format: Format::Esm,
                    args: vec![],
                },
                script,
                deps,
                false,
                startup,
            );
        }
        if let Err(error) = nanojs::engine::bytecode::compile(&source, format) {
            let filename = options
                .argv
                .first()
                .filter(|p| p.as_os_str() != "-")
                .map_or_else(|| "[stdin]".to_owned(), |p| p.display().to_string());
            eprintln!(
                "{filename}\n{}",
                error.message().replace("<entry>", &filename)
            );
            return Ok(1);
        }
        return Ok(0);
    }
    #[cfg(feature = "node")]
    if options.test || startup.test_global_setup.is_some() {
        return run_tests(&program, options.argv, format, deps, startup, options.test);
    }
    #[cfg(all(feature = "node", feature = "async-io"))]
    if startup.interactive {
        if format.is_some() {
            eprintln!("Cannot specify --input-type for REPL");
            return Ok(1);
        }
        let inline = options.eval.pop();
        let mut source = String::new();
        source.push_str("require('node:console').log('Welcome to nanojs v'+process.versions.nanojs+'.');require('node:console').log('Type \\\".help\\\" for more information.');require('node:repl').start({useGlobal:true,standalone:true,breakEvalOnSigint:true});");
        if let Some(code) = inline {
            source.push_str("require('node:vm').runInThisContext(");
            source.push_str(&serde_json::to_string(&code).unwrap());
            source.push_str(");\n");
        }
        return source_entry(
            EngineOptions {
                program,
                entry: "[repl]".into(),
                format: Format::Cjs,
                args: Vec::new(),
            },
            source,
            deps,
            false,
            startup,
        );
    }
    let print = !options.print.is_empty();
    let inline = if print {
        options.print.pop()
    } else {
        options.eval.pop()
    };
    if let Some(source) = inline {
        let format = format.unwrap_or_else(|| {
            if cfg!(feature = "node") && !print && nanojs::cjs_exports::scan(&source).module_syntax
            {
                Format::Esm
            } else {
                Format::Cjs
            }
        });
        let options = EngineOptions {
            program,
            format,
            entry: if cfg!(feature = "node") && format == Format::Esm {
                "[eval1]"
            } else {
                "[eval]"
            }
            .into(),
            args: options
                .argv
                .into_iter()
                .map(|v| v.to_string_lossy().into_owned())
                .collect(),
        };
        return source_entry(options, source, deps, print, startup);
    }
    let mut argv = options.argv.into_iter();
    let path = argv.next();
    if path.is_none() && (startup.interactive || io::stdin().is_terminal()) {
        return repl::run(program, format.unwrap_or(Format::Cjs), deps, startup);
    }
    let mut args: Vec<_> = argv.map(|v| v.to_string_lossy().into_owned()).collect();
    let empty_entry =
        cfg!(feature = "node") && path.as_ref().is_some_and(|p| p.as_os_str().is_empty());
    if let Some(entry) = path.filter(|p| !empty_entry && p.as_os_str() != "-") {
        return file_entry(program, entry, args, format, deps, startup);
    }
    let source = io::read_to_string(io::stdin()).map_err(|e| e.to_string())?;
    let format = format.unwrap_or_else(|| detect(&source));
    let entry = options.entry_path.unwrap_or_else(|| "-".into());
    // from_source omits its virtual filename from argv. Preserve the original
    // script path for transformed sources, and '-' for ordinary stdin.
    args.insert(
        0,
        if empty_entry {
            String::new()
        } else {
            entry.to_string_lossy().into_owned()
        },
    );
    source_entry(
        EngineOptions {
            program,
            entry,
            format,
            args,
        },
        source,
        deps,
        false,
        startup,
    )
}

fn detect(source: &str) -> Format {
    if nanojs::engine::is_commonjs(source) {
        Format::Cjs
    } else {
        Format::Esm
    }
}

fn with_dependencies(engine: Engine, deps: Option<&Path>) -> Result<Engine, String> {
    let Some(dir) = deps else { return Ok(engine) };
    let index = read(&dir.join("index.njl"))?;
    // SAFETY: CLI project dependencies have the same trust requirement as the entry.
    unsafe { engine.with_packages(dir, &index, None) }
}

fn execution_status(
    result: Result<nanojs::RunOutcome, nanojs::EngineError>,
) -> Result<i32, String> {
    match result {
        Ok(outcome) => Ok(outcome.exit_code),
        Err(error) => match error.diagnostic_status() {
            Some(status) => {
                eprintln!("{error}");
                Ok(status)
            }
            None => Err(error.to_string()),
        },
    }
}

pub(super) fn source_entry(
    options: EngineOptions,
    source: String,
    deps: Option<&Path>,
    print: bool,
    startup: &Startup,
) -> Result<i32, String> {
    let engine = Engine::from_source(options, source).map_err(|e| e.to_string())?;
    let engine = startup.configure(with_dependencies(engine, deps)?)?;
    if print {
        let (outcome, value) = engine.evaluate().map_err(|e| e.to_string())?;
        if let Some(value) = value {
            println!("{value}");
        }
        Ok(outcome.exit_code)
    } else {
        execution_status(engine.run())
    }
}

fn file_entry(
    program: String,
    entry: PathBuf,
    args: Vec<String>,
    format: Option<Format>,
    deps: Option<&Path>,
    startup: &Startup,
) -> Result<i32, String> {
    #[cfg(feature = "node")]
    let entry =
        if entry.extension().is_none() && !entry.exists() && entry.with_extension("js").is_file() {
            entry.with_extension("js")
        } else {
            entry
        };
    #[cfg(feature = "node")]
    let entry = if entry.is_dir() {
        let package = entry.join("package.json");
        let main = if !entry.join("nano.toml").is_file() && package.is_file() {
            nanojs_package_json::PackageJson::parse(&read(&package)?)
                .map_err(|e| format!("{e}: {}", package.display()))?
                .main
        } else {
            None
        };
        nanojs_package_json::legacy::entry("", main.as_deref(), |name| {
            let candidate = entry.join(name);
            candidate.is_file().then_some(candidate)
        })
        .map_err(|e| format!("{e}: {}", package.display()))?
        .unwrap_or_else(|| entry.join("index.js"))
    } else {
        entry
    };
    #[cfg(feature = "node")]
    if matches!(entry.try_exists(), Ok(false)) {
        let path = std::path::absolute(&entry).map_err(|e| e.to_string())?;
        return Err(format!(
            "Error: Cannot find module '{}'\n  code: 'MODULE_NOT_FOUND'",
            path.display()
        ));
    }
    let compiled = entry.extension().is_some_and(|ext| ext == "njc");
    if compiled && format.is_some() {
        return Err("NJC format is stored in its header".into());
    }
    let bytes = compiled.then(|| read(&entry)).transpose()?;
    let record = bytes.as_deref().map(njc::parse).transpose()?;
    let detect_js = format.is_none()
        && (entry.extension().is_some_and(|ext| ext == "js")
            || (cfg!(feature = "node") && entry.extension().is_none()));
    let format = match &record {
        Some(record) => record.format,
        None if detect_js => Format::Esm,
        None => format.map_or_else(|| infer_format(&entry), Ok)?,
    };
    let deps = deps.map(Path::to_owned).or_else(|| {
        entry
            .canonicalize()
            .ok()?
            .parent()?
            .ancestors()
            .map(|p| p.join("deps/locked"))
            .find(|p| p.join("index.njl").is_file())
    });
    let engine = Engine::new(EngineOptions {
        entry,
        args,
        format,
        program,
    })
    .map_err(|e| e.to_string())?;
    let engine = if detect_js {
        engine.detect_entry_format().map_err(|e| e.to_string())?
    } else {
        engine
    };
    let engine = startup.configure(with_dependencies(engine, deps.as_deref())?)?;
    execution_status(match record {
        // SAFETY: the CLI requires trusted NJC programs, like native executables.
        // The header checks compatibility, not authenticity.
        Some(record) => unsafe { engine.run_compiled(record.payload) },
        None => engine.run(),
    })
}

#[cfg(feature = "node")]
fn run_tests(
    program: &str,
    mut inputs: Vec<PathBuf>,
    format: Option<Format>,
    deps: Option<&Path>,
    startup: &Startup,
    runner: bool,
) -> Result<i32, String> {
    let input_count = inputs.len();
    let local = !runner || startup.test_isolation.as_deref() == Some("none");
    if !runner {
        inputs.truncate(1);
    }
    let names = &startup.test_reporter;
    let destinations = &startup.test_reporter_destination;
    if names.len() != destinations.len() && !(names.len() == 1 && destinations.is_empty()) {
        let values = if names.is_empty() {
            "[]".to_owned()
        } else {
            format!("[ '{}' ]", names.join("', '"))
        };
        return Err(format!("The argument '--test-reporter' must match the number of specified '--test-reporter-destination'. Received {values}"));
    }
    let concurrency = if local {
        Some(1)
    } else {
        startup.test_concurrency
    };
    if std::env::var("NODE_DEBUG")
        .is_ok_and(|s| s.split(',').any(|k| k.eq_ignore_ascii_case("test_runner")))
    {
        eprintln!(
            "TEST_RUNNER: {{ concurrency: {}, timeout: {}, }}",
            concurrency.map_or_else(|| "true".to_string(), |v| v.to_string()),
            startup
                .test_timeout
                .map_or_else(|| "Infinity".to_string(), |v| v.to_string())
        );
    }
    if startup
        .experimental_test_tag_filter
        .iter()
        .any(String::is_empty)
    {
        return Err("--experimental-test-tag-filter requires an argument".into());
    }
    if inputs.is_empty() {
        inputs.push(".".into());
    }
    let mut files = Vec::new();
    let mut patterns = Vec::new();
    for path in inputs {
        if !path.exists() && path.to_string_lossy().contains(['*', '?', '[', '{']) {
            patterns.push(path);
            continue;
        }
        let meta = fs::symlink_metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        if meta.is_dir() {
            discover(&path, false, &mut files).map_err(|e| format!("{}: {e}", path.display()))?;
        } else if meta.is_file() && infer_format(&path).is_ok() {
            files.push(path);
        } else {
            return Err(format!(
                "--test requires a JavaScript source file or directory: {}",
                path.display()
            ));
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut entries = Vec::new();
    for entry in files {
        let entry = dunce::canonicalize(&entry).map_err(|e| format!("{}: {e}", entry.display()))?;
        if !seen.insert(entry.clone()) {
            continue;
        }
        entries.push(entry);
    }
    if local
        || (cfg!(feature = "async-io") && std::env::var_os("WATCH_REPORT_DEPENDENCIES").is_some())
        || (entries.len() == 1 && cfg!(feature = "async-io") && format.is_none() && deps.is_none())
        || (!names.is_empty() && cfg!(feature = "async-io"))
        || startup.test_global_setup.is_some()
        || startup.test_randomize
        || startup.test_rerun_failures.is_some()
        || startup.test_random_seed.is_some()
        || !patterns.is_empty()
    {
        let mut parent = startup.clone();
        parent.test_rerun_failures = None;
        parent.test_reporter.clear();
        parent.test_reporter_destination.clear();
        if local {
            parent.test_isolation = Some("none".into());
        }
        let imports = if runner {
            std::mem::take(&mut parent.import)
        } else {
            Vec::new()
        };
        let requires = if runner && local {
            std::mem::take(&mut parent.require)
        } else {
            Vec::new()
        };
        let mut flags = Vec::new();
        if !local && runner {
            if startup.experimental_test_module_mocks {
                flags.push("--experimental-test-module-mocks".to_owned());
            }
            flags.extend(
                startup
                    .require
                    .iter()
                    .map(|name| format!("--require={name}")),
            );
            flags.extend(imports.iter().map(|name| format!("--import={name}")));
        }
        let options = serde_json::json!({
            "files":entries,
            "execArgv":flags,
            "only":startup.test_only || local,
            "testNamePatterns":startup.test_name_pattern,
            "testSkipPatterns":startup.test_skip_pattern,
            "testTagFilters":startup.experimental_test_tag_filter,
            "isolation": if local {"none"} else {"process"},
            "concurrency":concurrency.unwrap_or(1),
            "globalSetupPath":startup.test_global_setup,
            "rerunFailuresFilePath":startup.test_rerun_failures,
        });
        let source = format!(
            r#"{driver}
            runTests({options},{patterns},{requires},{imports},{names},{destinations},{force}).catch(error=>{{
                process.stderr.write((error.code?error.code+': ':'')+String(error)+'\n'+(error.stack??''));
                if (!process.exitCode)process.exitCode=1;
            }});"#,
            driver = include_str!("test_driver.js"),
            patterns = serde_json::json!(patterns),
            requires = serde_json::json!(requires),
            imports = serde_json::json!(if local { imports } else { Vec::new() }),
            names = serde_json::json!(names),
            destinations = serde_json::json!(destinations),
            force = startup.test_force_exit
        );
        return source_entry(
            EngineOptions {
                program: program.to_owned(),
                entry: "[test]".into(),
                format: Format::Cjs,
                args: vec![],
            },
            source,
            deps,
            false,
            &parent,
        );
    }
    let mut status = 0;
    let limit = concurrency.map_or_else(
        || std::thread::available_parallelism().map_or(1, |n| n.get().saturating_sub(1).max(1)),
        |n| n as usize,
    );
    if entries.len() > 1 && limit > 1 {
        let mut flags: Vec<_> = std::env::args_os().skip(1).collect();
        flags.truncate(flags.len().saturating_sub(input_count));
        if flags.first().is_some_and(|s| s == "run") {
            flags.remove(0);
        }
        if let Some(index) = flags.iter().position(|s| s == "--test") {
            flags.remove(index);
        }
        if flags.last().is_some_and(|s| s == "--") {
            flags.pop();
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        use std::io::Write;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let next = AtomicUsize::new(0);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| -> Result<(), String> {
            for id in 1..=limit.min(entries.len()) {
                let sender = tx.clone();
                let (entries, exe, flags, next) = (&entries, &exe, &flags, &next);
                scope.spawn(move || loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some(path) = entries.get(index) else {
                        break;
                    };
                    let output = std::process::Command::new(exe)
                        .args(flags)
                        .arg(path)
                        .env("NODE_TEST_WORKER_ID", id.to_string())
                        .output();
                    if sender.send((index, output)).is_err() {
                        break;
                    }
                });
            }
            drop(tx);
            let mut waiting = std::collections::BTreeMap::new();
            let mut cursor = 0;
            for (index, output) in rx {
                waiting.insert(index, output);
                while let Some(output) = waiting.remove(&cursor) {
                    let output = output.map_err(|e| e.to_string())?;
                    io::stdout()
                        .write_all(&output.stdout)
                        .map_err(|e| e.to_string())?;
                    io::stderr()
                        .write_all(&output.stderr)
                        .map_err(|e| e.to_string())?;
                    if !output.status.success() {
                        status = output.status.code().unwrap_or(1);
                    }
                    cursor += 1;
                }
            }
            Ok(())
        })?;
        return Ok(status);
    }
    std::env::set_var("NODE_TEST_WORKER_ID", "1");
    for entry in entries {
        match file_entry(program.to_owned(), entry, vec![], format, deps, startup) {
            Ok(0) => {}
            Ok(code) => status = code,
            Err(message) => {
                eprintln!("nanojs: {message}");
                status = 1;
            }
        }
    }
    Ok(status)
}

#[cfg(feature = "node")]
fn discover(dir: &Path, in_tests: bool, files: &mut Vec<PathBuf>) -> io::Result<()> {
    let in_tests = in_tests
        || matches!(
            dir.file_name().and_then(|p| p.to_str()),
            Some("test" | "tests")
        );
    let mut entries = fs::read_dir(dir)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let kind = entry.file_type()?;
        let path = entry.path();
        if kind.is_dir() {
            if !matches!(
                entry.file_name().to_str(),
                Some("node_modules" | ".git" | "target" | "deps")
            ) {
                discover(&path, in_tests, files)?;
            }
        } else if kind.is_file() && infer_format(&path).is_ok() {
            let stem = path.file_stem().unwrap_or_default().to_string_lossy();
            if in_tests
                || stem == "test"
                || stem.starts_with("test-")
                || [".test", "-test", "_test", ".spec"]
                    .iter()
                    .any(|s| stem.ends_with(s))
            {
                files.push(path);
            }
        }
    }
    Ok(())
}
