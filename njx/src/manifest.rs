//! Project and package manifests, inline metadata and runtime requirements.
use crate::compiler::Compiler;
use crate::spec;
use crate::util::atomic;
use crate::version;
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value as V};
use std::env;
use std::fs;
use std::io::Write;
use std::path::Path;

pub fn load(dir: &Path) -> Result<V> {
    let path = dir.join("nano.toml");
    if !path.exists() {
        return Ok(serde_json::from_slice(
            &fs::read(dir.join("package.json")).context("expected nano.toml or package.json")?,
        )?);
    }
    let mut m: V = toml::from_str(&fs::read_to_string(path)?)?;
    ensure!(m["schema"] == 1, "unsupported nano.toml schema");
    m["nano"] = json!(true);
    Ok(m)
}

pub fn validate(m: &V) -> Result<()> {
    let r = &m["runtime"];

    for key in r["features"].as_array().into_iter().flatten() {
        ensure!(
            matches!(
                key.as_str(),
                Some("node" | "async-io" | "std-api" | "winter-tc" | "wasm" | "wasm-simd")
            ),
            "invalid feature {key}"
        )
    }
    for (key, value) in [
        ("os", env::consts::OS),
        ("arch", env::consts::ARCH),
        ("targets", env!("NJX_TARGET")),
    ] {
        if let Some(a) = r[key].as_array() {
            ensure!(
                a.is_empty() || a.iter().any(|v| v == value),
                "unsupported {key}: {value}"
            )
        }
    }
    Ok(())
}

pub fn inline(path: &Path) -> Result<Option<(V, String)>> {
    let source = fs::read_to_string(path)?;
    let text = source
        .strip_prefix("#!")
        .and_then(|s| s.split_once('\n'))
        .map_or(source.as_str(), |x| x.1);
    let text = text.trim_start_matches(['\n', '\r']);
    let Some(body) = text.strip_prefix("/* --- nano\n") else {
        return Ok(None);
    };
    let (toml, code) = body
        .split_once("\n--- */")
        .context("unterminated inline manifest")?;
    ensure!(
        code.is_empty() || code.starts_with('\n'),
        "invalid inline terminator"
    );
    let raw: V = toml::from_str(toml)?;
    let mut m = json!({"schema":1});
    for (k, v) in raw.as_object().context("invalid inline manifest")? {
        match k.as_str() {
            "dependencies" | "security" => m[k] = v.clone(),
            "nanojs" | "features" | "os" | "arch" | "targets" => m["runtime"][k] = v.clone(),
            _ => bail!("unknown inline key {k}"),
        }
    }
    Ok(Some((
        m,
        format!(
            "{}{}",
            &source[..source.len() - text.len()],
            code.trim_start_matches('\n')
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
        spec::parse(key, &json!(value))?;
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
    pub fn compatible(&self, m: &V) -> Result<()> {
        validate(m)?;
        if let Some(version) = m["runtime"]["nanojs"].as_str() {
            ensure!(
                version::matches(version, &semver::Version::parse(&self.version)?)?,
                "incompatible nanojs version"
            )
        }
        for feature in m["runtime"]["features"].as_array().into_iter().flatten() {
            ensure!(
                self.features.iter().any(|s| feature == s),
                "runtime lacks {feature}"
            )
        }

        Ok(())
    }
}
