//! Coordinate tool selection, dependency solving and installation.
use crate::{
    cli::SyncOptions, compiler::Compiler, graph::Graph, lockfile, progress::Progress,
    project::Project, registry::Registry, resolve, source::Sources, toolchain, version,
};
use anyhow::{ensure, Result};

use std::fs;

pub fn prepare(
    project: Project,
    options: SyncOptions,
    profile: Option<toolchain::Profile>,
) -> Result<Graph> {
    fs::create_dir_all(project.cache.join("src"))?;
    let frozen = options.frozen || project.frozen;
    let mut previous = lockfile::read(project.lock.as_deref(), frozen)?;
    let (bin, release) = if let Some(name) = profile {
        ensure!(
            project.root.toolchain.release.is_none() && previous.toolchain.release.is_none(),
            "source profile conflicts with pinned runtime release"
        );
        (toolchain::profile(name)?, None)
    } else {
        toolchain::compiler(&project.root, &previous, frozen)?
    };
    let compiler = Compiler::new(bin)?;
    let tools = lockfile::toolchains(&compiler, release, &previous, frozen)?;
    let mut security = project.root.security.clone();
    if options.no_cooldown {
        security.cooldown = Some("0h".into());
    }
    let mut progress = Progress::default();
    for pass in 0..32 {
        let registry = Registry {
            progress: &progress,
            cache: &project.cache,
            compiler: &compiler,
            security: &security,
            previous: &previous,
            // Later passes must honor the solver's unified selection.
            refresh: (pass == 0).then_some(&project.refresh),
            frozen,
        };
        let mut sources = Sources::new(registry, &project.workspace, &project.root.replace);
        let resolved = resolve::solve(&mut sources, &project.root)?;
        let lock = lockfile::snapshot(&project, &tools, &resolved)?;
        if let crate::project::Refresh::Source(source) = &project.refresh {
            ensure!(
                lock.package.iter().any(|p| p.source == *source),
                "unknown dependency {source}"
            );
        }
        if let Some(selection) = version::unify(&lock.package)? {
            ensure!(!frozen, "inconsistent version selection");
            previous.package = selection;
            continue;
        }
        ensure!(!frozen || lock == previous, "frozen lock mismatch");
        let path = project.lock.clone().filter(|_| !project.read_only);
        let graph = Graph::install(project, compiler, resolved, &mut progress)?;
        if !frozen {
            lockfile::save(path.as_deref(), &lock)?;
        }
        progress.finish();
        return Ok(graph);
    }
    anyhow::bail!("inconsistent version selection")
}
