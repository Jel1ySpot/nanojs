//! Update the active script installation without replacing the running executable.
use crate::{provenance::REPO, toolchain, transport, util};
use anyhow::{ensure, Context, Result};
use semver::Version;
use std::{env, fs, path::Path, process::Command};

fn release(manifest: &str) -> Result<(Version, String)> {
    let field = |key: &str| {
        let mut values = manifest.lines().filter_map(|line| {
            let (name, value) = line.split_once('=')?;
            (name == key).then_some(value)
        });
        let value = values
            .next()
            .with_context(|| format!("missing {key} in LATEST_VERSION"))?;
        ensure!(values.next().is_none(), "duplicate {key} in LATEST_VERSION");
        Ok(value)
    };
    let version = Version::parse(field("njx")?)?;
    let sha = field("njx_sha")?;
    ensure!(
        version.pre.is_empty()
            && version.build.is_empty()
            && (7..=40).contains(&sha.len())
            && sha
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
        "invalid njx release in LATEST_VERSION"
    );
    let tag = format!("njx-alpha-{version}-{sha}");
    Ok((version, tag))
}

fn installation(exe: &Path) -> Option<(&Path, &str)> {
    let dir = exe.parent()?;
    let tag = dir.file_name()?.to_str()?;
    let versions = dir.parent()?;
    if !versions.ends_with("versions") || !tag.starts_with("njx-alpha-") {
        return None;
    }
    Some((versions.parent()?, tag))
}

pub fn run() -> Result<()> {
    let exe = env::current_exe()?;
    #[cfg(unix)]
    let exe = exe.canonicalize()?;
    let (root, current) = installation(&exe).context(
        "njx install --upgrade njx requires a script installation. Run the njx installer first.",
    )?;
    ensure!(
        active(root, current)?,
        "run njx install --upgrade njx from the active launcher"
    );
    let versions = root.join("versions");
    let target = toolchain::release_target()?;
    let manifest = transport::https(&format!(
        "https://raw.githubusercontent.com/{REPO}/main/LATEST_VERSION"
    ))?;
    let (version, tag) = release(std::str::from_utf8(&manifest)?)?;
    if current == tag || version < Version::parse(env!("CARGO_PKG_VERSION"))? {
        println!("njx is up to date ({current})");
        return Ok(());
    }

    let name = format!("{tag}-{target}-release");
    let url = format!("https://github.com/{REPO}/releases/download/{tag}");
    println!("Downloading {tag} for {target}");
    let sums = String::from_utf8(transport::https(&format!("{url}/SHA256SUMS.txt"))?)?;
    let archive = format!("{name}.tar.gz");
    let bytes = transport::https(&format!("{url}/{archive}"))?;
    verify(&sums, &archive, &bytes)?;

    let tmp = tempfile::tempdir_in(&versions)?;
    transport::unpack(flate2::read::GzDecoder::new(&bytes[..]), tmp.path(), false)?;
    let candidate = tmp
        .path()
        .join(name)
        .join(toolchain::executable_name("njx"));
    toolchain::executable(&candidate)?;
    let reported = util::output(
        Command::new(&candidate)
            .arg("--version")
            .current_dir(tmp.path()),
    )?;
    ensure!(
        reported.trim_ascii() == format!("njx {version}").as_bytes(),
        "unexpected njx version"
    );

    let release = versions.join(&tag);
    fs::create_dir_all(&release)?;
    let dest = release.join(toolchain::executable_name("njx"));
    if dest.exists() {
        ensure!(
            fs::read(&dest)? == fs::read(candidate)?,
            "conflicting binary in {}",
            release.display()
        );
    } else {
        fs::rename(candidate, &dest)?;
    }
    ensure!(active(root, current)?, "active njx changed during update");
    #[cfg(unix)]
    {
        let link = tmp.path().join("launcher");
        std::os::unix::fs::symlink(dest, &link)?;
        fs::rename(link, root.join("bin/njx"))?;
    }
    #[cfg(windows)]
    util::atomic(&root.join("current"), format!("{tag}\n").as_bytes())?;
    println!("Updated njx to {tag}");
    Ok(())
}

fn active(root: &Path, tag: &str) -> Result<bool> {
    #[cfg(unix)]
    let selected =
        fs::read_link(root.join("bin/njx"))? == root.join("versions").join(tag).join("njx");
    #[cfg(not(unix))]
    let selected = fs::read_to_string(root.join("current"))?.trim_end() == tag;
    Ok(selected)
}

fn verify(sums: &str, archive: &str, bytes: &[u8]) -> Result<()> {
    let mut matches = sums.lines().filter_map(|line| {
        let mut fields = line.split_ascii_whitespace();
        let digest = fields.next()?;
        (fields.next()? == archive && fields.next().is_none()).then_some(digest)
    });
    ensure!(
        matches
            .next()
            .is_some_and(|digest| digest.eq_ignore_ascii_case(&util::hash(bytes)))
            && matches.next().is_none(),
        "SHA-256 mismatch for {archive}"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locate_only_versioned_installs() {
        assert!(installation(Path::new("cargo/bin/njx")).is_none());
        assert!(installation(Path::new("tools/versions/other/njx")).is_none());
        let tag = "njx-alpha-1.0.0-abcdef0";
        let exe = Path::new("custom root/versions").join(tag).join("njx");
        assert_eq!(installation(&exe), Some((Path::new("custom root"), tag)));
    }

    #[test]
    fn select_exact_release() {
        let manifest = "nanojs=2.0.0\r\nnjx=1.2.3\r\nnjx_sha=abcdef0\r\n";
        assert_eq!(release(manifest).unwrap().1, "njx-alpha-1.2.3-abcdef0");
        for bad in ["njx=0.0.1", "njx_sha=abcdef0"] {
            assert!(release(&format!("{manifest}{bad}")).is_err());
        }
        for bad in ["abcdef", "../name", "ABCDEF0", "a=bcd123"] {
            assert!(release(&manifest.replace("abcdef0", bad)).is_err());
        }
        assert!(release(&manifest.replace("1.2.3", "1.2.3-beta")).is_err());
    }

    #[test]
    fn require_unique_matching_digest() {
        let sums = format!(
            "other  njx-other\n{}  njx.tar.gz\r\n",
            util::hash(b"archive")
        );
        verify(&sums, "njx.tar.gz", b"archive").unwrap();
        assert!(verify(&sums, "njx.tar.gz", b"corrupt").is_err());
        assert!(verify(&sums, "njx.tar", b"archive").is_err());
        assert!(verify(&sums.repeat(2), "njx.tar.gz", b"archive").is_err());
    }
}
