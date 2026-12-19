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
            return Ok((format!("git:{git}"), version.trim_start_matches('v').into()));
        }
        Dependency::Range(s) => s.as_str(),
        _ => "*",
    };
    if s.starts_with("npm:") || s.starts_with("git:") || s.starts_with("jsr:") {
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
