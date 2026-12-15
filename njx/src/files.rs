//! Source tree enumeration, file classification and content digests.
use crate::util::{hex, safe};
use anyhow::{ensure, Context, Result};
use serde_json::Value as V;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path};

pub type Files = BTreeMap<String, Vec<u8>>;
pub fn files(dir: &Path) -> Result<Files> {
    fn visit(root: &Path, dir: &Path, out: &mut Files) -> Result<()> {
        for e in fs::read_dir(dir)? {
            let e = e?;
            let p = e.path();
            let ty = e.file_type()?;
            if matches!(
                e.file_name().to_str(),
                Some(
                    "node_modules"
                        | ".git"
                        | "target"
                        | "deps"
                        | "nano.lock"
                        | "nano-release.json"
                        | ".env"
                )
            ) || p.extension().is_some_and(|e| e == "njp" || e == "njc")
            {
                continue;
            }
            ensure!(!ty.is_symlink(), "symlink in package: {}", p.display());
            if ty.is_dir() {
                visit(root, &p, out)?
            } else if ty.is_file() {
                let name = p.strip_prefix(root)?.to_str().context("non-UTF8 path")?;
                ensure!(safe(name), "invalid path {name}");
                out.insert(name.into(), fs::read(p)?);
            }
        }
        Ok(())
    }
    let mut out = Files::new();
    visit(dir, dir, &mut out)?;
    Ok(out)
}

pub fn digest(files: &Files) -> [u8; 32] {
    let mut h = Sha256::new();
    for (path, b) in files {
        h.update(format!("{}  {path}\n", hex(&Sha256::digest(b))))
    }
    h.finalize().into()
}

pub fn patterns(m: &V, field: &str) -> Result<Vec<glob::Pattern>> {
    m["assets"][field]
        .as_array()
        .into_iter()
        .flatten()
        .map(|p| {
            Ok(glob::Pattern::new(
                p.as_str().context("invalid asset pattern")?,
            )?)
        })
        .collect()
}

pub fn js(name: &str) -> bool {
    !name.ends_with(".d.ts")
        && !name.ends_with(".d.mts")
        && !name.ends_with(".d.cts")
        && matches!(
            name.rsplit('.').next(),
            Some("js" | "jsx" | "cjs" | "mjs" | "ts" | "mts" | "tsx")
        )
}
