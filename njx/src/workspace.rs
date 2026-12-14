//! Workspace members share a solver and lockfile. Each entry directory gets
//! its own root routes so a sibling cannot supply undeclared dependencies.
use super::*;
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
            let m = manifest(dir)?;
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
                    let member = manifest(&path)?;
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
                registry::matches(range, &semver::Version::parse(version)?)?,
                "workspace member {name}@{version} violates {range}"
            );
        }
        Ok(Some(dir.clone()))
    }
}
impl Graph {
    pub fn resolve_projects(&mut self, root: &V) -> Result<BTreeMap<PathBuf, Map>> {
        let dir = self.workspace.root.clone();
        let deps = self.deps(root, &dir, true)?;
        self.lock["root"] = json!({"dependencies":self.locked_ids(&deps)});
        let mut routes = BTreeMap::from([(dir.clone(), deps)]);
        for (name, (path, m)) in self.workspace.members.clone() {
            let deps = self.deps(&m, &path, true)?;
            self.lock["workspace"][name] = json!({"path":path.strip_prefix(&dir)?,"manifest":hash(m.to_string()),"dependencies":self.locked_ids(&deps)});
            routes.insert(path, deps);
        }
        Ok(routes)
    }
    pub fn install_indexes(
        &mut self,
        routes: BTreeMap<PathBuf, Map>,
        entry: &Path,
    ) -> Result<PathBuf> {
        let mut selected = self.dir.clone();
        let mut depth = 0;
        for (path, deps) in routes {
            let dir = if path == self.workspace.root {
                self.dir.clone()
            } else {
                path.join("deps/locked")
            };
            fs::create_dir_all(&dir)?;
            let mut index = self.index.clone();
            index["root_deps"] = json!(deps);
            if dir != self.dir {
                for name in index["packages"].as_object().unwrap().keys() {
                    let from = self.dir.join(name);
                    let to = dir.join(name);
                    if !to.exists() && fs::hard_link(&from, &to).is_err() {
                        atomic(&to, &fs::read(from)?)?
                    }
                }
            }
            atomic(&dir.join("index.njl"), &serde_json::to_vec_pretty(&index)?)?;
            if entry.starts_with(&path) && path.components().count() > depth {
                depth = path.components().count();
                selected = dir;
                self.index["root_deps"] = index["root_deps"].clone();
                if let Some((_, m)) = self.workspace.members.values().find(|(p, _)| p == &path) {
                    self.root = m.clone()
                }
            }
        }
        Ok(selected)
    }
}
