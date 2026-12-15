mod executable;
mod njc;

use nanojs::{Engine, EngineOptions, Format};
use std::path::PathBuf;

fn main() {
    let code = run().unwrap_or_else(|message| {
        eprintln!("nanojs: {message}");
        1
    });
    std::process::exit(code);
}

#[derive(Clone, Copy, PartialEq)]
enum Command {
    Run,
    Compile,
}

fn run() -> Result<i32, String> {
    let mut args = std::env::args_os().peekable();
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
    let command = match args.peek().and_then(|a| a.to_str()) {
        Some("compile") => Command::Compile,
        Some("run") => Command::Run,
        _ => return parse(Command::Run, program, args),
    };
    args.next();
    parse(command, program, args)
}

fn parse(
    command: Command,
    program: String,
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> Result<i32, String> {
    let mut deps = None;
    let mut output = None;
    #[allow(unused_mut)]
    let mut test_mode = false;
    let mut format = None;
    let mut entry = None;
    let mut parsing_options = true;
    while let Some(arg) = args.next() {
        let argument = arg.to_string_lossy();
        if parsing_options {
            match argument.as_ref() {
                "--stdio"
                    if command == Command::Compile
                        && entry.is_none()
                        && output.is_none()
                        && format.is_none() =>
                {
                    if args.next().is_some() {
                        return Err("--stdio takes no additional arguments".into());
                    }
                    return batch().map(|_| 0).map_err(|e| e.to_string());
                }
                "--compiler-info" => {
                    println!(
                        "{}",
                        serde_json::json!({"version":env!("CARGO_PKG_VERSION"),"features":enabled_features(),"fingerprint":include_bytes!(concat!(env!("OUT_DIR"), "/engine.id"))})
                    );
                    return Ok(0);
                }
                "--deps-dir" if command == Command::Run => {
                    deps = Some(PathBuf::from(
                        args.next().ok_or("missing dependency directory")?,
                    ));
                    continue;
                }
                "--" => {
                    parsing_options = false;
                    continue;
                }
                "-h" | "--help" => {
                    print_help();
                    return Ok(0);
                }
                "-V" | "--version" => {
                    println!("nanojs {}", env!("CARGO_PKG_VERSION"));
                    return Ok(0);
                }
                "-o" | "--output" if command != Command::Run => {
                    if output.is_some() {
                        return Err("duplicate output path".into());
                    }
                    output = Some(PathBuf::from(args.next().ok_or("missing output path")?));
                    continue;
                }
                #[cfg(feature = "node")]
                "--test" if command == Command::Run => {
                    test_mode = true;
                    continue;
                }
                #[cfg(feature = "node")]
                "-e" | "--eval" if command == Command::Run && !test_mode => {
                    let source = args
                        .next()
                        .ok_or("missing eval source")?
                        .to_string_lossy()
                        .into_owned();
                    let options = EngineOptions {
                        program,
                        entry: "[eval]".into(),
                        format: format.unwrap_or(Format::Cjs),
                        args: args.map(|a| a.to_string_lossy().into_owned()).collect(),
                    };
                    return Engine::from_source(options, source)
                        .and_then(Engine::run)
                        .map(|o| o.exit_code)
                        .map_err(|e| e.to_string());
                }
                "--test-update-snapshots" if command == Command::Run => {
                    std::env::set_var("NANOJS_TEST_UPDATE_SNAPSHOTS", "1");
                    continue;
                }
                "--format" => {
                    format = parse_format(
                        &args
                            .next()
                            .ok_or("--format requires esm, cjs, or auto")?
                            .to_string_lossy(),
                    )?;
                    continue;
                }
                _ => {}
            }
            if let Some(value) = argument.strip_prefix("--format=") {
                format = parse_format(value)?;
                continue;
            }
            if argument.starts_with('-') && argument != "-" {
                return Err(format!("unknown option '{argument}' (try --help)"));
            }
        }
        if entry.is_some() {
            return Err("expected a single entry file".into());
        }
        entry = Some(PathBuf::from(arg));
        if command == Command::Run {
            break;
        }
    }
    let entry = entry.ok_or("missing entry file (try --help)")?;
    if test_mode {
        if !matches!(
            entry.extension().and_then(|e| e.to_str()),
            Some("js" | "cjs" | "mjs")
        ) {
            return Err("--test requires a JavaScript source file".into());
        }
        if args.next().is_some() {
            return Err("--test accepts one explicit file".into());
        }
        if format.is_none() && entry.extension().is_some_and(|e| e == "js") {
            let text = std::fs::read_to_string(&entry).map_err(|e| e.to_string())?;
            if nanojs::engine::is_commonjs(&text) {
                format = Some(Format::Cjs);
            }
        }
    }
    let compiled = entry.extension().is_some_and(|ext| ext == "njc");
    if compiled && format.is_some() {
        return Err("NJC format is stored in its header".into());
    }
    let read = || std::fs::read(&entry).map_err(|e| format!("{}: {e}", entry.display()));
    if command == Command::Run {
        let bytes = compiled.then(read).transpose()?;
        return execute(program, entry, args, format, bytes.as_deref(), deps);
    }
    if compiled {
        return Err("compile expects JavaScript source".into());
    }
    let format = format.map_or_else(|| infer_format(&entry), Ok)?;
    let bytes = compile(&read()?, format)?;
    let output = output.unwrap_or_else(|| entry.with_extension("njc"));
    executable::write(&output, &bytes)
        .map_err(|e| format!("cannot write '{}': {e}", output.display()))?;
    Ok(0)
}

fn compile(source: &[u8], format: Format) -> Result<Vec<u8>, String> {
    let text = std::str::from_utf8(source).map_err(|e| e.to_string())?;
    nanojs::engine::bytecode::compile(text, format)
        .map(|payload| njc::encode(format, &payload))
        .map_err(|e| e.to_string())
}

// Each request and response starts with a tag and a little-endian u32 byte count.
fn batch() -> std::io::Result<()> {
    use std::io::{self, Read, Write};
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    let mut head = [0; 5];
    while input.read(&mut head[..1])? != 0 {
        input.read_exact(&mut head[1..])?;
        let n = u32::from_le_bytes(head[1..].try_into().unwrap()) as usize;
        if n > 256 << 20 {
            return Err(io::Error::other("oversized source"));
        }
        let mut src = vec![0; n];
        input.read_exact(&mut src)?;
        let result = match head[0] {
            0 => compile(&src, Format::Esm),
            1 => compile(&src, Format::Cjs),
            _ => Err("invalid format tag".into()),
        };
        let status = u8::from(result.is_err());
        let data = result.unwrap_or_else(String::into_bytes);
        let size = u32::try_from(data.len()).map_err(io::Error::other)?;
        out.write_all(&[status])?;
        out.write_all(&size.to_le_bytes())?;
        out.write_all(&data)?;
        out.flush()?;
    }
    Ok(())
}

fn execute(
    program: String,
    entry: PathBuf,
    args: impl Iterator<Item = std::ffi::OsString>,
    format: Option<Format>,
    bytes: Option<&[u8]>,
    deps: Option<PathBuf>,
) -> Result<i32, String> {
    let compiled = bytes.map(njc::parse).transpose()?;
    let format = match &compiled {
        Some(record) => record.format,
        None => format.map_or_else(|| infer_format(&entry), Ok)?,
    };
    let args = args.map(|a| a.to_string_lossy().into_owned()).collect();
    let deps = deps.or_else(|| {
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
    let engine = if let Some(dir) = deps {
        let index = std::fs::read(dir.join("index.njl")).map_err(|e| e.to_string())?;
        // SAFETY: CLI project dependencies have the same trust requirement as the entry.
        unsafe { engine.with_packages(&dir, &index, None)? }
    } else {
        engine
    };
    match compiled {
        // SAFETY: the CLI requires trusted NJC programs, like native executables.
        // The header checks compatibility, not authenticity.
        Some(record) => unsafe { engine.run_compiled(record.payload) },
        None => engine.run(),
    }
    .map(|outcome| outcome.exit_code)
    .map_err(|e| e.to_string())
}

fn parse_format(value: &str) -> Result<Option<Format>, String> {
    match value {
        "esm" | "module" => Ok(Some(Format::Esm)),
        "cjs" | "commonjs" => Ok(Some(Format::Cjs)),
        "auto" => Ok(None),
        _ => Err(format!(
            "invalid --format value '{value}' (expected esm, cjs, or auto)"
        )),
    }
}

fn infer_format(entry: &PathBuf) -> Result<Format, String> {
    match entry.extension().and_then(|extension| extension.to_str()) {
        Some("mjs") | Some("js") => Ok(Format::Esm),
        Some("cjs") => Ok(Format::Cjs),
        _ => Err(format!(
            "cannot infer module format for '{}'; use --format esm or --format cjs",
            entry.display()
        )),
    }
}

fn print_help() {
    println!(
        "nanojs {} - a compact QuickJS runtime\n\
         \n\
         Usage: nanojs [run] [--deps-dir <dir>] [--format esm|cjs|auto] [--test-update-snapshots] <entry> [args...]\n\
         nanojs compile [--format esm|cjs|auto] <source> [-o app.njc]\n\
         nanojs compile --stdio\n\
         \n\
         Formats:\n\
           .mjs, .js     ES module (default for .js)\n\
           .cjs          CommonJS bundle\n\
           .njc          Trusted QuickJS bytecode (signatures unverified)\n\
           --format      Override source format\n\
         \n\
         Options:\n\
           -h, --help     Print this help\n\
           -V, --version  Print version\n\
           -e, --eval     Evaluate source (node feature, CommonJS by default)\n\
           --test         Run one test file (node feature)\n\
           --test-update-snapshots\n\
                          Update node:test snapshot files\n\
         \n\
         Features: {}\n\
         Use njx sync for locked packages. Trust the entry and its dependency archives.",
        env!("CARGO_PKG_VERSION"),
        enabled_features().join(", ")
    );
}

fn enabled_features() -> Vec<&'static str> {
    let mut features = Vec::new();
    if cfg!(feature = "async-io") {
        features.push("async-io");
    }
    if cfg!(feature = "std-api") {
        features.push("std-api");
    }
    if cfg!(feature = "winter-tc") {
        features.push("winter-tc");
    }
    if cfg!(feature = "node") {
        features.push("node");
    }
    if cfg!(feature = "wasm") {
        features.push("wasm");
    }
    if cfg!(feature = "wasm-simd") {
        features.push("wasm-simd");
    }
    if cfg!(feature = "icu4x") {
        features.push("icu4x");
    }
    features
}
