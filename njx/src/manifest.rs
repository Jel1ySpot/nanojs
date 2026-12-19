//! Project and package manifests, inline metadata and runtime requirements.
use crate::compiler::Compiler;
use crate::model::{Dependency, Manifest, Runtime};
use crate::spec;
use crate::util::atomic;
use crate::util::hash;
use crate::version;
use anyhow::{bail, ensure, Context, Result};
use nanojs_package_json::{strip_bom, PackageJson};
use std::env;
use std::fs;
use std::io::Write;
use std::path::Path;

pub fn load(dir: &Path) -> Result<Manifest> {
    let path = dir.join("nano.toml");
    if path.exists() {
        let text =
            fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
        return nano(&text, true).with_context(|| format!("invalid {}", path.display()));
    }
    let path = dir.join("package.json");
    let bytes =
        fs::read(&path).with_context(|| format!("expected nano.toml or {}", path.display()))?;
    npm(&bytes).with_context(|| format!("invalid {}", path.display()))
}

// Hash the full canonical input, including unknown fields, for existing locks.
fn npm(bytes: &[u8]) -> Result<Manifest> {
    let mut raw: serde_json::Map<_, _> = serde_json::from_slice(strip_bom(bytes))?;
    let package = PackageJson::from_value(&serde_json::Value::Object(raw.clone()))?;
    let fingerprint = fingerprint(&raw)?;
    if let Some(alias) = raw.shift_remove("bundleDependencies") {
        raw.entry("bundledDependencies").or_insert(alias);
    }
    // npm allows arbitrary metadata under keys used by nano.toml.
    raw.retain(|key, _| {
        matches!(
            key.as_str(),
            "name"
                | "version"
                | "overrides"
                | "engines"
                | "files"
                | "bundledDependencies"
                | "bin"
                | "imports"
                | "exports"
                | "os"
                | "cpu"
                | "gypfile"
                | "dependencies"
                | "devDependencies"
                | "optionalDependencies"
                | "peerDependencies"
                | "peerDependenciesMeta"
        )
    });
    let mut m: Manifest = serde_json::from_value(raw.clone().into()).or_else(|err| {
        for (key, value) in raw {
            serde_json::from_value::<Manifest>(serde_json::json!({&key:value}))
                .with_context(|| format!("field {key}"))?;
        }
        Err(anyhow::Error::from(err))
    })?;
    m.main = package.main;
    m.package_type = package.package_type;
    if let serde_json::Value::Object(scripts) = package.scripts {
        m.scripts = scripts
            .into_iter()
            .filter_map(|(key, value)| value.as_str().map(|cmd| (key, cmd.to_owned())))
            .collect();
    }
    m.workspace = package
        .workspaces
        .map(|members| crate::model::Workspace { members });
    m.fingerprint = fingerprint;
    Ok(m)
}

fn fingerprint(raw: &impl serde::Serialize) -> Result<String> {
    let mut canonical = serde_json::to_value(raw)?;
    canonical.sort_all_objects();
    Ok(hash(serde_json::to_vec(&canonical)?))
}

fn nano(text: &str, from_file: bool) -> Result<Manifest> {
    let mut m: Manifest = toml::from_str(text)?;
    ensure!(m.schema == Some(1), "unsupported nano.toml schema");
    let mut raw: toml::Table = toml::from_str(text)?;
    if from_file {
        raw.insert("nano".into(), true.into());
    }
    m.nano = from_file;
    nanojs_package_json::validate(m.exports.as_ref(), Some(&m.imports))?;
    m.fingerprint = fingerprint(&raw)?;
    Ok(m)
}

pub fn validate(r: &Runtime) -> Result<()> {
    for key in &r.features {
        ensure!(
            matches!(
                key.as_str(),
                "node" | "async-io" | "std-api" | "winter-tc" | "wasm" | "wasm-simd"
            ),
            "invalid runtime.features entry {key}"
        )
    }
    for (key, a, value) in [
        ("os", &r.os, env::consts::OS),
        ("arch", &r.arch, env::consts::ARCH),
        ("targets", &r.targets, env!("NJX_TARGET")),
    ] {
        ensure!(
            a.is_empty() || a.iter().any(|v| v == value),
            "unsupported {key}: {value}"
        )
    }
    Ok(())
}

