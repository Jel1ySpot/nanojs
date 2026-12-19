//! Assemble NJC v2 modules, file tables, dependency routes and signature blocks.
use crate::model::{Bin, Manifest};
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

// Extensionless npm assets are common. Only compile declared entry points and
// scripts with a JavaScript interpreter instead of guessing from UTF-8 alone.
fn extensionless_script(m: &Manifest, name: &str, bytes: &[u8]) -> bool {
    if Path::new(name).extension().is_some() {
        return false;
    }
    fn points_to(key: &str, value: &serde_json::Value, name: &str, bytes: &[u8]) -> bool {
        use serde_json::Value;
        match value {
            Value::String(s) => s.strip_prefix("./").is_some_and(|path| {
                if path == name {
                    return true;
                }
                if nanojs_package_json::pattern_key(key, path, name).is_none() {
                    return false;
                }
                let Ok(text) = std::str::from_utf8(bytes) else {
                    return false;
                };
                if text.contains('\0') {
                    return false;
                }
                // A package-wide wildcard also exposes assets. Require module
                // syntax in this case. Explicit paths and narrower patterns
                // can still name scripts with only side effects.
                if path == "*" {
                    let analysis = cjs_exports::scan(text);
                    return analysis.module_syntax || analysis.common;
                }
                true
            }),
            Value::Array(items) => items.iter().any(|v| points_to(key, v, name, bytes)),
            Value::Object(map) => map.iter().any(|(k, v)| {
                let pattern = if k.starts_with(['.', '#']) {
                    k.as_str()
                } else {
                    key
                };
                points_to(pattern, v, name, bytes)
            }),
            _ => false,
        }
    }
    let matches = |path: &String| path.trim_start_matches("./") == name;
    if m.main.as_ref().is_some_and(matches)
        || m.exports
            .as_ref()
            .is_some_and(|v| points_to(".", v, name, bytes))
        || points_to("", &m.imports, name, bytes)
        || match &m.bin {
            Some(Bin::Path(path)) => matches(path),
            Some(Bin::Commands(cmds)) => cmds.values().any(|v| {
                matches(match v {
                    crate::model::BinEntry::Path(s) => s,
                    crate::model::BinEntry::Target(t) => &t.entry,
                })
            }),
            None => false,
        }
    {
        return true;
    }
    let Some(script) = bytes.strip_prefix(b"#!") else {
        return false;
    };
    let line = script.split(|&c| c == b'\n').next().unwrap_or_default();
    std::str::from_utf8(line).is_ok_and(|s| {
        s.split_ascii_whitespace()
            .any(|word| matches!(word.rsplit('/').next(), Some("node" | "nodejs" | "nanojs")))
    })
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
            if name.ends_with("package.json")
                && (m.nano && name == "package.json"
                    || name
                        .strip_suffix("/package.json")
                        .is_some_and(|p| files.contains_key(&format!("{p}/nano.toml"))))
            {
                continue;
            }
            let p = dir.join(name);
            let (kind, data) = if embed.iter().any(|pat| pat.matches(name)) {
                (4, bytes.clone())
            } else if p.extension().is_some_and(|ext| ext == "json") {
                (2, nanojs_package_json::strip_bom(bytes).to_vec())
            } else if js(name) || (npm && extensionless_script(m, name, bytes)) {
                if npm && name.ends_with(".ts") && files.contains_key(&name.replace(".ts", ".js")) {
                    continue;
                }
                let needs_transform = js(name)
                    && (!name.ends_with("js")
                        || name.ends_with(".jsx")
                        || id == "root"
                            && (m.build.minify
                                || !m.build.define.is_empty()
                                || !m.build.sourcemap.is_null() && m.build.sourcemap != false));
                let ty = if needs_transform {
                    Some(nanojs_package_json::PackageType::Module)
                } else if matches!(p.extension().and_then(|x| x.to_str()), Some("js") | None) {
                    package_type(files, name)?
                } else {
                    None
                };
                let compiled = (|| -> Result<_> {
                    std::str::from_utf8(bytes)?;
                    let transformed;
                    let src = if needs_transform {
                        let defaults = Default::default();
                        transformed =
                            transform(&p, false, if id == "root" { &m.build } else { &defaults })?;
                        &transformed
                    } else {
                        bytes
                    };
                    let source = std::str::from_utf8(src)?;
                    let cjs =
                        nanojs::engine::determine_js_format(&p, source, ty) == nanojs::Format::Cjs;
                    self.compile(src, cjs).map(|bytes| (u8::from(cjs), bytes))
                })();
                match compiled {
                    Ok(result) => result,
                    // npm tarballs may contain intentionally invalid sources. Preserve
                    // parser errors for the exact file, including dynamic requires.
                    Err(err)
                        if npm && (err.is::<CompileError>() || err.is::<std::str::Utf8Error>()) =>
                    {
                        (3, format!("{id}/{name}: {err}").into_bytes())
                    }
                    Err(err) => return Err(err).with_context(|| format!("compiling {id}/{name}")),
                }
            } else if npm {
                (archive::DISK_FILE, Vec::new())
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

fn package_type(files: &Files, name: &str) -> Result<Option<nanojs_package_json::PackageType>> {
    for dir in Path::new(name).ancestors().skip(1) {
        let nano = dir.join("nano.toml");
        if files.contains_key(nanojs_format::archive_path(&nano).unwrap().as_ref()) {
            return Ok(None);
        }
        let manifest = dir.join("package.json");
        if let Some(bytes) = files.get(nanojs_format::archive_path(&manifest).unwrap().as_ref()) {
            return Ok(nanojs_package_json::PackageJson::parse(bytes)
                .with_context(|| manifest.display().to_string())?
                .package_type);
        }
    }
    Ok(None)
}

#[cfg(test)]
#[test]
fn extensionless_entries_and_assets() {
    let m: Manifest = serde_json::from_value(serde_json::json!({
        "main":"./entry",
        "exports":{".":{"import":"./module","require":"./entry"},"./*":"./bin/*"},
        "imports":{"#alias":"./helper"},
        "bin":{"tool":"bin/tool"}
    }))
    .unwrap();
    for name in ["entry", "module", "helper", "bin/tool", "bin/other"] {
        assert!(extensionless_script(&m, name, b""));
    }
    assert!(extensionless_script(&m, "cli", b"#!/usr/bin/env node\n"));
    assert!(!extensionless_script(&m, "setup", b"#!/bin/sh\n"));
    for name in ["README", "LICENSE", ".eslintrc", ".js", "js", "data/notes"] {
        assert!(!js(name));
        assert!(!extensionless_script(&m, name, b"ordinary text"));
    }
}

#[cfg(test)]
#[test]
fn package_wide_exports_do_not_classify_all_assets_as_scripts() {
    let m: Manifest = serde_json::from_value(serde_json::json!({
        "exports":{"./*":"./*"}, "imports":{"#*":"./*"},
        "bin":"./entry"
    }))
    .unwrap();
    for (file, bytes) in [
        ("README", b"ordinary text".as_slice()),
        ("LICENSE", b"Permission is hereby granted"),
        ("icon", b"\x89PNG"),
        ("image", b"module.exports=42\0"),
        (".eslintrc", b"{}"),
    ] {
        assert!(!extensionless_script(&m, file, bytes), "{file}");
    }
    for (file, bytes) in [
        ("entry", b"doSomething()".as_slice()),
        ("bin/tool", b"#!/usr/bin/env node\n"),
        ("helper", b"module.exports=42"),
        ("component", b"export default 42"),
    ] {
        assert!(extensionless_script(&m, file, bytes), "{file}");
    }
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
