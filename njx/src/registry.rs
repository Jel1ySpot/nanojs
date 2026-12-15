//! Validate locked sources and coordinate registry downloads and integrity checks.
use crate::cache;
use crate::compiler::Compiler;
use crate::provenance;
use crate::spec::valid_npm;
use crate::util::{hash, hex, safe};
use crate::version;
use crate::version::matches;
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::{json, Value as V};
use std::fs;
use std::path::{Path, PathBuf};

mod git;
mod jsr;
mod npm;

pub struct Registry<'a> {
    pub cache: &'a Path,
    pub compiler: &'a Compiler,
    pub security: &'a V,
    pub previous: &'a V,
    pub frozen: bool,
}

struct Request<'a> {
    source: &'a str,
    name: &'a str,
    pin: &'a str,
    prior: Option<&'a V>,
    dest: &'a Path,
}

fn eligible(g: &Registry, source: &str, published: Option<&str>) -> Result<bool> {
    let security = g.security;
    if security["allow_fresh"]
        .as_array()
        .is_some_and(|a| a.iter().any(|x| x == source))
    {
        return Ok(true);
    }
    let hours = security["cooldown"]
        .as_str()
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
) -> Result<(PathBuf, String, V)> {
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
    let required = g.security["require_attestation"] == true;
    ensure!(
        !required || scheme == "git",
        "required GitHub SLSA provenance unavailable for {source}"
    );

    let prior = version::locked(g.previous, source, range, tag, peers)?;
    if let Some(old) = prior {
        let h = STANDARD.decode(
            old["dirhash"]
                .as_str()
                .context("missing hash")?
                .strip_prefix("h1:")
                .context("expected h1")?,
        )?;
        ensure!(h.len() == 32, "invalid dirhash");
        let path = g.cache.join("src").join(hex(&h[..8]));
        ensure!(
            matches(
                range,
                &Version::parse(old["version"].as_str().context("missing locked version")?)?
            )?,
            "locked version violates constraint"
        );
        let mut ready = path.exists();
        if let Some(pin) = old["provenance"].as_str() {
            ensure!(
                pin.len() == 64 && pin.bytes().all(|b| b.is_ascii_hexdigit()),
                "bad provenance pin"
            );
            let proof = g.cache.join("proofs").join(&pin[..16]);
            ready &= proof.exists();
            if ready {
                let release: V =
                    serde_json::from_slice(&fs::read(proof.join("nano-release.json"))?)?;
                let ver = old["version"].as_str().unwrap();
                ensure!(
                    release["name"] == source
                        && release["version"] == ver
                        && release["archive"]["dirhash"] == old["dirhash"]
                        && release["archive"]["sha256"] == old["archive_sha256"]
                        && release["commit"] == old["commit"]
                        && hash(fs::read(proof.join("provenance.intoto.jsonl"))?) == pin,
                    "cached provenance differs from lock"
                );
                let ts = provenance::package(
                    g.security,
                    name.strip_suffix(".git").context("expected git")?,
                    old["tag"].as_str().context("missing locked tag")?,
                    &release,
                    &proof,
                )?;
                ensure!(
                    old["published_at"] == ts,
                    "pinned Sigstore timestamp mismatch"
                );
            }
        } else if required {
            ready = false
        }
        if ready && scheme == "git" && old["pseudo"] != true {
            git::check_notice(g, name, source, tag, old)?;
        }
        if ready {
            let mut data = old.clone();
            data["range"] = json!(range);
            return Ok((
                path,
                format!("{source}@{}", old["version"].as_str().unwrap()),
                data,
            ));
        }
    } else {
        ensure!(!g.frozen, "missing lock for {source}")
    }
    let pin = prior.and_then(|v| v["version"].as_str()).unwrap_or(range);
    let tmp = tempfile::tempdir_in(g.cache.join("src"))?;
    let mut meta = json!({"source":source,"range":range});

    let request = Request {
        source,
        name,
        pin,
        prior,
        dest: tmp.path(),
    };
    let ver = match scheme {
        "npm" => npm::fetch(g, &request, peers, &mut meta)?,
        "git" => git::fetch(g, &request, tag, &mut meta)?,
        "jsr" => jsr::fetch(g, &request, &mut meta)?,
        _ => bail!("unsupported source {source}"),
    };
    meta["version"] = json!(ver);
    meta.as_object_mut().unwrap().retain(|_, v| !v.is_null());
    if let Some(old) = prior {
        ensure!(
            old["archive_sha256"] == meta["archive_sha256"]
                && (old["pseudo"] != true || old["commit"] == meta["commit"]),
            "locked archive changed"
        )
    }
    let dest = cache::install_download(g.cache, tmp)?;
    Ok((dest, format!("{source}@{ver}"), meta))
}