pub fn inline(path: &Path) -> Result<Option<(Manifest, String, String)>> {
    let source = fs::read_to_string(path)?;
    let text = source
        .strip_prefix("#!")
        .and_then(|s| s.split_once('\n'))
        .map_or(source.as_str(), |x| x.1);
    let text = text.trim_start_matches(['\n', '\r']);
    let Some(body) = text
        .strip_prefix("/* --- nano\n")
        .or_else(|| text.strip_prefix("/* --- nano\r\n"))
    else {
        return Ok(None);
    };
    let (toml, code) = body
        .split_once("\n--- */")
        .context("unterminated inline manifest")?;
    ensure!(
        code.is_empty() || code.starts_with('\n') || code.starts_with("\r\n"),
        "invalid inline terminator"
    );
    let raw: toml::Table =
        toml::from_str(toml).with_context(|| format!("inline manifest in {}", path.display()))?;
    let mut data = toml::Table::new();
    data.insert("schema".into(), 1.into());
    let mut runtime = toml::Table::new();
    for (k, v) in raw {
        match k.as_str() {
            "dependencies" | "security" => data.insert(k, v),
            "nanojs" | "features" | "os" | "arch" | "targets" => runtime.insert(k, v),
            _ => bail!("unknown inline key {k} in {}", path.display()),
        };
    }
    if !runtime.is_empty() {
        data.insert("runtime".into(), runtime.into());
    }
    let manifest_text = toml::to_string_pretty(&data)?;
    let m = nano(&manifest_text, false)
        .with_context(|| format!("inline manifest in {}", path.display()))?;
    Ok(Some((
        m,
        manifest_text,
        format!(
            "{}{}",
            &source[..source.len() - text.len()],
            code.trim_start_matches(['\r', '\n'])
        ),
    )))
}

pub fn init() -> Result<()> {
    fs::File::create_new("nano.toml")?.write_all(b"schema = 1\n\n[dependencies]\n")?;
    Ok(())
}

pub fn add(dev: bool, alias: Option<&str>, sources: &[String]) -> Result<()> {
    ensure!(
        alias.is_none() || sources.len() == 1,
        "expected one source per alias"
    );
    let mut updates = Vec::new();
    for arg in sources {
        let (name, version) = if let Some((name, _)) = arg.split_once("@workspace:") {
            (name, &arg[name.len() + 1..])
        } else {
            spec::split(arg)
        };
        let key = alias.unwrap_or(name);
        let value = if let Some(range) = version.strip_prefix("workspace:") {
            ensure!(
                !name.is_empty() && !range.is_empty(),
                "expected a workspace package and range"
            );
            spec::valid_npm(name)?;
            match spec::workspace_target(range)? {
                Some((member, range)) => format!("workspace:{member}@{range}"),
                None if alias.is_some() => format!("workspace:{name}@{range}"),
                None => version.into(),
            }
        } else if alias.is_some() {
            if name.contains(':') {
                arg.clone()
            } else {
                format!("npm:{arg}")
            }
        } else {
            version.into()
        };
        spec::parse(key, &Dependency::Range(value.clone()))?;
        updates.push((key.to_owned(), value));
    }
    update_dependencies(dev, &updates, &[])
}

pub fn remove(names: &[String]) -> Result<()> {
    update_dependencies(false, &[], names)
}
fn update_dependencies(dev: bool, updates: &[(String, String)], remove: &[String]) -> Result<()> {
    let project = Path::new("nano.toml");
    if project.exists() {
        let mut m: toml::Table = toml::from_str(&fs::read_to_string(project)?)?;
        let dest = if dev {
            "dev-dependencies"
        } else {
            "dependencies"
        };
        for group in ["dependencies", "dev-dependencies"] {
            if let Some(values) = m.get_mut(group) {
                let values = values.as_table_mut().context("invalid dependencies")?;
                for name in remove {
                    values.remove(name);
                }
                if group != dest {
                    for (key, _) in updates {
                        values.remove(key);
                    }
                }
            }
        }
        for (key, value) in updates {
            m.entry(dest)
                .or_insert(toml::Value::Table(Default::default()))
                .as_table_mut()
                .context("invalid dependencies")?
                .insert(key.clone(), value.clone().into());
        }
        return atomic(project, toml::to_string_pretty(&m)?.as_bytes());
    }
    let path = Path::new("package.json");
    let mut m: serde_json::Map<_, _> = serde_json::from_slice(strip_bom(&fs::read(path)?))?;
    let dest = if dev {
        "devDependencies"
    } else {
        "dependencies"
    };
    for group in ["dependencies", "devDependencies", "optionalDependencies"] {
        if let Some(values) = m.get_mut(group) {
            let values = values.as_object_mut().context("invalid dependencies")?;
            for name in remove {
                values.shift_remove(name);
            }
            if group != dest && group != "optionalDependencies" {
                for (key, _) in updates {
                    values.shift_remove(key);
                }
            }
        }
    }
    for (key, value) in updates {
        m.entry(dest)
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .context("invalid dependencies")?
            .insert(key.clone(), value.clone().into());
    }
    let mut bytes = serde_json::to_vec_pretty(&m)?;
    bytes.push(b'\n');
    npm(&bytes)?;
    atomic(path, &bytes)
}

