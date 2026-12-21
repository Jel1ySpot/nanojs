//! Configure tool links and the user shell.
use crate::cache::cache_dir;
use crate::toolchain;
use crate::toolchain::tool;
use anyhow::{ensure, Context, Result};

use std::env;
use std::fs;
#[cfg(unix)]
use std::io::Write;
use std::path::{Path, PathBuf};

fn home() -> Result<PathBuf> {
    env::home_dir().context("missing home directory")
}

pub fn bin_dir() -> Result<PathBuf> {
    let root = match env::var_os("NJX_ROOT") {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => home()?.join(".njx"),
    };
    Ok(std::path::absolute(root)?.join("bin"))
}

pub fn setup() -> Result<()> {
    let bin = bin_dir()?;
    fs::create_dir_all(&bin)?;
    for name in ["src", "njc", "scripts", "toolchains"] {
        fs::create_dir_all(cache_dir()?.join(name))?
    }
    let (runtime, _) = toolchain::compiler(&Default::default(), &Default::default(), false)?;
    for (name, path) in [
        ("njx", env::current_exe()?),
        ("nanojs", runtime),
        ("esbuild", tool("esbuild")?),
        ("tsgo", tool("tsc")?),
    ] {
        let dest = bin.join(toolchain::executable_name(name));
        // The installer owns the version selector, even when setup is run
        // from a different copy of njx.
        if name == "njx" && managed_launcher(&bin) {
            continue;
        }
        #[cfg(windows)]
        if name == "tsgo" {
            install_declarations(&path, &bin)?;
        }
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
        install_file(&path, &dest)?;
    }
    configure_path(&bin)
}

fn managed_launcher(bin: &Path) -> bool {
    let root = bin.parent().unwrap();
    #[cfg(unix)]
    {
        fs::read_link(bin.join("njx")).is_ok_and(|target| target.starts_with(root.join("versions")))
    }
    #[cfg(not(unix))]
    {
        root.join("current").is_file()
            && (bin.join("njx.cmd").is_file() || bin.join("njx").is_file())
    }
}

#[cfg(windows)]
fn install_declarations(compiler: &Path, bin: &Path) -> Result<()> {
    // The native TypeScript compiler resolves its standard library beside the executable.
    let lib = compiler.parent().context("missing compiler directory")?;
    if !lib.join("lib.d.ts").is_file() {
        return Ok(());
    }
    for entry in fs::read_dir(lib)? {
        let entry = entry?;
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|s| s.starts_with("lib.") && s.ends_with(".d.ts"))
            && entry.file_type()?.is_file()
        {
            install_file(&entry.path(), &bin.join(name))?;
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn install_file(source: &Path, dest: &Path) -> Result<()> {
    let bytes = fs::read(source)?;
    if dest.is_file() && fs::read(dest)? == bytes {
        return Ok(());
    }
    crate::util::atomic(dest, &bytes).with_context(|| format!("installing {}", dest.display()))
}

#[cfg(not(unix))]
fn configure_path(bin: &Path) -> Result<()> {
    let path = bin.to_str().context("invalid PATH")?;
    ensure!(!path.contains([';', '\n', '\r']), "invalid PATH");
    println!("$env:Path = '{};' + $env:Path", path.replace('\'', "''"));
    Ok(())
}

#[cfg(unix)]
fn configure_path(bin: &Path) -> Result<()> {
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
