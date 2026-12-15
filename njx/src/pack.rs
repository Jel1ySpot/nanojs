//! Publish a reproducible NJP archive and release metadata.
use crate::files;
use crate::files::{digest, files};
use crate::manifest::{load, validate};
use crate::toolchain::tool;
use crate::util::hash;
use crate::util::{atomic, output, safe};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::{json, Value as V};
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

pub fn pack() -> Result<()> {
    let mut m = load(Path::new("."))?;
    validate(&m)?;
    let mut files = files(Path::new("."))?;
    if let Some(exports) = m["exports"].as_object_mut() {
        let patterns: Vec<_> = exports
            .keys()
            .filter(|k| k.contains('*'))
            .cloned()
            .collect();
        for key in patterns {
            let value = exports.remove(&key).unwrap();
            let (prefix, suffix) = value
                .as_str()
                .and_then(|v| v.strip_prefix("./"))
                .and_then(|v| v.split_once('*'))
                .context("wildcard export requires ./path/*")?;
            ensure!(
                key.starts_with("./") && key.matches('*').count() == 1 && !suffix.contains('*'),
                "invalid wildcard"
            );
            let mut found = false;
            for path in files.keys() {
                if let Some(part) = path
                    .strip_prefix(prefix)
                    .and_then(|p| p.strip_suffix(suffix))
                {
                    if !files::js(path) && !path.ends_with(".json") {
                        continue;
                    }
                    let public = key.replace('*', part);
                    ensure!(safe(&public[2..]), "invalid wildcard export");
                    exports.entry(public).or_insert(json!(format!("./{path}")));
                    found = true;
                }
            }
            ensure!(found, "unmatched export {key}");
        }
        let mut packed = m.clone();
        packed.as_object_mut().unwrap().remove("nano");
        files.insert(
            "nano.toml".into(),
            toml::to_string_pretty(&packed)?.into_bytes(),
        );
    }
    let name = m["package"]["name"]
        .as_str()
        .context("missing package name")?;
    let version = Version::parse(
        m["package"]["version"]
            .as_str()
            .context("missing version")?,
    )?;
    let short = name
        .rsplit('/')
        .next()
        .unwrap()
        .strip_suffix(".git")
        .context("expected git package")?;
    ensure!(safe(short), "invalid name");
    let temp = tempfile::tempdir()?;
    let meta = temp.path().join("meta.json");
    let mut cmd = Command::new(tool("esbuild")?);
    cmd.args([
        "--bundle",
        "--platform=node",
        "--packages=external",
        "--format=esm",
        "--outbase=.",
    ])
    .arg(format!("--outdir={}", temp.path().join("out").display()))
    .arg(format!("--metafile={}", meta.display()));
    let mut entries = BTreeSet::new();
    for key in ["exports", "bin"] {
        for item in m[key].as_object().into_iter().flat_map(|v| v.values()) {
            let path = item
                .as_str()
                .and_then(|v| v.strip_prefix("./"))
                .context("package entries must start with ./")?;
            ensure!(safe(path) && !path.contains('*'), "invalid entry path");
            entries.insert(format!("./{path}"));
        }
    }
    ensure!(!entries.is_empty(), "package requires exports or bin");
    output(cmd.args(&entries))?;
    let declarations = temp.path().join("declarations");
    let sources: Vec<_> = entries.iter().filter(|p| files::js(p)).collect();
    if !sources.is_empty() {
        output(
            Command::new(tool("tsc")?)
                .args([
                    "--ignoreConfig",
                    "--allowJs",
                    "--declaration",
                    "--emitDeclarationOnly",
                    "--noCheck",
                    "--rootDir",
                    ".",
                    "--outDir",
                ])
                .arg(&declarations)
                .args(sources),
        )
        .context("generating declarations with tsgo")?;
    }
    let graph: V = serde_json::from_slice(&fs::read(meta)?)?;
    let inputs = graph["inputs"].as_object().context("missing inputs")?;
    ensure!(
        inputs.keys().all(|name| safe(name)),
        "source outside package"
    );
    let mut patterns = files::patterns(&m, "include")?;
    patterns.extend(files::patterns(&m, "embed")?);
    files.retain(|k, _| {
        k == "nano.toml" || patterns.iter().any(|p| p.matches(k)) || inputs.contains_key(k)
    });
    if declarations.exists() {
        for (path, data) in files::files(&declarations)? {
            ensure!(
                !files.contains_key(&path),
                "declaration conflicts with {path}"
            );
            files.insert(path, data);
        }
    }
    let mut tar = tar::Builder::new(zstd::Encoder::new(Vec::new(), 9)?);
    for (k, b) in &files {
        let mut h = tar::Header::new_gnu();
        h.set_size(b.len() as u64);
        let mut mode = 0o644;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::metadata(k).is_ok_and(|v| v.permissions().mode() & 0o111 != 0) {
                mode = 0o755;
            }
        }
        h.set_mode(mode);
        h.set_cksum();
        tar.append_data(&mut h, k, &b[..])?
    }
    let bytes = tar.into_inner()?.finish()?;
    let file = format!("{short}-{version}.njp");
    let mut meta = json!({"schema":1,"name":name,"version":version.to_string(),"tag":format!("v{version}"),"dependencies":m["dependencies"],"runtime":m["runtime"],"retract":m["retract"],"archive":{"file":file,"sha256":hash(&bytes),"size":bytes.len(),"dirhash":format!("h1:{}",STANDARD.encode(digest(&files)))}});
    if let Some(commit) = env::var("GITHUB_SHA").ok().or_else(|| {
        String::from_utf8(output(Command::new("git").args(["rev-parse", "HEAD"])).ok()?)
            .ok()
            .map(|s| s.trim().to_owned())
    }) {
        meta["commit"] = json!(commit)
    }
    if let Ok(ts) = env::var("NJX_PUBLISHED_AT") {
        meta["published_at"] = json!(ts)
    }
    atomic(Path::new(&file), &bytes)?;
    atomic(
        Path::new("nano-release.json"),
        &serde_json::to_vec_pretty(&meta)?,
    )
}
