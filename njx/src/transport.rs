//! Configured mirror access and safe archive extraction.
use crate::util::{output, safe};
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::Command;

pub fn get(rel: &str, url: &str) -> Result<Vec<u8>> {
    let mut last = None;
    for proxy in env::var("NJX_PROXY")
        .unwrap_or_else(|_| "direct".into())
        .split(',')
    {
        let url = if proxy == "direct" {
            url.to_owned()
        } else {
            format!("{}/{rel}", proxy.trim_end_matches('/'))
        };
        let result = output(Command::new("curl").args([
            "-q",
            "-gfsSL",
            "--proto",
            "=https,http",
            "--max-time",
            "90",
            "--",
            &url,
        ]));
        match result {
            Ok(data) => return Ok(data),
            Err(e) => last = Some(e),
        }
    }
    Err(last.context("empty NJX_PROXY")?)
}

pub fn unpack(reader: impl Read, dest: &Path, npm: bool) -> Result<()> {
    let mut extracted = BTreeSet::new();
    for entry in tar::Archive::new(reader).entries()? {
        let mut e = entry?;
        if e.header().entry_type().is_dir() || e.header().entry_type().is_pax_global_extensions() {
            continue;
        }
        ensure!(
            e.header().entry_type().is_file(),
            "unsupported archive entry"
        );
        let p = e.path()?;
        let name = p.to_str().context("non UTF-8 archive")?;
        let name = if npm {
            name.split_once('/')
                .context("missing npm prefix")?
                .1
                .trim_start_matches("./")
        } else {
            name
        };
        ensure!(safe(name), "invalid archive path {name:?}");
        let target = dest.join(name);
        if npm && !extracted.insert(target.clone()) {
            // npm may pack both "./dist/file.js" and "dist/file.js".
            // Accept identical aliases without overwriting earlier contents.
            let mut original = Sha256::new();
            let mut duplicate = Sha256::new();
            std::io::copy(&mut fs::File::open(&target)?, &mut original)?;
            std::io::copy(&mut e, &mut duplicate)?;
            ensure!(
                original.finalize() == duplicate.finalize(),
                "conflicting archive entries for {}",
                target.display()
            );
            continue;
        }
        fs::create_dir_all(target.parent().unwrap())?;
        std::io::copy(&mut e, &mut fs::File::create_new(target)?)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn npm_archive_aliases_must_agree() {
        for content in [b"a", b"b"] {
            let mut archive = tar::Builder::new(Vec::new());
            for (name, bytes) in [("package/./file.js", b"a"), ("package/file.js", content)] {
                let mut header = tar::Header::new_gnu();
                header.set_size(1);
                header.set_mode(0o644);
                header.set_cksum();
                archive.append_data(&mut header, name, &bytes[..]).unwrap();
            }
            let dir = tempfile::tempdir().unwrap();
            let data = archive.into_inner().unwrap();
            assert_eq!(unpack(&data[..], dir.path(), true).is_ok(), content == b"a");
            assert_eq!(fs::read(dir.path().join("file.js")).unwrap(), b"a");
        }
    }
}
