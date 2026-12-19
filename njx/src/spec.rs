//! Package names, source specifiers and platform filters.
use crate::model::Dependency;
use crate::util::safe;
use anyhow::{ensure, Context, Result};
use std::env;

pub fn split(s: &str) -> (&str, &str) {
    match s.rsplit_once('@') {
        Some((n, v)) if !n.is_empty() && !n.ends_with(':') => (n, v),
        _ => (s, "*"),
    }
}

/// A leading @ begins a scope. Only a subsequent @ separates its range.
pub fn workspace_target(spec: &str) -> Result<Option<(&str, &str)>> {
    let pair = match spec.rsplit_once('@') {
        Some(("", _)) if spec.starts_with('@') && spec.contains('/') => (spec, "*"),
        Some((name, range)) if !name.is_empty() && !range.is_empty() => (name, range),
        Some(_) => anyhow::bail!("invalid workspace target {spec}"),
        None => return Ok(None),
    };
    valid_npm(pair.0)?;
    ensure!(
        !pair.0.trim_start_matches('@').contains('@'),
        "invalid workspace target {spec}"
    );
    Ok(Some(pair))
}

/// Separate the workspace member locator from the semver constraint. The
/// shorthand operators select the local member regardless of its version.
pub fn workspace_range<'a>(key: &'a str, spec: &'a str) -> Result<(&'a str, &'a str)> {
    let (member, range) = workspace_target(spec)?.unwrap_or((key, spec));
    Ok((
        member,
        if matches!(range, "^" | "~") {
            "*"
        } else {
            range
        },
    ))
}

/// Only semver constraints participate in version-qualified leaf overrides.
/// An unversioned tag, path or Git locator can still match a plain key.
pub fn requested_range(key: &str, spec: &str) -> Result<Option<node_semver::Range>> {
    let range = if let Some(value) = spec.strip_prefix("workspace:") {
        workspace_range(key, value)?.1
    } else if spec.starts_with("npm:") || spec.starts_with("jsr:") {
        split(spec).1
    } else if spec.contains(':') {
        return Ok(None);
    } else {
        spec
    };
    let range = range.trim();
    if range.is_empty() || matches!(range, "^" | "~" | "*") {
        return Ok(Some(node_semver::Range::any()));
    }
    Ok(node_semver::Range::parse(range).ok())
}

/// The Git identity shared by locks, releases and provenance.
pub fn repository(s: &str) -> Result<String> {
    let github = s.strip_prefix("gh:").or_else(|| s.strip_prefix("github:"));
    let (host, path) = if let Some(path) = github {
        ("github.com", path)
    } else {
        let repo = if let Some(repo) = s.strip_prefix("git:") {
            ensure!(repo.ends_with(".git"), "expected .git repository suffix");
            repo
        } else {
            s.strip_prefix("https://")
                .context("expected gh:, github:, git: or https:// repository")?
        };
        repo.split_once('/').context("missing repository path")?
    };
    let path = path.strip_suffix(".git").unwrap_or(path);
    ensure!(
        host.split('.')
            .all(|part| !part.is_empty()
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
            && safe(path)
            && path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b))
            && (!host.eq_ignore_ascii_case("github.com") || path.split('/').count() == 2),
        "invalid repository {s}"
    );
    Ok(format!("git:{}/{path}.git", host.to_ascii_lowercase()))
}

pub fn locator(s: &str) -> bool {
    ["git:", "gh:", "github:", "https://"]
        .iter()
        .any(|prefix| s.starts_with(prefix))
}

pub fn parse(k: &str, v: &Dependency) -> Result<(String, String)> {
    if !k.contains(':') {
        valid_npm(k)?
    }
    let s = match v {
        Dependency::Git { git, tag, version } => {
            ensure!(version.is_none() || tag.is_none(), "choose version or tag");
            let version = version
                .as_deref()
                .or(tag.as_deref())
                .context("missing git version")?;
            return Ok((
                repository(&format!("git:{git}"))?,
                version.strip_prefix('v').unwrap_or(version).into(),
            ));
        }
        Dependency::Range(s) | Dependency::Source { source: s, .. } => s.as_str(),
        _ => "*",
    };
    if locator(s) {
        let (repo, range) = split(s);
        return Ok((repository(repo)?, range.into()));
    }
    if locator(k) {
        return Ok((repository(k)?, s.into()));
    }
    if s.starts_with("npm:") || s.starts_with("jsr:") {
        let (n, r) = split(s);
        return Ok((n.into(), r.into()));
    }
    Ok((
        if k.contains(':') {
            k.into()
        } else {
            format!("npm:{k}")
        },
        s.into(),
    ))
}

pub fn valid_npm(k: &str) -> Result<()> {
    ensure!(
        safe(k)
            && if k.starts_with('@') {
                k.split_once('/')
                    .is_some_and(|(a, b)| a.len() > 1 && !b.contains('/'))
            } else {
                !k.contains('/')
            },
        "invalid npm name {k}"
    );
    Ok(())
}

pub fn npm_platform() -> (&'static str, &'static str) {
    let os = match env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    let cpu = match env::consts::ARCH {
        "x86_64" => "x64",
        "x86" => "ia32",
        "aarch64" => "arm64",
        cpu => cpu,
    };
    (os, cpu)
}

pub fn platform_matches(os: &[String], cpu: &[String]) -> bool {
    let (host_os, host_cpu) = npm_platform();
    [(os, host_os), (cpu, host_cpu)]
        .into_iter()
        .all(|(a, value)| {
            a.is_empty()
                || (!a.iter().any(|x| x == &format!("!{value}"))
                    && (a.iter().all(|x| x.starts_with('!')) || a.iter().any(|x| x == value)))
        })
}

#[cfg(all(test, windows))]
#[test]
fn npm_windows_filters() {
    assert!(platform_matches(&["win32".into()], &[]));
    assert!(!platform_matches(&["!win32".into()], &[]));
    assert!(!platform_matches(&["windows".into()], &[]));
    assert!(!platform_matches(&["win32".into()], &["unknown".into()]));
}
