//! Git release metadata, withdrawal notices, signed archives and commit snapshots.
use super::{eligible, Registry, Request};
use crate::files::{digest, files};
use crate::provenance;
use crate::transport::{get, unpack};
use crate::util::{atomic, hash, output, safe};
use crate::version::{latest_versions, matches};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::{json, Value as V};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;

pub fn identity(doc: &V, source: &str) -> bool {
    doc["name"] == source && doc.get("repository").is_none_or(|repo| repo == source)
}

pub fn releases(name: &str, explicit: Option<&str>) -> Result<V> {
    let repo = name.strip_suffix(".git").context("expected .git")?;
    let (host, path) = repo.split_once('/').context("missing host")?;
    let mut all = json!({});
    let mut seen = BTreeSet::new();
    for page in 1.. {
        let url = if host == "github.com" {
            format!("https://api.github.com/repos/{path}/releases?per_page=100&page={page}")
        } else {
            format!("https://{host}/api/v1/repos/{path}/releases?limit=50&page={page}")
        };
        let suffix = if page == 1 {
            "list".into()
        } else {
            format!("list?page={page}")
        };
        let list = get(&format!("git/{name}/@v/{suffix}"), &url)?;
        let Ok(items) = serde_json::from_slice::<Vec<V>>(&list) else {
            for line in std::str::from_utf8(&list)?.lines() {
                let v = line.trim_start_matches('v');
                if Version::parse(v).is_ok() {
                    all[v] = json!({"tag":format!("v{v}")})
                }
            }
            break;
        };
        if !seen.insert(hash(&list)) {
            break;
        }
        for item in &items {
            if item["draft"] == true {
                continue;
            }
            if let Some(t) = item["tag_name"].as_str() {
                let mut v = t.strip_prefix('v').unwrap_or(t);
                let metadata: V;
                if Version::parse(v).is_err() {
                    // Custom tag formats carry the version in the release metadata.
                    if !item["assets"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|x| x["name"] == "nano-release.json"))
                        || !safe(t)
                        || !t
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"+.-_/".contains(&b))
                    {
                        continue;
                    }
                    metadata = serde_json::from_slice(&get(
                        &format!("git/{name}/@v/{t}.json"),
                        &format!("https://{repo}/releases/download/{t}/nano-release.json"),
                    )?)?;
                    ensure!(
                        identity(&metadata, &format!("git:{name}")) && metadata["tag"] == t,
                        "custom release identity mismatch"
                    );
                    v = metadata["version"]
                        .as_str()
                        .context("missing release version")?;
                    Version::parse(v)?;
                }
                if all[v]["tag"].as_str().is_some_and(|s| Some(s) == explicit) {
                    continue;
                }
                all[v] = json!({"tag":t,"signed":item["assets"].as_array().is_some_and(|a|a.iter().any(|x|x["name"]=="provenance.intoto.jsonl"))});
            }
        }
        if items.len() < (if host == "github.com" { 100 } else { 50 }) {
            break;
        }
    }
    if let Some(tag) = explicit {
        let v = tag.strip_prefix('v').unwrap_or(tag);
        all[v]["tag"] = json!(tag);
    }
    Ok(all)
}

pub fn release_url(name: &str, all: &V, v: &str) -> String {
    format!(
        "https://{}/releases/download/{}",
        name.trim_end_matches(".git"),
        all[v]["tag"].as_str().unwrap()
    )
}

