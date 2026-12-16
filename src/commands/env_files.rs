use clap::ArgMatches;
use std::{collections::BTreeMap, env, fs, io};

pub(super) fn load(matches: &ArgMatches) -> Result<Vec<String>, String> {
    if matches.subcommand_name() == Some("compile") {
        return Ok(Vec::new());
    }
    let args = matches.subcommand_matches("run").unwrap_or(matches);
    let mut files = Vec::new();
    for (id, optional) in [("env_file", false), ("env_file_if_exists", true)] {
        if let (Some(indices), Some(paths)) = (args.indices_of(id), args.get_many::<String>(id)) {
            files.extend(
                indices
                    .zip(paths)
                    .map(|(index, path)| (index, path, optional)),
            );
        }
    }
    files.sort_unstable_by_key(|f| f.0);
    let mut flags = Vec::with_capacity(files.len());
    let mut values = BTreeMap::new();
    for (_, path, optional) in files {
        let option = if optional {
            "--env-file-if-exists"
        } else {
            "--env-file"
        };
        flags.push(format!("{option}={path}"));
        match fs::read_to_string(path) {
            Ok(s) => values.extend(nanojs::engine::dotenv::parse(&s)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !optional {
                    return Err(format!("{path}: not found"));
                }
                eprintln!("{path} not found. Continuing without it.");
            }
            Err(e) => return Err(format!("{path}: {e}")),
        }
    }
    // Apply only after merging, so inherited values win over every file.
    for (key, value) in values {
        if key.contains('\0') || value.contains('\0') {
            return Err("environment variables cannot contain NUL".into());
        }
        if env::var_os(&key).is_none() {
            env::set_var(key, value);
        }
    }
    Ok(flags)
}

pub(super) fn apply_options(startup: &mut crate::cli::Startup) -> Result<(), String> {
    let Ok(options) = env::var("NODE_OPTIONS") else {
        return Ok(());
    };
    for option in options.split_ascii_whitespace() {
        let (flag, value) = option.split_once('=').unwrap_or((option, ""));
        if option.contains('=')
            && (flag.starts_with("--allow-")
                || flag == "--permission"
                || flag == "--permission-audit")
            && !matches!(flag, "--allow-fs-read" | "--allow-fs-write")
        {
            return Err(format!("invalid value in NODE_OPTIONS: {option}"));
        }
        match flag {
            "--experimental-package-map" if startup.experimental_package_map.is_none() => {
                startup.experimental_package_map = Some(if value.starts_with('"') {
                    serde_json::from_str(value).map_err(|err| err.to_string())?
                } else {
                    value.to_owned()
                });
            }
            "--title" if startup.title.is_none() => startup.title = Some(value.to_owned()),
            "--trace-exit" => startup.trace_exit = true,
            "--trace-uncaught" => startup.trace_uncaught = true,
            "--no-extra-info-on-fatal-exception" => startup.no_extra_info_on_fatal_exception = true,
            "--expose-gc" | "--expose_gc" => startup.expose_gc = true,
            "--diagnostic-dir" if startup.diagnostic_dir.is_none() => {
                startup.diagnostic_dir = Some(value.to_owned())
            }
            #[cfg(all(feature = "async-io", unix))]
            "--heapsnapshot-signal" if startup.heapsnapshot_signal.is_none() => {
                startup.heapsnapshot_signal = Some(value.to_owned())
            }
            "--trace-env" => startup.trace_env = true,
            "--trace-env-js-stack" => startup.trace_env_js_stack = true,
            "--trace-env-native-stack" => startup.trace_env_native_stack = true,
            "--use-largepages" if startup.use_largepages.is_none() => {
                startup.use_largepages = Some(value.to_owned())
            }
            "--permission" => startup.permission = true,
            "--permission-audit" => startup.permission_audit = true,
            "--allow-fs-read" if !value.is_empty() => startup.allow_fs_read.push(value.to_owned()),
            "--allow-fs-write" if !value.is_empty() => {
                startup.allow_fs_write.push(value.to_owned())
            }
            "--allow-child-process" => startup.allow_child_process = true,
            "--allow-worker" => startup.allow_worker = true,
            "--allow-wasi" => startup.allow_wasi = true,
            "--allow-addons" => startup.allow_addons = true,
            "--allow-inspector" => startup.allow_inspector = true,
            "--allow-net" => startup.allow_net = true,
            "--allow-openssl-store" => startup.allow_openssl_store = true,
            "--disallow-code-generation-from-strings" => {
                startup.disallow_code_generation_from_strings = true
            }
            _ if flag.starts_with("--allow-") => {
                return Err(format!("invalid option in NODE_OPTIONS: {option}"))
            }
            _ => {}
        }
    }
    Ok(())
}
