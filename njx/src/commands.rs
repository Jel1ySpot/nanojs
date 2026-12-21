//! Dispatch parsed commands and launch child processes.
use crate::{
    app, bins,
    cli::{Cli, Toolchain},
    compiler, manifest, pack,
    project::Project,
    provenance, setup, sync, toolchain,
    util::run,
};
use anyhow::{Context, Result};
use std::{
    env,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

pub fn execute(command: Cli) -> Result<()> {
    match command {
        Cli::Init => manifest::init(),
        Cli::Setup => setup::setup(),
        Cli::Task {
            invocation,
            list,
            workspace,
            workspaces,
        } => {
            let (name, args) = invocation
                .argv
                .split_first()
                .map_or(("", &[][..]), |(s, a)| (s.as_str(), a));
            let invoke = |dir: &Path, m: &crate::model::Manifest| -> Result<()> {
                if list {
                    for (key, v) in &m.tasks {
                        println!("{key}\t{}", v["desc"].as_str().unwrap_or_default());
                    }
                    for key in m.scripts.keys() {
                        println!("{key}");
                    }
                    return Ok(());
                }
                task(dir, m, name, args)
            };
            if workspace.is_none() && !workspaces {
                return invoke(&env::current_dir()?, &manifest::load(Path::new("."))?);
            }
            let ws = crate::workspace::Workspace::discover()?;
            if let Some(member) = workspace {
                let (dir, m) = ws
                    .members
                    .get(&member)
                    .with_context(|| format!("unknown workspace member {member}"))?;
                return invoke(dir, m);
            }
            anyhow::ensure!(!ws.members.is_empty(), "no workspace members");
            let mut found = false;
            for member in ws.ordered()? {
                let (dir, m) = &ws.members[member];
                let present = if m.nano {
                    m.tasks.contains_key(name)
                } else {
                    m.scripts.contains_key(name)
                };
                if list || present {
                    found = true;
                    invoke(dir, m)?;
                }
            }
            anyhow::ensure!(found, "unknown task {name} in all workspace members");
            Ok(())
        }
        Cli::Check { args } => {
            let mut cmd = Command::new(toolchain::tool("tsc")?);
            cmd.arg("--noEmit");
            if Path::new("nano.toml").is_file() {
                let m = manifest::load(Path::new("."))?;
                let config = &m.check;
                if config["strict"] != false {
                    cmd.arg("--strict");
                }
                if let Some(path) = config["tsconfig"].as_str() {
                    cmd.arg("--project").arg(path);
                } else if args.is_empty() {
                    add_patterns(&mut cmd, &config["include"])?;
                }
            }
            run(cmd.args(args))
        }
        Cli::Test { args } => {
            let graph = sync::prepare(Project::current()?, Default::default(), None)?;
            let mut cmd = Command::new(&graph.compiler.bin);
            cmd.args(crate::startup::expanded(&graph.root)?)
                .arg("--deps-dir")
                .arg(&graph.dir)
                .arg("--test");
            let config = &graph.root.test;
            for (key, flag) in [
                ("concurrency", "test-concurrency"),
                ("isolation", "test-isolation"),
                ("env_file", "env-file"),
            ] {
                if let Some(value) = config.get(key) {
                    let value = value
                        .as_str()
                        .map_or_else(|| value.to_string(), str::to_owned);
                    cmd.arg(format!("--{flag}={value}"));
                }
            }
            if args.is_empty() {
                add_patterns(&mut cmd, &config["include"])?;
            }
            run(cmd.args(args))
        }
        Cli::Pack => pack::pack(Path::new(".")).map(|_| ()),
        Cli::Release {
            out_dir,
            binary_only,
            archives,
        } => crate::distribution::release(&out_dir, binary_only, archives.as_deref()),
        Cli::Toolchain(Toolchain::List) => toolchain::list(),
        Cli::Toolchain(Toolchain::Install { tools }) => toolchain::install(&tools),
        Cli::Verify {
            file,
            bundle,
            repo,
            commit,
            workflow,
        } => {
            let policy = provenance::Policy {
                repo: &repo,
                commit: &commit,
                workflow: &workflow,
                reference: None,
            };
            println!("{}", policy.verify(&file, &bundle)?);
            Ok(())
        }
        Cli::Add {
            dev,
            alias,
            sources,
        } => {
            manifest::add(dev, alias.as_deref(), &sources)?;
            sync::prepare(Project::current()?, Default::default(), None)?;
            Ok(())
        }
        Cli::Remove { names } => {
            manifest::remove(&names)?;
            sync::prepare(Project::current()?, Default::default(), None)?;
            Ok(())
        }
        Cli::Sync(options) => {
            sync::prepare(Project::current()?, options, None)?;
            Ok(())
        }
        Cli::Update {
            package,
            no_cooldown,
        } => {
            let mut project = Project::current()?;
            project.refresh = match package {
                Some(name) => project.refresh_package(&name)?,
                None => crate::project::Refresh::All,
            };
            let options = crate::cli::SyncOptions {
                no_cooldown,
                ..Default::default()
            };
            sync::prepare(project, options, None)?;
            Ok(())
        }
        Cli::Lock { script, options } => {
            sync::prepare(Project::lock(script.as_deref())?, options, None)?;
            Ok(())
        }
        Cli::Eject { script, options } => {
            sync::prepare(Project::eject(&script)?, options, None)?;
            Ok(())
        }
        Cli::Run(invocation) => {
            let file = Path::new(invocation.name());
            let transformed = matches!(
                file.extension().and_then(|x| x.to_str()),
                Some("ts" | "tsx" | "jsx" | "mts")
            );
            let graph = sync::prepare(Project::run(file, transformed)?, Default::default(), None)?;
            script(&graph, file, invocation.args(), transformed)
        }
        Cli::Build(build) => {
            let project = Project::entry(&build.file)?;
            let profile = build.profile.or(project.root.runtime.profile);
            let graph = sync::prepare(project, build.options, profile)?;
            let output = build
                .output
                .unwrap_or_else(|| build.file.with_extension(env::consts::EXE_EXTENSION));
            app::build(
                &graph,
                &env::current_dir()?,
                &build.file,
                &output,
                build.bundle,
                &build.include,
            )
        }
        Cli::Bin(invocation) => bins::execute(
            Project::current,
            invocation.name(),
            Some(invocation.args()),
            Default::default(),
            None,
        ),
        Cli::Install {
            upgrade,
            package,
            options,
            prebuilt,
        } => crate::install::install(&package, options, prebuilt, upgrade),
    }
}

fn add_patterns(cmd: &mut Command, include: &serde_json::Value) -> Result<()> {
    let mut paths = std::collections::BTreeSet::new();
    for pattern in include.as_array().into_iter().flatten() {
        let pattern = pattern.as_str().context("invalid include pattern")?;
        let mut found = false;
        for path in glob::glob(pattern)? {
            paths.insert(path?);
            found = true;
        }
        anyhow::ensure!(found, "unmatched include {pattern}");
    }
    cmd.args(paths);
    Ok(())
}

fn script(
    graph: &crate::graph::Graph,
    file: &Path,
    args: &[String],
    transformed: bool,
) -> Result<()> {
    let runtime = &graph.compiler.bin;
    let mut cmd = Command::new(runtime);
    cmd.args(crate::startup::expanded(&graph.root)?)
        .arg("--deps-dir")
        .arg(&graph.dir);
    if transformed {
        let path = dunce::canonicalize(file)?;
        let source = compiler::transform(&path, Some(&graph.compiler), &graph.root.build)?;
        let mut child = cmd
            .arg("--entry-path")
            .arg(&path)
            .arg("-")
            .args(args)
            .stdin(Stdio::piped())
            .spawn()
            .with_context(|| format!("starting {}", runtime.display()))?;
        let written = child
            .stdin
            .take()
            .context("missing nanojs stdin")?
            .write_all(&source);
        let status = child.wait()?;
        if !status.success() {
            std::process::exit(status.code().unwrap_or(1));
        }
        return written.with_context(|| format!("sending {} to nanojs", path.display()));
    } else {
        cmd.arg(file);
    }
    run(cmd.args(args))
}

fn task(dir: &Path, m: &crate::model::Manifest, name: &str, rest: &[String]) -> Result<()> {
    if m.nano {
        let mut done = std::collections::BTreeSet::new();
        let mut pending = vec![(name, false)];
        let mut active = std::collections::BTreeSet::new();
        while let Some((key, ready)) = pending.pop() {
            if done.contains(key) {
                continue;
            }
            let t = m
                .tasks
                .get(key)
                .with_context(|| format!("unknown task {key}"))?;
            if !ready {
                anyhow::ensure!(active.insert(key), "cyclic task {key}");
                pending.push((key, true));
                for dep in t["depends"].as_array().into_iter().flatten().rev() {
                    pending.push((dep.as_str().unwrap(), false));
                }
                continue;
            }
            active.remove(key);
            done.insert(key);
            let args = if key == name { rest } else { &[] };
            let mut cmd = if let Some(argv) = t["cmd"].as_array() {
                let mut cmd = Command::new(argv[0].as_str().unwrap());
                cmd.args(argv[1..].iter().map(|v| v.as_str().unwrap()))
                    .args(args);
                cmd
            } else if let Some(script) = t.as_str().or_else(|| t["run"].as_str()) {
                task_command(key, script, args)
            } else {
                continue;
            };
            cmd.current_dir(dir.join(t["cwd"].as_str().unwrap_or(".")))
                .env("PATH", task_path()?);
            for file in t["env_file"].as_str().into_iter().chain(
                t["env_file"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| s.as_str()),
            ) {
                for line in std::fs::read_to_string(dir.join(file))?
                    .lines()
                    .map(str::trim)
                    .filter(|s| !s.starts_with('#') && !s.is_empty())
                {
                    let (name, value) = line
                        .split_once('=')
                        .context("invalid task environment entry")?;
                    cmd.env(name.trim(), value.trim().trim_matches(['\'', '"']));
                }
            }
            for (k, v) in t["env"].as_object().into_iter().flatten() {
                cmd.env(k, v.as_str().unwrap());
            }
            run(&mut cmd)?;
        }
        return Ok(());
    }
    let scripts = &m.scripts;
    anyhow::ensure!(
        scripts.contains_key(name),
        "unknown task {name} in {}",
        dir.display()
    );
    let path = task_path()?;
    for event in [format!("pre{name}"), name.to_owned(), format!("post{name}")] {
        let Some(script) = scripts.get(&event) else {
            continue;
        };
        let mut cmd = task_command(&event, script, if event == name { rest } else { &[] });
        cmd.current_dir(dir)
            .env("PATH", &path)
            .env("INIT_CWD", env::current_dir()?)
            .env("npm_lifecycle_event", &event)
            .env("npm_lifecycle_script", script)
            .env("npm_package_json", dir.join("package.json"))
            .env("npm_package_name", m.name.as_deref().unwrap_or(""))
            .env("npm_package_version", m.version.as_deref().unwrap_or(""));
        run(&mut cmd)?;
    }
    Ok(())
}
fn task_path() -> Result<std::ffi::OsString> {
    let path = env::var_os("PATH").unwrap_or_default();
    Ok(env::join_paths(
        [
            env::current_exe()?.parent().unwrap().to_owned(),
            setup::bin_dir()?,
        ]
        .into_iter()
        .chain(env::split_paths(&path)),
    )?)
}

#[cfg(windows)]
fn task_command(_name: &str, script: &str, rest: &[String]) -> Command {
    let mut cmd = Command::new("powershell.exe");
    let mut line = String::new();
    if !rest.is_empty() {
        // PowerShell 5.1 binds strings differently for native programs and cmdlets.
        // Keep user arguments out of the PowerShell source in both cases.
        cmd.env("NJX_TASK", script)
            .env("NJX_TASK_ARGS", serde_json::to_string(rest).unwrap());
        line.push_str(include_str!("task_args.ps1"));
        line.push('\n');
    }
    line.push_str(script);
    if !rest.is_empty() {
        line.push_str(" @njxArgs");
    }
    line.push_str("\nif (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &line]);
    cmd
}

#[cfg(not(windows))]
fn task_command(name: &str, script: &str, rest: &[String]) -> Command {
    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(format!("{script} \"$@\""))
        .arg(name)
        .args(rest);
    cmd
}
