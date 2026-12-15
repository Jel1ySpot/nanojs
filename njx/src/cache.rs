//! Cache immutable package sources by directory digest.
use crate::{files, util::hex};
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};

use std::{
    env, fs,
    path::{Path, PathBuf},
};
pub fn cache_dir() -> Result<PathBuf> {
    let cache = std::path::absolute(
        env::var_os("NJX_CACHE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".cache/njx")
            }),
    )?;
    Ok(cache)
}

pub fn store(
    cache: &Path,
    path: &Path,
    id: &str,
    expected: Option<&str>,
) -> Result<(String, String, PathBuf)> {
    let files = files::files(path)?;
    let digest = files::digest(&files);
    let src = hex(&digest);
    let h1 = format!("h1:{}", STANDARD.encode(digest));
    if let Some(expected) = expected {
        ensure!(expected == h1, "changed directory hash for {id}");
    }
    let dest = cache.join("src").join(&src[..16]);
    if dest.exists() && dest != path {
        ensure!(
            files::digest(&files::files(&dest)?) == digest,
            "corrupt source cache for {id}"
        )
    }
    if !dest.exists() {
        let temp = tempfile::tempdir_in(cache.join("src"))?;
        for (name, b) in &files {
            let p = temp.path().join(name);
            fs::create_dir_all(p.parent().unwrap())?;
            fs::write(&p, b)?;
            let mut perms = p.metadata()?.permissions();
            perms.set_readonly(true);
            fs::set_permissions(p, perms)?
        }
        fs::rename(temp.path(), &dest)?;
    }

    Ok((src, h1, dest))
}

pub fn install_download(cache: &Path, tmp: tempfile::TempDir) -> Result<PathBuf> {
    let entries = files::files(tmp.path())?;
    let content = files::digest(&entries);
    let dest = cache.join("src").join(hex(&content[..8]));
    if dest.exists() {
        ensure!(
            files::digest(&files::files(&dest)?) == content,
            "corrupted source cache"
        )
    }
    if !dest.exists() {
        for k in entries.keys() {
            let path = tmp.path().join(k);
            let mut perms = path.metadata()?.permissions();
            perms.set_readonly(true);
            fs::set_permissions(&path, perms)?;
        }
        fs::rename(tmp.path(), &dest)?
    }

    Ok(dest)
}
