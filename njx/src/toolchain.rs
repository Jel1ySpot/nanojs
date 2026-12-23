//! Only trusted toolchain code runs at install time. The native npm binaries
//! are pinned by this build of njx and never use npm lifecycle scripts.
use crate::cache::cache_dir;
use crate::files;
use crate::provenance;
use crate::transport;
use crate::util::{atomic, hash, hex, output};
use crate::version;
use crate::Map;
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::Value as V;
use sha2::Digest;
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

pub const ESBUILD: &str = "0.27.2";
pub const TSGO: &str = "7.0.0-dev.20260707.2";

fn base() -> Result<PathBuf> {
    let p = cache_dir()?.join("toolchains");
    fs::create_dir_all(&p)?;
    Ok(p)
}

mod platform;
pub(crate) use platform::executable_name;
use platform::local;

pub(crate) fn executable(path: &Path) -> Result<()> {
    ensure!(path.is_file(), "missing tool {}", path.display());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?
    }
    Ok(())
}

fn install_cached(dir: &Path, create: impl FnOnce(&Path) -> Result<()>) -> Result<()> {
    if !dir.exists() {
        let tmp = tempfile::tempdir_in(dir.parent().unwrap())?;
        create(tmp.path())?;
        // Publish a complete tree. Another process may have populated it first.
        if let Err(e) = fs::rename(tmp.path(), dir) {
            if !dir.is_dir() {
                return Err(e.into());
            }
        }
    }
    Ok(())
}

fn npm(name: &str) -> Result<PathBuf> {
    let target = platform::npm_target()?;
    let (pkg, version, path) = match name {
        "esbuild" => (
            format!("@esbuild/{target}"),
            ESBUILD,
            if cfg!(windows) {
                "esbuild.exe"
            } else {
                "bin/esbuild"
            },
        ),
        "tsgo" => (
            format!("@typescript/native-preview-{target}"),
            TSGO,
            if cfg!(windows) {
                "lib/tsgo.exe"
            } else {
                "lib/tsgo"
            },
        ),
        _ => bail!("unknown tool {name}"),
    };
    let pins: Map = serde_json::from_str(include_str!("../toolchains.json"))?;
    let sri = pins
        .get(&format!("{name}-{target}"))
        .context("no integrity pin for tool")?;
    let dest = base()?.join(format!("{name}-{version}-{target}"));
    install_cached(&dest, |tmp| {
        let file = format!("{}-{version}.tgz", pkg.split_once('/').unwrap().1);
        let rel = format!("{pkg}/-/{file}");
        let bytes = transport::get(
            &format!("npm/{rel}"),
            &format!("https://registry.npmjs.org/{rel}"),
        )?;
        ensure!(
            &format!("sha512-{}", STANDARD.encode(sha2::Sha512::digest(&bytes))) == sri,
            "{name} archive integrity mismatch"
        );
        transport::unpack(flate2::read::GzDecoder::new(&bytes[..]), tmp, true)?;
        executable(&tmp.join(path))?;
        atomic(
            &tmp.join(".sha256"),
            hash(fs::read(tmp.join(path))?).as_bytes(),
        )?;
        Ok(())
    })?;
    let bin = dest.join(path);
    ensure!(
        hash(fs::read(&bin)?) == fs::read_to_string(dest.join(".sha256"))?,
        "corrupt cached {name}"
    );
    Ok(bin)
}

pub fn tool(name: &str) -> Result<PathBuf> {
    static JS: OnceLock<PathBuf> = OnceLock::new();
    if name == "esbuild" {
        if let Some(p) = JS.get() {
            return Ok(p.clone());
        }
        let path = if let Some(p) = local("esbuild").filter(|p| {
            env::var_os("ESBUILD").is_some()
                || output(Command::new(p).arg("--version"))
                    .is_ok_and(|v| v.trim_ascii() == ESBUILD.as_bytes())
        }) {
            p
        } else {
            npm("esbuild")?
        };
        let _ = JS.set(path.clone());
        return Ok(path);
    }
    if name == "tsc" {
        if let Some(path) = env::var_os("TSC") {
            return Ok(path.into());
        }
        return npm("tsgo");
    }
    bail!("unknown tool {name}")
}

fn parse_tag(tag: &str) -> Result<(Version, &str)> {
    let (v, sha) = tag
        .strip_prefix("alpha-")
        .and_then(|s| s.rsplit_once('-'))
        .context("expected alpha-VERSION-SHA")?;
    ensure!(
        (7..=40).contains(&sha.len()) && sha.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid runtime tag"
    );
    Ok((Version::parse(v)?, sha))
}

pub(crate) fn release_target() -> Result<&'static str> {
    let target = env!("NJX_TARGET");
    ensure!(
        matches!(
            target,
            "aarch64-apple-darwin"
                | "x86_64-apple-darwin"
                | "aarch64-unknown-linux-gnu"
                | "x86_64-unknown-linux-gnu"
                | "x86_64-pc-windows-msvc"
        ),
        "no managed releases for {target}"
    );
    Ok(target)
}

