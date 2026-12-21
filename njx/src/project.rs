//! Discover the project, workspace, inline script or isolated install context.
use crate::{
    cache::cache_dir,
    manifest::{inline, load},
    model::{Dependency, Manifest, Overrides},
    spec,
    workspace::Workspace,
};
use anyhow::{Context, Result};

use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

pub struct Project {
    pub root: Manifest,
    pub workspace: Workspace,
    pub entry: PathBuf,
    pub cache: PathBuf,
    pub dir: PathBuf,
    pub lock: Option<PathBuf>,
    pub frozen: bool,
    pub read_only: bool,
    pub refresh: Refresh,
    pub isolated: Option<tempfile::TempDir>,
}

#[derive(Default)]
pub enum Refresh {
    #[default]
    Locked,
    All,
    Source(String),
    Package {
        source: String,
        range: String,
    },
}

impl Refresh {
    pub fn matches(&self, source: &str, range: &str) -> bool {
        match self {
            Self::Locked => false,
            Self::All => true,
            Self::Source(s) => source == s,
            Self::Package {
                source: s,
                range: r,
            } => source == s && range == r,
        }
    }
}

impl Project {
    fn new(workspace: Workspace, root: Manifest) -> Result<Self> {
        Ok(Self {
            root,
            dir: workspace.root.join("deps/locked"),
            lock: Some(workspace.root.join("nano.lock")),
            entry: dunce::canonicalize(env::current_dir()?)?,
            cache: cache_dir()?,
            workspace,
            frozen: false,
            read_only: false,
            refresh: Refresh::Locked,
            isolated: None,
        })
    }
    pub fn current() -> Result<Self> {
        let workspace = Workspace::discover()?;
        let root = load(&workspace.root)?;
        Self::new(workspace, root)
    }

    fn active_project(&self) -> (&Path, &Manifest) {
        self.workspace
            .members
            .values()
            .filter(|(p, _)| self.entry.starts_with(p))
            .max_by_key(|(p, _)| p.components().count())
            .map_or((&self.workspace.root, &self.root), |(p, m)| (p, m))
    }

    pub fn active_manifest(&self) -> &Manifest {
        self.active_project().1
    }

