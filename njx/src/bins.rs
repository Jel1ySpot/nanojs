//! Select, package and install or run bin entries.
use crate::app;
use crate::manifest::load;
use crate::setup;
use crate::util::run;
use crate::util::safe;
use crate::{graph::Graph, Map};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value as V};
use std::env;
use std::process::Command;

fn bins(m: &V) -> Result<Map> {
    let mut bins = Map::new();
    if let Some(path) = m["bin"].as_str() {
        let name = m["name"]
            .as_str()
            .context("unnamed bin")?
            .rsplit('/')
            .next()
            .unwrap();
        bins.insert(name.into(), path.into());
    } else if let Some(table) = m.get("bin") {
        bins = serde_json::from_value(table.clone())?;
    }
    for (name, path) in &mut bins {
        ensure!(
            safe(name) && !name.contains('/') && !name.starts_with('-'),
            "invalid bin name"
        );
        *path = path.strip_prefix("./").unwrap_or(path).to_owned();
        ensure!(safe(path), "invalid bin entry");
    }
    Ok(bins)
}

pub fn execute(mut g: Graph, requested: &str, args: Option<&[String]>) -> Result<()> {
    let install = args.is_none();
    let mut candidates = vec![];
    if requested == "." && install || !install && bins(&g.root)?.contains_key(requested) {
        candidates.push((
            env::current_dir()?,
            g.root.clone(),
            g.index["root_deps"].clone(),
        ));
    } else {
        for (alias, file) in serde_json::from_value::<Map>(g.index["root_deps"].clone())? {
            if install && alias != *requested {
                continue;
            }
            let dir = g.source(&file)?;
            let m = load(&dir)?;
            if !install && !bins(&m)?.contains_key(requested) {
                continue;
            }
            let routes = g.routes[&file].clone();
            candidates.push((dir, m, json!(routes)));
        }
    }
    ensure!(
        candidates.len() == 1,
        "unknown or ambiguous command/package {requested}"
    );
    let (dir, m, deps) = candidates.pop().unwrap();
    let entries = bins(&m)?;
    ensure!(!entries.is_empty(), "package has no bin entries");
    g.root = m;
    g.index["root_deps"] = deps;
    let temp = tempfile::tempdir()?;
    for (name, path) in entries {
        if !install && name != *requested {
            continue;
        }
        let dest = if install {
            setup::bin_dir()?.join(&name)
        } else {
            temp.path().join(&name)
        };
        app::build(&g, &dir, &dir.join(&path), &dest, false, &[])?;
        if let Some(args) = args {
            return run(Command::new(dest).args(args));
        }
        println!("{}", dest.display());
    }
    Ok(())
}
