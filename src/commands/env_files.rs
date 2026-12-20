use clap::ArgMatches;
use std::{collections::BTreeMap, env, fs, io};

pub(super) fn load(matches: &ArgMatches) -> Result<(Vec<String>, Vec<String>), String> {
    if matches.subcommand_name() == Some("compile") {
        return Ok((Vec::new(), Vec::new()));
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
    let mut inserted = Vec::new();
    for (key, value) in values {
        if key.contains('\0') || value.contains('\0') {
            return Err("environment variables cannot contain NUL".into());
        }
        if env::var_os(&key).is_none() {
            env::set_var(&key, value);
            inserted.push(key);
        }
    }
    Ok((flags, inserted))
}

pub(super) fn node_options(
    argv: &mut Vec<std::ffi::OsString>,
    start: usize,
) -> Result<Option<(ArgMatches, Vec<String>)>, String> {
    let Some(value) = env::var_os("NODE_OPTIONS") else {
        return Ok(None);
    };
    let value = value.to_str().ok_or("NODE_OPTIONS must be UTF-8")?;
    use crate::cli::Cli;
    use clap::CommandFactory;
    use nanojs::engine::node_options;
    let options = node_options::split(value)?;
    // Parse separately so an incomplete option cannot consume a command-line argument.
    let command = Cli::command().args_override_self(true);
    let mut tokens = options.iter();
    while let Some(token) = tokens.next() {
        let name = token.split('=').next().unwrap();
        let canonical = match name {
            "-r" => "--require",
            "--expose_gc" => "--expose-gc",
            "--watch_path" => "--watch-path",
            "--watch_kill_signal" => "--watch-kill-signal",
            "--watch_preserve_output" => "--watch-preserve-output",
            name => name,
        };
        if !node_options::ALLOWED.contains(&canonical) {
            return Err(format!("{name} is not allowed in NODE_OPTIONS"));
        }
        if super::separate_value(&command, name) {
            let value = token
                .split_once('=')
                .map(|(_, v)| v)
                .or_else(|| tokens.next().map(String::as_str));
            if value.is_none_or(|v| v.is_empty() || (!token.contains('=') && v.starts_with('-'))) {
                return Err(format!("missing value for {name} in NODE_OPTIONS"));
            }
        }
    }
    let env_matches = command
        .clone()
        .no_binary_name(true)
        .try_get_matches_from(&options)
        .map_err(|e| format!("invalid NODE_OPTIONS: {e}"))?;
    let env_conditions = env_matches
        .get_many::<String>("conditions")
        .into_iter()
        .flatten()
        .cloned()
        .collect();
    argv.splice(start..start, options.into_iter().map(Into::into));
    command
        .try_get_matches_from(argv.iter())
        .map(|matches| Some((matches, env_conditions)))
        .map_err(|e| format!("invalid NODE_OPTIONS: {e}"))
}
