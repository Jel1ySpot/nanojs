//! Resolve package entry points, conditions, wildcard exports and private imports.
use crate::model::Manifest;
use anyhow::{bail, Result};
use nanojs_package_json::{resolve_exports, resolve_imports, Error, Target};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

// Invert path patterns only to enumerate possible public names. Resolve each
// name again against the complete map so exclusions and precedence still apply.
fn candidates(key: &str, value: &Value, ids: &BTreeMap<String, usize>, out: &mut BTreeSet<String>) {
    if !key.contains('*') {
        out.insert(key.to_owned());
        return;
    }
    match value {
        Value::Object(m) => {
            for v in m.values() {
                candidates(key, v, ids, out)
            }
        }
        Value::Array(a) => {
            for v in a {
                candidates(key, v, ids, out)
            }
        }
        Value::String(path) => {
            if let Some((a, b)) = path.strip_prefix("./").and_then(|s| s.split_once('*')) {
                for name in ids.keys() {
                    if let Some(part) = name.strip_prefix(a).and_then(|x| x.strip_suffix(b)) {
                        out.insert(key.replace('*', part));
                    }
                }
            }
        }
        _ => {}
    }
}

pub fn exports(
    m: &Manifest,
    ids: &BTreeMap<String, usize>,
    mode: &str,
) -> Result<BTreeMap<String, usize>> {
    let mut out = BTreeMap::new();
    let conditions = ["nanojs", "node", "module-sync", "node-addons", mode];
    let mut keys = BTreeSet::new();
    nanojs_package_json::validate(m.exports.as_ref(), Some(&m.imports))?;
    if let Some(map) = m.imports.as_object() {
        for (k, v) in map {
            candidates(k, v, ids, &mut keys)
        }
    }
    for key in keys {
        match resolve_imports(&m.imports, &key, &conditions) {
            Ok(Target::Local(path)) => {
                if let Some(id) = ids.get(&path) {
                    out.insert(key, *id);
                }
            }
            Ok(Target::External(_)) | Err(Error::Undefined) => {}
            Err(err) => return Err(err.into()),
        }
    }
    let Some(e) = &m.exports else {
        if m.nano {
            return Ok(out);
        }
        for (k, &i) in ids {
            out.insert(format!("./{k}"), i);
            if let Some((stem, "js" | "json" | "node" | "mjs" | "cjs")) = k.rsplit_once('.') {
                out.entry(format!("./{stem}")).or_insert(i);
            }
        }
        // Legacy directory imports search index files after exact and
        // extensionless matches. Preserve the existing file precedence.
        for suffix in [
            "/index.js",
            "/index.json",
            "/index.node",
            "/index.cjs",
            "/index.mjs",
        ] {
            for (k, &i) in ids {
                if let Some(dir) = k.strip_suffix(suffix) {
                    out.entry(format!("./{dir}")).or_insert(i);
                    out.entry(format!("./{dir}/")).or_insert(i);
                }
            }
        }
        let main = m
            .main
            .as_deref()
            .unwrap_or("index.js")
            .trim_start_matches("./");
        if let Some(i) = out
            .get(&format!("./{main}"))
            .copied()
            .or_else(|| ids.get("index.js").copied())
        {
            out.insert(".".into(), i);
        }
        return Ok(out);
    };
    let mut keys = BTreeSet::new();
    if let Some(map) = e
        .as_object()
        .filter(|m| m.keys().any(|k| k.starts_with('.')))
    {
        for (key, value) in map {
            if !key.ends_with('/') {
                candidates(key, value, ids, &mut keys)
            }
        }
    } else {
        keys.insert(".".into());
    }
    for key in keys {
        match resolve_exports(e, &key, &conditions) {
            Ok(path) => {
                if let Some(id) = ids.get(&path) {
                    out.insert(key, *id);
                } else if m.nano {
                    bail!("missing export {path}")
                }
            }
            Err(Error::NotExported) => {}
            Err(err) => return Err(err.into()),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn directory_entry_points() {
        let m: Manifest = serde_json::from_value(json!({"main":"./source"})).unwrap();
        let ids = BTreeMap::from([
            ("source/index.js".into(), 0),
            ("source/foo.js".into(), 1),
            ("source/foo/index.js".into(), 2),
        ]);
        let map = exports(&m, &ids, "require").unwrap();
        assert_eq!(map["."], 0);
        assert_eq!(map["./source/foo"], 1);
        assert_eq!(map["./source/foo/"], 2);
    }
    #[test]
    fn conditional_exports_and_exclusions() {
        let m:Manifest = serde_json::from_value(json!({"exports":{".":{"require":"./a.cjs","import":"./a.js"},"./*":"./*.js","./private":null}})).unwrap();
        let ids = BTreeMap::from([
            ("private.js".to_owned(), 0),
            ("a.cjs".into(), 1),
            ("a.js".into(), 2),
        ]);
        let esm = exports(&m, &ids, "import").unwrap();
        assert_eq!(esm["."], 2);
        assert_eq!(esm["./a"], 2);
        assert!(!esm.contains_key("./private"));
        assert_eq!(exports(&m, &ids, "require").unwrap()["."], 1);
    }
}
