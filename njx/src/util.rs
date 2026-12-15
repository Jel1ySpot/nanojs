//! Shared filesystem, digest and subprocess primitives.
use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;

pub fn output(cmd: &mut Command) -> Result<Vec<u8>> {
    let out = cmd
        .output()
        .with_context(|| format!("starting {:?}", cmd.get_program()))?;
    ensure!(
        out.status.success(),
        "{:?}: {}{}",
        cmd.get_program(),
        String::from_utf8_lossy(&out.stderr),
        if out.stderr.is_empty() {
            String::from_utf8_lossy(&out.stdout)
        } else {
            "".into()
        }
    );
    Ok(out.stdout)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|v| format!("{v:02x}")).collect()
}

pub fn hash(b: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(b))
}

pub fn safe(s: &str) -> bool {
    !s.contains(['\0', '\n', '\r', '\\', ':'])
        && s.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

pub fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut f = tempfile::NamedTempFile::new_in(parent)?;
    f.write_all(data)?;
    f.persist(path)?;
    Ok(())
}

pub fn run(cmd: &mut Command) -> Result<()> {
    let status = cmd.status()?;
    if !status.success() {
        std::process::exit(status.code().unwrap_or(1))
    }
    Ok(())
}
