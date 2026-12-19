//! Cache immutable package sources by directory digest.
use crate::{files, util::hex};
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};

use std::{
    fs,
    path::{Path, PathBuf},
};

// Never expose a writable alias of a cache file. Old Windows caches can also
// contain read-only files whose attributes would follow a hard link.
pub fn try_link(source: &Path, dest: &Path) -> bool {
    !cfg!(windows) && fs::hard_link(source, dest).is_ok()
}

pub fn executable(path: &Path) -> Result<bool> {
    if nanojs_format::app::native_library(path) {
        return Ok(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return Ok(path.metadata()?.permissions().mode() & 0o111 != 0);
    }
    #[cfg(not(unix))]
    Ok(false)
}

// Windows' read-only attribute also prevents unlinking files during rollback.
#[cfg(not(windows))]
pub fn protect_copy(path: &Path, original: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if executable(original)? { 0o555 } else { 0o444 };
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    {
        let mut perms = path.metadata()?.permissions();
        perms.set_readonly(true);
        fs::set_permissions(path, perms)?;
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn protect(path: &Path) -> Result<()> {
    protect_copy(path, path)
}

pub fn cache_dir() -> Result<PathBuf> {
    Ok(std::path::absolute(nanojs_format::index::cache_dir())?)
}

pub fn store(
    cache: &Path,
    path: &Path,
    id: &str,
    expected: Option<&str>,
) -> Result<(String, String, PathBuf)> {
    let mut files = files::files(path)?;
    if !path.starts_with(cache.join("src")) {
        if let Some(bytes) = files.get_mut("nano.toml") {
            let text = std::str::from_utf8(bytes)?;
            let resolved = crate::manifest::resolved_table(text, Some(path))?;
            if resolved != toml::from_str::<toml::Table>(text)? {
                *bytes = toml::to_string_pretty(&resolved)?.into_bytes();
            }
        }
    }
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
            #[cfg(not(windows))]
            protect_copy(&p, &path.join(name))?;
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
        #[cfg(not(windows))]
        for k in entries.keys() {
            protect(&tmp.path().join(k))?;
        }
        fs::rename(tmp.path(), &dest)?
    }

    Ok(dest)
}

#[cfg(all(test, windows))]
#[test]
fn source_cache_trees_can_be_removed() -> Result<()> {
    let cache = tempfile::tempdir()?;
    let src = cache.path().join("src");
    fs::create_dir(&src)?;
    let local = tempfile::tempdir()?;
    fs::write(local.path().join("file.js"), "local")?;
    store(cache.path(), local.path(), "local", None)?;
    let download = tempfile::tempdir_in(&src)?;
    fs::write(download.path().join("file.js"), "remote")?;
    install_download(cache.path(), download)?;
    for dir in fs::read_dir(src)? {
        let file = dir?.path().join("file.js");
        assert!(!file.metadata()?.permissions().readonly());
    }
    cache.close()?;
    Ok(())
}
