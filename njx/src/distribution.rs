//! Assemble per-host binary archives and a GitHub release directory.
use crate::{
    bins, files, manifest,
    model::Manifest,
    pack,
    project::Project,
    transport,
    util::{atomic, hash, output, safe},
};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Cursor, Read, Write},
    path::Path,
    process::Command,
};

mod installers;

const HOST: &str = env!("NJX_TARGET");

pub fn release(out: &Path, binary_only: bool, archives: Option<&Path>) -> Result<()> {
    let m = manifest::load(Path::new("."))?;
    ensure!(m.package.publish != Some(false), "package.publish is false");
    let name = m.package.name.as_deref().context("missing package.name")?;
    let version = m
        .package
        .version
        .as_deref()
        .context("missing package.version")?;
    let repo = m
        .package
        .repository
        .as_deref()
        .context("missing package.repository")?;
    let release = &m.release;
    let targets: Vec<String> = if release.binaries["targets"].is_null() {
        vec![HOST.into()]
    } else {
        serde_json::from_value(release.binaries["targets"].clone())?
    };
    let commands: Vec<_> = bins::entries(&m)?.into_keys().collect();
    let mut checksums = BTreeMap::new();
    let mut binaries = json!({});
    ensure!(
        !out.exists() || out.read_dir()?.next().is_none(),
        "release output directory must be empty"
    );
    fs::create_dir_all(out)?;
    if binary_only || release.includes("binaries") {
        ensure!(!commands.is_empty(), "binary release requires bin");
        ensure!(
            !binary_only || targets.iter().any(|s| s == HOST),
            "host {HOST} outside release targets"
        );
        for target in targets {
            if binary_only && target != HOST {
                continue;
            }
            ensure!(
                target
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b)),
                "invalid release target"
            );
            let (platform, default) = if target.contains("-windows-") {
                ("windows", "zip")
            } else {
                ("unix", "tar.gz")
            };
            let format = release.binaries["archive"][platform]
                .as_str()
                .unwrap_or(default);
            let file = format!("{name}-{version}-{target}.{format}");
            let bytes = if let Some(dir) = archives.filter(|dir| dir.join(&file).is_file()) {
                fs::read(dir.join(&file))?
            } else {
                ensure!(target==HOST,"build {file} on {target} with njx release --binary-only and collect with --archives");
                build(&m, format)?
            };
            let digest = hash(&bytes);
            binaries[&target] =
                json!({"file":file,"sha256":digest,"size":bytes.len(),"commands":commands});
            atomic(&out.join(&file), &bytes)?;
            checksums.insert(file, digest);
        }
    }
    if binary_only {
        return Ok(());
    }
    let mut meta = if release.includes("njp") {
        let doc = pack::pack(out)?;
        checksums.insert(
            doc["archive"]["file"].as_str().unwrap().to_owned(),
            doc["archive"]["sha256"].as_str().unwrap().to_owned(),
        );
        doc
    } else {
        pack::metadata(&m, repo, name, version)?
    };
    meta["binaries"] = binaries;
    meta["github"] = release.github.clone();
    meta["provenance"] = json!(release.provenance.unwrap_or(true));
    for (file, data) in installers::generate(&m, &meta)? {
        checksums.insert(file.clone(), hash(&data));
        atomic(&out.join(file), data.as_bytes())?;
    }
    if release.includes("checksums") {
        let text: String = checksums
            .iter()
            .map(|(file, sha)| format!("{sha}  {file}\n"))
            .collect();
        atomic(&out.join("SHA256SUMS.txt"), text.as_bytes())?;
    }
    atomic(
        &out.join("nano-release.json"),
        &serde_json::to_vec_pretty(&meta)?,
    )
}

fn build(m: &Manifest, format: &str) -> Result<Vec<u8>> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    bins::execute(Project::current, ".", None, Default::default(), Some(dir))?;
    let mut tree = files::files(dir)?;
    let executables: BTreeSet<_> = tree.keys().cloned().collect();
    let sources = files::files(Path::new("."))?;
    for pattern in files::patterns(&m.release.extra_files)? {
        let mut found = false;
        for (path, data) in sources.iter().filter(|(path, _)| pattern.matches(path)) {
            ensure!(
                !executables.contains(path),
                "extra file conflicts with {path}"
            );
            tree.insert(path.clone(), data.clone());
            found = true;
        }
        ensure!(found, "no files match {pattern}");
    }
    for (name, target) in bins::entries(m)? {
        let exe = dir.join(crate::toolchain::executable_name(&name));
        let resource = |spec: &Value, shell: &str| -> Result<Vec<u8>> {
            if let Some(path) = spec.as_str() {
                return sources
                    .get(path.strip_prefix("./").context("invalid resource path")?)
                    .cloned()
                    .with_context(|| format!("missing {path}"));
            }
            let argv: Vec<String> = serde_json::from_value(spec["generate"].clone())?;
            output(Command::new(&exe).args(argv.iter().map(|s| s.replace("{shell}", shell))))
        };
        let completions = &target.completions;
        if let Some(map) = completions.as_object() {
            let generated = map.contains_key("generate");
            let shells: Vec<String> = if generated {
                serde_json::from_value(map.get("shells").cloned().unwrap_or(json!([
                    "bash",
                    "zsh",
                    "fish",
                    "powershell"
                ])))?
            } else {
                map.keys().cloned().collect()
            };
            for shell in shells {
                let data = resource(if generated { completions } else { &map[&shell] }, &shell)?;
                tree.insert(format!("completions/{name}.{shell}"), data);
            }
        }
        if !target.man.is_null() {
            let section = target.man["section"].as_u64().unwrap_or(1);
            tree.insert(
                format!("man/man{section}/{name}.{section}"),
                resource(&target.man, "")?,
            );
        }
    }
    archive(format, &tree, &executables)
}