    pub fn refresh_package(&self, name: &str) -> Result<Refresh> {
        // Prefer the active member's import key. At the workspace root a
        // member-only alias must identify the same request in every member.
        let (active, _) = self.active_project();
        let mut requests = std::collections::BTreeSet::new();
        for (path, manifest) in std::iter::once((&self.workspace.root, &self.root))
            .chain(self.workspace.members.values().map(|(p, m)| (p, m)))
        {
            let Some((key, dep, _)) = manifest
                .effective_dependencies(true)
                .find(|(key, _, _)| key.as_str() == name)
            else {
                continue;
            };
            let replacement = if path == &self.workspace.root {
                None
            } else {
                Overrides::new(&self.root)?
                    .under(manifest)?
                    .dependency(key, dep)?
            };
            let (source, range) = spec::parse(key, replacement.as_ref().unwrap_or(dep))?;
            if active == path {
                return Ok(Refresh::Package { source, range });
            }
            requests.insert((source, range));
        }
        anyhow::ensure!(
            requests.len() <= 1,
            "ambiguous dependency {name}, run update from its workspace member"
        );
        if let Some((source, range)) = requests.pop_first() {
            return Ok(Refresh::Package { source, range });
        }
        // Transitive packages can be selected by canonical source or npm name.
        let (source, _) = spec::parse(name, &Dependency::Range("*".into()))?;
        Ok(Refresh::Source(source))
    }
    fn standalone(root: Manifest) -> Result<Self> {
        Self::new(
            Workspace {
                root: env::current_dir()?,
                ..Default::default()
            },
            root,
        )
    }
    fn script(path: &Path, root: Manifest, write_lock: bool) -> Result<Self> {
        let key = root.fingerprint.clone();
        let mut project = Self::standalone(root)?;
        let lock = PathBuf::from(format!("{}.lock", path.display()));
        project.dir = project
            .cache
            .join("scripts")
            .join(&key[..16])
            .join("deps/locked");
        project.frozen = !write_lock && lock.exists();
        project.lock = (write_lock || project.frozen).then_some(lock);
        Ok(project)
    }
    pub fn entry(path: &Path) -> Result<Self> {
        let entry =
            dunce::canonicalize(path).with_context(|| format!("locating {}", path.display()))?;
        let mut project = if let Some((root, _, _)) = inline(path)? {
            Self::script(path, root, false)?
        } else {
            let workspace = Workspace::discover()?;
            let loose = workspace.members.is_empty() && !has_manifest();
            let root = if loose {
                Manifest::default()
            } else {
                load(&workspace.root)?
            };
            let mut project = Self::new(workspace, root)?;
            if loose {
                project.lock = None;
            }
            project
        };
        project.entry = entry;
        Ok(project)
    }
    // Transformed runs can read a project's pins even on a read-only filesystem.
    // Keep their selected dependency index separate from explicit sync/build.
    pub fn run(path: &Path, transformed: bool) -> Result<Self> {
        let mut project = Self::entry(path)?;
        if transformed {
            project.read_only = true;
            let key = crate::util::hash(serde_json::to_vec(&(
                &project.entry,
                &project.root.fingerprint,
            ))?);
            project.dir = project
                .cache
                .join("scripts")
                .join(&key[..16])
                .join("deps/locked");
        }
        Ok(project)
    }
    pub fn lock(script: Option<&Path>) -> Result<Self> {
        if let Some(path) = script {
            if let Some((root, _, _)) = inline(path)? {
                return Self::script(path, root, true);
            }
        }
        Self::current()
    }
    pub fn eject(script: &Path) -> Result<Self> {
        let (root, text, code) = inline(script)?.context("missing inline metadata")?;
        fs::File::create_new("nano.toml")?.write_all(text.as_bytes())?;
        fs::write(script, code)?;
        Self::standalone(root)
    }
    // A checked-out Git application is its own project. Do not apply
    // development overrides or load an untrusted lock from the source tree.
    pub fn tagged(dir: &Path, mut root: Manifest) -> Result<Self> {
        root.dev.clear();
        root.replace.clear();
        let workspace = Workspace {
            root: dir.to_owned(),
            ..Default::default()
        };
        let mut project = Self::new(workspace, root)?;
        project.entry = dir.to_owned();
        project.lock = None;
        Ok(project)
    }

    pub fn install(package: &str) -> Result<(Self, &str)> {
        if package == "." {
            return Ok((Self::current()?, package));
        }
        if has_manifest() {
            let m = load(Path::new("."))?;
            if [&m.dependencies, &m.dev, &m.npm_dev, &m.optional]
                .iter()
                .any(|deps| deps.contains_key(package))
            {
                return Ok((Self::current()?, package));
            }
        }
        let (name, version) = spec::split(package);
        let spec = if Path::new(package).is_dir() {
            Dependency::Path {
                path: Path::new(package)
                    .canonicalize()?
                    .to_str()
                    .context("invalid package path")?
                    .into(),
            }
        } else if name.contains(':') {
            Dependency::Range(package.into())
        } else {
            Dependency::Range(format!("npm:{name}@{version}"))
        };
        let temp = tempfile::tempdir()?;
        let ws = Workspace {
            root: temp.path().to_owned(),
            ..Default::default()
        };
        let mut project = Self::new(
            ws,
            Manifest {
                dependencies: [("selected".into(), spec)].into(),
                ..Default::default()
            },
        )?;
        project.entry = temp.path().to_owned();
        project.isolated = Some(temp);
        project.lock = None;
        Ok((project, "selected"))
    }
}

fn has_manifest() -> bool {
    Path::new("nano.toml").exists() || Path::new("package.json").exists()
}
