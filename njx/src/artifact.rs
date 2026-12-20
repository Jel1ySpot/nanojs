//! Cache compiled artifacts and install verified project copies.
use crate::{
    archive,
    compiler::Compiler,
    files,
    progress::Progress,
    resolve::ResolvedPackage,
    toolchain,
    util::{atomic, hash, hex},
    Map,
};
use anyhow::{ensure, Result};
use nanojs_format::index::Package;
use std::{fs, path::Path};

pub fn compile(
    compiler: &Compiler,
    cache_dir: &Path,
    dir: &Path,
    package: &ResolvedPackage,
    deps: &Map,
    progress: &mut Progress,
) -> Result<(String, Package)> {
    let id = &package.id;
    let src = package.source.src.as_str();
    let child = &package.source.manifest;
    let name = if id.starts_with("path:") {
        child
            .package
            .name
            .as_ref()
            .or(child.name.as_ref())
            .unwrap_or(&package.meta.source)
    } else {
        id
    };
    progress.package("Installing", name);
    let instance = (package.hash != src).then_some(&package.hash);
    let dest = cache_dir.join("src").join(&src[..16]);
    let files = files::files(&dest)?;
    ensure!(
        hex(&files::digest(&files)) == src,
        "changed source cache for {id}"
    );
    if let Some(instance) = instance {
        // Give each module instance its own __dirname, including disk assets.
        let directory = cache_dir.join("src").join(&instance[..16]);
        if !directory.exists() {
            let temp = tempfile::tempdir_in(cache_dir.join("src"))?;
            for (name, bytes) in &files {
                let to = temp.path().join(name);
                fs::create_dir_all(to.parent().unwrap())?;
                if !crate::cache::try_link(&dest.join(name), &to) {
                    fs::write(&to, bytes)?;
                    #[cfg(not(windows))]
                    crate::cache::protect_copy(&to, &dest.join(name))?;
                }
            }
            fs::rename(temp.path(), &directory)?;
        }
        ensure!(
            hex(&files::digest(&files::files(&directory)?)) == src,
            "corrupt instance cache for {id}"
        );
    }
    let key = hash(serde_json::to_vec(&(
        id,
        src,
        deps,
        compiler.fp,
        toolchain::ESBUILD,
        15, // Distinguish extensionless scripts from assets under wildcard exports.
    ))?);
    let file = format!("{key}.njc");
    let cache = cache_dir.join("njc").join(hex(&compiler.fp)).join(&file);
    if !cache.exists() {
        progress.compiling(name);
        atomic(&cache, &compiler.assemble(id, &dest, child, &files, deps)?)?;
        #[cfg(not(windows))]
        crate::cache::protect(&cache)?;
    }
    let mut bytes = fs::read(&cache)?;
    let signed = archive::attach(&mut bytes)?;
    let sha = hash(&bytes);
    let file = if signed { format!("{sha}.njc") } else { file };
    let target = dir.join(&file);
    if !target.exists() && (signed || !crate::cache::try_link(&cache, &target)) {
        atomic(&target, &bytes)?;
    }
    ensure!(
        hash(fs::read(&target)?) == sha,
        "stale project archive {file}"
    );

    let record = Package {
        src_hash: src.into(),
        sha256: Some(sha),
        instance_hash: instance.cloned(),
    };
    Ok((file, record))
}
