//! Build a standalone NJSAP2 executable from an entry and its reachable archives.
use crate::archive;
use crate::bundle;
use crate::compiler::Metafile;
use crate::files;
use crate::files::{digest, files};
use crate::graph::Graph;
use crate::manifest::load;
use crate::toolchain::tool;
use crate::util::{hex, output};
use anyhow::{Context, Result};
use nanojs_format::{app, index::Package};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;

fn local_targets(m: &crate::model::Manifest, request: &str) -> Result<Vec<String>> {
    if request.starts_with('#') {
        return Ok(nanojs_package_json::local_targets(
            &m.imports, request, true,
        )?);
    }
    if let (Some(name), Some(exports)) = (&m.name, &m.exports) {
        if let Some(rest) = request
            .strip_prefix(name)
            .filter(|s| s.is_empty() || s.starts_with('/'))
        {
            return Ok(nanojs_package_json::local_targets(
                exports,
                &format!(".{rest}"),
                false,
            )?);
        }
    }
    Ok(Vec::new())
}

pub fn build(
    g: &Graph,
    cwd: &Path,
    path: &Path,
    output_path: &Path,
    bundle: bool,
    patterns: &[glob::Pattern],
) -> Result<()> {
    let bundle = bundle || g.root.build.bundle;
    let startup_args = crate::startup::arguments(&g.root)?;
    anyhow::ensure!(
        startup_args.is_empty() || g.compiler.app_startup,
        "runtime lacks standalone startup options (requires updated nanojs with node)"
    );
    let cwd = dunce::canonicalize(cwd)?;
    let mut include = files::patterns(&g.root.assets.include)?;
    include.extend_from_slice(patterns);
    let temp = tempfile::tempdir()?;
    let meta = temp.path().join("meta.json");
    let outfile = temp.path().join("bundle.mjs");
    let esbuild = tool("esbuild")?;
    let scope = crate::compiler::ToolScope::new(&cwd)?;
    let scan = |entry: &Path| -> Result<Metafile> {
        output(
            Command::new(&esbuild)
                .current_dir(scope.dir())
                .arg(scope.entry(entry)?)
                .args([
                    "--bundle",
                    "--packages=external",
                    "--external:#*",
                    "--format=esm",
                    "--target=es2022",
                    "--platform=node",
                ])
                .arg(format!("--outfile={}", outfile.display()))
                .arg(format!("--metafile={}", meta.display())),
        )?;
        Metafile::read(&meta)
    };
    let mut graph = scan(path)?;
    // esbuild leaves package names external. Follow local package edges too,
    // including the relative imports of each newly discovered entry.
    if !bundle || g.root.nano {
        let mut pending = vec![];
        let mut visited = BTreeSet::new();
        loop {
            for input in graph.inputs.values() {
                for import in &input.imports {
                    if visited.insert(import.path.clone()) {
                        pending.extend(local_targets(&g.root, &import.path)?);
                    }
                }
            }
            let Some(file) = pending.pop() else { break };
            if !graph.inputs.contains_key(&file) && cwd.join(&file).is_file() {
                let path = dunce::canonicalize(cwd.join(&file))?;
                anyhow::ensure!(path.starts_with(&cwd), "package entry outside project");
                graph.inputs.extend(scan(&path)?.inputs);
            }
        }
    }
    let mut root = files::Files::new();
    let entry = if bundle {
        root.insert(
            "main.mjs".into(),
            bundle::bundle(g, &cwd, path, &graph, temp.path())?,
        );
        "main.mjs".to_owned()
    } else {
        for k in graph.inputs.keys() {
            let file = dunce::canonicalize(cwd.join(k))?;
            root.insert(
                nanojs_format::archive_path(file.strip_prefix(&cwd)?)
                    .context("invalid path")?
                    .into(),
                fs::read(file)?,
            );
        }
        nanojs_format::archive_path(dunce::canonicalize(path)?.strip_prefix(&cwd)?)
            .context("invalid path")?
            .into()
    };
    let mut m = g.root.clone();
    if bundle {
        m.build = Default::default();
    }
    if !m.nano && cwd.join("package.json").exists() && !bundle {
        // Preserve nested package type boundaries in standalone applications.
        let mut scopes = BTreeSet::new();
        for file in root.keys() {
            for dir in Path::new(file).ancestors().skip(1) {
                scopes.insert(dir.join("package.json"));
            }
        }
        for scope in scopes {
            if cwd.join(&scope).is_file() {
                root.insert(
                    nanojs_format::archive_path(&scope)
                        .context("invalid package scope")?
                        .into(),
                    fs::read(cwd.join(scope))?,
                );
            }
        }
    } else {
        m.nano = true;
    }
    m.exports = Some(format!("./{entry}").into());
    let embed = files::patterns(&m.assets.embed)?;
    let mut assets = BTreeMap::new();
    if !include.is_empty() || !embed.is_empty() {
        for (k, v) in files(&cwd)? {
            if embed.iter().any(|p| p.matches(&k)) {
                root.insert(k, v);
            } else if include.iter().any(|p| p.matches(&k)) {
                assets.insert(k, v);
            }
        }
    }
    let root_hash = hex(&digest(&root));
    let mut disk = BTreeMap::new();
    for (k, v) in assets {
        disk.insert(
            format!("{}/{k}", &root_hash[..16]),
            (v, crate::cache::executable(&cwd.join(&k))?),
        );
    }
    let mut index = g.index.clone();
    index.src_cache_hint = None;
    index.startup_args = startup_args;
    let mut deps = std::mem::take(&mut index.root_deps);
    let imports: Vec<_> = graph
        .inputs
        .values()
        .flat_map(|input| &input.imports)
        .map(|i| i.path.as_str())
        .collect();
    deps.retain(|name, _| {
        !bundle
            && (!m.imports.is_null()
                || imports.iter().any(|s| {
                    *s == name || s.strip_prefix(name).is_some_and(|r| r.starts_with('/'))
                }))
    });
    let mut reachable = BTreeSet::new();
    let mut pending: Vec<_> = deps.values().cloned().collect();
    while let Some(file) = pending.pop() {
        if reachable.insert(file.clone()) {
            pending.extend(g.routes[&file].values().cloned());
        }
    }
    index.packages.retain(|k, _| reachable.contains(k));
    let mut root_blob = g.compiler.assemble("root", &cwd, &m, &root, &deps)?;
    archive::attach(&mut root_blob)?;
    let mut blobs = vec![("root.njc".to_owned(), root_blob)];
    index.root_deps.insert("njx-root".into(), "root.njc".into());
    index.packages.insert(
        "root.njc".into(),
        Package {
            src_hash: root_hash,
            instance_hash: None,
            sha256: None,
        },
    );
    for name in reachable {
        let hash = index.packages[&name].instance();
        let dir = g.source(&name)?;
        let manifest = load(&dir)?;
        let inc = files::patterns(&manifest.assets.include)?;
        let emb = files::patterns(&manifest.assets.embed)?;
        for (k, v) in files(&dir)? {
            if emb.iter().any(|p| p.matches(&k)) {
                continue;
            }
            if inc.iter().any(|p| p.matches(&k))
                || !manifest.nano
                    && !files::js(&k)
                    && !k.ends_with(".map")
                    && !k.ends_with(".d.ts")
                    && !k.starts_with("README")
                    && !k.starts_with("LICENSE")
                    && !k.starts_with("test")
            {
                disk.insert(
                    format!("{}/{k}", &hash[..16]),
                    (v, crate::cache::executable(&dir.join(&k))?),
                );
            }
        }
        blobs.push((name.clone(), fs::read(g.dir.join(name))?));
    }
    let mut assets = vec![];
    for (k, (b, executable)) in disk {
        if executable {
            index.executable_assets.insert(k.clone());
        }
        app::append_asset(&mut assets, &k, &b).map_err(anyhow::Error::msg)?;
    }
    if assets.len() > 10 * 1024 * 1024 {
        eprintln!(
            "warning: large asset section ({} bytes before compression)",
            assets.len()
        );
    }
    if !assets.is_empty() {
        assets = zstd::encode_all(&assets[..], 9)?
    }
    let entry_idx = root
        .keys()
        .position(|p| p == &entry)
        .context("missing entry")?;
    let b = app::encode(index, entry_idx, blobs, &assets).map_err(anyhow::Error::msg)?;
    let parent = output_path.parent().context("invalid output")?;
    fs::create_dir_all(parent)?;
    let mut f = tempfile::NamedTempFile::new_in(parent)?;
    let n = std::io::copy(&mut fs::File::open(&g.compiler.bin)?, &mut f)?;
    f.write_all(&[0; 8][..(n.next_multiple_of(8) - n) as usize])?;
    f.write_all(&b)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        f.as_file()
            .set_permissions(fs::Permissions::from_mode(0o755))?
    }
    f.persist_noclobber(output_path)?;
    Ok(())
}
