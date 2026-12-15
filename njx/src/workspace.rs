//! Workspace members share a solver and lockfile. Each entry directory gets
//! its own root routes so a sibling cannot supply undeclared dependencies.
use crate::manifest::load;
use crate::util::safe;
use crate::version;
use anyhow::{ensure, Context, Result};
use serde_json::Value as V;
use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;

#[derive(Default)]
pub struct Workspace {
    pub root: PathBuf,
    pub members: BTreeMap<String, (PathBuf, V)>,
}

impl Workspace {
    pub fn discover() -> Result<Self> {
        let cwd = env::current_dir()?.canonicalize()?;
        for dir in cwd.ancestors() {
            if !dir.join("nano.toml").is_file() {
                continue;
            }
            let m = load(dir)?;
            let Some(patterns) = m["workspace"]["members"].as_array() else {
                continue;
            };
            let mut ws = Self {
                root: dir.into(),
                ..Default::default()
            };
            for pattern in patterns {
                let pattern = pattern.as_str().context("invalid workspace glob")?;
                ensure!(safe(pattern), "workspace glob must stay inside the root");
                let glob = format!(
                    "{}/{}",
                    glob::Pattern::escape(dir.to_str().context("workspace path must be UTF-8")?),
                    pattern
                );
                let mut found = false;
                for path in glob::glob(&glob)? {
                    let path = path?.canonicalize()?;
                    ensure!(
                        path.starts_with(dir) && path != dir,
                        "workspace member outside root"
                    );
                    if !path.join("nano.toml").is_file() && !path.join("package.json").is_file() {
                        continue;
                    }
                    found = true;
                    let member = load(&path)?;
                    let name = member["package"]["name"]
                        .as_str()
                        .or_else(|| member["name"].as_str())
                        .or_else(|| path.file_name()?.to_str())
                        .context("missing workspace name")?
                        .to_owned();
                    ensure!(
                        ws.members.insert(name.clone(), (path, member)).is_none(),
                        "duplicate workspace member {name}"
                    );
                }
                ensure!(found, "no workspace members match {pattern}");
            }
            if dir == cwd || ws.members.values().any(|(p, _)| cwd.starts_with(p)) {
                return Ok(ws);
            }
        }
        Ok(Self {
            root: cwd,
            ..Default::default()
        })
    }
    pub fn resolve(&self, key: &str, spec: &V) -> Result<Option<PathBuf>> {
        let shorthand = spec.as_str().and_then(|s| s.strip_prefix("workspace:"));
        if shorthand.is_none() && spec.get("workspace").is_none() {
            return Ok(None);
        }
        let name = spec["workspace"].as_str().unwrap_or(key);
        ensure!(
            shorthand.is_some() || spec["workspace"] == true || spec["workspace"].is_string(),
            "invalid workspace dependency {key}"
        );
        let (dir, m) = self
            .members
            .get(name)
            .with_context(|| format!("unknown workspace member {name}"))?;
        if let Some(range) = shorthand
            .or_else(|| spec["version"].as_str())
            .filter(|v| !matches!(*v, "*" | "^" | "~"))
        {
            let version = m["package"]["version"]
                .as_str()
                .or_else(|| m["version"].as_str())
                .context("workspace version required")?;
            ensure!(
                version::matches(range, &semver::Version::parse(version)?)?,
                "workspace member {name}@{version} violates {range}"
            );
        }
        Ok(Some(dir.clone()))
    }
}
