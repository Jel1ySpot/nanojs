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
    #[serde(skip)]
    pub package_type: Option<nanojs_package_json::PackageType>,
    pub scripts: Map,
    pub overrides: serde_json::Value,
    pub engines: serde_json::Value,
    pub files: serde_json::Value,
    #[serde(rename = "bundledDependencies")]
    pub bundled_dependencies: serde_json::Value,
    pub os: Vec<String>,
    pub cpu: Vec<String>,
    pub gypfile: bool,
}

impl Manifest {
    /// npm optional dependencies replace regular entries. Development entries
    /// only supply names that have no production dependency.
    pub fn effective_dependencies(
        &self,
        root: bool,
    ) -> impl Iterator<Item = (&String, &Dependency, bool)> {
        [
            (&self.dependencies, true, false, false),
            (&self.dev, root, false, false),
            (&self.npm_dev, root && !self.nano, true, false),
            (&self.optional, !self.nano, false, true),
        ]
        .into_iter()
        .filter(|(_, enabled, _, _)| *enabled)
        .flat_map(move |(deps, _, npm_dev, optional)| {
            deps.iter().filter_map(move |(key, spec)| {
                if npm_dev && (self.dependencies.contains_key(key) || self.dev.contains_key(key))
                    || !self.nano && !optional && self.optional.contains_key(key)
                {
                    return None;
                }
                Some((key, spec, optional))
            })
        })
    }
}

/// Use the same effective constraint for installation and task ordering.
pub fn override_for(rules: &serde_json::Value, parent: &Manifest, key: &str) -> Option<Dependency> {
    let scoped = parent
        .package
        .name
        .as_ref()
        .or(parent.name.as_ref())
        .and_then(|name| rules.get(name))
        .and_then(|rule| rule.get(key));
    let rule = scoped.or_else(|| rules.get(key))?;
    rule.as_str()
        .or_else(|| rule.get(".")?.as_str())
        .map(|range| Dependency::Range(range.into()))
}
