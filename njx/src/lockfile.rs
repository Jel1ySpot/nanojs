//! Pin toolchains and resolved dependency edges, enforce frozen locks and persist changes.
use crate::{
    compiler::Compiler,
    project::Project,
    resolve::Resolution,
    toolchain,
    util::{atomic, hash},
};
use anyhow::{ensure, Result};
use serde_json::{json, Value as V};
use std::{fs, path::Path};

pub fn read(path: Option<&Path>, frozen: bool) -> Result<V> {
    if let Some(path) = path.filter(|p| p.exists()) {
        return Ok(toml::from_str(&fs::read_to_string(path)?)?);
    }
    ensure!(!frozen, "missing lockfile");
    Ok(V::Null)
}

pub fn toolchains(
    compiler: &Compiler,
    release: Option<String>,
    previous: &V,
    frozen: bool,
) -> Result<V> {
    let mut tools = json!({"nanojs":compiler.version});
    if let Some(tag) = release {
        let commit = fs::read_to_string(compiler.bin.with_file_name(".commit"))?;
        if previous["toolchain"]["release"] == tag {
            ensure!(
                previous["toolchain"]["commit"] == commit,
                "runtime tag now points at a different commit"
            );
        }
        tools["release"] = json!(tag);
        tools["commit"] = json!(commit);
    }
    if !frozen || previous["toolchain"].get("esbuild").is_some() {
        tools["esbuild"] = json!(toolchain::ESBUILD);
        tools["tsgo"] = json!(toolchain::TSGO);
    }
    Ok(tools)
}

pub fn snapshot(project: &Project, tools: &V, resolved: &Resolution) -> Result<V> {
    let ws = &project.workspace;
    let mut lock = json!({"schema":1,"toolchain":tools,"manifest":hash(project.root.to_string()),
        "package":[],"root":{"dependencies":resolved.projects[&ws.root]}});
    for (name, (path, m)) in &ws.members {
        lock["workspace"][name] = json!({"path":path.strip_prefix(&ws.root)?,
            "manifest":hash(m.to_string()),"dependencies":resolved.projects[path]});
    }
    for p in &resolved.packages {
        let mut meta = p.meta.clone();
        meta["deps"] = json!(p.deps);
        lock["package"].as_array_mut().unwrap().push(meta);
    }
    Ok(lock)
}

pub fn save(path: Option<&Path>, lock: &V) -> Result<()> {
    if let Some(path) = path {
        atomic(path, toml::to_string_pretty(lock)?.as_bytes())?;
    }
    Ok(())
}
