//! Locate package sources and load validated manifests without traversing dependencies.
use crate::cache;
use crate::files::{digest, files};
use crate::manifest::load;
use crate::registry;
use crate::registry::Registry;
use crate::spec;
use crate::util::hex;
use crate::workspace::Workspace;
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value as V};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;

type FetchKey = (String, String, Option<String>, Vec<String>);
pub struct Package {
    pub id: String,
    pub dir: PathBuf,
    pub manifest: V,
    pub meta: V,
    pub src: String,
}

pub struct Sources<'a> {
    registry: Registry<'a>,
    pub workspace: &'a Workspace,
    replace: &'a V,
    fetched: BTreeMap<FetchKey, Rc<Package>>,
}
impl<'a> Sources<'a> {
    pub fn new(registry: Registry<'a>, workspace: &'a Workspace, replace: &'a V) -> Self {
        Self {
            registry,
            workspace,
            replace,
            fetched: BTreeMap::new(),
        }
    }
    pub fn compatible(&self, manifest: &V) -> Result<()> {
        self.registry.compiler.compatible(manifest)
    }

    pub fn select(
        &mut self,
        dir: &Path,
        name: &str,
        spec: &V,
        optional: bool,
        constraints: &[String],
    ) -> Result<Option<Rc<Package>>> {
        let g = &self.registry;
        ensure!(
            !name.starts_with("node:") && !name.contains('\0') && !name.is_empty(),
            "invalid dependency {name}"
        );
        let (source, range) = spec::parse(name, spec)?;
        let replacement = &self.replace[&source];
        let local = replacement["path"]
            .as_str()
            .map(|p| self.workspace.root.join(p))
            .or(self.workspace.resolve(name, spec)?)
            .or_else(|| spec["path"].as_str().map(|p| dir.join(p)));
        let tag = spec["tag"].as_str();
        let key = (
            source.clone(),
            range.clone(),
            tag.map(str::to_owned),
            constraints.to_vec(),
        );
        let remote = local.is_none();
        let (path, id, mut meta) = if let Some(path) = local {
            ensure!(
                replacement.get("path").is_some() || !dir.starts_with(g.cache.join("src")),
                "remote path dependency"
            );
            let path = path
                .canonicalize()
                .with_context(|| format!("locating {name}"))?;
            let id = format!("path:{}", hex(&digest(&files(&path)?)));
            (
                path,
                id,
                json!({"source":spec["path"].as_str().unwrap_or(&source)}),
            )
        } else {
            if g.frozen
                && optional
                && !g.previous["package"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|p| {
                        p["source"] == source
                            && p["ranges"]
                                .as_array()
                                .is_some_and(|a| a.contains(&json!(range)))
                    })
            {
                return Ok(None);
            }
            if let Some(pkg) = self.fetched.get(&key) {
                return Ok(
                    (!optional || supports_optional(&pkg.dir, &pkg.manifest)).then(|| pkg.clone())
                );
            }
            match registry::fetch(g, &source, &range, tag, constraints) {
                Ok(pkg) => pkg,
                Err(e) if optional && !g.frozen && e.is::<registry::Unavailable>() => {
                    eprintln!("warning: skipping optional {name}: {e}");
                    return Ok(None);
                }
                Err(e) => return Err(e),
            }
        };
        if optional && !supports_optional(&path, &load(&path)?) {
            return Ok(None);
        }

        let expected = g.previous["package"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|v| v["id"] == id)
            .map(|p| {
                p["dirhash"]
                    .as_str()
                    .context("missing locked directory hash")
            })
            .transpose()?;
        let (src, h1, dest) = cache::store(g.cache, &path, &id, expected)?;
        let child = load(&dest)?;
        if path.starts_with(g.cache.join("src")) {
            ensure!(
                !child["dependencies"]
                    .as_object()
                    .is_some_and(|o| o.values().any(|v| v.get("path").is_some())),
                "remote path dependency"
            )
        }
        self.compatible(&child)?;
        meta["dirhash"] = json!(h1);
        meta["runtime_features"] = child["runtime"]["features"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into();
        let package = Rc::new(Package {
            id,
            dir: path,
            manifest: child,
            meta,
            src,
        });
        if remote {
            self.fetched.insert(key, package.clone());
        }
        Ok(Some(package))
    }
}

fn supports_optional(path: &Path, m: &V) -> bool {
    m["gypfile"] != true && !path.join("binding.gyp").exists() && spec::platform_matches(m)
}
