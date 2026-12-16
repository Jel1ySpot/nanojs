//! Map host names to local executable names and npm platform packages.
use anyhow::{bail, Result};
use std::{env, path::PathBuf};

pub(crate) fn executable_name(name: &str) -> String {
    format!("{name}{}", env::consts::EXE_SUFFIX)
}

pub(super) fn local(name: &str) -> Option<PathBuf> {
    if let Some(p) = env::var_os(name.to_uppercase()) {
        return Some(p.into());
    }
    let filename = executable_name(name);
    if name == "nanojs" {
        let p = env::current_exe().ok()?.with_file_name(&filename);
        if p.is_file() {
            return Some(p);
        }
    }
    env::split_paths(&env::var_os("PATH")?)
        .map(|p| p.join(&filename))
        .find(|p| p.is_file())
}

pub(super) fn npm_target() -> Result<String> {
    let os = match env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "win32",
        _ => bail!("unsupported managed tool platform"),
    };
    let cpu = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => bail!("unsupported managed tool CPU"),
    };
    Ok(format!("{os}-{cpu}"))
}
