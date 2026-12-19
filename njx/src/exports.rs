//! Resolve package entry points, conditions, wildcard exports and private imports.
use crate::model::Manifest;
use anyhow::{bail, Result};
use nanojs_package_json::{legacy, pattern_key, resolve_exports, resolve_imports, Error, Target};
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
            if let Some(path) = path.strip_prefix("./").filter(|p| p.contains('*')) {
                for name in ids.keys() {
                    if let Some(candidate) = pattern_key(key, path, name) {
                        out.insert(candidate);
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
        }
        if mode == "require" {
            for ext in legacy::EXTENSIONS {
                for (k, &i) in ids {
                    if let Some(stem) = k.strip_suffix(ext) {
                        out.entry(format!("./{stem}")).or_insert(i);
                    }
                }
            }
            for ext in legacy::EXTENSIONS {
                let suffix = format!("/index{ext}");
                for (k, &i) in ids {
                    if let Some(dir) = k.strip_suffix(&suffix) {
                        out.entry(format!("./{dir}")).or_insert(i);
                        out.entry(format!("./{dir}/")).or_insert(i);
                    }
                }
            }
        }
        if let Some(i) = legacy::entry("", m.main.as_deref(), |path| ids.get(path).copied())? {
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
    fn inverse_patterns_discard_illegal_captures_and_match_repeated_stars() {
        let m: Manifest = serde_json::from_value(json!({
            "imports":{"#*":"./src*.js", "#twice/*":"./*/*.js"},
            "exports":{"./*":"./*.js","./twice/*":"./*/*.js"}
        }))
        .unwrap();
        let ids = BTreeMap::from([
            ("node_modules/index.js".into(), 0),
            ("src/foo.js".into(), 1),
            ("src.js".into(), 2),
            ("srcbar.js".into(), 3),
            ("test/test.js".into(), 4),
            ("other/test.js".into(), 5),
        ]);
        let map = exports(&m, &ids, "import").unwrap();
        assert_eq!(map["#bar"], 3);
        assert_eq!(map["#twice/test"], 4);
        assert_eq!(map["./twice/test"], 4);
        for key in ["#", "#/foo", "./node_modules/index", "#twice/other"] {
            assert!(!map.contains_key(key));
        }
        let invalid: Manifest =
            serde_json::from_value(json!({"exports":{"./bad":"./../x"}})).unwrap();
        assert!(exports(&invalid, &ids, "import").is_err());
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
