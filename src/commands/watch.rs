use super::*;

pub(super) fn run(program: String, options: &Run) -> Result<i32, String> {
    let startup = &options.startup;
    if !options.test && options.argv.is_empty() {
        return Err("--watch requires a script or --test".into());
    }
    let mut flags: Vec<_> = std::env::args().skip(1).collect();
    let entries = flags.split_off(flags.len() - options.argv.len());
    let config = serde_json::json!({"entry":options.argv.first(),"paths":startup.watch_path,"signal":startup.watch_kill_signal,"tests":options.test,"setup":startup.test_global_setup});
    let mut args = vec![config.to_string()];
    let mut iter = flags.into_iter();
    while let Some(flag) = iter.next() {
        let name = flag.split('=').next().unwrap();
        match name {
            "--watch" => continue,
            "--watch-path" | "--watch-kill-signal" | "--test-global-setup" => {
                if !flag.contains('=') {
                    iter.next();
                }
            }
            _ => args.push(flag),
        }
    }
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
