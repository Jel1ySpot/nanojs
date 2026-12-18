//! Project and package manifests, inline metadata and runtime requirements.
use crate::compiler::Compiler;
use crate::model::{Dependency, Manifest, Runtime};
use crate::spec;
use crate::util::atomic;
use crate::util::hash;
use crate::version;
use anyhow::{bail, ensure, Context, Result};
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
    let mut raw: serde_json::Map<_, _> = serde_json::from_slice(bytes)?;
    let fingerprint = hash(serde_json::to_vec(&raw)?);
    // npm allows arbitrary metadata under keys used by nano.toml.
    raw.retain(|key, _| {
        matches!(
            key.as_str(),
            "name"
                | "version"
                | "main"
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
    m.fingerprint = fingerprint;
    Ok(m)
}

fn nano(text: &str, from_file: bool) -> Result<Manifest> {
    let mut m: Manifest = toml::from_str(text)?;
    ensure!(m.schema == Some(1), "unsupported nano.toml schema");
    let mut raw: toml::Table = toml::from_str(text)?;
    if from_file {
        raw.insert("nano".into(), true.into());
    }
    m.nano = from_file;
    m.fingerprint = hash(serde_json::to_vec(&raw)?);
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
    let project = Path::new("nano.toml");
    let mut m: toml::Table = toml::from_str(&fs::read_to_string(project)?)?;
    for arg in sources {
        let (name, version) = spec::split(arg);
        let key = alias.unwrap_or(name);
        let value = if alias.is_some() {
            if name.contains(':') {
                arg.clone()
            } else {
                format!("npm:{arg}")
            }
        } else {
            version.into()
        };
        spec::parse(key, &Dependency::Range(value.clone()))?;
        m.entry(if dev {
            "dev-dependencies"
        } else {
            "dependencies"
        })
        .or_insert(toml::Value::Table(Default::default()))
        .as_table_mut()
        .context("invalid dependencies")?
        .insert(key.into(), value.into());
    }
    atomic(project, toml::to_string_pretty(&m)?.as_bytes())?;

    Ok(())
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