fn release_suffix() -> Result<String> {
    Ok(format!("-{}-release-full", release_target()?))
}

fn select(range: &str) -> Result<String> {
    let suffix = release_suffix()?;
    let mut existing = vec![];
    for entry in fs::read_dir(base()?)? {
        let entry = entry?;
        let filename = entry.file_name();
        if let Some(tag) = filename
            .to_str()
            .and_then(|s| s.strip_prefix("nanojs-"))
            .and_then(|s| s.strip_suffix(&suffix))
        {
            if let Ok((version, _)) = parse_tag(tag) {
                if version::matches(range, &version)? {
                    existing.push((version, tag.to_owned()))
                }
            }
        }
    }
    if let Some((_, tag)) = existing.into_iter().max() {
        return Ok(tag);
    }

    let mut seen = BTreeSet::new();
    for page in 1.. {
        let rel = if page == 1 {
            "toolchains/nanojs/releases.json".into()
        } else {
            format!("toolchains/nanojs/releases.json?page={page}")
        };
        let data = transport::get(
            &rel,
            &format!(
                "https://api.github.com/repos/{}/releases?per_page=100&page={page}",
                provenance::REPO
            ),
        )?;
        if !seen.insert(hash(&data)) {
            break;
        }
        let list: Vec<V> = serde_json::from_slice(&data)?;
        for release in &list {
            let Some(tag) = release["tag_name"].as_str() else {
                continue;
            };
            let Some(assets) = release["assets"].as_array() else {
                continue;
            };
            let archive = format!("nanojs-{tag}{suffix}.tar.gz");
            if release["draft"] == true
                || !["provenance.intoto.jsonl", "SOURCE_COMMIT", &archive]
                    .iter()
                    .all(|name| assets.iter().any(|a| a["name"] == *name))
            {
                continue;
            }
            if let Ok((v, _)) = parse_tag(tag) {
                if version::matches(range, &v)? {
                    return Ok(tag.into());
                }
            }
        }
        if list.len() < 100 {
            break;
        }
    }
    bail!("no signed nanojs release matches {range}")
}

fn unpack_runtime(bytes: &[u8], dir: &Path) -> Result<PathBuf> {
    transport::unpack(flate2::read::GzDecoder::new(bytes), dir, true)?;
    let bin = dir.join(executable_name("nanojs"));
    executable(&bin)?;
    Ok(bin)
}

fn runtime(tag: &str) -> Result<PathBuf> {
    let (version, prefix) = parse_tag(tag)?;
    let archive_name = format!("nanojs-{tag}{}", release_suffix()?);
    let dest = base()?.join(&archive_name);
    install_cached(&dest, |tmp| {
        let get = |file: &str| {
            transport::get(
                &format!("toolchains/nanojs/{tag}/{file}"),
                &format!(
                    "https://github.com/{}/releases/download/{tag}/{file}",
                    provenance::REPO
                ),
            )
        };
        let commit = String::from_utf8(get("SOURCE_COMMIT")?)?;
        let commit = commit.trim();
        ensure!(
            commit.starts_with(prefix),
            "runtime source commit differs from tag"
        );
        let policy = provenance::Policy {
            repo: provenance::REPO,
            commit,
            workflow: provenance::RELEASE,
            reference: None,
        };
        let bundle = tmp.join("provenance.intoto.jsonl");
        atomic(&bundle, &get("provenance.intoto.jsonl")?)?;
        let name = format!("{archive_name}.tar.gz");
        let bytes = get(&name)?;
        let archive = tmp.join(&name);
        atomic(&archive, &bytes)?;
        policy.verify(&archive, &bundle)?;
        let bin = unpack_runtime(&bytes, tmp)?;
        fs::remove_file(archive)?;
        ensure!(
            compiler_version(&bin)? == version,
            "downloaded runtime version mismatch"
        );
        atomic(&tmp.join(".commit"), commit.as_bytes())?;
        let digest = hex(&files::digest(&files::files(tmp)?));
        atomic(&tmp.join(".sha256"), digest.as_bytes())?;
        Ok(())
    })?;
    let bin = dest.join(executable_name("nanojs"));
    let mut files = files::files(&dest)?;
    let expected = files
        .remove(".sha256")
        .context("missing runtime integrity record")?;
    ensure!(
        hex(&files::digest(&files)).as_bytes() == expected,
        "corrupt cached nanojs"
    );
    Ok(bin)
}

fn compiler_version(p: &Path) -> Result<Version> {
    let v: V = serde_json::from_slice(&output(Command::new(p).arg("--compiler-info"))?)?;
    Ok(Version::parse(
        v["version"].as_str().context("invalid runtime version")?,
    )?)
}

