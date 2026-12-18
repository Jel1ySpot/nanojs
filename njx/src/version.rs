//! Semver matching, candidate ordering and compatible version merging.
use crate::lockfile::{Lock, LockedPackage};
use anyhow::{Context, Result};
use semver::Version;
use serde_json::Value as V;
use std::collections::BTreeMap;

/// Both manifest formats use npm ranges. Keep exact pins (including build
/// metadata) distinct so peer resolution cannot replace them.
pub enum Requirement {
    Exact(Version),
    Range(node_semver::Range),
}

impl Requirement {
    pub fn parse(range: &str) -> Result<Self> {
        let range = range.trim();
        if let Ok(exact) = Version::parse(range.trim_start_matches('v')) {
            return Ok(Self::Exact(exact));
        }
        let range = if range.is_empty() { "*" } else { range };
        Ok(Self::Range(node_semver::Range::parse(range)?))
    }

    fn accepts(&self, v: &Version) -> Result<bool> {
        match self {
            Self::Exact(exact) => Ok(v == exact),
            Self::Range(range) => Ok(range.satisfies(&node_semver::Version::parse(v.to_string())?)),
        }
    }
}

pub fn matches(range: &str, v: &Version) -> Result<bool> {
    Requirement::parse(range)?.accepts(v)
}

pub fn latest_versions(value: &V, range: &str) -> Result<Vec<Version>> {
    let requirement = Requirement::parse(range)?;
    let mut candidates = vec![];
    for k in value
        .as_object()
        .context("invalid registry versions")?
        .keys()
    {
        if let Ok(v) = Version::parse(k) {
            if requirement.accepts(&v)? {
                candidates.push(v)
            }
        }
    }
    candidates.sort_by(|a, b| b.cmp(a));
    Ok(candidates)
}

// Only merge versions in the same major when each edge accepts the result.
pub fn unify(lock: &[LockedPackage]) -> Result<Option<Vec<LockedPackage>>> {
    let mut groups: BTreeMap<(&str, u64), Vec<(Version, &LockedPackage)>> = BTreeMap::new();
    for p in lock {
        if let Some(v) = p.version.as_deref() {
            let version = Version::parse(v)?;
            groups
                .entry((p.source.as_str(), version.major))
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
            if other
                .ranges
                .iter()
                .chain(&other.peer_ranges)
                .all(|r| matches(r, max).unwrap_or(false))
            {
                merged.ranges.extend(other.ranges.clone());
                changed = true;
            } else {
                selected.push((*other).clone())
            }
        }
        selected.push(merged)
    }
    Ok(changed.then_some(selected))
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
    previous: &'a Lock,
    source: &str,
    range: &str,
    tag: Option<&str>,
    peers: &[String],
) -> Result<Option<&'a LockedPackage>> {
    // Start with the highest compatible pin regardless of lock order.
    let mut prior = None;
    let mut best = None;
    for entry in &previous.package {
        if entry.source != source
            || tag.is_some_and(|t| entry.tag.as_deref() != Some(t))
            || (entry.range.as_deref() != Some(range) && !entry.ranges.iter().any(|x| x == range))
        {
            continue;
        }
        let version = Version::parse(entry.version.as_deref().context("missing locked version")?)?;
        if compatible(&version, peers)? && best.as_ref().is_none_or(|v| version > *v) {
            prior = Some(entry);
            best = Some(version);
        }
    }

    Ok(prior)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::Dependency, spec};
    use serde_json::json;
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
        assert!(spec::parse("owner/repo", &Dependency::Range("*".into())).is_err());
        assert!(spec::parse("@owner/repo", &Dependency::Range("*".into())).is_ok());
    }
    #[test]
    fn highest_compatible_pin_is_independent_of_source_and_lock_order() {
        for source in ["npm:pkg", "git:example.org/pkg.git", "jsr:@test/pkg"] {
            let mut lock = Lock::default();
            for version in ["1.0.0", "1.2.0", "1.1.0"] {
                lock.package.push(LockedPackage {
                    source: source.into(),
                    version: Some(version.into()),
                    range: Some("^1".into()),
                    ..Default::default()
                });
            }
            for _ in 0..2 {
                let pin = locked(&lock, source, "^1", None, &[]).unwrap().unwrap();
                assert_eq!(pin.version.as_deref(), Some("1.2.0"));
                lock.package.reverse();
            }
        }
    }
    #[test]
    fn merge_compatible_versions_within_each_major() {
        let lock =
            [("1.0.0", "^1"), ("1.3.0", "^1.3"), ("2.0.0", "^2")].map(|(v, r)| LockedPackage {
                source: "npm:a".into(),
                version: Some(v.into()),
                ranges: vec![r.into()],
                ..Default::default()
            });
        let selection = unify(&lock).unwrap().unwrap();
        assert_eq!(selection[0].version.as_deref(), Some("1.3.0"));
        assert_eq!(selection[1].version.as_deref(), Some("2.0.0"));
        assert!(unify(&selection).unwrap().is_none());
    }
}
