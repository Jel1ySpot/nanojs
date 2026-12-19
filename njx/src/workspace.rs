//! Workspace members share a solver and lockfile. Each entry directory gets
//! its own root routes so a sibling cannot supply undeclared dependencies.
use crate::manifest::load;
use crate::model::{Dependency, Manifest, Member};
use crate::util::safe;
use crate::version;
use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};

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
            if !dir.join("nano.toml").is_file() && !dir.join("package.json").is_file() {
                continue;
            }
            // An invalid project manifest is fatal. An unreadable ancestor cannot
            // establish membership, so continue looking for a containing workspace.
            let m = match load(dir) {
                Ok(m) => m,
                Err(_) if dir != cwd => continue,
                Err(err) => return Err(err),
            };
            let Some(workspace) = m.workspace else {
                continue;
            };
            let mut ws = Self {
                root: dir.into(),
                ..Default::default()
            };
            let mut paths = std::collections::BTreeSet::new();
            let mut excluded = std::collections::BTreeSet::new();
            let exclude = workspace.exclude.iter().map(|s| format!("!{s}"));
            for raw in workspace.members.iter().cloned().chain(exclude) {
                let negative = raw.starts_with('!');
                let pattern = raw
                    .strip_prefix('!')
                    .unwrap_or(&raw)
                    .trim_start_matches("./")
                    .trim_end_matches('/');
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
                    if negative {
                        excluded.insert(path);
                    } else {
                        paths.insert(path);
                    }
                }
                ensure!(
                    negative || found || !m.nano,
                    "no workspace members match {pattern}"
                );
            }
            for path in paths.into_iter().filter(|p| !excluded.contains(p)) {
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
            if dir == cwd || ws.members.values().any(|(p, _)| cwd.starts_with(p)) {
                return Ok(ws);
            }
        }
        Ok(Self {
            root: cwd,
            ..Default::default()
        })
    }
    pub fn ordered(&self) -> Result<Vec<&String>> {
        let names: BTreeMap<_, _> = self
            .members
            .iter()
            .map(|(name, (path, _))| (path, name))
            .collect();
        let overrides = crate::model::Overrides::new(&load(&self.root)?)?;
        let mut pending = BTreeMap::new();
        for (name, (_, m)) in &self.members {
            let mut edges = std::collections::BTreeSet::new();
            let scoped = overrides.under(m)?;
            for (key, spec, _) in m.effective_dependencies(true) {
                let replacement = scoped.range(key).map(|s| Dependency::Range(s.into()));
                if let Some(path) = self.resolve(key, replacement.as_ref().unwrap_or(spec))? {
                    edges.insert(names[&path]);
                }
            }
            pending.insert(name, edges);
        }
        let mut order = Vec::new();
        while !pending.is_empty() {
            let next = pending
                .iter()
                .find_map(|(name, deps)| deps.is_empty().then_some(*name))
                .context("cyclic workspace task dependencies")?;
            pending.remove(next);
            for deps in pending.values_mut() {
                deps.remove(next);
            }
            order.push(next);
        }
        Ok(order)
    }
    pub fn resolve(&self, key: &str, spec: &Dependency) -> Result<Option<PathBuf>> {
        let (name, range) = match spec {
            Dependency::Range(s) if s.starts_with("workspace:") => {
                let spec = &s["workspace:".len()..];
                let (member, range) = crate::spec::workspace_range(key, spec)?;
                (member, Some(range))
            }
            Dependency::Workspace { workspace, version } => {
                let name = match workspace {
                    Member::Named(name) => name.as_str(),
                    Member::Local(true) => key,
                    Member::Local(false) => anyhow::bail!("invalid workspace dependency {key}"),
                };
                (name, version.as_deref())
            }
            Dependency::Range(s) if self.members.contains_key(key) && !s.contains(':') => {
                (key, Some(s.as_str()))
            }
            _ => return Ok(None),
        };
        Ok(Some(self.member_path(name, range)?.to_owned()))
    }
    pub fn member_path(&self, name: &str, range: Option<&str>) -> Result<&Path> {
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
                version::matches(
                    range,
                    &semver::Version::parse(version.trim_start_matches('v'))?
                )?,
                "workspace member {name}@{version} violates {range}"
            );
        }
        Ok(dir)
    }
}