pub fn compiler(
    root: &crate::model::Manifest,
    previous: &crate::lockfile::Lock,
    frozen: bool,
) -> Result<(PathBuf, Option<String>)> {
    let range = root.runtime.nanojs.as_deref().unwrap_or("*");
    let pinned = (!previous.toolchain.nanojs.is_empty())
        .then_some(previous.toolchain.nanojs.as_str())
        .map(Version::parse)
        .transpose()?;
    let range = match pinned {
        Some(v) if version::matches(range, &v)? => v.to_string(),
        Some(_) if frozen => bail!("locked runtime violates manifest"),
        _ => range.to_owned(),
    };
    let tag = root.toolchain.release.as_deref().or_else(|| {
        previous.toolchain.release.as_deref().filter(|t| {
            parse_tag(t).is_ok_and(|(v, _)| version::matches(&range, &v).unwrap_or(false))
        })
    });
    if let Some(tag) = tag {
        ensure!(
            !frozen || previous.toolchain.release.as_deref() == Some(tag),
            "release differs from lock"
        );
        ensure!(
            version::matches(&range, &parse_tag(tag)?.0)?,
            "toolchain release violates nanojs version"
        );
        return Ok((runtime(tag)?, Some(tag.into())));
    }
    if let Some(p) = local("nanojs") {
        if compiler_version(&p).is_ok_and(|v| version::matches(&range, &v).unwrap_or(false)) {
            return Ok((p, None));
        }
        ensure!(
            env::var_os("NANOJS").is_none(),
            "NANOJS incompatible with {range}"
        );
    }
    let tag = select(&range)?;
    Ok((runtime(&tag)?, Some(tag)))
}

pub fn list() -> Result<()> {
    for p in fs::read_dir(base()?)? {
        println!("{}", p?.path().display())
    }

    Ok(())
}

#[derive(Debug, Clone)]
pub enum Tool {
    Tsgo,
    Esbuild,
    Runtime(Option<String>),
}

impl std::str::FromStr for Tool {
    type Err = anyhow::Error;
    fn from_str(value: &str) -> Result<Self> {
        Ok(match value {
            "tsgo" | "tsc" => Self::Tsgo,
            "esbuild" => Self::Esbuild,
            "nanojs" => Self::Runtime(None),
            _ => {
                let tag = value
                    .strip_prefix("nanojs@")
                    .context("expected nanojs[@TAG], esbuild or tsgo")?;
                parse_tag(tag)?;
                Self::Runtime(Some(tag.to_owned()))
            }
        })
    }
}

pub fn install(tools: &[Tool]) -> Result<()> {
    for tool in tools {
        let path = match tool {
            Tool::Tsgo => npm("tsgo")?,
            Tool::Esbuild => npm("esbuild")?,
            Tool::Runtime(None) => runtime(&select("*")?)?,
            Tool::Runtime(Some(tag)) => runtime(tag)?,
        };
        println!("{}", path.display())
    }
    Ok(())
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "kebab-case")]
pub enum Profile {
    Minimal,
    NoNode,
    #[value(alias = "default")]
    Full,
    NodeIo,
    Node,
    WinterTc,
    Wasm,
}

fn profile_features(profile: Profile) -> (&'static str, &'static str) {
    match profile {
        Profile::Minimal => ("minimal", ""),
        Profile::NoNode => ("no-node", "async-io,winter-tc,std-api,wasm"),
        Profile::NodeIo => ("node-io", "node,async-io"),
        Profile::Node => ("node", "node"),
        Profile::WinterTc => ("winter-tc", "winter-tc"),
        Profile::Wasm => ("wasm", "wasm"),
        Profile::Full => ("full", "full"),
    }
}

pub fn profile(profile: Profile) -> Result<PathBuf> {
    let (name, features) = profile_features(profile);
    let source = env::var_os("NJX_NANOJS_SOURCE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .to_owned()
        });
    ensure!(
        source.join("Cargo.toml").exists(),
        "set NJX_NANOJS_SOURCE to a trusted nanojs checkout for profile builds"
    );
    let target = base()?.join("profiles").join(name);
    let status = Command::new("cargo")
        .current_dir(source)
        .args([
            "build",
            "--locked",
            "--release",
            "-p",
            "nanojs",
            "--bin",
            "nanojs",
            "--no-default-features",
            "--features",
            features,
            "--target-dir",
        ])
        .arg(&target)
        .status()
        .context("profile builds require cargo")?;
    ensure!(status.success(), "failed building profile {name}");
    Ok(target.join("release").join(executable_name("nanojs")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_profile_delegates_to_the_cargo_preset() {
        assert_eq!(profile_features(Profile::Full), ("full", "full"));
    }

    #[test]
    fn runtime_archive_only_requires_nanojs() -> Result<()> {
        let name = executable_name("nanojs");
        let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        let mut header = tar::Header::new_gnu();
        header.set_size(1);
        archive.append_data(&mut header, format!("release/{name}"), &b"x"[..])?;
        let bytes = archive.into_inner()?.finish()?;
        let dir = tempfile::tempdir()?;
        let bin = unpack_runtime(&bytes, dir.path())?;
        assert_eq!(bin, dir.path().join(name));
        assert_eq!(fs::read(bin)?, b"x");
        Ok(())
    }
}
