//! Present each locked package's own dependency routes to esbuild without
//! mutating the shared source cache or using the project's node_modules.
use crate::files;
use crate::files::files;
use crate::manifest::load;
use crate::toolchain::tool;
use crate::util::{atomic, output, safe};
use crate::{compiler::Metafile, graph::Graph};
use anyhow::{ensure, Result};
use serde_json::json;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;

pub fn bundle(
    g: &Graph,
    cwd: &Path,
    path: &Path,
    graph: &Metafile,
    temp: &Path,
) -> Result<Vec<u8>> {
    let root = temp.join("project");
    for name in graph.inputs.keys() {
        let source = dunce::canonicalize(cwd.join(name))?;
        let dest = root.join(source.strip_prefix(cwd)?);
        atomic(&dest, &fs::read(source)?)?;
    }
    if g.root.nano && cwd.join("nano.toml").is_file() {
        let scope = nanojs_package_json::nano_scope(&fs::read_to_string(cwd.join("nano.toml"))?)?;
        atomic(&root.join("package.json"), &serde_json::to_vec(&scope)?)?;
    }
    let entry = root.join(dunce::canonicalize(path)?.strip_prefix(cwd)?);
    let mut pending = vec![(root.clone(), g.index.root_deps.clone())];
    let mut visited = BTreeSet::new();
    while let Some((dir, deps)) = pending.pop() {
        let mut paths = std::collections::BTreeMap::new();
        for (key, file) in deps {
            let source = g.source(&file)?;
            let dest = temp.join(&file);
            let m = load(&source)?;
            if visited.insert(file.clone()) {
                for (name, bytes) in files(&source)? {
                    if matches!(name.as_str(), "tsconfig.json" | "jsconfig.json") {
                        continue;
                    }
                    atomic(&dest.join(name), &bytes)?;
                }
                if m.nano {
                    let scope = nanojs_package_json::nano_scope(&fs::read_to_string(
                        source.join("nano.toml"),
                    )?)?;
                    atomic(&dest.join("package.json"), &serde_json::to_vec(&scope)?)?;
                }
                pending.push((dest.clone(), g.routes[&file].clone()));
            }
            // esbuild treats the first slash in a URL-like key as a subpath.
            // Resolve scheme-prefixed keys through the same export map as NJC.
            if key.contains(':') {
                let names: Vec<_> = files(&source)?
                    .into_keys()
                    .filter(|k| files::js(k) || k.ends_with(".json"))
                    .collect();
                let ids = names
                    .iter()
                    .cloned()
                    .enumerate()
                    .map(|(i, k)| (k, i))
                    .collect();
                for (sub, i) in crate::exports::exports(&m, &ids, "import")? {
                    if let Some(suffix) = sub.strip_prefix('.') {
                        paths.insert(format!("{key}{suffix}"), [dest.join(&names[i])]);
                    }
                }
            } else {
                ensure!(safe(&key), "invalid bundle dependency");
                let link = dir.join("node_modules").join(key);
                fs::create_dir_all(link.parent().unwrap())?;
                #[cfg(unix)]
                std::os::unix::fs::symlink(dest, link)?;
                #[cfg(windows)]
                junction::create(dest, link)?;
            }
        }
        atomic(
            &dir.join("tsconfig.json"),
            &serde_json::to_vec(&json!({"compilerOptions":{"paths":paths}}))?,
        )?;
    }
    let mut cmd = Command::new(tool("esbuild")?);
    cmd.current_dir(root)
        .env_remove("NODE_PATH")
        .arg(entry)
        .args([
            "--bundle",
            "--tree-shaking=true",
            "--platform=node",
            "--format=esm",
            "--target=es2022",
        ]);
    g.root.build.esbuild(&mut cmd, true)?;
    if g.compiler.features.iter().any(|v| v == "node") {
        cmd.arg("--banner:js=import {createRequire as __njxRequire} from 'node:module';const require=__njxRequire(import.meta.url);");
    }
    output(&mut cmd)
}
