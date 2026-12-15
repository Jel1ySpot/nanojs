use crate::{
    batch,
    cli::{Cli, Command, Compile, ModuleFormat, Run, Startup},
    executable, njc, repl,
};
use clap::Parser;
use nanojs::{Engine, EngineOptions, Format};
use std::{
    fs,
    io::{self, IsTerminal},
    path::{Path, PathBuf},
};

pub fn run() -> Result<i32, String> {
    let mut args = std::env::args_os();
    let program = args
        .next()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let runtime = std::env::current_exe().map_err(|e| e.to_string())?;
    if let Some(app) = executable::application(&runtime).map_err(|e| e.to_string())? {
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
        return unsafe {
            engine.with_packages(std::path::Path::new("."), &app.index, Some(app.blobs))?
        }
        .run()
        .map(|v| v.exit_code)
        .map_err(|e| e.to_string());
    }
    let cli = Cli::parse();
    if cli.compiler_info {
        println!(
            "{}",
            serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "features": nanojs::info::runtime_info::features(),
                "fingerprint": njc::ENGINE,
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
        None if entry.extension().is_some_and(|ext| ext == "js") => {
            detect(std::str::from_utf8(&source).map_err(|e| e.to_string())?)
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

fn execute(program: String, mut options: Run) -> Result<i32, String> {
    options.validate()?;
    if options.test_update_snapshots {
        std::env::set_var("NANOJS_TEST_UPDATE_SNAPSHOTS", "1");
    }
    let format = options.format.and_then(ModuleFormat::explicit);
    let deps = options.deps_dir.as_deref();
    let startup = &mut options.startup;
    #[cfg(feature = "node")]
    {
        startup.inline_builtins = !options.print.is_empty() || !options.eval.is_empty();
    }
    if startup.check {
        let source = match options.argv.first() {
            Some(path) if path.as_os_str() != "-" => {
                fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?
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
        return nanojs::engine::bytecode::compile(&source, format)
            .map(|_| 0)
            .map_err(|e| e.to_string());
    }
    #[cfg(feature = "node")]
    if options.test {
        return run_tests(&program, options.argv, format, deps, startup);
    }
    let print = !options.print.is_empty();
    let mut inline = if print { options.print } else { options.eval }.into_iter();
    if let Some(source) = inline.next() {
        let options = EngineOptions {
            program,
            entry: "[eval]".into(),
            format: format.unwrap_or(Format::Cjs),
            args: inline.collect(),
        };
        return source_entry(options, source, deps, print, startup);
    }
    let mut argv = options.argv.into_iter();
    let path = argv.next();
    if path.is_none() && (startup.interactive || io::stdin().is_terminal()) {
        return repl::run(program, format.unwrap_or(Format::Cjs), deps, startup);
    }
    let mut args: Vec<_> = argv.map(|v| v.to_string_lossy().into_owned()).collect();
    if let Some(entry) = path.filter(|p| p.as_os_str() != "-") {
        return file_entry(program, entry, args, format, deps, startup);
    }
    let source = io::read_to_string(io::stdin()).map_err(|e| e.to_string())?;
    let format = format.unwrap_or_else(|| detect(&source));
    let entry = options.entry_path.unwrap_or_else(|| "-".into());
    // from_source omits its virtual filename from argv. Preserve the original
    // script path for transformed sources, and '-' for ordinary stdin.
    args.insert(0, entry.to_string_lossy().into_owned());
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
        engine.run().map(|o| o.exit_code).map_err(|e| e.to_string())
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
    let compiled = entry.extension().is_some_and(|ext| ext == "njc");
    if compiled && format.is_some() {
        return Err("NJC format is stored in its header".into());
    }
    let bytes = compiled.then(|| read(&entry)).transpose()?;
    let record = bytes.as_deref().map(njc::parse).transpose()?;
    let detect_js = format.is_none() && entry.extension().is_some_and(|ext| ext == "js");
    let format = match &record {
        Some(record) => record.format,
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
    match record {
        // SAFETY: the CLI requires trusted NJC programs, like native executables.
        // The header checks compatibility, not authenticity.
        Some(record) => unsafe { engine.run_compiled(record.payload) },
        None => engine.run(),
    }
    .map(|o| o.exit_code)
    .map_err(|e| e.to_string())
}

#[cfg(feature = "node")]
fn run_tests(
    program: &str,
    mut inputs: Vec<PathBuf>,
    format: Option<Format>,
    deps: Option<&Path>,
    startup: &Startup,
) -> Result<i32, String> {
    if inputs.is_empty() {
        inputs.push(".".into());
    }
    let mut files = Vec::new();
    for path in inputs {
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
    let mut status = 0;
    for entry in files {
        let entry = entry
            .canonicalize()
            .map_err(|e| format!("{}: {e}", entry.display()))?;
        if !seen.insert(entry.clone()) {
            continue;
        }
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
