//! Publish a reproducible NJP archive and release metadata.
use crate::files;
use crate::files::{digest, files};
use crate::manifest::{load, validate};
use crate::toolchain::tool;
use crate::util::hash;
use crate::util::{atomic, output, safe};
use crate::{bins, compiler::Metafile};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

pub fn pack(out: &Path) -> Result<Value> {
    let mut m = load(Path::new("."))?;
    validate(&m.runtime)?;
    ensure!(m.package.publish != Some(false), "package.publish is false");
    let short = m.package.name.as_deref().context("missing package.name")?;
    let name = m
        .package
        .repository
        .as_deref()
        .context("missing package.repository")?;
    let version = Version::parse(
        m.package
            .version
            .as_deref()
            .context("missing package.version")?,
    )?;
    let mut meta = metadata(&m, name, short, &version.to_string())?;
    let mut packed =
        crate::manifest::resolved_table(&fs::read_to_string("nano.toml")?, Some(Path::new(".")))?;
    let mut files = files(Path::new("."))?;
    if let Some(Value::Object(exports)) = &mut m.exports {
        let patterns: Vec<_> = exports
            .keys()
            .filter(|k| k.contains('*'))
            .cloned()
            .collect();
        for key in patterns {
            let value = exports.shift_remove(&key).unwrap();
            let Value::String(value) = value else {
                anyhow::bail!("expected wildcard export path")
            };
            let (prefix, suffix) = value
                .strip_prefix("./")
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
                    exports
                        .entry(public)
                        .or_insert(Value::String(format!("./{path}")));
                    found = true;
                }
            }
            ensure!(found, "unmatched export {key}");
        }
        packed.insert("exports".into(), toml::Value::try_from(&m.exports)?);
    }
    files.insert(
        "nano.toml".into(),
        toml::to_string_pretty(&packed)?.into_bytes(),
    );
    let temp = tempfile::tempdir()?;
    let metafile = temp.path().join("meta.json");
    let mut cmd = Command::new(tool("esbuild")?);
    let scope = crate::compiler::ToolScope::new(Path::new("."))?;
    cmd.current_dir(scope.dir())
        .args([
            "--bundle",
            "--platform=node",
            "--packages=external",
            "--format=esm",
            "--outbase=.",
        ])
        .arg(format!("--outdir={}", temp.path().join("out").display()))
        .arg(format!("--metafile={}", metafile.display()));
    let mut entries = BTreeSet::new();
    let mut add_entry = |item: &str| -> Result<()> {
        let path = item
            .strip_prefix("./")
            .context("package entries must start with ./")?;
        ensure!(safe(path) && !path.contains('*'), "invalid entry path");
        entries.insert(format!("./{path}"));
        Ok(())
    };
    fn visit(value: &Value, add: &mut impl FnMut(&str) -> Result<()>) -> Result<()> {
        match value {
            Value::String(s) => add(s)?,
            Value::Array(a) => {
                for item in a {
                    visit(item, add)?
                }
            }
            Value::Object(map) => {
                for item in map.values() {
                    visit(item, add)?
                }
            }
            _ => {}
        }
        Ok(())
    }
    if let Some(exports) = &m.exports {
        visit(exports, &mut add_entry)?;
    }
    visit(&m.imports, &mut |item| {
        if item.starts_with("./") && !item.contains('*') {
            add_entry(item)?;
        }
        Ok(())
    })?;
    let commands = bins::entries(&m)?;
    let mut resources = BTreeSet::new();
    for t in commands.values() {
        add_entry(&format!("./{}", t.entry))?;
        m.assets.include.extend(t.assets.include.clone());
        m.assets.embed.extend(t.assets.embed.clone());
        for p in t
            .completions
            .as_object()
            .into_iter()
            .flat_map(|o| o.values())
            .filter_map(Value::as_str)
            .chain(t.man.as_str())
        {
            let file = p.strip_prefix("./").context("expected relative resource")?;
            ensure!(
                safe(file) && files.contains_key(file),
                "missing bin resource {p}"
            );
            resources.insert(file.to_owned());
        }
    }
    ensure!(!entries.is_empty(), "package requires exports or bin");
    output(cmd.args(&entries))?;
    let declarations = temp.path().join("declarations");
    let sources: Vec<_> = entries.iter().filter(|p| files::js(p)).collect();
    if !sources.is_empty() {
        output(
            Command::new(tool("tsc")?)
                .current_dir(scope.dir())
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
    let inputs = Metafile::read(&metafile)?.inputs;
    ensure!(
        inputs.keys().all(|name| safe(name)),
        "source outside package"
    );
    let mut patterns = files::patterns(&m.assets.include)?;
    patterns.extend(files::patterns(&m.assets.embed)?);
    files.retain(|k, _| {
        k == "nano.toml"
            || resources.contains(k)
            || patterns.iter().any(|p| p.matches(k))
            || inputs.contains_key(k)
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
        let mode = 0o644;
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            if fs::metadata(k).is_ok_and(|v| v.permissions().mode() & 0o111 != 0) {
                0o755
            } else {
                mode
            }
        };
        h.set_mode(mode);
        h.set_cksum();
        tar.append_data(&mut h, k, &b[..])?
    }
    let bytes = tar.into_inner()?.finish()?;
    let file = format!("{short}-{version}.njp");
    meta["dependencies"] = json!(packed.get("dependencies"));
    meta["runtime"] = json!(packed.get("runtime"));
    meta["archive"] = json!({"file":file,"sha256":hash(&bytes),"size":bytes.len(),"dirhash":format!("h1:{}",STANDARD.encode(digest(&files)))});
    atomic(&out.join(&file), &bytes)?;
    atomic(
        &out.join("nano-release.json"),
        &serde_json::to_vec_pretty(&meta)?,
    )?;
    Ok(meta)
}

pub fn metadata(
    m: &crate::model::Manifest,
    name: &str,
    short: &str,
    version: &str,
) -> Result<Value> {
    let tag = m.release.tag(version);
    ensure!(
        safe(&tag)
            && tag
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+.-_/".contains(&b)),
        "invalid release tag"
    );
    let mut meta = json!({
        "schema":1,"name":name,"repository":name,"package":short,
        "version":version,"tag":tag,"retract":m.package.retract
    });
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
    Ok(meta)
}
