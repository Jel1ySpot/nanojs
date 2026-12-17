//! Workspace members share a solver and lockfile. Each entry directory gets
//! its own root routes so a sibling cannot supply undeclared dependencies.
use crate::manifest::load;
use crate::model::{Dependency, Manifest, Member};
use crate::util::safe;
use crate::version;
use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;

#[derive(Default)]
pub struct Workspace {
    pub root: PathBuf,
    pub members: BTreeMap<String, (PathBuf, Manifest)>,
}

impl Workspace {
    pub fn discover() -> Result<Self> {
        // Escaping a Windows verbatim prefix as a glob turns its '?' into '[?]'.
        let cwd = dunce::canonicalize(env::current_dir()?)?;
        for dir in cwd.ancestors() {
            if !dir.join("nano.toml").is_file() {
                continue;
            }
            let m = load(dir)?;
            let Some(workspace) = m.workspace else {
                continue;
            };
            let mut ws = Self {
                root: dir.into(),
                ..Default::default()
            };
            for pattern in &workspace.members {
                ensure!(safe(pattern), "workspace glob must stay inside the root");
                let glob = format!(
                    "{}/{}",
                    glob::Pattern::escape(dir.to_str().context("workspace path must be UTF-8")?),
                    pattern
                );
                let mut found = false;
                for path in glob::glob(&glob)? {
                    let path = dunce::canonicalize(path?)?;
                    ensure!(
                        path.starts_with(dir) && path != dir,
                        "workspace member outside root"
                    );
                    if !path.join("nano.toml").is_file() && !path.join("package.json").is_file() {
                        continue;
                    }
                    found = true;
                    let member = load(&path)?;
                    let name = member
                        .package
                        .name
                        .as_deref()
                        .or(member.name.as_deref())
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
    pub fn resolve(&self, key: &str, spec: &Dependency) -> Result<Option<PathBuf>> {
        let (name, range) = match spec {
            Dependency::Range(s) if s.starts_with("workspace:") => {
                (key, s.strip_prefix("workspace:"))
            }
            Dependency::Workspace { workspace, version } => {
                let name = match workspace {
                    Member::Named(name) => name.as_str(),
                    Member::Local(true) => key,
                    Member::Local(false) => anyhow::bail!("invalid workspace dependency {key}"),
                };
                (name, version.as_deref())
            }
            _ => return Ok(None),
        };
        let (dir, m) = self
            .members
            .get(name)
            .with_context(|| format!("unknown workspace member {name}"))?;
        if let Some(range) = range.filter(|v| !matches!(*v, "*" | "^" | "~")) {
            let version = m
                .package
                .version
                .as_deref()
                .or(m.version.as_deref())
                .context("workspace version required")?;
            ensure!(
                version::matches(range, &semver::Version::parse(version)?)?,
                "workspace member {name}@{version} violates {range}"
            );
        }
        Ok(Some(dir.clone()))
    }
}
