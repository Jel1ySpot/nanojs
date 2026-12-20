//! Locate package sources and load validated manifests without traversing dependencies.
use crate::cache;
use crate::files::{digest, files};
use crate::manifest::load;
use crate::registry;
use crate::registry::Registry;
use crate::spec;
use crate::util::hex;
use crate::workspace::Workspace;
use crate::{
    lockfile::LockedPackage,
    model::{Dependency, Manifest, Replacement},
};
use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;

type FetchKey = (String, String, Option<String>, Vec<String>);
pub struct Package {
    pub id: String,
    pub dir: PathBuf,
    pub manifest: Manifest,
    pub meta: LockedPackage,
    pub src: String,
}

pub struct Sources<'a> {
    registry: Registry<'a>,
    pub workspace: &'a Workspace,
    replace: &'a BTreeMap<String, Replacement>,
    fetched: BTreeMap<FetchKey, Rc<Package>>,
}
impl<'a> Sources<'a> {
    pub fn new(
        registry: Registry<'a>,
        workspace: &'a Workspace,
        replace: &'a BTreeMap<String, Replacement>,
    ) -> Self {
        Self {
            registry,
            workspace,
            replace,
            fetched: BTreeMap::new(),
        }
    }
    pub fn compatible(&self, manifest: &Manifest) -> Result<()> {
        self.registry.compiler.compatible(&manifest.runtime)
    }

    pub fn select(
        &mut self,
        dir: &Path,
        name: &str,
        spec: &Dependency,
        optional: bool,
        constraints: &[String],
    ) -> Result<Option<Rc<Package>>> {
        let g = &self.registry;
        ensure!(
            !name.starts_with("node:") && !name.contains('\0') && !name.is_empty(),
            "invalid dependency {name}"
        );
        let (source, range) = spec::parse(name, spec)?;
        if let Dependency::Source { os, arch, .. } = spec {
            if (!os.is_empty() && !os.iter().any(|v| v == std::env::consts::OS))
                || (!arch.is_empty() && !arch.iter().any(|v| v == std::env::consts::ARCH))
            {
                ensure!(optional, "unsupported platform for {name}");
                return Ok(None);
            }
        }
        let replacement = self.replace.get(&source);
        let local_path = match spec {
            Dependency::Path { path } => Some(path.as_str()),
            Dependency::Range(s) => s.strip_prefix("file:"),
            _ => None,
        };
        let local = replacement
            .map(|r| self.workspace.root.join(&r.path))
            .or(if dir.starts_with(g.cache.join("src")) {
                None
            } else {
                self.workspace.resolve(name, spec)?
            })
            .or_else(|| local_path.map(|p| dir.join(p)));
        if let Some(allowed) = &g.security.allow_sources {
            let kind = if replacement.is_some() || local_path.is_some() {
                "path"
            } else if local.is_some() {
                "workspace"
            } else {
                source.split_once(':').unwrap().0
            };
            ensure!(
                allowed.iter().any(|v| v == kind
                    || (kind == "git" && v == "gh" && source.starts_with("git:github.com/"))),
                "source disallowed: {source}"
            );
        }
        let tag = match spec {
            Dependency::Git { tag, .. } => tag.as_deref(),
            _ => None,
        };
        let key = (
            source.clone(),
            range.clone(),
            tag.map(str::to_owned),
            constraints.to_vec(),
        );
        let remote = local.is_none();
        let (path, id, mut meta) = if let Some(path) = local {
            g.progress.package("Resolving", name);
            ensure!(
                replacement.is_some() || !dir.starts_with(g.cache.join("src")),
                "remote path dependency"
            );
            let path = path
                .canonicalize()
                .with_context(|| format!("locating {name}"))?;
            let id = format!("path:{}", hex(&digest(&files(&path)?)));
            (
                path,
                id,
                LockedPackage {
                    source: local_path.unwrap_or(&source).into(),
                    ..Default::default()
                },
            )
        } else {
            if g.frozen
                && optional
                && !g
                    .previous
                    .package
                    .iter()
                    .any(|p| p.source == source && p.ranges.contains(&range))
            {
                return Ok(None);
            }
            if let Some(pkg) = self.fetched.get(&key) {
                return Ok(
                    (!optional || supports_optional(&pkg.dir, &pkg.manifest)?).then(|| pkg.clone())
                );
            }
            g.progress.package("Resolving", &source);
            match registry::fetch(g, &source, &range, tag, constraints) {
                Ok(pkg) => pkg,
                Err(e) if optional && !g.frozen && e.is::<registry::Unavailable>() => {
                    g.progress
                        .warn(format_args!("skipping optional {name}: {e}"));
                    return Ok(None);
                }
                Err(e) => return Err(e),
            }
        };
        if optional && !supports_optional(&path, &load(&path)?)? {
            return Ok(None);
        }

        g.progress
            .package("Verifying", if remote { &id } else { name });
        let expected = g
            .previous
            .package
            .iter()
            .find(|v| v.id == id)
            .map(|p| p.dirhash.as_str());
        let (src, h1, dest) = cache::store(g.cache, &path, &id, expected)?;
        let child = load(&dest)?;
        if path.starts_with(g.cache.join("src")) {
            ensure!(
                !child
                    .dependencies
                    .values()
                    .any(|v| matches!(v, Dependency::Path { .. })),
                "remote path dependency"
            )
        }
        self.compatible(&child)?;
        meta.dirhash = h1;
        meta.runtime_features = child.runtime.features.clone();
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

fn supports_optional(path: &Path, m: &Manifest) -> Result<bool> {
    if !spec::platform_matches(&m.os, &m.cpu) {
        return Ok(false);
    }
    if !m.gypfile && !path.join("binding.gyp").exists() {
        return Ok(true);
    }
    // Use the installer's file selection and symlink checks.
    Ok(files(path)?.keys().any(|k| k.ends_with(".node")))
}

#[cfg(test)]
#[test]
fn optional_prebuilt_addon() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = dir.path();
    let mut manifest = Manifest::default();
    std::fs::write(p.join("binding.gyp"), "{}")?;
    assert!(!supports_optional(p, &manifest)?);
    manifest.gypfile = true;
    std::fs::create_dir(p.join("prebuilds"))?;
    std::fs::write(p.join("prebuilds/addon.node"), "binary")?;
    assert!(supports_optional(p, &manifest)?);
    manifest.os = vec!["unknown-platform".into()];
    assert!(!supports_optional(p, &manifest)?);
    Ok(())
}
