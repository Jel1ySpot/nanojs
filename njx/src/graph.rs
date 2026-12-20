//! Materialize a resolved graph into NJC files and per-project runtime indexes.
use crate::compiler::Compiler;
use crate::model::Manifest;
use crate::progress::Progress;
use crate::project::Project;
use crate::resolve::Resolution;
use crate::util::atomic;
use crate::workspace::Workspace;
use crate::{artifact, Map};
use anyhow::{Context, Result};
use nanojs_format::index::Index;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub struct Graph {
    pub compiler: Compiler,
    pub root: Manifest,
    pub root_dir: PathBuf,
    pub dir: PathBuf,
    pub index: Index,
    pub routes: BTreeMap<String, Map>,
    cache: PathBuf,
    _isolated: Option<tempfile::TempDir>,
}

fn translate(edges: &Map, files: &Map) -> Map {
    edges
        .iter()
        .map(|(k, id)| (k.clone(), files[id].clone()))
        .collect()
}

impl Graph {
    pub fn install(
        project: Project,
        compiler: Compiler,
        resolved: Resolution,
        progress: &mut Progress,
    ) -> Result<Self> {
        let Project {
            dir,
            workspace,
            root,
            entry,
            cache,
            isolated,
            read_only,
            ..
        } = project;
        fs::create_dir_all(&dir)?;
        let mut index = Index::new(&compiler.fp);
        index.src_cache_hint = Some(cache.join("src"));
        // Back edges use the instance directory until an archive name exists.
        let mut files: Map = resolved
            .packages
            .iter()
            .map(|p| (p.id.clone(), format!("src:{}", p.hash)))
            .collect();
        progress.start_install(resolved.packages.len());
        for p in &resolved.packages {
            let deps = translate(&p.deps, &files);
            let (file, record) = artifact::compile(&compiler, &cache, &dir, p, &deps, progress)?;
            index.packages.insert(file.clone(), record);
            files.insert(p.id.clone(), file);
            progress.installed();
        }
        let routes = resolved
            .packages
            .iter()
            .map(|p| (files[&p.id].clone(), translate(&p.deps, &files)))
            .collect();
        let mut g = Self {
            root_dir: workspace.root.clone(),
            root,
            compiler,
            cache,
            dir,
            index,
            routes,
            _isolated: isolated,
        };
        let projects = resolved
            .projects
            .into_iter()
            .map(|(path, edges)| (path, translate(&edges, &files)))
            .collect();
        g.dir = g.install_indexes(&workspace, projects, &entry, read_only)?;
        Ok(g)
    }
    pub fn source(&self, file: &str) -> Result<PathBuf> {
        let hash = &self
            .index
            .packages
            .get(file)
            .context("missing source")?
            .src_hash;
        Ok(self.cache.join("src").join(&hash[..16]))
    }
    fn install_indexes(
        &mut self,
        workspace: &Workspace,
        routes: BTreeMap<PathBuf, Map>,
        entry: &Path,
        read_only: bool,
    ) -> Result<PathBuf> {
        let mut selected = self.dir.clone();
        let active = routes
            .keys()
            .filter(|path| entry.starts_with(path))
            .max_by_key(|path| path.components().count())
            .cloned()
            .unwrap_or_else(|| workspace.root.clone());
        for (path, deps) in routes {
            if read_only && path != active {
                continue;
            }
            let dir = if read_only || path == workspace.root {
                self.dir.clone()
            } else {
                path.join("deps/locked")
            };
            fs::create_dir_all(&dir)?;
            let mut index = self.index.clone();
            index.root_deps = deps;
            if dir != self.dir {
                for name in index.packages.keys() {
                    let from = self.dir.join(name);
                    let to = dir.join(name);
                    if !to.exists() && !crate::cache::try_link(&from, &to) {
                        atomic(&to, &fs::read(from)?)?
                    }
                }
            }
            atomic(
                &dir.join("index.njl"),
                &index.encode().map_err(anyhow::Error::msg)?,
            )?;
            if path == active {
                selected = dir;
                self.root_dir = path.clone();
                self.index.root_deps = index.root_deps;
                if let Some((_, m)) = workspace.members.values().find(|(p, _)| p == &path) {
                    self.root = m.clone()
                }
            }
        }
        Ok(selected)
    }
}
