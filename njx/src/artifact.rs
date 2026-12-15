//! Cache compiled artifacts and install verified project copies.
use crate::{
    archive,
    compiler::Compiler,
    files,
    resolve::ResolvedPackage,
    toolchain,
    util::{atomic, hash, hex},
    Map,
};
use anyhow::{ensure, Result};
use serde_json::{json, Value as V};
use std::{fs, path::Path};

pub fn compile(
    compiler: &Compiler,
    cache_dir: &Path,
    dir: &Path,
    package: &ResolvedPackage,
    deps: &Map,
) -> Result<(String, V)> {
    let id = &package.id;
    let src = package.source.src.as_str();
    let child = &package.source.manifest;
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
            for name in files.keys() {
                let to = temp.path().join(name);
                fs::create_dir_all(to.parent().unwrap())?;
                let from = dest.join(name);
                if fs::hard_link(&from, &to).is_err() {
                    fs::copy(from, to)?;
                }
            }
            fs::rename(temp.path(), &directory)?;
        }
        ensure!(
            hex(&files::digest(&files::files(&directory)?)) == src,
            "corrupt instance cache for {id}"
        );
    }
    let key = hash(serde_json::to_vec(&json!([
        id,
        src,
        deps,
        compiler.fp,
        toolchain::ESBUILD,
        6
    ]))?);
    let file = format!("{key}.njc");
    let cache = cache_dir.join("njc").join(hex(&compiler.fp)).join(&file);
    if !cache.exists() {
        atomic(&cache, &compiler.assemble(id, &dest, child, &files, deps)?)?;
        let mut perms = cache.metadata()?.permissions();
        perms.set_readonly(true);
        fs::set_permissions(&cache, perms)?;
    }
    let mut bytes = fs::read(&cache)?;
    let signed = archive::attach(&mut bytes)?;
    let sha = hash(&bytes);
    let file = if signed { format!("{sha}.njc") } else { file };
    let target = dir.join(&file);
    if !target.exists() && (signed || fs::hard_link(&cache, &target).is_err()) {
        atomic(&target, &bytes)?;
    }
    ensure!(
        hash(fs::read(&target)?) == sha,
        "stale project archive {file}"
    );

    let mut record = json!({"src_hash":src,"sha256":sha});
    if let Some(instance) = instance {
        record["instance_hash"] = json!(instance);
    }
    Ok((file, record))
}
