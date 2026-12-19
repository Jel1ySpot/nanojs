//! Manifest data shared by project discovery, resolution and packaging.
use crate::{toolchain::Profile, Map};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Dependency {
    Range(String),
    Path {
        path: String,
    },
    Source {
        source: String,
        #[serde(default)]
        os: Vec<String>,
        #[serde(default)]
        arch: Vec<String>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<Profile>,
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
    pub trusted_workflows: Vec<String>,
    pub allow_sources: Option<Vec<String>>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct Assets {
    pub include: Vec<String>,
    pub embed: Vec<String>,
}

#[derive(Clone, Default, Deserialize)]
pub struct Package {
    pub repository: Option<String>,
    pub publish: Option<bool>,
    pub retract: Option<Vec<Value>>,
    pub name: Option<String>,
    pub version: Option<String>,
}

#[derive(Clone, Default, Deserialize)]
pub struct Toolchain {
    pub njx: Option<String>,
    pub release: Option<String>,
}

#[derive(Clone, Deserialize)]
pub struct Workspace {
    pub members: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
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
    Commands(BTreeMap<String, BinEntry>),
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub enum BinEntry {
    Path(String),
    Target(Box<BinTarget>),
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct BinTarget {
    pub entry: String,
    pub default: bool,
    pub bundle: Option<bool>,
    pub profile: Option<Profile>,
    pub assets: Assets,
    pub define: Map,
    pub runtime_flags: BTreeMap<String, Value>,
    pub permissions: Option<BTreeMap<String, Value>>,
    pub completions: Value,
    pub man: Value,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct Build {
    pub bundle: bool,
    pub minify: bool,
    pub sourcemap: Value,
    pub conditions: Vec<String>,
    pub define: Map,
    pub runtime_flags: BTreeMap<String, Value>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct Release {
    pub tag_format: Option<String>,
    pub artifacts: Option<Vec<String>>,
    pub extra_files: Vec<String>,
    pub binaries: Value,
    pub installers: Value,
    pub github: Value,
    pub provenance: Option<bool>,
}

impl Release {
    pub fn tag(&self, version: &str) -> String {
        self.tag_format
            .as_deref()
            .unwrap_or("v{version}")
            .replace("{version}", version)
    }
    pub fn includes(&self, kind: &str) -> bool {
        self.artifacts
            .as_ref()
            .map_or(matches!(kind, "njp" | "checksums"), |a| {
                a.iter().any(|v| v == kind)
            })
    }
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
    pub tasks: BTreeMap<String, Value>,
    pub release: Release,
    pub build: Build,
    pub permissions: Option<BTreeMap<String, Value>>,
    pub check: Value,
    pub test: Value,
    pub replace: BTreeMap<String, Replacement>,
    pub dependencies: BTreeMap<String, Dependency>,
    #[serde(rename = "dev-dependencies")]
    pub dev: BTreeMap<String, Dependency>,
    #[serde(rename = "devDependencies")]
    pub npm_dev: BTreeMap<String, Dependency>,
    #[serde(rename = "optionalDependencies", alias = "optional-dependencies")]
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
            (&self.optional, true, false, true),
        ]
        .into_iter()
        .filter(|(_, enabled, _, _)| *enabled)
        .flat_map(move |(deps, _, npm_dev, optional)| {
            deps.iter().filter_map(move |(key, spec)| {
                if npm_dev && (self.dependencies.contains_key(key) || self.dev.contains_key(key))
                    || !optional && self.optional.contains_key(key)
                {
                    return None;
                }
                Some((key, spec, optional))
            })
        })
    }
}

/// Rules remain in scope for descendants. More specific nested rules take
/// priority over the root rule for the same dependency.
#[derive(Clone, Default, PartialEq)]
pub struct Overrides(Vec<std::rc::Rc<serde_json::Value>>);

impl Overrides {
    pub fn new(root: &Manifest) -> anyhow::Result<Self> {
        use serde_json::Value;
        fn expand(rule: &mut Value, root: &Manifest) -> anyhow::Result<()> {
            match rule {
                Value::Object(map) => {
                    for value in map.values_mut() {
                        expand(value, root)?
                    }
                }
                Value::String(s) if s.starts_with('$') => {
                    let name = &s[1..];
                    let Some(Dependency::Range(range)) = root
                        .effective_dependencies(true)
                        .find(|(key, _, _)| key.as_str() == name)
                        .map(|(_, dep, _)| dep)
                    else {
                        anyhow::bail!(
                            "override {s} must reference a root dependency with a version range"
                        )
                    };
                    // Preserve the referenced member even when the edge has
                    // another name (for example a peer provided by an alias).
                    *s = match range.strip_prefix("workspace:") {
                        Some(spec) if crate::spec::workspace_target(spec)?.is_none() => {
                            format!("workspace:{name}@{spec}")
                        }
                        _ => range.clone(),
                    };
                }
                _ => {}
            }
            Ok(())
        }
        let mut rules = root.overrides.clone();
        if rules.is_null() {
            return Ok(Self::default());
        }
        expand(&mut rules, root)?;
        Ok(Self(vec![rules.into()]))
    }
    // Revisiting a parent in a cycle must not grow the scope indefinitely.
    // Keep the closest occurrence of each rule at the highest priority.
    fn push(&mut self, rule: &Value) {
        self.0.retain(|existing| existing.as_ref() != rule);
        self.0.push(rule.clone().into());
    }

    pub fn under(&self, parent: &Manifest) -> anyhow::Result<Self> {
        let mut scoped = self.clone();
        let Some(name) = parent.package.name.as_ref().or(parent.name.as_ref()) else {
            return Ok(scoped);
        };
        let version = parent
            .package
            .version
            .as_deref()
            .or(parent.version.as_deref());
        for rules in &self.0 {
            if let Some(rule) = rules.get(name).filter(|v| v.is_object()) {
                scoped.push(rule);
            }
            for (key, rule) in rules.as_object().into_iter().flatten() {
                if key == name || !rule.is_object() {
                    continue;
                }
                let (package, range) = crate::spec::split(key);
                if package != name {
                    continue;
                }
                let Some(v) = version else { continue };
                if crate::version::matches(
                    range,
                    &semver::Version::parse(v.trim_start_matches('v'))?,
                )? {
                    scoped.push(rule);
                }
            }
        }
        Ok(scoped)
    }
    /// A selector on a leaf applies to the original edge, before choosing a
    /// version. Parent selectors instead see the installed version in under().
    pub fn range(&self, key: &str, requested: Option<&str>) -> anyhow::Result<Option<&str>> {
        use anyhow::Context;
        fn replacement(rule: &Value) -> Option<&str> {
            rule.as_str().or_else(|| rule.get(".")?.as_str())
        }
        for rules in self.0.iter().rev() {
            let Some(map) = rules.as_object() else {
                continue;
            };
            if let Some(requested) = requested {
                for (selector, rule) in map {
                    let Some(filter) = selector.strip_prefix(key).and_then(|s| s.strip_prefix('@'))
                    else {
                        continue;
                    };
                    let Some(value) = replacement(rule) else {
                        continue;
                    };
                    let filter = node_semver::Range::parse(filter)
                        .with_context(|| format!("invalid override selector {selector}"))?;
                    if crate::spec::requested_range(key, requested)?
                        .is_some_and(|r| filter.allows_any(&r))
                    {
                        return Ok(Some(value));
                    }
                }
            }
            if let Some(value) = map.get(key).and_then(replacement) {
                return Ok(Some(value));
            }
        }
        Ok(None)
    }

    pub fn dependency(&self, key: &str, spec: &Dependency) -> anyhow::Result<Option<Dependency>> {
        let requested = match spec {
            Dependency::Range(s) | Dependency::Source { source: s, .. } => Some(s.as_str()),
            Dependency::Workspace { version, .. } => Some(version.as_deref().unwrap_or("*")),
            _ => None,
        };
        Ok(self
            .range(key, requested)?
            .map(|range| Dependency::Range(range.into())))
    }
}
