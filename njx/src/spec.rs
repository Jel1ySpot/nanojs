//! Package names, source specifiers and platform filters.
use crate::util::safe;
use anyhow::{ensure, Context, Result};
use serde_json::Value as V;
use std::env;

pub fn split(s: &str) -> (&str, &str) {
    match s.rsplit_once('@') {
        Some((n, v)) if !n.is_empty() && !n.ends_with(':') => (n, v),
        _ => (s, "*"),
    }
}

pub fn parse(k: &str, v: &V) -> Result<(String, String)> {
    if !k.contains(':') {
        valid_npm(k)?
    }
    if let Some(git) = v["git"].as_str() {
        ensure!(
            v.get("version").is_none() || v.get("tag").is_none(),
            "choose version or tag"
        );
        return Ok((
            format!("git:{git}"),
            v["version"]
                .as_str()
                .or(v["tag"].as_str())
                .context("missing git version")?
                .trim_start_matches('v')
                .into(),
        ));
    }
    let s = v.as_str().unwrap_or("*");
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

pub fn platform_matches(m: &V) -> bool {
    [
        (
            "os",
            match env::consts::OS {
                "macos" => "darwin",
                os => os,
            },
        ),
        (
            "cpu",
            match env::consts::ARCH {
                "x86_64" => "x64",
                "aarch64" => "arm64",
                c => c,
            },
        ),
    ]
    .into_iter()
    .all(|(k, value)| {
        m[k].as_array().is_none_or(|a| {
            !a.iter().any(|x| x == &format!("!{value}"))
                && (a
                    .iter()
                    .all(|x| x.as_str().is_some_and(|s| s.starts_with('!')))
                    || a.iter().any(|x| x == value))
        })
    })
}
