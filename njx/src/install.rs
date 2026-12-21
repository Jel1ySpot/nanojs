//! Install Git applications from a tag. Only --prebuilt consumes executable assets.
use crate::{
    bins,
    cli::SyncOptions,
    manifest,
    model::{Dependency, Security},
    project::Project,
    provenance,
    registry::{self, git},
    setup, spec, transport,
    util::{atomic, hash, output, safe},
    version,
};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

pub fn install(package: &str, options: SyncOptions, prebuilt: bool, upgrade: bool) -> Result<()> {
    if upgrade && package == "njx" {
        ensure!(
            !prebuilt && !options.no_cooldown,
            "package options do not apply to njx self-upgrades"
        );
        return crate::update::run();
    }
    let bin = setup::bin_dir()?;
    fs::create_dir_all(&bin)?;
    let stage = tempfile::tempdir_in(&bin)?;
    stage_commands(package, options, prebuilt, upgrade, stage.path())?;
    publish_commands(stage.path(), &bin, upgrade)
}

fn publish_commands(stage: &Path, bin: &Path, upgrade: bool) -> Result<()> {
    // Finish building and validating every command before replacing any of them.
    let mut commands = Vec::new();
    for entry in fs::read_dir(stage)? {
        let entry = entry?;
        let dest = bin.join(entry.file_name());
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        ensure!(entry.file_type()?.is_file(), "invalid command {name}");
        ensure!(
            !matches!(name.as_str(), "njx" | "njx.cmd" | "njx.exe"),
            "reserved njx launcher"
        );
        match fs::symlink_metadata(&dest) {
            Ok(metadata) => {
                ensure!(upgrade, "{} already exists", dest.display());
                ensure!(
                    metadata.is_file()
                        && !["nanojs", "esbuild", "tsgo"]
                            .iter()
                            .any(|tool| name == crate::toolchain::executable_name(tool)),
                    "refusing to replace {}",
                    dest.display()
                );
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
        commands.push((tempfile::TempPath::try_from_path(entry.path())?, dest));
    }
    for (command, dest) in commands {
        if upgrade {
            command.persist(&dest)?;
        } else {
            command.persist_noclobber(&dest)?;
        }
        println!("{}", dest.display());
    }
    Ok(())
}

#[test]
fn dangling_command_is_never_replaced() -> Result<()> {
    let bin = tempfile::tempdir()?;
    let dest = bin.path().join("hello");
    #[cfg(unix)]
    std::os::unix::fs::symlink("missing", &dest)?;
    #[cfg(windows)]
    if let Err(err) = std::os::windows::fs::symlink_file("missing", &dest) {
        if err.raw_os_error() == Some(1314) {
            eprintln!("creating symlinks requires Windows Developer Mode or symlink privileges");
            return Ok(());
        }
        return Err(err.into());
    }
    for (upgrade, message) in [(false, "already exists"), (true, "refusing to replace")] {
        let stage = tempfile::tempdir_in(bin.path())?;
        fs::write(stage.path().join("hello"), b"new")?;
        let err = publish_commands(stage.path(), bin.path(), upgrade).unwrap_err();
        assert!(err.to_string().contains(message), "{err}");
        assert_eq!(fs::read_link(&dest)?, Path::new("missing"));
    }
    Ok(())
}

fn stage_commands(
    package: &str,
    options: SyncOptions,
    prebuilt: bool,
    upgrade: bool,
    out: &Path,
) -> Result<()> {
    let (project, name) = Project::install(package)?;
    let mut security = project.root.security.clone();
    if project.isolated.is_some() && Path::new("nano.toml").exists() {
        security = Project::current()?.root.security;
    }
    if options.no_cooldown {
        security.cooldown = None
    }
    let dep = project
        .active_manifest()
        .effective_dependencies(true)
        .find(|(k, _, _)| k.as_str() == name);
    if let Some((key, dep, _)) = dep {
        let (source, range) = spec::parse(key, dep)?;
        if let Some(repo) = source
            .strip_prefix("git:")
            .filter(|_| !project.root.replace.contains_key(&source))
        {
            ensure!(
                security.allow_sources.as_ref().is_none_or(|a| a
                    .iter()
                    .any(|v| v == "git" || v == "gh" && repo.starts_with("github.com/"))),
                "disallowed Git source"
            );
            let explicit = match dep {
                Dependency::Git { tag, .. } => tag.as_deref(),
                _ => None,
            };
            if prebuilt {
                ensure!(
                    !options.frozen,
                    "--prebuilt requires release metadata and cannot use --frozen"
                );
                return binary(repo, &source, &range, explicit, &security, out);
            }
            // Frozen projects and attestation policies use the locked, verified source archive.
            if !options.frozen && !security.require_attestation && !git::is_snapshot(&range) {
                return tagged(repo, &source, &range, explicit, security, options, out);
            }
        }
    }
    ensure!(!prebuilt, "--prebuilt requires a Git repository");
    bins::execute(
        || {
            let (mut project, _) = Project::install(package)?;
            project.root.security = security.clone();
            if upgrade && project.lock.is_some() {
                // Use the project's constraints and other pins, but keep the
                // installed command independent of the project's lock and index.
                if name != "." {
                    project.refresh = project.refresh_package(name)?;
                }
                let tmp = tempfile::tempdir()?;
                project.dir = tmp.path().join("deps/locked");
                project.read_only = true;
                project.isolated = Some(tmp);
            }
            Ok(project)
        },
        name,
        None,
        options,
        Some(out),
    )
}

fn tagged(
    repo: &str,
    source: &str,
    range: &str,
    explicit: Option<&str>,
    security: Security,
    options: SyncOptions,
    out: &Path,
) -> Result<()> {
    let git_dir = tempfile::tempdir()?;
    output(
        Command::new("git")
            .args(["clone", "--bare", "--filter=blob:none", "--"])
            .arg(format!("https://{repo}"))
            .arg(git_dir.path()),
    )?;
    let git = |args: &[&str]| output(Command::new("git").current_dir(git_dir.path()).args(args));
    let tags = String::from_utf8(git(&["tag", "--list"])?)?;
    let mut versions = json!({});
    let mut formats = vec!["v{version}".to_owned(), "{version}".into()];
    if let Ok(bytes) = git(&["show", "HEAD:nano.toml"]) {
        let head: toml::Table = toml::from_str(std::str::from_utf8(&bytes)?)?;
        if let Some(pattern) = head
            .get("release")
            .and_then(|r| r.get("tag_format"))
            .and_then(|x| x.as_str())
        {
            formats.insert(0, pattern.into());
        }
    }
    for pattern in formats.iter().rev() {
        let Some((prefix, suffix)) = pattern.split_once("{version}") else {
            continue;
        };
        for tag in tags.lines() {
            if let Some(v) = tag
                .strip_prefix(prefix)
                .and_then(|v| v.strip_suffix(suffix))
            {
                if semver::Version::parse(v).is_ok()
                    && versions[v].as_str().is_none_or(|s| Some(s) != explicit)
                {
                    versions[v] = json!(tag);
                }
            }
        }
    }
    let mut notice = Value::Null;
    if let Some(latest) = version::latest_versions(&versions, "*")?.first() {
        let tag = versions[latest.to_string()].as_str().unwrap();
        let text = git(&["show", &format!("refs/tags/{tag}:nano.toml")])?;
        let data: toml::Table = toml::from_str(std::str::from_utf8(&text)?)?;
        notice = json!(data.get("package"));
    }
    for version in version::latest_versions(&versions, range)? {
        if git::withdrawn(&notice, &version)? {
            continue;
        }
        let v = version.to_string();
        let tag = versions[&v].as_str().unwrap();
        if explicit.is_some_and(|t| t != tag) {
            continue;
        }
        let reference = format!("refs/tags/{tag}^{{commit}}");
        let stamp = String::from_utf8(git(&["show", "-s", "--format=%cI", &reference])?)?;
        if !registry::check_age(&security, source, Some(stamp.trim()))? {
            continue;
        }
        let tmp = tempfile::tempdir()?;
        transport::unpack(
            &git(&["archive", "--format=tar", &reference])?[..],
            tmp.path(),
            false,
        )?;
        let m = manifest::load(tmp.path())?;
        ensure!(
            m.package.repository.as_deref() == Some(source)
                && m.package.version.as_deref() == Some(&v)
                && (m.release.tag(&v) == tag || m.release.tag_format.is_none() && tag == v),
            "Git tag package identity mismatch"
        );
        if manifest::validate(&m.runtime).is_err() {
            continue;
        }
        for (_, dep, _) in m.effective_dependencies(false) {
            ensure!(
                !matches!(dep, Dependency::Path { .. } | Dependency::Workspace { .. })
                    && !matches!(dep,Dependency::Range(s) if s.starts_with("file:") || s.starts_with("workspace:")),
                "remote path dependency"
            );
        }
        let mut m = m;
        m.security = security;
        return bins::execute(
            || Project::tagged(tmp.path(), m.clone()),
            ".",
            None,
            options,
            Some(out),
        );
    }
    anyhow::bail!("no eligible Git tag for {source}@{range}")
}

fn binary(
    repo: &str,
    source: &str,
    range: &str,
    tag: Option<&str>,
    security: &Security,
    out: &Path,
) -> Result<()> {
    let releases = git::releases(repo, tag)?;
    let target = env!("NJX_TARGET");
    let mut notice = Value::Null;
    let mut versions = version::latest_versions(&releases, range)?;
    if let Some(latest) = version::latest_versions(&releases, "*")?.first() {
        if versions.first() != Some(latest) {
            versions.insert(0, latest.clone())
        }
    }
    for version in versions {
        let v = version.to_string();
        let tag = releases[&v]["tag"].as_str().context("missing tag")?;
        let url = git::release_url(repo, &releases, &v);
        let fetch = |suffix: &str, file: &str| {
            transport::get(
                &format!("git/{repo}/@v/{v}.{suffix}"),
                &format!("{url}/{file}"),
            )
        };
        let raw = fetch("json", "nano-release.json")?;
        let doc: Value = serde_json::from_slice(&raw)?;
        ensure!(
            git::identity(&doc, source) && doc["version"] == v && doc["tag"] == tag,
            "release identity mismatch"
        );
        let tmp = tempfile::tempdir()?;
        let proof = tmp.path();
        let signed = security.require_attestation
            || doc["provenance"] == true
            || doc.get("attestation").is_some()
            || releases[&v]["signed"] == true;
        let identity = repo.strip_suffix(".git").context("invalid repository")?;
        let ts = if signed {
            atomic(&proof.join("nano-release.json"), &raw)?;
            atomic(
                &proof.join("provenance.intoto.jsonl"),
                &fetch("intoto.jsonl", "provenance.intoto.jsonl")?,
            )?;
            Some(provenance::metadata(security, identity, tag, &doc, proof)?)
        } else {
            doc["published_at"].as_str().map(str::to_owned)
        };
        if notice.is_null() && version.pre.is_empty() {
            notice = doc.clone()
        }
        if !version::matches(range, &version)?
            || git::withdrawn(&notice, &version)?
            || !registry::check_age(security, source, ts.as_deref())?
        {
            continue;
        }
        let item = &doc["binaries"][target];
        if item.is_null() {
            continue;
        }
        let file = item["file"].as_str().context("missing binary archive")?;
        ensure!(
            safe(file)
                && !file.contains('/')
                && file
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+._-".contains(&b)),
            "invalid binary archive"
        );
        let bytes = fetch(file, file)?;
        ensure!(item["sha256"] == hash(&bytes), "binary integrity mismatch");
        if signed {
            atomic(&proof.join(file), &bytes)?;
            provenance::artifact(security, identity, tag, &doc, proof, file)?;
        }
        return crate::distribution::extract(file, &bytes, &item["commands"], out);
    }
    anyhow::bail!("no eligible prebuilt binary for {target}")
}
