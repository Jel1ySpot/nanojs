//! Configure tool links and the user shell.
use crate::cache::cache_dir;
use crate::toolchain;
use crate::toolchain::tool;
use anyhow::{ensure, Context, Result};
use serde_json::Value as V;
use std::env;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

fn home() -> Result<PathBuf> {
    Ok(env::var_os("HOME").context("missing HOME")?.into())
}

pub fn bin_dir() -> Result<PathBuf> {
    let root = match env::var_os("NJX_ROOT") {
        Some(p) => PathBuf::from(p),
        None => home()?.join(".njx"),
    };
    Ok(std::path::absolute(root)?.join("bin"))
}

pub fn setup() -> Result<()> {
    let bin = bin_dir()?;
    fs::create_dir_all(&bin)?;
    for name in ["src", "njc", "scripts", "toolchains"] {
        fs::create_dir_all(cache_dir()?.join(name))?
    }
    let (runtime, _) = toolchain::compiler(&V::Null, &V::Null, false)?;
    for (name, path) in [
        ("njx", env::current_exe()?),
        ("nanojs", runtime),
        ("esbuild", tool("esbuild")?),
        ("tsgo", tool("tsc")?),
    ] {
        let dest = bin.join(name);
        if dest.canonicalize().ok().as_ref() == Some(&path.canonicalize()?) {
            continue;
        }
        #[cfg(unix)]
        {
            ensure!(
                !dest.exists() || dest.is_symlink(),
                "refusing to overwrite {}",
                dest.display()
            );
            let tmp = tempfile::tempdir_in(&bin)?;
            std::os::unix::fs::symlink(path.canonicalize()?, tmp.path().join(name))?;
            fs::rename(tmp.path().join(name), dest)?;
        }
        #[cfg(not(unix))]
        fs::copy(path, dest)?;
    }
    let profile = home()?.join(
        match env::var("SHELL").unwrap_or_default().rsplit('/').next() {
            Some("zsh") => ".zshrc",
            Some("bash") => ".bashrc",
            _ => ".profile",
        },
    );
    let path = bin.to_str().context("invalid PATH")?;
    ensure!(!path.contains([':', '\n', '\r']), "invalid PATH");
    let line = format!("export PATH='{}':\"$PATH\"", path.replace('\'', "'\"'\"'"));
    if !fs::read_to_string(&profile)
        .unwrap_or_default()
        .lines()
        .any(|l| l == line)
    {
        writeln!(
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&profile)?,
            "\n{line}"
        )?;
    }
    println!("{}\n{line}", profile.display());
    Ok(())
}
