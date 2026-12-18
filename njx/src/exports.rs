//! Resolve package entry points, conditions, wildcard exports and private imports.
use crate::model::{Manifest, Target};
use crate::util::safe;
use anyhow::{bail, ensure, Context, Result};
use std::collections::BTreeMap;

fn select<'a>(v: &'a Target, mode: &str) -> Option<&'a str> {
    match v {
        Target::Path(p) => Some(p),
        Target::Map(map) => ["nanojs", "node", mode, "default"]
            .iter()
            .find_map(|k| map.get(*k).and_then(|x| select(x, mode))),
        Target::Alternatives(a) => a.iter().find_map(|x| select(x, mode)),
        Target::Blocked | Target::Missing => None,
    }
}

pub fn exports(
    m: &Manifest,
    ids: &BTreeMap<String, usize>,
    mode: &str,
) -> Result<BTreeMap<String, usize>> {
    let mut out = BTreeMap::new();
    // Private keys occupy a disjoint namespace from public "." and "./..." keys.
    for (key, value) in &m.imports {
        if key.starts_with('#') && key.len() > 1 && !key.starts_with("#/") && !key.contains('\0') {
            if let Some(path) = select(value, mode).and_then(|v| v.strip_prefix("./")) {
                if let Some(&id) = ids.get(path) {
                    out.insert(key.clone(), id);
                }
            }
        }
    }
    let e = &m.exports;
    if !m.nano && matches!(e, Target::Missing) {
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
    }
    let entries = match e {
        Target::Map(o) if o.keys().any(|k| k.starts_with('.')) => {
            o.iter().map(|(k, v)| (k.as_str(), v)).collect()
        }
        _ => vec![(".", e)],
    };
    let mut entries: Vec<_> = entries;
    entries.sort_by_key(|(k, _)| (!k.contains('*'), k.len()));
    for (k, v) in entries {
        // Legacy npm folder mappings are ignored by modern Node.
        if !m.nano && k.ends_with('/') {
            continue;
        }
        ensure!(
            k == "." || k.strip_prefix("./").is_some_and(safe),
            "invalid export {k}"
        );
        let Some(path) = select(v, mode) else {
            if matches!(v, Target::Blocked) {
                let pat = glob::Pattern::new(k)?;
                out.retain(|key, _| !pat.matches(key));
            }
            continue;
        };
        let path = path
            .strip_prefix("./")
            .context("export must start with ./")?;
        ensure!(safe(path), "invalid export path");
        if let Some((a, b)) = path.split_once('*') {
            for (name, i) in ids {
                if let Some(x) = name.strip_prefix(a).and_then(|s| s.strip_suffix(b)) {
                    out.insert(k.replace('*', x), *i);
                }
            }
        } else if let Some(i) = ids.get(path) {
            out.insert(k.into(), *i);
        } else if m.nano {
            bail!("missing export {path}")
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
