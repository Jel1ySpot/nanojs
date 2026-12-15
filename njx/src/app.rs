use super::*;
use archive::{align, put};

pub fn build(g: &Graph, path: &Path, args: &[String]) -> Result<()> {
    build_at(g, &env::current_dir()?, path, args)
}
pub fn build_at(g: &Graph, cwd: &Path, path: &Path, args: &[String]) -> Result<()> {
    let cwd = cwd.canonicalize()?;
    let mut output_path = path.with_extension("");
    let mut bundle = false;
    let mut include = archive::patterns(&g.root, "include")?;
    let mut args = args.iter().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-o" | "--output" => output_path = args.next().context("missing output")?.into(),
            "--bundle" => bundle = true,
            "--profile" => {
                args.next().context("missing profile")?;
            }
            "--include" => include.push(glob::Pattern::new(args.next().context("missing glob")?)?),
            "--target" => ensure!(
                args.next().context("missing target")? == env!("NJX_TARGET"),
                "cross-target runtime unavailable"
            ),
            "--frozen" | "--no-cooldown" => {}
            _ => bail!("unsupported build option {arg}"),
        }
    }
    let temp = tempfile::tempdir()?;
    let meta = temp.path().join("meta.json");
    let outfile = temp.path().join("bundle.mjs");
    output(
        Command::new(tool("esbuild")?)
            .current_dir(&cwd)
            .arg(path)
            .args([
                "--bundle",
                "--packages=external",
                "--format=esm",
                "--target=es2022",
                "--platform=node",
            ])
            .arg(format!("--outfile={}", outfile.display()))
            .arg(format!("--metafile={}", meta.display())),
    )?;
    let graph: V = serde_json::from_slice(&fs::read(meta)?)?;
    let mut root = archive::Files::new();
    let entry = if bundle {
        root.insert(
            "main.mjs".into(),
            bundle::bundle(g, &cwd, path, &graph, temp.path())?,
        );
        "main.mjs".to_owned()
    } else {
        for k in graph["inputs"]
            .as_object()
            .context("missing esbuild inputs")?
            .keys()
        {
            let file = cwd.join(k).canonicalize()?;
            root.insert(
                file.strip_prefix(&cwd)?
                    .to_str()
                    .context("invalid path")?
                    .into(),
                fs::read(file)?,
            );
        }
        path.canonicalize()?
            .strip_prefix(&cwd)?
            .to_str()
            .context("invalid path")?
            .into()
    };
    let mut m = g.root.clone();
    if m.get("nano").is_none() && cwd.join("package.json").exists() && !bundle {
        root.insert("package.json".into(), fs::read(cwd.join("package.json"))?);
    } else {
        m["nano"] = json!(true);
    }
    m["exports"] = json!({".":format!("./{entry}")});
    let embed = archive::patterns(&m, "embed")?;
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
        disk.insert(format!("{}/{k}", &root_hash[..16]), v);
    }
    let mut index = g.index.clone();
    index.as_object_mut().unwrap().remove("src_cache_hint");
    let mut deps: Map = serde_json::from_value(index["root_deps"].clone())?;
    let imports: Vec<_> = graph["inputs"]
        .as_object()
        .unwrap()
        .values()
        .flat_map(|i| i["imports"].as_array().into_iter().flatten())
        .filter_map(|i| i["path"].as_str())
        .collect();
    deps.retain(|name, _| {
        !bundle
            && imports
                .iter()
                .any(|s| *s == name || s.strip_prefix(name).is_some_and(|r| r.starts_with('/')))
    });
    let mut reachable: BTreeSet<_> = deps.values().cloned().collect();
    loop {
        let before = reachable.len();
        for p in g.lock["package"].as_array().unwrap() {
            if g.done
                .get(p["id"].as_str().unwrap())
                .is_some_and(|f| reachable.contains(f))
            {
                reachable.extend(
                    p["deps"]
                        .as_object()
                        .unwrap()
                        .values()
                        .filter_map(|v| v.as_str().and_then(|id| g.done.get(id).cloned())),
                )
            }
        }
        if reachable.len() == before {
            break;
        }
    }
    index["packages"]
        .as_object_mut()
        .unwrap()
        .retain(|k, _| reachable.contains(k));
    let mut root_blob = g.compiler.assemble("root", &cwd, &m, &root, &deps)?;
    archive::attach(&mut root_blob)?;
    let mut blobs = vec![("root.njc".to_owned(), root_blob)];
    index["root_deps"] = json!({"njx-root":"root.njc"});
    index["packages"]["root.njc"] = json!({"src_hash":root_hash});
    for name in reachable {
        let hash = index["packages"][&name]["src_hash"].as_str().unwrap();
        let dir = g.cache.join("src").join(&hash[..16]);
        let manifest = manifest(&dir)?;
        let inc = archive::patterns(&manifest, "include")?;
        let emb = archive::patterns(&manifest, "embed")?;
        for (k, v) in files(&dir)? {
            if emb.iter().any(|p| p.matches(&k)) {
                continue;
            }
            if inc.iter().any(|p| p.matches(&k))
                || manifest.get("nano").is_none()
                    && !archive::js(&k)
                    && !k.ends_with(".map")
                    && !k.ends_with(".d.ts")
                    && !k.ends_with(".json")
                    && !k.starts_with("README")
                    && !k.starts_with("LICENSE")
                    && !k.starts_with("test")
            {
                disk.insert(format!("{}/{k}", &hash[..16]), v);
            }
        }
        blobs.push((name.clone(), fs::read(g.dir.join(name))?));
    }
    let mut assets = vec![];
    for (k, b) in disk {
        put(&mut assets, k.len())?;
        assets.extend(k.as_bytes());
        assets.extend((b.len() as u64).to_le_bytes());
        assets.extend(b)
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
    index["directory"] = json!(blobs.iter().map(|(k, b)| (k, b.len())).collect::<Vec<_>>());
    let entry_idx = root
        .keys()
        .position(|p| p == &entry)
        .context("missing entry")?;
    let mut b = vec![2, 0, 0, 0];
    put(&mut b, entry_idx)?;
    put(&mut b, blobs.len())?;
    b.extend((assets.len() as u64).to_le_bytes());
    b.resize(60, 0);
    let j = serde_json::to_vec(&index)?;
    put(&mut b, j.len())?;
    b.extend(j);
    for (_, blob) in blobs {
        align(&mut b);
        b.extend(blob)
    }
    b.extend(assets);
    let digest = Sha256::digest(&b);
    b[28..60].copy_from_slice(&digest);
    b.extend((b.len() as u64).to_le_bytes());
    put(&mut b, 2)?;
    put(&mut b, 0)?;
    b.extend(b"NJSAP2\0\0");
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
