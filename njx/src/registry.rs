//! Validate locked sources and coordinate registry downloads and integrity checks.
use crate::cache;
use crate::compiler::Compiler;
use crate::progress::Progress;
use crate::provenance;
use crate::spec::valid_npm;
use crate::util::{hash, hex, safe};
use crate::version;
use crate::version::matches;
use crate::{
    lockfile::{Lock, LockedPackage},
    model::Security,
};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::Value as V;
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) mod git;
mod jsr;
mod npm;

pub struct Registry<'a> {
    pub progress: &'a Progress,
    pub cache: &'a Path,
    pub compiler: &'a Compiler,
    pub security: &'a Security,
    pub previous: &'a Lock,
    pub refresh: Option<&'a crate::project::Refresh>,
    pub frozen: bool,
}

struct Request<'a> {
    source: &'a str,
    name: &'a str,
    pin: &'a str,
    prior: Option<&'a LockedPackage>,
    dest: &'a Path,
}

fn eligible(g: &Registry, source: &str, published: Option<&str>) -> Result<bool> {
    check_age(g.security, source, published)
}
pub fn check_age(security: &Security, source: &str, published: Option<&str>) -> Result<bool> {
    if security.allow_fresh.iter().any(|s| s == source) {
        return Ok(true);
    }
    let hours = security
        .cooldown
        .as_deref()
        .unwrap_or("0h")
        .strip_suffix('h')
        .context("expected cooldown in hours")?
        .parse::<i64>()?;
    if hours == 0 {
        return Ok(true);
    }
    ensure!(hours > 0, "negative cooldown");
    let t = time::OffsetDateTime::parse(
        published.context("missing publication time")?,
        &time::format_description::well_known::Rfc3339,
    )?;
    Ok((time::OffsetDateTime::now_utc() - t).whole_hours() >= hours)
}

#[derive(Debug)]
pub struct Unavailable(String);
impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "no eligible version of {}", self.0)
    }
}

impl std::error::Error for Unavailable {}
pub fn fetch(
    g: &Registry,
    source: &str,
    range: &str,
    tag: Option<&str>,
    peers: &[String],
) -> Result<(PathBuf, String, LockedPackage)> {
    let (scheme, name) = source.split_once(':').context("missing source")?;
    ensure!(
        safe(name)
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._/@".contains(c)),
        "invalid package name {name}"
    );
    if scheme == "npm" {
        valid_npm(name)?
    }
    if scheme == "git" {
        ensure!(!name.contains('@'), "invalid git hostname")
    }
    if let Some(t) = tag {
        Version::parse(t.strip_prefix('v').unwrap_or(t))?;
    }
    let required = g.security.require_attestation;
    ensure!(
        !required || scheme == "git",
        "required GitHub SLSA provenance unavailable for {source}"
    );

    let refresh = g.refresh.is_some_and(|r| r.matches(source, range));
    let prior = if refresh {
        None
    } else {
        version::locked(g.previous, source, range, tag, peers)?
    };
    if let Some(old) = prior {
        let h = STANDARD.decode(old.dirhash.strip_prefix("h1:").context("expected h1")?)?;
        ensure!(h.len() == 32, "invalid dirhash");
        let path = g.cache.join("src").join(hex(&h[..8]));
        ensure!(
            matches(
                range,
                &Version::parse(old.version.as_deref().context("missing locked version")?)?
            )?,
            "locked version violates constraint"
        );
        let mut ready = path.exists();
        if let Some(pin) = old.provenance.as_deref() {
            ensure!(
                pin.len() == 64 && pin.bytes().all(|b| b.is_ascii_hexdigit()),
                "bad provenance pin"
            );
            let proof = g.cache.join("proofs").join(&pin[..16]);
            ready &= proof.exists();
            if ready {
                let release: V =
                    serde_json::from_slice(&fs::read(proof.join("nano-release.json"))?)?;
                let ver = old.version.as_deref().context("missing locked version")?;
                ensure!(
                    git::identity(&release, source)
                        && release["version"] == ver
                        && release["archive"]["dirhash"] == old.dirhash
                        && release["archive"]["sha256"].as_str() == old.archive_sha256.as_deref()
                        && release["commit"].as_str() == old.commit.as_deref()
                        && hash(fs::read(proof.join("provenance.intoto.jsonl"))?) == pin,
                    "cached provenance differs from lock"
                );
                let ts = provenance::package(
                    g.security,
                    name.strip_suffix(".git").context("expected git")?,
                    old.tag.as_deref().context("missing locked tag")?,
                    &release,
                    &proof,
                )?;
                ensure!(
                    old.published_at.as_deref() == Some(ts.as_str()),
                    "pinned Sigstore timestamp mismatch"
                );
            }
        } else if required {
            ready = false
        }
        if ready && scheme == "git" && !old.pseudo {
            git::check_notice(g, name, source, tag, old)?;
        }
        if ready {
            let mut data = old.clone();
            data.range = Some(range.into());
            return Ok((
                path,
                format!(
                    "{source}@{}",
                    old.version.as_deref().context("missing locked version")?
                ),
                data,
            ));
        }
    } else {
        ensure!(!g.frozen, "missing lock for {source}")
    }
    let pin = prior.and_then(|v| v.version.as_deref()).unwrap_or(range);
    let tmp = tempfile::tempdir_in(g.cache.join("src"))?;
    let mut meta = LockedPackage {
        source: source.into(),
        range: Some(range.into()),
        ..Default::default()
    };

    let request = Request {
        source,
        name,
        pin,
        prior,
        dest: tmp.path(),
    };
    g.progress.package("Fetching", source);
    let ver = match scheme {
        "npm" => npm::fetch(g, &request, peers, &mut meta)?,
        "git" => git::fetch(g, &request, tag, &mut meta)?,
        "jsr" => jsr::fetch(g, &request, &mut meta)?,
        _ => bail!("unsupported source {source}"),
    };
    meta.version = Some(ver.clone());
    // A refresh may pick a different version, but cannot change an archive
    // or drop provenance for a version already in the lock.
    let original = prior.or_else(|| {
        g.previous
            .package
            .iter()
            .find(|p| p.source == source && p.version == meta.version)
    });
    if let Some(old) = original {
        ensure!(
            old.archive_sha256 == meta.archive_sha256
                && (!old.pseudo || old.commit == meta.commit)
                && (old.provenance.is_none() || old.provenance == meta.provenance),
            "locked archive changed"
        )
    }
    let dest = cache::install_download(g.cache, tmp)?;
    Ok((dest, format!("{source}@{ver}"), meta))
}
