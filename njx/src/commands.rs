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
        Cli::Task(invocation) => task(invocation.name(), invocation.args()),
        Cli::Check { args } => run(Command::new(toolchain::tool("tsc")?)
            .arg("--noEmit")
            .args(args)),
        Cli::Pack => pack::pack(),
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
                &graph.dir,
                file,
                invocation.args(),
                transformed,
            )
        }
        Cli::Build(build) => {
            let graph = sync::prepare(Project::entry(&build.file)?, build.options, build.profile)?;
            let output = build
                .output
                .unwrap_or_else(|| build.file.with_extension(""));
            app::build(
                &graph,
                &env::current_dir()?,
                &build.file,
                &output,
                build.bundle,
                &build.include,
            )
        }
        Cli::Bin(invocation) => {
            let graph = sync::prepare(Project::current()?, Default::default(), None)?;
            bins::execute(graph, invocation.name(), Some(invocation.args()))
        }
        Cli::Install { package, options } => {
            let (project, name) = Project::install(&package)?;
            let graph = sync::prepare(project, options, None)?;
            bins::execute(graph, name, None)
        }
    }
}

fn script(
    runtime: &Path,
    deps: &Path,
    file: &Path,
    args: &[String],
    transformed: bool,
) -> Result<()> {
    let mut cmd = Command::new(runtime);
    cmd.arg("--deps-dir").arg(deps);
    if transformed {
        let path = file.canonicalize()?;
        let source = compiler::transform(&path, true)?;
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

fn task(name: &str, rest: &[String]) -> Result<()> {
    let m = manifest::load(Path::new("."))?;
    let script = m.tasks.get(name).context("unknown task")?;
    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(format!("{script} \"$@\""))
        .arg(name)
        .args(rest);
    let path = env::var_os("PATH").unwrap_or_default();
    cmd.env(
        "PATH",
        env::join_paths(
            [
                env::current_exe()?.parent().unwrap().to_owned(),
                setup::bin_dir()?,
            ]
            .into_iter()
            .chain(env::split_paths(&path)),
        )?,
    );
    run(&mut cmd)
}
