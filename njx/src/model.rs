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

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Target {
    Path(String),
    Map(BTreeMap<String, Target>),
    Alternatives(Vec<Target>),
    Blocked,
    #[default]
    #[serde(skip)]
    Missing,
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
    pub imports: BTreeMap<String, Target>,
    pub exports: Target,
    pub os: Vec<String>,
    pub cpu: Vec<String>,
    pub gypfile: bool,
}