pub fn withdrawn(doc: &V, v: &Version) -> Result<bool> {
    for r in doc["retract"].as_array().into_iter().flatten() {
        if matches(
            r["version"]
                .as_str()
                .or(r["range"].as_str())
                .context("invalid retract")?,
            v,
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn is_snapshot(v: &str) -> bool {
    pseudo(v).is_some()
}

fn pseudo(v: &str) -> Option<(&str, &str)> {
    let (date, sha) = v.strip_prefix("0.0.0-")?.split_once('-')?;
    (date.len() == 14
        && date.bytes().all(|b| b.is_ascii_digit())
        && sha.len() == 12
        && sha.bytes().all(|b| b.is_ascii_hexdigit()))
    .then_some((date, sha))
}

fn snapshot(name: &str, version: &str, dest: &Path, meta: &mut super::LockedPackage) -> Result<()> {
    let (date, sha) = pseudo(version).context("invalid pseudo-version")?;
    let repo = tempfile::tempdir()?;
    // Use a bare repository so no checkout filters or package hooks run.
    output(
        Command::new("git")
            .args(["clone", "--bare", "--filter=blob:none", "--"])
            .arg(format!("https://{name}"))
            .arg(repo.path()),
    )?;
    let git = |args: &[&str]| output(Command::new("git").current_dir(repo.path()).args(args));
    let commit = String::from_utf8(git(&[
        "rev-parse",
        "--verify",
        &format!("{sha}^{{commit}}"),
    ])?)?;
    let commit = commit.trim();
    ensure!(commit.starts_with(sha), "commit mismatch");
    let ts = String::from_utf8(git(&["show", "-s", "--format=%ct", commit])?)?;
    let time = time::OffsetDateTime::from_unix_timestamp(ts.trim().parse()?)?;
    let stamp = time.format(&time::format_description::parse(
        "[year][month][day][hour][minute][second]",
    )?)?;
    ensure!(stamp == date, "pseudo-version timestamp mismatch");
    let archive = git(&["archive", "--format=tar", commit])?;
    unpack(&archive[..], dest, false)?;
    meta.pseudo = true;
    meta.commit = Some(commit.into());
    meta.published_at = Some(time.format(&time::format_description::well_known::Rfc3339)?);
    Ok(())
}

pub(super) fn check_notice(
    g: &Registry,
    name: &str,
    source: &str,
    tag: Option<&str>,
    old: &super::LockedPackage,
) -> Result<()> {
    let notice = g.cache.join("notices").join(hash(source));
    if !g.frozen {
        // Refresh withdrawal notices on sync. Frozen builds remain offline.
        if let Ok(all) = releases(name, tag) {
            if let Some(latest) = latest_versions(&all, "*")?.first() {
                let v = latest.to_string();
                let url = release_url(name, &all, &v);
                if let Ok(raw) = get(
                    &format!("git/{name}/@v/{v}.json"),
                    &format!("{url}/nano-release.json"),
                ) {
                    let doc: V = serde_json::from_slice(&raw)?;
                    if identity(&doc, source) && doc["version"] == v {
                        atomic(&notice, &raw)?
                    }
                }
            }
        }
    }
    if notice.exists() {
        let doc: V = serde_json::from_slice(&fs::read(notice)?)?;
        if withdrawn(
            &doc,
            &Version::parse(old.version.as_deref().context("missing locked version")?)?,
        )? {
            g.progress.warn(format_args!("{} was retracted", old.id))
        }
    }

    Ok(())
}

pub(super) fn fetch(
    g: &Registry,
    request: &Request,
    tag: Option<&str>,
    meta: &mut super::LockedPackage,
) -> Result<String> {
    let Request {
        source,
        name,
        pin,
        prior,
        dest,
    } = *request;
    let required = g.security.require_attestation;
    if pseudo(pin).is_some() && tag.is_none() {
        ensure!(!required, "commit snapshots lack release provenance");
        ensure!(
            name.ends_with(".git") && !name.contains('@'),
            "invalid git source"
        );
        snapshot(name, pin, dest, meta)?;
        ensure!(
            prior.is_some() || eligible(g, source, meta.published_at.as_deref())?,
            "commit in cooldown"
        );

        return Ok(pin.to_owned());
    }
    let repo = name.strip_suffix(".git").context("expected .git")?;
    let rel = format!("git/{name}/@v");
    let all = releases(name, tag)?;
    let mut found = None;
    let mut latest_doc = V::Null;
    let mut order = latest_versions(&all, pin)?;
    // Read withdrawal notices from the latest stable release even if it
    // falls outside the requested range or cannot run on this toolchain.
    if let Some(latest) = latest_versions(&all, "*")?.into_iter().next() {
        order.insert(0, latest)
    }
    let mut latest_metadata = None;
    for (i, version) in order.into_iter().enumerate() {
        let v = version.to_string();
        let url = release_url(name, &all, &v);
        let actual_tag = all[&v]["tag"].as_str().unwrap();
        let raw = if let Some((_, raw)) = latest_metadata.as_ref().filter(|(ver, _)| ver == &v) {
            Vec::<u8>::clone(raw)
        } else {
            get(
                &format!("{rel}/{v}.json"),
                &format!("{url}/nano-release.json"),
            )?
        };
        let release: V = serde_json::from_slice(&raw)?;
        ensure!(
            identity(&release, source) && release["version"] == v,
            "release identity mismatch"
        );
        let notice = i == 0 && version.pre.is_empty();
        let runtime =
            serde_json::from_value::<Option<crate::model::Runtime>>(release["runtime"].clone())
                .context("nano-release.json runtime")?
                .unwrap_or_default();
        if !notice && g.compiler.compatible(&runtime).is_err() {
            continue;
        }
        if !notice && withdrawn(&latest_doc, &version)? {
            if prior.is_none() {
                continue;
            }
            g.progress.warn(format_args!("{source}@{v} was retracted"));
        }
        let signed = required
            || release["provenance"] == true
            || release.get("attestation").is_some()
            || all[&v]["signed"] == true
            || prior.is_some_and(|p| p.provenance.is_some());
        if !notice
            && prior.is_none()
            && tag.is_none()
            && !signed
            && !eligible(g, source, release["published_at"].as_str())?
        {
            continue;
        }
        let mut attested = None;
        let mut published = release["published_at"].clone();
        let file = release["archive"]["file"].as_str();
        if !notice && file.is_none() && release["binaries"].is_object() {
            continue;
        }
        if let Some(file) = file {
            ensure!(
                safe(file) && !file.contains('/') && file.ends_with(".njp"),
                "invalid archive"
            );
        }
        if signed {
            let bundle = get(
                &format!("{rel}/{v}.intoto.jsonl"),
                &format!("{url}/provenance.intoto.jsonl"),
            )?;
            let pin = hash(&bundle);
            let base = g.cache.join("proofs");
            fs::create_dir_all(&base)?;
            let temp = tempfile::tempdir_in(&base)?;
            let dir = temp.path();
            atomic(&dir.join("nano-release.json"), &raw)?;
            atomic(&dir.join("provenance.intoto.jsonl"), &bundle)?;
            if notice {
                provenance::metadata(g.security, repo, actual_tag, &release, dir)?;
                latest_metadata = Some((v.clone(), raw));
                latest_doc = release;
                continue;
            }
            let file = file.context("missing archive")?;
            let bytes = if base.join(&pin[..16]).join(file).is_file() {
                fs::read(base.join(&pin[..16]).join(file))?
            } else {
                get(&format!("{rel}/{v}.njp"), &format!("{url}/{file}"))?
            };
            atomic(&dir.join(file), &bytes)?;
            published = json!(provenance::package(
                g.security, repo, actual_tag, &release, dir
            )?);
            if !base.join(&pin[..16]).exists() {
                fs::rename(dir, base.join(&pin[..16]))?
            }
            attested = Some((pin, bytes));
        }
        if notice {
            latest_metadata = Some((v.clone(), raw));
            latest_doc = release;
            continue;
        }
        if signed && prior.is_none() && tag.is_none() && !eligible(g, source, published.as_str())? {
            continue;
        }
        let file = file.context("missing archive")?;
        meta.tag = Some(actual_tag.into());
        let bytes = if let Some((pin, bytes)) = attested {
            meta.provenance = Some(pin);
            meta.commit = release["commit"].as_str().map(str::to_owned);
            bytes
        } else {
            get(&format!("{rel}/{v}.njp"), &format!("{url}/{file}"))?
        };
        ensure!(
            release["archive"]["sha256"] == hash(&bytes),
            "release integrity mismatch"
        );
        meta.archive_sha256 = Some(hash(&bytes));
        meta.published_at = published.as_str().map(str::to_owned);
        unpack(zstd::Decoder::new(&bytes[..])?, dest, false)?;
        ensure!(
            release["archive"]["dirhash"]
                == format!("h1:{}", STANDARD.encode(digest(&files(dest)?))),
            "release dirhash mismatch"
        );
        let manifest = crate::manifest::load(dest)?;
        ensure!(
            manifest.package.repository.as_deref() == Some(source)
                && manifest.package.version.as_deref() == Some(&v)
                && release
                    .get("package")
                    .is_none_or(|p| p.as_str() == manifest.package.name.as_deref()),
            "archive package identity mismatch"
        );
        found = Some(v);
        break;
    }

    found.context("no eligible Git release")
}
