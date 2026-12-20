use super::*;

// Strip supervisor options before launching the child. Consume option values
// with the CLI schema so a quoted preload path or title remains one argument.
fn child_flags(flags: Vec<String>) -> Vec<String> {
    let command = Cli::command();
    let mut iter = flags.into_iter();
    let mut child = Vec::new();
    while let Some(flag) = iter.next() {
        let name = flag.split('=').next().unwrap();
        let value = if !flag.contains('=') && separate_value(&command, name) {
            iter.next()
        } else {
            None
        };
        if matches!(
            name,
            "--watch"
                | "--watch-path"
                | "--watch_path"
                | "--watch-kill-signal"
                | "--watch_kill_signal"
                | "--watch-preserve-output"
                | "--watch_preserve_output"
                | "--test-global-setup"
        ) {
            continue;
        }
        child.push(flag);
        child.extend(value);
    }
    child
}

fn child_node_options(value: &str) -> Result<String, String> {
    let flags = nanojs::engine::node_options::split(value)?;
    let count = flags.len();
    let flags = child_flags(flags);
    if flags.len() == count {
        return Ok(value.to_string());
    }
    Ok(flags
        .into_iter()
        .map(|flag| {
            if flag.is_empty()
                || flag.contains('"')
                || flag.bytes().any(|b| b.is_ascii_whitespace())
            {
                format!("\"{}\"", flag.replace('\\', "\\\\").replace('"', "\\\""))
            } else {
                flag
            }
        })
        .collect::<Vec<_>>()
        .join(" "))
}

pub(super) fn run(program: String, options: &Run) -> Result<i32, String> {
    let startup = &options.startup;
    if !options.test && options.argv.is_empty() {
        return Err("--watch requires a script or --test".into());
    }
    let mut flags: Vec<_> = std::env::args().skip(1).collect();
    let entries = flags.split_off(flags.len() - options.argv.len());
    let node_options = std::env::var("NODE_OPTIONS")
        .ok()
        .map(|value| child_node_options(&value))
        .transpose()?;
    let config = serde_json::json!({
        "entry":options.argv.first(), "command":entries.join(" "),
        "paths":startup.watch_path, "signal":startup.watch_kill_signal,
        "tests":options.test, "setup":startup.test_global_setup,
        "preserve":startup.watch_preserve_output, "nodeOptions":node_options,
        "envFiles":startup.env_file.iter().chain(&startup.env_file_if_exists).collect::<Vec<_>>(),
        "envKeys":startup.env_file_keys
    });
    let mut args = vec![config.to_string()];
    args.extend(child_flags(flags));
    args.extend(entries);
    let mut parent = startup.clone();
    parent.require.clear();
    parent.import.clear();
    parent.frozen_intrinsics = false;
    parent.test_global_setup = None;
    source_entry(
        EngineOptions {
            program,
            entry: "[watch]".into(),
            format: Format::Cjs,
            args,
        },
        include_str!("watch.js").into(),
        None,
        false,
        &parent,
    )
}
