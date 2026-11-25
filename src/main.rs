use std::ffi::OsString;
use std::path::PathBuf;

use nanojs::{Engine, EngineOptions, Format};

fn main() {
    let code = match run() {
        Ok(code) => code,
        Err(message) => {
            eprintln!("nanojs: {message}");
            1
        }
    };
    std::process::exit(code);
}

fn run() -> Result<i32, String> {
    let mut raw = std::env::args_os();
    let program = raw
        .next()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "nanojs".to_string());
    let args: Vec<OsString> = raw.collect();

    let mut format: Option<Format> = None;
    let mut entry: Option<PathBuf> = None;
    let mut script_args: Vec<String> = Vec::new();
    let mut parsing_options = true;
    let mut update_snapshots = false;
    let mut index = 0;

    while index < args.len() {
        let argument = args[index].to_string_lossy().into_owned();
        if entry.is_some() {
            script_args.push(argument);
            index += 1;
            continue;
        }
        if parsing_options {
            match argument.as_str() {
                "--" => {
                    parsing_options = false;
                    index += 1;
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
                "--test-update-snapshots" => {
                    update_snapshots = true;
                    index += 1;
                    continue;
                }
                _ => {}
            }
            if let Some(value) = argument.strip_prefix("--format=") {
                format = parse_format(value)?;
                index += 1;
                continue;
            }
            if argument == "--format" {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "--format requires esm, cjs, or auto".to_string())?;
                format = parse_format(&value.to_string_lossy())?;
                index += 2;
                continue;
            }
            if argument.starts_with('-') && argument != "-" {
                return Err(format!("unknown option '{argument}' (try --help)"));
            }
        }
        entry = Some(PathBuf::from(&args[index]));
        index += 1;
    }

    let entry = entry.ok_or_else(|| "missing entry file (try --help)".to_string())?;
    if update_snapshots {
        // node:test reads this through process.env to update snapshot files
        // instead of failing on missing entries.
        std::env::set_var("NANOJS_TEST_UPDATE_SNAPSHOTS", "1");
    }
    let format = match format {
        Some(format) => format,
        None => infer_format(&entry)?,
    };

    let engine = Engine::new(EngineOptions {
        entry,
        args: script_args,
        format,
        program,
    })
    .map_err(|error| error.to_string())?;
    engine
        .run()
        .map(|outcome| outcome.exit_code)
        .map_err(|error| error.message().to_string())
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
         Usage: nanojs [--format esm|cjs|auto] [--test-update-snapshots] <entry> [args...]\n\
         \n\
         Formats:\n\
           .mjs, .js     ES module (default for .js)\n\
           .cjs          CommonJS bundle\n\
           --format      Override entry format\n\
         \n\
         Options:\n\
           -h, --help     Print this help\n\
           -V, --version  Print version\n\
           --test-update-snapshots\n\
                          Update node:test snapshot files\n\
         \n\
         Features: {}\n\
         No npm resolution and no Node subprocess fallback are provided.",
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
    features
}
