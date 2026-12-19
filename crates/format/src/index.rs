//! NJL is a JSON routing index, also used inside the application container.
/// Shared by the installer and indexes without a location hint.
pub fn cache_dir() -> PathBuf {
    std::env::var_os("NJX_CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("NJX_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|| std::env::home_dir().unwrap_or_default().join(".njx"))
                .join("cache")
        })
}

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    path::PathBuf,
};

/// Resolve manifest path grants on the machine running the application.
pub fn expand_grants(args: &mut [String]) -> Result<(), String> {
    use std::env;
    for arg in args {
        let Some((flag, path)) = arg.split_once('=') else {
            continue;
        };
        if !matches!(flag, "--allow-fs-read" | "--allow-fs-write") {
            continue;
        }
        let (key, tail) = path.split_once('/').unwrap_or((path, ""));
        let home = || env::home_dir();
        let dir = match key {
            "$CWD" => env::current_dir().ok(),
            "$HOME" => home(),
            "$TMPDIR" => Some(env::temp_dir()),
            "$CONFIG" | "$CACHE" | "$DATA" => {
                let (variable, default) = match key {
                    "$CONFIG" => ("XDG_CONFIG_HOME", ".config"),
                    "$DATA" => ("XDG_DATA_HOME", ".local/share"),
                    _ => ("XDG_CACHE_HOME", ".cache"),
                };
                env::var_os(variable).map(PathBuf::from).or_else(|| {
                    if cfg!(windows) {
                        env::var_os(if key == "$CACHE" {
                            "LOCALAPPDATA"
                        } else {
                            "APPDATA"
                        })
                        .map(PathBuf::from)
                    } else {
                        home().map(|p| p.join(default))
                    }
                })
            }
            _ => continue,
        }
        .ok_or_else(|| format!("cannot resolve {key}"))?;
        if tail.starts_with(['/', '\\']) || tail.contains(':') {
            return Err("invalid permission path".into());
        }
        *arg = format!(
            "{flag}={}",
            dir.join(tail).to_str().ok_or("invalid permission path")?
        );
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Package {
    pub src_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}
impl Package {
    pub fn instance(&self) -> &str {
        self.instance_hash.as_deref().unwrap_or(&self.src_hash)
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Index {
    pub schema: u32,
    pub engine_fingerprint: String,
    pub root_deps: BTreeMap<String, String>,
    pub packages: BTreeMap<String, Package>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub src_cache_hint: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extract_root: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub directory: Vec<(String, usize)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub startup_args: Vec<String>,
    /// Paths relative to the application extraction root. Older indexes omit this.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub executable_assets: std::collections::BTreeSet<String>,
}
impl Index {
    pub fn new(engine: &[u8; 8]) -> Self {
        Self {
            schema: 1,
            engine_fingerprint: hex(engine),
            root_deps: Default::default(),
            packages: Default::default(),
            src_cache_hint: None,
            extract_root: None,
            directory: vec![],
            startup_args: vec![],
            executable_assets: Default::default(),
        }
    }
    pub fn validate(&self) -> Result<(), String> {
        if self.schema != 1 || !digest(&self.engine_fingerprint, 16) {
            return Err("incompatible index.njl".into());
        }
        if self
            .executable_assets
            .iter()
            .any(|key| !crate::archive::valid(key))
        {
            return Err("invalid executable asset path".into());
        }
        let mut instances = HashSet::new();
        for (name, meta) in &self.packages {
            if !crate::archive::valid(name) || name.contains('/') || !name.ends_with(".njc") {
                return Err(format!("invalid NJC name: {name}"));
            }
            if !digest(&meta.src_hash, 64)
                || !digest(meta.instance(), 64)
                || meta.sha256.as_ref().is_some_and(|s| !digest(s, 64))
                || !instances.insert(&meta.instance()[..16])
            {
                return Err(format!("invalid or ambiguous source directory: {name}"));
            }
        }
        if self
            .root_deps
            .values()
            .any(|name| !self.packages.contains_key(name))
        {
            return Err("invalid root_deps archive".into());
        }
        Ok(())
    }
    pub fn encode(&self) -> Result<Vec<u8>, String> {
        self.validate()?;
        serde_json::to_vec_pretty(self).map_err(|e| e.to_string())
    }
    pub fn parse(bytes: &[u8], engine: &[u8; 8]) -> Result<Self, String> {
        let j: Self = serde_json::from_slice(bytes).map_err(|e| format!("index.njl: {e}"))?;
        j.validate()?;
        if j.engine_fingerprint != hex(engine) {
            return Err("incompatible index.njl".into());
        }
        Ok(j)
    }
}
fn digest(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn hex(engine: &[u8; 8]) -> String {
    engine.iter().map(|b| format!("{b:02x}")).collect()
}
