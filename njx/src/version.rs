//! Semver matching, candidate ordering and compatible version merging.
use anyhow::{Context, Result};
use semver::Version;
use serde_json::{json, Value as V};
use std::collections::BTreeMap;

pub fn matches(range: &str, v: &Version) -> Result<bool> {
    let range = range.trim();
    if let Ok(exact) = Version::parse(range.trim_start_matches('v')) {
        return Ok(*v == exact);
    }
    Ok(
        node_semver::Range::parse(if range.is_empty() { "*" } else { range })?
            .satisfies(&node_semver::Version::parse(v.to_string())?),
    )
}

pub fn latest_versions(value: &V, range: &str) -> Result<Vec<Version>> {
    let mut candidates = vec![];
    for k in value
        .as_object()
        .context("invalid registry versions")?
        .keys()
    {
        if let Ok(v) = Version::parse(k) {
            if matches(range, &v)? {
                candidates.push(v)
            }
        }
    }
    candidates.sort_by(|a, b| b.cmp(a));
    Ok(candidates)
}
// Git and JSR use minimum version selection for explicit constraints.
pub fn mvs_versions(value: &V, range: &str) -> Result<Vec<Version>> {
    let mut candidates = latest_versions(value, range)?;
    if !matches!(range.trim(), "*" | "") {
        candidates.reverse()
    }
    Ok(candidates)
}
// Only merge versions in the same major when each edge accepts the result.
pub fn unify(lock: &V) -> Result<Option<V>> {
    let mut groups: BTreeMap<(&str, u64), Vec<(Version, &V)>> = BTreeMap::new();
    for p in lock["package"].as_array().unwrap() {
        if let Some(v) = p["version"].as_str() {
            let version = Version::parse(v)?;
            groups
                .entry((p["source"].as_str().unwrap(), version.major))
                .or_default()
                .push((version, p));
        }
    }
    let mut selected = vec![];
    let mut changed = false;
    for mut group in groups.into_values() {
        group.sort_by(|a, b| a.0.cmp(&b.0));
        let (max, p) = group.last().unwrap();
        let mut merged = (*p).clone();
        for (version, other) in &group[..group.len() - 1] {
            if version == max {
                selected.push((*other).clone());
                continue;
            }
            let ranges = other["ranges"].as_array().unwrap();
            if ranges
                .iter()
                .chain(other["peer_ranges"].as_array().into_iter().flatten())
                .all(|r| matches(r.as_str().unwrap(), max).unwrap_or(false))
            {
                merged["ranges"]
                    .as_array_mut()
                    .unwrap()
                    .extend(ranges.clone());
                changed = true;
            } else {
                selected.push((*other).clone())
            }
        }
        selected.push(merged)
    }
    Ok(changed.then(|| json!({"package":selected})))
}

pub fn compatible(v: &Version, peers: &[String]) -> Result<bool> {
    for range in peers {
        if !matches(range, v)? {
            return Ok(false);
        }
    }
    Ok(true)
}

pub fn locked<'a>(
    previous: &'a V,
    source: &str,
    range: &str,
    tag: Option<&str>,
    peers: &[String],
) -> Result<Option<&'a V>> {
    // One npm range can select several versions when sibling peer constraints
    // differ. Start with the highest compatible pin regardless of lock order.
    let mut prior = None;
    let mut best = None;
    for entry in previous["package"].as_array().into_iter().flatten() {
        if entry["source"] != source
            || tag.is_some_and(|t| entry["tag"] != t)
            || (entry["range"] != range
                && !entry["ranges"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|x| x == range)))
        {
            continue;
        }
        let version = Version::parse(
            entry["version"]
                .as_str()
                .context("missing locked version")?,
        )?;
        if compatible(&version, peers)? && best.as_ref().is_none_or(|v| version > *v) {
            prior = Some(entry);
            best = Some(version);
            if !source.starts_with("npm:") {
                break;
            }
        }
    }

    Ok(prior)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spec;
    #[test]
    fn scoped_imports_and_constraints() {
        assert_eq!(spec::split("npm:@scope/pkg"), ("npm:@scope/pkg", "*"));
        assert_eq!(spec::split("jsr:@std/path@^1.0"), ("jsr:@std/path", "^1.0"));
        assert!(matches(">=0.2.0 <0.2.3", &Version::parse("0.2.2").unwrap()).unwrap());
        assert!(!matches("1.0.0", &Version::parse("1.0.1").unwrap()).unwrap());
    }
    #[test]
    fn npm_ranges_and_latest() {
        let version = Version::parse("1.2.3").unwrap();
        for r in ["1.2.0 - 2.3.4", ">= 1.0.0", "v1.2.3", "", "1.2.x"] {
            assert!(matches(r, &version).unwrap(), "{r}")
        }
        let versions_doc = json!({"1.2.0":{},"1.2.3":{},"1.3.0-beta.1":{}});
        for range in ["*", "", ">=0", "^1", "~1.2", "1.2.x", ">=1.2 <2"] {
            assert_eq!(
                latest_versions(&versions_doc, range).unwrap()[0],
                version,
                "{range}"
            );
        }
        assert_eq!(
            latest_versions(&versions_doc, "1.2.0").unwrap()[0].to_string(),
            "1.2.0"
        );
        assert_eq!(
            mvs_versions(&versions_doc, "^1").unwrap()[0].to_string(),
            "1.2.0"
        );
        assert_eq!(mvs_versions(&versions_doc, "*").unwrap()[0], version);
        assert!(spec::parse("owner/repo", &json!("*")).is_err());
        assert!(spec::parse("@owner/repo", &json!("*")).is_ok());
    }
    #[test]
    fn minimum_compatible_versions() {
        let lock = json!({"package":[
        {"source":"npm:a","version":"1.0.0","ranges":["^1"]},
        {"source":"npm:a","version":"1.3.0","ranges":["^1.3"]},
        {"source":"npm:a","version":"2.0.0","ranges":["^2"]}
        ]});
        let selection = unify(&lock).unwrap().unwrap();
        assert_eq!(selection["package"][0]["version"], "1.3.0");
        assert_eq!(selection["package"][1]["version"], "2.0.0");
        assert!(unify(&selection).unwrap().is_none());
    }
}
