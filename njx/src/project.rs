//! Discover the project, workspace, inline script or isolated install context.
use crate::{
    cache::cache_dir,
    manifest::{inline, load},
    spec,
    util::hash,
    workspace::Workspace,
};
use anyhow::{Context, Result};
use serde_json::{json, Value as V};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
};

pub struct Project {
    pub root: V,
    pub workspace: Workspace,
    pub entry: PathBuf,
    pub cache: PathBuf,
    pub dir: PathBuf,
    pub lock: Option<PathBuf>,
    pub frozen: bool,
    pub isolated: Option<tempfile::TempDir>,
}

impl Project {
    fn new(workspace: Workspace, root: V) -> Result<Self> {
        Ok(Self {
            root,
            dir: workspace.root.join("deps/locked"),
            lock: Some(workspace.root.join("nano.lock")),
            entry: env::current_dir()?,
            cache: cache_dir()?,
            workspace,
            frozen: false,
            isolated: None,
        })
    }
    pub fn current() -> Result<Self> {
        let workspace = Workspace::discover()?;
        let root = load(&workspace.root)?;
        Self::new(workspace, root)
    }
    fn standalone(root: V) -> Result<Self> {
        Self::new(
            Workspace {
                root: env::current_dir()?,
                ..Default::default()
            },
            root,
        )
    }
    fn script(path: &Path, root: V, write_lock: bool) -> Result<Self> {
        let key = hash(root.to_string());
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
        let entry = path
            .canonicalize()
            .with_context(|| format!("locating {}", path.display()))?;
        let mut project = if let Some((root, _)) = inline(path)? {
            Self::script(path, root, false)?
        } else {
            let workspace = Workspace::discover()?;
            let loose = workspace.members.is_empty() && !has_manifest();
            let root = if loose {
                json!({})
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
    pub fn lock(script: Option<&Path>) -> Result<Self> {
        if let Some(path) = script {
            if let Some((root, _)) = inline(path)? {
                return Self::script(path, root, true);
            }
        }
        Self::current()
    }
    pub fn eject(script: &Path) -> Result<Self> {
        let (root, code) = inline(script)?.context("missing inline metadata")?;
        fs::File::create_new("nano.toml")?.write_all(toml::to_string_pretty(&root)?.as_bytes())?;
        fs::write(script, code)?;
        Self::standalone(root)
    }
    pub fn install(package: &str) -> Result<(Self, &str)> {
        if package == "." {
            return Ok((Self::current()?, package));
        }
        if has_manifest() {
            let m = load(Path::new("."))?;
            if ["dependencies", "dev-dependencies", "devDependencies"]
                .iter()
                .any(|&k| m[k].get(package).is_some())
            {
                return Ok((Self::current()?, package));
            }
        }
        let (name, version) = spec::split(package);
        let spec = if Path::new(package).is_dir() {
            json!({"path":Path::new(package).canonicalize()?})
        } else if name.contains(':') {
            json!(package)
        } else {
            json!(format!("npm:{name}@{version}"))
        };
        let temp = tempfile::tempdir()?;
        let ws = Workspace {
            root: temp.path().to_owned(),
            ..Default::default()
        };
        let mut project = Self::new(ws, json!({"dependencies":{"selected":spec}}))?;
        project.entry = temp.path().to_owned();
        project.isolated = Some(temp);
        project.lock = None;
        Ok((project, "selected"))
    }
}

fn has_manifest() -> bool {
    Path::new("nano.toml").exists() || Path::new("package.json").exists()
}
