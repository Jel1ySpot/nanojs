//! Materialize a resolved graph into NJC files and per-project runtime indexes.
use crate::compiler::Compiler;
use crate::project::Project;
use crate::resolve::Resolution;
use crate::util::{atomic, hex};
use crate::workspace::Workspace;
use crate::{artifact, Map};
use anyhow::{Context, Result};
use serde_json::{json, Value as V};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub struct Graph {
    pub compiler: Compiler,
    pub root: V,
    pub dir: PathBuf,
    pub index: V,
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
    pub fn install(project: Project, compiler: Compiler, resolved: Resolution) -> Result<Self> {
        let Project {
            dir,
            workspace,
            root,
            entry,
            cache,
            isolated,
            ..
        } = project;
        fs::create_dir_all(&dir)?;
        let mut index = json!({"schema":1,"engine_fingerprint":hex(&compiler.fp),"packages":{},"src_cache_hint":cache.join("src")});
        // Back edges use the instance directory until an archive name exists.
        let mut files: Map = resolved
            .packages
            .iter()
            .map(|p| (p.id.clone(), format!("src:{}", p.hash)))
            .collect();
        for p in &resolved.packages {
            let deps = translate(&p.deps, &files);
            let (file, record) = artifact::compile(&compiler, &cache, &dir, p, &deps)?;
            index["packages"][&file] = record;
            files.insert(p.id.clone(), file);
        }
        let routes = resolved
            .packages
            .iter()
            .map(|p| (files[&p.id].clone(), translate(&p.deps, &files)))
            .collect();
        let mut g = Self {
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
        g.dir = g.install_indexes(&workspace, projects, &entry)?;
        Ok(g)
    }
    pub fn source(&self, file: &str) -> Result<PathBuf> {
        let hash = self.index["packages"][file]["src_hash"]
            .as_str()
            .context("missing source")?;
        Ok(self.cache.join("src").join(&hash[..16]))
    }
    fn install_indexes(
        &mut self,
        workspace: &Workspace,
        routes: BTreeMap<PathBuf, Map>,
        entry: &Path,
    ) -> Result<PathBuf> {
        let mut selected = self.dir.clone();
        let mut depth = 0;
        for (path, deps) in routes {
            let dir = if path == workspace.root {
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
                if let Some((_, m)) = workspace.members.values().find(|(p, _)| p == &path) {
                    self.root = m.clone()
                }
            }
        }
        Ok(selected)
    }
}
