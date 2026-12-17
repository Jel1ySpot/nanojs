//! Pin toolchains and resolved dependency edges, enforce frozen locks and persist changes.
use crate::{
    compiler::Compiler, project::Project, resolve::Resolution, toolchain, util::atomic, Map,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Default, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct LockedPackage {
    pub id: String,
    pub source: String,
    pub dirhash: String,
    pub version: Option<String>,
    pub range: Option<String>,
    pub tag: Option<String>,
    pub commit: Option<String>,
    pub published_at: Option<String>,
    pub provenance: Option<String>,
    pub archive_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pseudo: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ranges: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub peer_ranges: Vec<String>,
    pub runtime_features: Vec<String>,
    pub deps: Map,
}

#[derive(Default, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Tools {
    pub nanojs: String,
    pub release: Option<String>,
    pub commit: Option<String>,
    pub esbuild: Option<String>,
    pub tsgo: Option<String>,
}

#[derive(Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Member {
    path: PathBuf,
    manifest: String,
    dependencies: Map,
}

#[derive(Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Root {
    dependencies: Map,
}

#[derive(Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Lock {
    schema: u32,
    manifest: String,
    pub toolchain: Tools,
    pub package: Vec<LockedPackage>,
    root: Root,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    workspace: BTreeMap<String, Member>,
}

pub fn read(path: Option<&Path>, frozen: bool) -> Result<Lock> {
    if let Some(path) = path.filter(|p| p.exists()) {
        let text =
            fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let lock: Lock =
            toml::from_str(&text).with_context(|| format!("invalid {}", path.display()))?;
        ensure!(lock.schema == 1, "{}: unsupported schema", path.display());
        semver::Version::parse(&lock.toolchain.nanojs)
            .with_context(|| format!("{}: invalid toolchain.nanojs", path.display()))?;
        for (i, p) in lock.package.iter().enumerate() {
            if let Some(v) = &p.version {
                semver::Version::parse(v)
                    .with_context(|| format!("{}: invalid package[{i}].version", path.display()))?;
                ensure!(
                    p.range.is_some(),
                    "{}: missing package[{i}].range",
                    path.display()
                );
            }
        }
        return Ok(lock);
    }
    ensure!(!frozen, "missing lockfile");
    Ok(Lock::default())
}

pub fn toolchains(
    compiler: &Compiler,
    release: Option<String>,
    previous: &Lock,
    frozen: bool,
) -> Result<Tools> {
    let mut tools = Tools {
        nanojs: compiler.version.clone(),
        release,
        ..Default::default()
    };
    if tools.release.is_some() {
        let commit = fs::read_to_string(compiler.bin.with_file_name(".commit"))?;
        if previous.toolchain.release == tools.release {
            ensure!(
                previous.toolchain.commit.as_ref() == Some(&commit),
                "runtime tag now points at a different commit"
            );
        }
        tools.commit = Some(commit);
    }
    if !frozen || previous.toolchain.esbuild.is_some() {
        tools.esbuild = Some(toolchain::ESBUILD.into());
        tools.tsgo = Some(toolchain::TSGO.into());
    }
    Ok(tools)
}

pub fn snapshot(project: &Project, tools: &Tools, resolved: &Resolution) -> Result<Lock> {
    let ws = &project.workspace;
    let mut lock = Lock {
        schema: 1,
        toolchain: tools.clone(),
        manifest: project.root.fingerprint.clone(),
        root: Root {
            dependencies: resolved.projects[&ws.root].clone(),
        },
        package: resolved.packages.iter().map(|p| p.meta.clone()).collect(),
        workspace: BTreeMap::new(),
    };
    for (name, (path, m)) in &ws.members {
        lock.workspace.insert(
            name.clone(),
            Member {
                path: nanojs_format::archive_path(path.strip_prefix(&ws.root)?)
                    .context("workspace path must be UTF-8")?
                    .into_owned()
                    .into(),
                manifest: m.fingerprint.clone(),
                dependencies: resolved.projects[path].clone(),
            },
        );
    }
    Ok(lock)
}

pub fn save(path: Option<&Path>, lock: &Lock) -> Result<()> {
    if let Some(path) = path {
        atomic(path, toml::to_string_pretty(lock)?.as_bytes())
            .with_context(|| format!("writing {}", path.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_round_trip_and_field_errors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nano.lock");
        let lock = Lock {
            schema: 1,
            toolchain: Tools {
                nanojs: "1.0.0".into(),
                ..Default::default()
            },
            package: vec![LockedPackage {
                id: "path:local".into(),
                source: "./local".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        save(Some(&path), &lock).unwrap();
        assert!(read(Some(&path), true).unwrap() == lock);
        let text = fs::read_to_string(&path).unwrap();
        fs::write(&path, text.replace("1.0.0", "broken")).unwrap();
        let err = read(Some(&path), true).err().unwrap();
        assert!(err
            .to_string()
            .contains("nano.lock: invalid toolchain.nanojs"));
    }
}