fn archive(format: &str, tree: &files::Files, executables: &BTreeSet<String>) -> Result<Vec<u8>> {
    let mode = |name: &str| {
        if executables.contains(name) {
            0o755
        } else {
            0o644
        }
    };
    if format == "zip" {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (file, bytes) in tree {
            zip.start_file(
                file,
                zip::write::SimpleFileOptions::default().unix_permissions(mode(file)),
            )?;
            zip.write_all(bytes)?;
        }
        return Ok(zip.finish()?.into_inner());
    }
    let mut tar = tar::Builder::new(Vec::new());
    for (file, bytes) in tree {
        let mut h = tar::Header::new_gnu();
        h.set_mode(mode(file));
        h.set_size(bytes.len() as u64);
        h.set_cksum();
        tar.append_data(&mut h, file, &bytes[..])?;
    }
    let bytes = tar.into_inner()?;
    match format {
        "tar.zst" => Ok(zstd::encode_all(&bytes[..], 9)?),
        "tar.gz" => {
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            gz.write_all(&bytes)?;
            Ok(gz.finish()?)
        }
        _ => bail!("unsupported archive {format}"),
    }
}

#[cfg(test)]
#[test]
fn only_declared_commands_are_installed() -> Result<()> {
    let exe = crate::toolchain::executable_name("demo");
    let mut files = files::Files::new();
    files.insert(exe.clone(), b"command".to_vec());
    files.insert("man/man1/demo.1".into(), b"manual".to_vec());
    for format in ["zip", "tar.gz", "tar.zst"] {
        let out = tempfile::tempdir()?;
        let file = format!("demo.{format}");
        let bytes = archive(format, &files, &BTreeSet::from([exe.clone()]))?;
        assert!(extract(&file, &bytes, &json!(["../outside"]), out.path()).is_err());
        extract(&file, &bytes, &json!(["demo"]), out.path())?;
        assert_eq!(fs::read(out.path().join(&exe))?, b"command");
        assert!(!out.path().join("man").exists());
        assert!(extract(&file, &bytes, &json!(["demo"]), out.path()).is_err());
    }
    Ok(())
}

// Only install named top-level executables, never run downloaded installers.
pub fn extract(file: &str, bytes: &[u8], commands: &Value, out: &Path) -> Result<()> {
    let commands: Vec<String> = serde_json::from_value(commands.clone())?;
    ensure!(!commands.is_empty(), "no commands in release");
    let mut names = BTreeSet::new();
    for command in commands {
        ensure!(
            safe(&command)
                && command.starts_with(|c: char| c.is_ascii_alphanumeric())
                && command
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
            "invalid release command"
        );
        ensure!(
            names.insert(crate::toolchain::executable_name(&command)),
            "duplicate release command"
        );
    }
    fs::create_dir_all(out)?;
    let tmp = tempfile::tempdir_in(out)?;
    if file.ends_with(".zip") {
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes))?;
        for i in 0..zip.len() {
            let mut f = zip.by_index(i)?;
            if names.contains(f.name()) {
                ensure!(f.is_file() && !f.is_symlink(), "invalid command entry");
                let mut dest = fs::File::create_new(tmp.path().join(f.name()))?;
                std::io::copy(&mut f, &mut dest)?;
            }
        }
    } else {
        let reader: Box<dyn Read + '_> = if file.ends_with(".tar.gz") {
            Box::new(flate2::read::GzDecoder::new(bytes))
        } else if file.ends_with(".tar.zst") {
            Box::new(zstd::Decoder::new(bytes)?)
        } else {
            bail!("unsupported release archive")
        };
        transport::unpack(reader, tmp.path(), false)?;
    }
    for name in &names {
        let path = tmp.path().join(name);
        ensure!(
            path.is_file() && !out.join(name).exists(),
            "missing or already installed command {name}"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
        }
    }
    for name in names {
        let dest = out.join(&name);
        fs::hard_link(tmp.path().join(name), &dest)?;
        println!("{}", dest.display());
    }
    Ok(())
}
