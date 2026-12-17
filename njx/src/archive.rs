//! Assemble NJC v2 modules, file tables, dependency routes and signature blocks.
use crate::model::Manifest;
use crate::{
    compiler::{transform, CompileError, Compiler},
    exports::exports,
    files::{digest, js, patterns, Files},
    util::hash,
    Map,
};
use anyhow::{Context, Result};
use nanojs::cjs_exports;
use nanojs_format::{archive, signatures};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
};

// Resolve relative requires inside the archive, independently of host path syntax.
fn relative_key(parent: &str, spec: &str) -> Option<String> {
    if !matches!(spec.split('/').next(), Some("." | "..")) {
        return None;
    }
    let mut parts: Vec<_> = parent.split('/').collect();
    parts.pop();
    for part in spec.split('/') {
        match part {
            "" | "." => (),
            ".." => {
                parts.pop()?;
            }
            path => parts.push(path),
        }
    }
    Some(parts.join("/"))
}

fn named_exports(files: &Files, entry: &str) -> String {
    let mut names = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut pending = vec![entry.to_owned()];
    while let Some(name) = pending.pop() {
        if !seen.insert(name.clone()) {
            continue;
        }
        let Some(source) = files.get(&name).and_then(|b| std::str::from_utf8(b).ok()) else {
            continue;
        };
        let exports = cjs_exports::scan(source);
        names.extend(exports.names);
        for spec in exports.reexports {
            let Some(key) = relative_key(&name, spec) else {
                continue;
            };
            for suffix in ["", ".js", ".cjs", "/index.js", "/index.cjs"] {
                let suffix = if key.is_empty() {
                    suffix.trim_start_matches('/')
                } else {
                    suffix
                };
                let path = format!("{key}{suffix}");
                if files.contains_key(&path) {
                    pending.push(path);
                    break;
                }
            }
        }
    }
    names.into_iter().collect::<Vec<_>>().join(",")
}

impl Compiler {
    pub fn assemble(
        &self,
        id: &str,
        dir: &Path,
        m: &Manifest,
        files: &Files,
        deps: &Map,
    ) -> Result<Vec<u8>> {
        let embed = patterns(&m.assets.embed)?;
        let mut payload = BTreeMap::new();
        let npm = !m.nano;
        for (name, bytes) in files {
            let p = dir.join(name);
            let (kind, data) = if embed.iter().any(|pat| pat.matches(name)) {
                (4, bytes.clone())
            } else if name.ends_with(".json") {
                (2, bytes.clone())
            } else if npm && name.ends_with(".node") {
                // Keep the route resolvable without embedding or executing native code.
                (
                    3,
                    format!("nanojs does not support native addons: {id}/{name}").into_bytes(),
                )
            } else if js(name) {
                if npm && name.ends_with(".ts") && files.contains_key(&name.replace(".ts", ".js")) {
                    continue;
                }
                let mode = if npm && name.ends_with(".js") {
                    commonjs(files, name)?
                } else {
                    Some(name.ends_with(".cjs"))
                };
                let transformed;
                let src = if !name.ends_with("js") || name.ends_with(".jsx") {
                    transformed = transform(&p, false)?;
                    &transformed
                } else {
                    bytes
                };
                // Let QuickJS disambiguate untyped .js files without executing them.
                let cjs = mode.unwrap_or(true);
                let compiled = self
                    .compile(src, cjs)
                    .map(|bytes| (u8::from(cjs), bytes))
                    .or_else(|err| {
                        if mode.is_some() || !err.is::<CompileError>() {
                            return Err(err);
                        }
                        self.compile(src, false)
                            .map(|bytes| (0, bytes))
                            .map_err(|other| {
                                if other.is::<CompileError>() {
                                    err
                                } else {
                                    other
                                }
                            })
                    });
                match compiled {
                    Ok(result) => result,
                    // npm tarballs may contain intentionally invalid sources. Preserve
                    // parser errors for the exact file, including dynamic requires.
                    Err(err) if npm && err.is::<CompileError>() => {
                        (3, format!("{id}/{name}: {err}").into_bytes())
                    }
                    Err(err) => return Err(err).with_context(|| format!("compiling {id}/{name}")),
                }
            } else {
                continue;
            };
            payload.insert(name.clone(), (kind, data));
        }
        let ids: BTreeMap<_, _> = payload
            .keys()
            .enumerate()
            .map(|(i, k)| (k.clone(), i))
            .collect();
        let esm = exports(m, &ids, "import")?;
        let cjs = exports(m, &ids, "require")?;
        let names = payload
            .iter()
            .filter(|(_, (kind, _))| *kind == 1)
            .map(|(name, _)| (name.clone(), named_exports(files, name)))
            .collect();
        archive::encode(
            &self.fp,
            archive::Input {
                id,
                digest: digest(files),
                deps,
                exports: [esm, cjs],
                payload,
                names,
            },
        )
        .map_err(anyhow::Error::msg)
        .with_context(|| format!("assembling {id}"))
    }
}
// Detached records are keyed by the full digest of the unsigned NJC.
pub fn attach(bytes: &mut Vec<u8>) -> Result<bool> {
    let Some(dir) = env::var_os("NJX_SIGNATURE_DIR") else {
        return Ok(false);
    };
    let path = PathBuf::from(dir).join(format!("{}.sig", hash(&*bytes)));
    let block = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    signatures::append(bytes, block)
        .map_err(anyhow::Error::msg)
        .with_context(|| format!("reading signatures {}", path.display()))?;
    Ok(true)
}

fn commonjs(files: &Files, name: &str) -> Result<Option<bool>> {
    for dir in Path::new(name).ancestors().skip(1) {
        let manifest = dir.join("package.json");
        if let Some(bytes) = files.get(nanojs_format::archive_path(&manifest).unwrap().as_ref()) {
            #[derive(serde::Deserialize)]
            struct PackageType {
                r#type: Option<String>,
            }
            let package: PackageType = serde_json::from_slice(bytes)
                .with_context(|| format!("{}.type", dir.join("package.json").display()))?;
            return Ok(match package.r#type.as_deref() {
                Some("module") => Some(false),
                Some("commonjs") => Some(true),
                _ => None,
            });
        }
    }
    Ok(None)
}

#[cfg(test)]
#[test]
fn nested_commonjs_reexports() {
    let files = Files::from([
        (
            "dist/main.cjs".into(),
            b"module.exports = require('./sub')".to_vec(),
        ),
        (
            "dist/sub/index.js".into(),
            b"module.exports = require('../value')".to_vec(),
        ),
        ("dist/value.js".into(), b"exports.answer = 42".to_vec()),
    ]);
    assert_eq!(named_exports(&files, "dist/main.cjs"), "answer");
    assert_eq!(relative_key("dist/main.cjs", "../../outside"), None);
}