impl Compiler {
    pub fn compatible(&self, m: &Runtime) -> Result<()> {
        validate(m)?;
        if let Some(version) = m.nanojs.as_deref() {
            ensure!(
                version::matches(version, &semver::Version::parse(&self.version)?)?,
                "incompatible nanojs version"
            )
        }
        for feature in &m.features {
            ensure!(
                self.features.iter().any(|s| feature == s),
                "runtime lacks {feature}"
            )
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_manifests_resolve_npm_ranges_identically() {
        let versions = serde_json::json!({
            "1.0.0": {}, "1.0.9": {}, "1.0.10": {}, "1.1.0-beta.1": {}, "2.0.0": {}
        });
        for (range, expected) in [
            ("^1", "1.0.10"),
            ("1.0.x", "1.0.10"),
            ("1.0.0 - 1.0.9 || ^3", "1.0.9"),
            (" v1.0.0 ", "1.0.0"),
            ("", "2.0.0"),
        ] {
            let json =
                npm(format!(r#"{{"dependencies":{{"pkg":"{range}"}}}}"#).as_bytes()).unwrap();
            let toml = nano(
                &format!("schema = 1\n[dependencies]\npkg = 'npm:pkg@{range}'"),
                true,
            )
            .unwrap();
            for manifest in [json, toml] {
                let (source, constraint) =
                    spec::parse("pkg", &manifest.dependencies["pkg"]).unwrap();
                assert_eq!(source, "npm:pkg");
                let candidates = version::latest_versions(&versions, &constraint).unwrap();
                assert_eq!(candidates[0].to_string(), expected, "{range}");
            }
        }
    }

    #[test]
    fn manifest_fingerprint_preserves_schema_one_locks() {
        let m = nano("schema = 1\n[dependencies]\nz = {path = './z'}\n", true).unwrap();
        assert_eq!(
            m.fingerprint,
            hash(r#"{"dependencies":{"z":{"path":"./z"}},"nano":true,"schema":1}"#)
        );
    }

    #[test]
    fn npm_optional_metadata_is_tolerant() {
        let m = npm("\u{feff}{\"type\":false,\"scripts\":{\"bad\":true,\"ok\":\"echo ok\"},\"bundleDependencies\":true,\"bundledDependencies\":[\"a\"]}".as_bytes()).unwrap();
        assert_eq!(m.package_type, None);
        assert_eq!(m.scripts.len(), 1);
        assert_eq!(m.scripts["ok"], "echo ok");
        assert_eq!(m.bundled_dependencies, serde_json::json!(["a"]));
        let m = npm(br#"{"scripts":false,"type":"module","bundleDependencies":true}"#).unwrap();
        assert_eq!(
            m.package_type,
            Some(nanojs_package_json::PackageType::Module)
        );
        assert!(m.scripts.is_empty());
        assert_eq!(m.bundled_dependencies, true);
    }

    #[test]
    fn toml_parent_override() {
        let m = nano("schema=1\n[package]\nname='parent'", true).unwrap();
        let rules = serde_json::json!({"child":"^1","parent":{"child":"^2"}});
        let root = Manifest {
            overrides: rules,
            ..Default::default()
        };
        let scoped = crate::model::Overrides::new(&root)
            .unwrap()
            .under(&m)
            .unwrap();
        assert_eq!(scoped.range("child"), Some("^2"));
    }

    #[test]
    fn nested_override_scope_and_root_references() {
        use crate::model::Overrides;
        let root=npm(br#"{"dependencies":{"shared":"^2"},"overrides":{"@org/p@^1":{"child":{"nested":"$shared"}},"nested":"^3"}}"#).unwrap();
        let parent = npm(br#"{"name":"@org/p","version":"v1.1.0"}"#).unwrap();
        let child = npm(br#"{"name":"child"}"#).unwrap();
        let rules = Overrides::new(&root).unwrap();
        assert_eq!(
            rules
                .under(&parent)
                .unwrap()
                .under(&child)
                .unwrap()
                .range("nested"),
            Some("^2")
        );
        assert_eq!(rules.under(&child).unwrap().range("nested"), Some("^3"));
        let bad = npm(br#"{"overrides":{"nested":"$missing"}}"#).unwrap();
        assert!(Overrides::new(&bad)
            .err()
            .unwrap()
            .to_string()
            .contains("$missing"));
    }

    #[test]
    fn reports_manifest_and_invalid_field() {
        let dir = tempfile::tempdir().unwrap();
        for (file, document, field) in [
            (
                "package.json",
                r#"{"dependencies":{"invalid":42}}"#,
                "dependencies",
            ),
            ("nano.toml", "schema=1\n[runtime]\nfeatures=42", "features"),
        ] {
            fs::write(dir.path().join(file), document).unwrap();
            let err = load(dir.path()).err().unwrap();
            let message = format!("{err:#}");
            assert!(
                message.contains(file) && message.contains(field),
                "{message}"
            );
        }
    }
}
