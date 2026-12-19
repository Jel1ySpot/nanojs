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
            workspace,
            workspaces,
        } => {
            let name = invocation.name();
            let args = invocation.args();
            if workspace.is_none() && !workspaces {
                return task(
                    &env::current_dir()?,
                    &manifest::load(Path::new("."))?,
                    name,
                    args,
                );
            }
            let ws = crate::workspace::Workspace::discover()?;
            if let Some(member) = workspace {
                let (dir, m) = ws
                    .members
                    .get(&member)
                    .with_context(|| format!("unknown workspace member {member}"))?;
                return task(dir, m, name, args);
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
                if present {
                    found = true;
                    task(dir, m, name, args)?;
                }
            }
            anyhow::ensure!(found, "unknown task {name} in all workspace members");
            Ok(())
        }
        Cli::Check { args } => run(Command::new(toolchain::tool("tsc")?)
            .arg("--noEmit")
            .args(args)),
        Cli::Pack => pack::pack(Path::new(".")).map(|_| ()),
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
            script(
                &graph.compiler.bin,
                &crate::startup::expanded(&graph.root)?,
                &graph.root.build,
                &graph.dir,
                file,
                invocation.args(),
                transformed,
            )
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
        Cli::Install { package, options } => {
            let (_, name) = Project::install(&package)?;
            bins::execute(
                || Ok(Project::install(&package)?.0),
                name,
                None,
                options,
                None,
            )
        }
    }
}

fn script(
    runtime: &Path,
    startup: &[String],
    build: &crate::model::Build,
    deps: &Path,
    file: &Path,
    args: &[String],
    transformed: bool,
) -> Result<()> {
    let mut cmd = Command::new(runtime);
    cmd.args(startup).arg("--deps-dir").arg(deps);
    if transformed {
        let path = dunce::canonicalize(file)?;
        let source = compiler::transform(&path, true, build)?;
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
    let scripts = if m.nano { &m.tasks } else { &m.scripts };
    anyhow::ensure!(
        scripts.contains_key(name),
        "unknown task {name} in {}",
        dir.display()
    );
    let path = env::var_os("PATH").unwrap_or_default();
    let path = env::join_paths(
        [
            env::current_exe()?.parent().unwrap().to_owned(),
            setup::bin_dir()?,
        ]
        .into_iter()
        .chain(env::split_paths(&path)),
    )?;
    let events = if m.nano {
        vec![name.to_owned()]
    } else {
        vec![format!("pre{name}"), name.to_owned(), format!("post{name}")]
    };
    for event in events {
        let Some(script) = scripts.get(&event) else {
            continue;
        };
        let mut cmd = task_command(&event, script, if event == name { rest } else { &[] });
        cmd.current_dir(dir).env("PATH", &path);
        if !m.nano {
            cmd.env("INIT_CWD", env::current_dir()?)
                .env("npm_lifecycle_event", &event)
                .env("npm_lifecycle_script", script)
                .env("npm_package_json", dir.join("package.json"))
                .env("npm_package_name", m.name.as_deref().unwrap_or(""))
                .env("npm_package_version", m.version.as_deref().unwrap_or(""));
        }
        run(&mut cmd)?;
    }
    Ok(())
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
