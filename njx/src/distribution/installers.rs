//! Emit standalone installers with pinned artifact URLs and SHA-256 digests.
use crate::{model::Manifest, Map};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};

pub(super) fn generate(m: &Manifest, doc: &Value) -> Result<Map> {
    let mut files = Map::new();
    let opts = &m.release.installers;
    if opts["shell"] != true
        && opts["powershell"] != true
        && opts["scoop"].is_null()
        && opts["homebrew"].is_null()
    {
        return Ok(files);
    }
    let repo = doc["repository"]
        .as_str()
        .and_then(|s| s.strip_prefix("git:github.com/"))
        .and_then(|s| s.strip_suffix(".git"))
        .context("installers require a GitHub repository")?;
    let tag = doc["tag"].as_str().unwrap();
    let base = format!("https://github.com/{repo}/releases/download/{tag}");
    let name = doc["package"].as_str().unwrap();
    let version = doc["version"].as_str().unwrap();
    let mut unix = String::new();
    let mut windows = String::new();
    let mut scoop = json!({});
    let mut brew = String::new();
    let mut commands = vec![];
    for (target, item) in doc["binaries"].as_object().context("missing binaries")? {
        let file = item["file"].as_str().unwrap();
        let sha = item["sha256"].as_str().unwrap();
        let url = format!("{base}/{file}");
        commands = serde_json::from_value::<Vec<String>>(item["commands"].clone())?;
        let (arch, cpu, scoop_key) = match target.split('-').next().unwrap() {
            "x86_64" => ("x86_64", "X64", "64bit"),
            "aarch64" => ("arm64", "Arm64", "arm64"),
            "i686" => ("i686", "X86", "32bit"),
            _ => continue,
        };
        if target.ends_with("-pc-windows-msvc") {
            windows.push_str(&format!(
                "  '{cpu}' {{ $file = '{file}'; $sha = '{sha}' }}\n"
            ));
            scoop[scoop_key] = json!({"url":url,"hash":sha});
        } else {
            let (os, block) = if target.ends_with("-apple-darwin") {
                ("Darwin", "macos")
            } else if target.ends_with("-unknown-linux-gnu") {
                ("Linux", "linux")
            } else {
                continue;
            };
            unix.push_str(&format!("  {os}-{arch}) file='{file}'; sha='{sha}' ;;\n"));
            if arch != "i686" {
                let cpu = if arch == "arm64" { "arm" } else { "intel" };
                brew.push_str(&format!("  on_{block} do\n    on_{cpu} do\n      url \"{url}\"\n      sha256 \"{sha}\"\n    end\n  end\n"));
            }
        }
    }
    if opts["shell"] == true {
        ensure!(
            !unix.is_empty(),
            "shell installer requires a Linux GNU or macOS binary"
        );
        files.insert(
            "install.sh".into(),
            include_str!("install.sh")
                .replace("@CASES@", &unix)
                .replace("@BASE@", &base)
                .replace("@BINS@", &commands.join(" ")),
        );
    }
    let exes: Vec<_> = commands.iter().map(|s| format!("{s}.exe")).collect();
    if opts["powershell"] == true {
        ensure!(
            !windows.is_empty(),
            "PowerShell installer requires a Windows MSVC binary"
        );
        files.insert(
            "install.ps1".into(),
            include_str!("install.ps1")
                .replace("@CASES@", &windows)
                .replace("@BASE@", &base)
                .replace("@BINS@", &exes.join("','")),
        );
    }
    if let Some(config) = opts["scoop"].as_object() {
        ensure!(!windows.is_empty(), "Scoop requires a Windows MSVC binary");
        let package = config.get("name").and_then(Value::as_str).unwrap_or(name);
        let data = json!({"version":version,"homepage":format!("https://github.com/{repo}"),"architecture":scoop,"bin":exes});
        files.insert(
            format!("{package}.json"),
            serde_json::to_string_pretty(&data)?,
        );
    }
    if let Some(config) = opts["homebrew"].as_object() {
        ensure!(
            !brew.is_empty(),
            "Homebrew requires an x86_64 or aarch64 Unix binary"
        );
        let formula = config
            .get("formula")
            .and_then(Value::as_str)
            .unwrap_or(name);
        let class: String = formula
            .split(['-', '_', '.'])
            .filter(|s| !s.is_empty())
            .map(|s| format!("{}{}", s[..1].to_uppercase(), &s[1..]))
            .collect();
        ensure!(
            class.starts_with(|c: char| c.is_ascii_uppercase()),
            "invalid Homebrew formula name"
        );
        files.insert(format!("{formula}.rb"),format!("class {class} < Formula\n  homepage \"https://github.com/{repo}\"\n  version \"{version}\"\n{brew}  def install\n    bin.install %w[{}]\n  end\nend\n",commands.join(" ")));
    }
    ensure!(
        !files.contains_key("nano-release.json"),
        "installer conflicts with release manifest"
    );
    Ok(files)
}
