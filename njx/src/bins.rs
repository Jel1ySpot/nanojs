//! Select, package and install or run bin entries.
use crate::app;
use crate::graph::Graph;
use crate::manifest::load;
use crate::model::{Bin, BinEntry, BinTarget, Manifest};
use crate::setup;
use crate::util::run;
use crate::util::safe;
use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;
use std::process::Command;

pub fn entries(m: &Manifest) -> Result<BTreeMap<String, BinTarget>> {
    let mut bins = BTreeMap::new();
    if let Some(Bin::Path(path)) = &m.bin {
        let name = m
            .package
            .name
            .as_deref()
            .or(m.name.as_deref())
            .context("unnamed bin")?
            .rsplit('/')
            .next()
            .unwrap();
        bins.insert(
            name.into(),
            BinTarget {
                entry: path.clone(),
                ..Default::default()
            },
        );
    } else if let Some(Bin::Commands(table)) = &m.bin {
        for (name, v) in table {
            let target = match v {
                BinEntry::Path(entry) => BinTarget {
                    entry: entry.clone(),
                    ..Default::default()
                },
                BinEntry::Target(t) => *t.clone(),
            };
            bins.insert(name.clone(), target);
        }
    }
    ensure!(
        bins.values().filter(|t| t.default).count() <= 1,
        "multiple default bin entries"
    );
    for (name, target) in &mut bins {
        let path = &mut target.entry;
        ensure!(
            safe(name) && !name.contains('/') && !name.starts_with('-'),
            "invalid bin name"
        );
        *path = path.strip_prefix("./").unwrap_or(path).to_owned();
        ensure!(safe(path), "invalid bin entry");
    }
    Ok(bins)
}

pub fn configure(m: &mut Manifest, t: &BinTarget) {
    m.assets.include.extend(t.assets.include.clone());
    m.assets.embed.extend(t.assets.embed.clone());
    m.build.bundle = t.bundle.unwrap_or(m.build.bundle);
    m.build.define.extend(t.define.clone());
    m.build.runtime_flags.extend(t.runtime_flags.clone());
    if let Some(grants) = &t.permissions {
        m.permissions.get_or_insert_default().extend(grants.clone());
    }
}

fn select(
    g: &Graph,
    requested: &str,
    install: bool,
) -> Result<(std::path::PathBuf, Manifest, crate::Map)> {
    let mut candidates = vec![];
    if requested == "." || !install && entries(&g.root)?.contains_key(requested) {
        candidates.push((
            g.root_dir.clone(),
            g.root.clone(),
            g.index.root_deps.clone(),
        ));
    } else {
        for (alias, file) in g.index.root_deps.clone() {
            if install && alias != *requested {
                continue;
            }
            let dir = g.source(&file)?;
            let m = load(&dir)?;
            if !install && !entries(&m)?.contains_key(requested) {
                continue;
            }
            let routes = g.routes[&file].clone();
            candidates.push((dir, m, routes));
        }
    }
    ensure!(
        candidates.len() == 1,
        "unknown or ambiguous command/package {requested}"
    );
    Ok(candidates.pop().unwrap())
}

pub fn execute(
    project: impl Fn() -> Result<crate::project::Project>,
    requested: &str,
    args: Option<&[String]>,
    options: crate::cli::SyncOptions,
    out: Option<&std::path::Path>,
) -> Result<()> {
    let initial = project()?;
    let mut active = None;
    if requested == "." || args.is_some() {
        let root = initial
            .workspace
            .members
            .values()
            .find(|(p, _)| initial.entry.starts_with(p))
            .map_or(&initial.root, |(_, m)| m);
        let targets = entries(root)?;
        let target = if requested == "." {
            targets
                .values()
                .find(|t| args.is_none() || t.default || targets.len() == 1)
        } else {
            targets.get(requested)
        };
        active = target.and_then(|t| t.profile.or(root.runtime.profile));
    }
    let mut g = crate::sync::prepare(initial, options.clone(), active)?;
    let install = args.is_none();
    let (dir, m, mut deps) = select(&g, requested, install)?;
    let entries = entries(&m)?;
    let requested = if requested == "." && !install {
        entries
            .iter()
            .find(|(_, t)| t.default || entries.len() == 1)
            .context("no default bin")?
            .0
            .as_str()
    } else {
        requested
    };
    ensure!(!entries.is_empty(), "package has no bin entries");
    let temp = tempfile::tempdir()?;
    for (name, target) in &entries {
        if !install && name != requested {
            continue;
        }
        let profile = target.profile.or(m.runtime.profile);
        if profile != active {
            g = crate::sync::prepare(project()?, options.clone(), profile)?;
            let (path, manifest, routes) = select(&g, requested, install)?;
            ensure!(
                dir == path && m.fingerprint == manifest.fingerprint,
                "package changed during build"
            );
            deps = routes;
            active = profile;
        }
        g.root = m.clone();
        g.index.root_deps = deps.clone();
        configure(&mut g.root, target);
        let executable = crate::toolchain::executable_name(name);
        let dest = if let Some(out) = out {
            out.join(&executable)
        } else if install {
            setup::bin_dir()?.join(&executable)
        } else {
            temp.path().join(&executable)
        };
        app::build(&g, &dir, &dir.join(&target.entry), &dest, false, &[])?;
        if let Some(args) = args {
            return run(Command::new(dest).args(args));
        }
        println!("{}", dest.display());
    }
    Ok(())
}
