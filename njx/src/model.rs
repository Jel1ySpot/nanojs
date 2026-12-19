//! Manifest data shared by project discovery, resolution and packaging.
use crate::Map;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Dependency {
    Range(String),
    Path {
        path: String,
    },
    Git {
        git: String,
        version: Option<String>,
        tag: Option<String>,
    },
    Workspace {
        workspace: Member,
        version: Option<String>,
    },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Member {
    Named(String),
    Local(bool),
}

#[derive(Clone, Deserialize)]
pub struct Replacement {
    pub path: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Runtime {
    pub nanojs: Option<String>,
    pub features: Vec<String>,
    pub os: Vec<String>,
    pub arch: Vec<String>,
    pub targets: Vec<String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct Security {
    pub require_attestation: bool,
    pub signer_workflow: Option<String>,
    pub cooldown: Option<String>,
    pub allow_fresh: Vec<String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct Assets {
    pub include: Vec<String>,
    pub embed: Vec<String>,
}

#[derive(Clone, Default, Deserialize)]
pub struct Package {
    pub name: Option<String>,
    pub version: Option<String>,
}

#[derive(Clone, Default, Deserialize)]
pub struct Toolchain {
    pub release: Option<String>,
}

#[derive(Clone, Deserialize)]
pub struct Workspace {
    pub members: Vec<String>,
}

#[derive(Clone, Deserialize)]
pub struct PeerMeta {
    #[serde(default)]
    pub optional: bool,
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub enum Bin {
    Path(String),
    Commands(Map),
}

// Distinguish a missing exports field from an explicit null block.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<serde_json::Value>, D::Error> {
    serde_json::Value::deserialize(d).map(Some)
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct Manifest {
    #[serde(skip)]
    pub nano: bool,
    #[serde(skip)]
    pub fingerprint: String,
    pub schema: Option<u32>,
    pub package: Package,
    pub runtime: Runtime,
    pub security: Security,
    pub assets: Assets,
    pub workspace: Option<Workspace>,
    pub toolchain: Toolchain,
    pub tasks: Map,
    pub replace: BTreeMap<String, Replacement>,
    pub dependencies: BTreeMap<String, Dependency>,
    #[serde(rename = "dev-dependencies")]
    pub dev: BTreeMap<String, Dependency>,
    #[serde(rename = "devDependencies")]
    pub npm_dev: BTreeMap<String, Dependency>,
    #[serde(rename = "optionalDependencies")]
    pub optional: BTreeMap<String, Dependency>,
    #[serde(rename = "peerDependencies")]
    pub peers: Map,
    #[serde(rename = "peerDependenciesMeta")]
    pub peer_meta: BTreeMap<String, PeerMeta>,
    pub name: Option<String>,
    pub version: Option<String>,
    pub main: Option<String>,
    pub bin: Option<Bin>,
    pub imports: serde_json::Value,
    #[serde(deserialize_with = "present")]
    pub exports: Option<serde_json::Value>,
    #[serde(rename = "type")]
    pub package_type: Option<String>,
    pub scripts: Map,
    pub overrides: serde_json::Value,
    pub engines: serde_json::Value,
    pub files: serde_json::Value,
    #[serde(rename = "bundledDependencies", alias = "bundleDependencies")]
    pub bundled_dependencies: serde_json::Value,
    pub os: Vec<String>,
    pub cpu: Vec<String>,
    pub gypfile: bool,
}

/// Use the same effective constraint for installation and task ordering.
pub fn override_for(rules: &serde_json::Value, parent: &Manifest, key: &str) -> Option<Dependency> {
    let scoped = parent
        .name
        .as_ref()
        .and_then(|name| rules.get(name))
        .and_then(|rule| rule.get(key));
    let rule = scoped.or_else(|| rules.get(key))?;
    rule.as_str()
        .or_else(|| rule.get(".")?.as_str())
        .map(|range| Dependency::Range(range.into()))
}
