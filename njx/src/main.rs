//! njx (nanojs box) prepares immutable package graphs for nanojs.
mod app;
mod archive;
mod bundle;
mod commands;
mod provenance;
mod registry;
#[path = "../../src/signatures.rs"]
mod signatures;
mod verification;
mod workspace;
use anyhow::{bail, ensure, Context, Result};
use archive::{digest, files, Compiler};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
};
type Map = BTreeMap<String, String>;
mod toolchain;
use toolchain::tool;
fn output(cmd: &mut Command) -> Result<Vec<u8>> {
    let out = cmd
        .output()
        .with_context(|| format!("starting {:?}", cmd.get_program()))?;
    ensure!(
        out.status.success(),
        "{:?}: {}{}",
        cmd.get_program(),
        String::from_utf8_lossy(&out.stderr),
        if out.stderr.is_empty() {
            String::from_utf8_lossy(&out.stdout)
        } else {
            "".into()
        }
    );
    Ok(out.stdout)
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|v| format!("{v:02x}")).collect()
}
fn hash(b: impl AsRef<[u8]>) -> String {
    hex(&Sha256::digest(b))
}
fn safe(s: &str) -> bool {
    !s.contains(['\0', '\n', '\r', '\\', ':'])
        && s.split('/').all(|part| !matches!(part, "" | "." | ".."))
}
fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut f = tempfile::NamedTempFile::new_in(parent)?;
    f.write_all(data)?;
    f.persist(path)?;
    Ok(())
}
fn manifest(dir: &Path) -> Result<V> {
    let path = dir.join("nano.toml");
    if !path.exists() {
        return Ok(serde_json::from_slice(
            &fs::read(dir.join("package.json")).context("expected nano.toml or package.json")?,
        )?);
    }
    let mut m: V = toml::from_str(&fs::read_to_string(path)?)?;
    ensure!(m["schema"] == 1, "unsupported nano.toml schema");
    m["nano"] = json!(true);
    Ok(m)
}
fn validate(m: &V) -> Result<()> {
    let r = &m["runtime"];

    for key in r["features"].as_array().into_iter().flatten() {
        ensure!(
            matches!(
                key.as_str(),
                Some("node" | "async-io" | "std-api" | "winter-tc" | "wasm" | "wasm-simd")
            ),
            "invalid feature {key}"
        )
    }
    for (key, value) in [
        ("os", env::consts::OS),
        ("arch", env::consts::ARCH),
        ("targets", env!("NJX_TARGET")),
    ] {
        if let Some(a) = r[key].as_array() {
            ensure!(
                a.is_empty() || a.iter().any(|v| v == value),
                "unsupported {key}: {value}"
            )
        }
    }
    Ok(())
}
struct Graph {
    workspace: workspace::Workspace,
    compiler: Compiler,
    cache: PathBuf,
    dir: PathBuf,
    index: V,
    lock: V,
    previous: V,
    active: BTreeMap<String, (String, Vec<String>)>,
    done: Map,
    root: V,
    frozen: bool,
}
impl Graph {
    fn source(&self, file: &str) -> Result<PathBuf> {
        let hash = self.index["packages"][file]["src_hash"]
            .as_str()
            .context("missing source")?;
        Ok(self.cache.join("src").join(&hash[..16]))
    }
    fn routes(&self, file: &str) -> Result<Map> {
        let pkg = self.lock["package"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"].as_str().is_some_and(|id| self.done[id] == file))
            .context("missing package")?;
        let deps: Map = serde_json::from_value(pkg["deps"].clone())?;
        Ok(deps
            .into_iter()
            .map(|(name, id)| (name, self.done[&id].clone()))
            .collect())
    }
    fn locked_ids(&self, routes: &Map) -> Map {
        let ids: BTreeMap<_, _> = self
            .done
            .iter()
            .map(|(id, file)| (file, id))
            .chain(self.active.iter().map(|(id, (route, _))| (route, id)))
            .collect();
        routes
            .iter()
            .map(|(key, file)| (key.clone(), ids[file].clone()))
            .collect()
    }
    fn compatible(&self, m: &V) -> Result<()> {
        validate(m)?;
        if let Some(version) = m["runtime"]["nanojs"].as_str() {
            ensure!(
                registry::matches(version, &semver::Version::parse(&self.compiler.version)?)?,
                "incompatible nanojs version"
            )
        }
        for feature in m["runtime"]["features"].as_array().into_iter().flatten() {
            ensure!(
                self.compiler.features.iter().any(|s| feature == s),
                "runtime lacks {feature}"
            )
        }

        Ok(())
    }
    fn deps(&mut self, m: &V, dir: &Path, root: bool) -> Result<Map> {
        self.resolve_deps(m, dir, root, &V::Null)
    }
    fn resolve_deps(&mut self, m: &V, dir: &Path, root: bool, parent: &V) -> Result<Map> {
        self.compatible(m)?;
        let mut map = Map::new();
        for table in [
            "dependencies",
            "dev-dependencies",
            "peerDependencies",
            "optionalDependencies",
        ] {
            if table == "dev-dependencies" && !root
                || m.get("nano").is_some()
                    && matches!(table, "peerDependencies" | "optionalDependencies")
            {
                continue;
            }
            for (k, spec) in m[table].as_object().into_iter().flatten() {
                ensure!(
                    !k.starts_with("node:") && !k.contains('\0') && !k.is_empty(),
                    "invalid dependency {k}"
                );
                if table == "dependencies"
                    && m.get("nano").is_none()
                    && m["optionalDependencies"].get(k).is_some()
                {
                    continue;
                }
                if table == "peerDependencies"
                    && (map.contains_key(k)
                        || (m["peerDependenciesMeta"][k]["optional"] == true
                            && parent["dependencies"].get(k).is_none()
                            && parent["peerDependencies"].get(k).is_none()
                            && parent["dependencies"].get(format!("npm:{k}")).is_none())
                        || m["optionalDependencies"].get(k).is_some())
                {
                    continue;
                }
                let (source, range) = registry::spec(k, spec)?;
                let replacement = &self.root["replace"][&source];
                let member = self.workspace.resolve(k, spec)?;
                let local = replacement["path"]
                    .as_str()
                    .map(|p| self.workspace.root.join(p))
                    .or(member)
                    .or_else(|| spec["path"].as_str().map(|s| dir.join(s)));
                let (path, id, mut meta) = if let Some(local) = local {
                    ensure!(
                        root || replacement.get("path").is_some()
                            || !dir.starts_with(self.cache.join("src")),
                        "remote path dependency"
                    );
                    let path = local
                        .canonicalize()
                        .with_context(|| format!("locating {k}"))?;
                    let id = format!("path:{}", hex(&digest(&files(&path)?)));
                    (
                        path,
                        id,
                        json!({"source":spec["path"].as_str().unwrap_or(&source)}),
                    )
                } else {
                    if self.frozen
                        && table == "optionalDependencies"
                        && !self.previous["package"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|p| {
                                p["source"] == source
                                    && p["ranges"]
                                        .as_array()
                                        .is_some_and(|a| a.contains(&json!(range)))
                            })
                    {
                        continue;
                    }
                    match registry::fetch(self, &source, &range, spec["tag"].as_str()) {
                        Ok(pkg) => pkg,
                        Err(e)
                            if table == "optionalDependencies"
                                && !self.frozen
                                && e.is::<registry::Unavailable>() =>
                        {
                            eprintln!("warning: skipping optional {k}: {e}");
                            continue;
                        }
                        Err(e) => return Err(e),
                    }
                };
                if table == "optionalDependencies" {
                    let pkg = manifest(&path)?;
                    if pkg["gypfile"] == true
                        || path.join("binding.gyp").exists()
                        || !registry::platform_matches(&pkg)
                    {
                        continue;
                    }
                }
                // An ancestor's archive name depends on its children. Resolve a
                // back edge by the source digest already validated by the index.
                let filename = if let Some((route, ranges)) = self.active.get_mut(&id) {
                    ensure!(source.starts_with("npm:"), "cyclic package graph at {id}");
                    if meta.get("version").is_some() && !ranges.contains(&range) {
                        ranges.push(range.clone());
                    }
                    route.clone()
                } else if let Some(file) = self.done.get(&id) {
                    if meta.get("version").is_some() {
                        let p = self.lock["package"]
                            .as_array_mut()
                            .unwrap()
                            .iter_mut()
                            .find(|p| p["id"] == id)
                            .unwrap();
                        if !p["ranges"].as_array().unwrap().iter().any(|s| s == &range) {
                            p["ranges"].as_array_mut().unwrap().push(json!(range))
                        }
                    }
                    file.clone()
                } else {
                    if meta.get("version").is_some() {
                        meta["ranges"] = json!([range]);
                    }
                    let files = files(&path)?;
                    let digest = digest(&files);
                    let src = hex(&digest);
                    let h1 = format!("h1:{}", STANDARD.encode(digest));
                    if let Some(old) = self.previous["package"]
                        .as_array()
                        .and_then(|a| a.iter().find(|v| v["id"] == id))
                    {
                        ensure!(old["dirhash"] == h1, "changed directory hash for {id}")
                    }
                    let dest = self.cache.join("src").join(&src[..16]);
                    if dest.exists() && dest != path {
                        ensure!(
                            archive::digest(&archive::files(&dest)?) == digest,
                            "corrupt source cache for {id}"
                        )
                    }
                    if !dest.exists() {
                        let temp = tempfile::tempdir_in(self.cache.join("src"))?;
                        for (name, b) in &files {
                            let p = temp.path().join(name);
                            fs::create_dir_all(p.parent().unwrap())?;
                            fs::write(&p, b)?;
                            let mut perms = p.metadata()?.permissions();
                            perms.set_readonly(true);
                            fs::set_permissions(p, perms)?
                        }
                        fs::rename(temp.path(), &dest)?;
                    }
                    let child = manifest(&dest)?;
                    if path.starts_with(self.cache.join("src")) {
                        ensure!(
                            !child["dependencies"]
                                .as_object()
                                .is_some_and(|o| o.values().any(|v| v.get("path").is_some())),
                            "remote path dependency"
                        )
                    }
                    self.active
                        .insert(id.clone(), (format!("src:{src}"), Vec::new()));
                    let deps = self.resolve_deps(&child, &path, false, m)?;
                    let (_, ranges) = self.active.remove(&id).unwrap();
                    for r in ranges {
                        if r != range {
                            meta["ranges"].as_array_mut().unwrap().push(json!(r));
                        }
                    }
                    meta["id"] = json!(id);
                    meta["dirhash"] = json!(h1);
                    meta["runtime_features"] = child["runtime"]["features"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .into();
                    meta["deps"] = json!(self.locked_ids(&deps));
                    self.lock["package"].as_array_mut().unwrap().push(meta);
                    let key = hash(serde_json::to_vec(&json!([
                        id,
                        src,
                        deps,
                        self.compiler.fp,
                        toolchain::ESBUILD,
                        6
                    ]))?);
                    let file = format!("{key}.njc");
                    let cache = self
                        .cache
                        .join("njc")
                        .join(hex(&self.compiler.fp))
                        .join(&file);
                    if !cache.exists() {
                        atomic(
                            &cache,
                            &self.compiler.assemble(&id, &dest, &child, &files, &deps)?,
                        )?;
                        let mut perms = cache.metadata()?.permissions();
                        perms.set_readonly(true);
                        fs::set_permissions(&cache, perms)?;
                    }
                    let mut bytes = fs::read(&cache)?;
                    let signed = archive::attach(&mut bytes)?;
                    let sha = hash(&bytes);
                    let file = if signed { format!("{sha}.njc") } else { file };
                    let target = self.dir.join(&file);
                    if !target.exists() && (signed || fs::hard_link(&cache, &target).is_err()) {
                        atomic(&target, &bytes)?;
                    }
                    ensure!(
                        hash(fs::read(&target)?) == sha,
                        "stale project archive {file}"
                    );
                    self.index["packages"][&file] = json!({"src_hash":src,"sha256":sha});
                    self.done.insert(id.clone(), file.clone());
                    file
                };
                ensure!(
                    map.insert(k.clone(), filename).is_none(),
                    "duplicate dependency {k}"
                );
            }
        }
        Ok(map)
    }
}
fn inline(path: &Path) -> Result<Option<(V, String)>> {
    let source = fs::read_to_string(path)?;
    let text = source
        .strip_prefix("#!")
        .and_then(|s| s.split_once('\n'))
        .map_or(source.as_str(), |x| x.1);
    let text = text.trim_start_matches(['\n', '\r']);
    let Some(body) = text.strip_prefix("/* --- nano\n") else {
        return Ok(None);
    };
    let (toml, code) = body
        .split_once("\n--- */")
        .context("unterminated inline manifest")?;
    ensure!(
        code.is_empty() || code.starts_with('\n'),
        "invalid inline terminator"
    );
    let raw: V = toml::from_str(toml)?;
    let mut m = json!({"schema":1});
    for (k, v) in raw.as_object().context("invalid inline manifest")? {
        match k.as_str() {
            "dependencies" | "security" => m[k] = v.clone(),
            "nanojs" | "features" | "os" | "arch" | "targets" => m["runtime"][k] = v.clone(),
            _ => bail!("unknown inline key {k}"),
        }
    }
    Ok(Some((
        m,
        format!(
            "{}{}",
            &source[..source.len() - text.len()],
            code.trim_start_matches('\n')
        ),
    )))
}
fn cache_dir() -> Result<PathBuf> {
    let cache = std::path::absolute(
        env::var_os("NJX_CACHE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".cache/njx")
            }),
    )?;
    Ok(cache)
}
fn main() -> Result<()> {
    let mut args: Vec<_> = env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "--help" | "-h") {
        println!("njx (nanojs box)\n  init | setup | task NAME | bin NAME | install <package|.> | add [--dev] [--alias NAME] <source> | sync [--frozen] | lock [script] | run <file> | check | toolchain list | toolchain install nanojs esbuild tsgo | verify FILE BUNDLE REPO COMMIT WORKFLOW | eject <script> | pack | build <file> [-o output] [--bundle] [--profile full|node-io|node|winter-tc|wasm]");
        return Ok(());
    }
    let cmd = if Path::new(&args[0]).is_file() {
        "run".into()
    } else {
        args.remove(0)
    };
    if matches!(cmd.as_str(), "run" | "build" | "eject" | "add") {
        ensure!(!args.is_empty(), "njx {cmd} requires an argument")
    }
    if cmd == "build" && args.first().is_some_and(|s| s == "--profile") {
        ensure!(args.len() >= 3, "expected --profile NAME ENTRY");
        args[..3].rotate_right(1);
    }
    if cmd == "sync" {
        ensure!(
            args.iter()
                .all(|v| matches!(v.as_str(), "--frozen" | "--no-cooldown")),
            "unsupported sync option"
        )
    }
    let project = Path::new("nano.toml");
    match cmd.as_str() {
        "setup" => return commands::setup(),
        "task" => return commands::task(&args),
        "install" | "bin" => ensure!(!args.is_empty(), "missing command or package"),
        "init" => {
            fs::File::create_new(project)?.write_all(b"schema = 1\n\n[dependencies]\n")?;
            return Ok(());
        }
        "add" => {
            let mut m: toml::Table = toml::from_str(&fs::read_to_string(project)?)?;
            let mut alias = None;
            let mut dev = false;
            let mut sources = vec![];
            let mut iter = args.iter();
            while let Some(arg) = iter.next() {
                match arg.as_str() {
                    "--dev" => dev = true,
                    "--alias" | "--as" => alias = Some(iter.next().context("missing alias")?),
                    a if a.starts_with('-') => bail!("unknown add option {a}"),
                    _ => sources.push(arg),
                }
            }
            ensure!(
                !sources.is_empty() && (alias.is_none() || sources.len() == 1),
                "expected one source per alias"
            );
            for arg in sources {
                let (name, version) = registry::split(arg);
                let key = alias.map(String::as_str).unwrap_or(name);
                let value = if alias.is_some() {
                    if name.contains(':') {
                        arg.clone()
                    } else {
                        format!("npm:{arg}")
                    }
                } else {
                    version.into()
                };
                registry::spec(key, &json!(value))?;
                m.entry(if dev {
                    "dev-dependencies"
                } else {
                    "dependencies"
                })
                .or_insert(toml::Value::Table(Default::default()))
                .as_table_mut()
                .context("invalid dependencies")?
                .insert(key.into(), value.into());
            }
            atomic(project, toml::to_string_pretty(&m)?.as_bytes())?;
        }
        "toolchain" => return toolchain::cli(&args),
        "check" => std::process::exit(
            Command::new(tool("tsc")?)
                .arg("--noEmit")
                .args(args)
                .status()?
                .code()
                .unwrap_or(1),
        ),
        "verify" => return provenance::cli(&args),
        "pack" => return registry::pack(),
        "sync" | "run" | "lock" | "build" | "eject" => {}
        _ => bail!("unknown njx command {cmd}"),
    }
    let cache = cache_dir()?;
    fs::create_dir_all(cache.join("src"))?;
    let isolated = if cmd == "install"
        && args[0] != "."
        && (!project.exists() && !Path::new("package.json").exists() || {
            let m = manifest(Path::new("."))?;
            m["dependencies"].get(&args[0]).is_none()
                && m["dev-dependencies"].get(&args[0]).is_none()
        }) {
        ensure!(args.len() == 1, "usage: njx install PACKAGE");
        Some(tempfile::tempdir()?)
    } else {
        None
    };
    let mut dir = PathBuf::from("deps/locked");
    let mut lock = PathBuf::from("nano.lock");
    let path = args.first().map(PathBuf::from).unwrap_or_default();
    let script = if matches!(cmd.as_str(), "run" | "build" | "lock" | "eject") && path.is_file() {
        inline(&path)?
    } else {
        None
    };
    let single = script.is_some() && cmd != "eject";
    let workspace = if let Some(tmp) = &isolated {
        dir = tmp.path().join("deps/locked");
        lock = tmp.path().join("nano.lock");
        workspace::Workspace {
            root: tmp.path().to_owned(),
            ..Default::default()
        }
    } else if script.is_some() {
        workspace::Workspace {
            root: env::current_dir()?,
            ..Default::default()
        }
    } else {
        workspace::Workspace::discover()?
    };
    if !workspace.members.is_empty() {
        dir = workspace.root.join("deps/locked");
        lock = workspace.root.join("nano.lock");
    }
    let root = if isolated.is_some() {
        let (name, version) = registry::split(&args[0]);
        let spec = if Path::new(&args[0]).is_dir() {
            json!({"path":Path::new(&args[0]).canonicalize()?})
        } else if name.contains(':') {
            json!(args[0])
        } else {
            json!(format!("npm:{name}@{version}"))
        };
        args[0] = "selected".into();
        json!({"dependencies":{"selected":spec}})
    } else if let Some((m, code)) = script {
        if single {
            dir = cache
                .join("scripts")
                .join(&hash(m.to_string())[..16])
                .join("deps/locked");
            lock = PathBuf::from(format!("{}.lock", path.display()))
        } else {
            fs::File::create_new(project)?.write_all(toml::to_string_pretty(&m)?.as_bytes())?;
            fs::write(&path, code)?
        }
        m
    } else if cmd == "eject" {
        bail!("missing inline metadata")
    } else if !workspace.members.is_empty() {
        manifest(&workspace.root)?
    } else if !project.exists()
        && !Path::new("package.json").exists()
        && matches!(cmd.as_str(), "build" | "run")
    {
        json!({})
    } else {
        manifest(Path::new("."))?
    };

    let frozen = !matches!(cmd.as_str(), "run" | "bin") && args.iter().any(|s| s == "--frozen")
        || single && lock.exists() && cmd != "lock";
    let previous = if lock.exists() {
        toml::from_str(&fs::read_to_string(&lock)?)?
    } else {
        ensure!(!frozen, "missing lockfile");
        V::Null
    };
    let profile = if cmd == "build" {
        args.iter()
            .position(|a| a == "--profile")
            .map(|i| args.get(i + 1).context("missing profile"))
            .transpose()?
    } else {
        None
    };
    let (bin, release) = if let Some(name) = profile {
        ensure!(
            root["toolchain"]["release"].is_null() && previous["toolchain"]["release"].is_null(),
            "source profile conflicts with pinned runtime release"
        );
        (toolchain::profile(name)?, None)
    } else {
        toolchain::compiler(&root, &previous, frozen)?
    };
    let compiler = Compiler::new(bin)?;
    let index = json!({"schema":1,"engine_fingerprint":hex(&compiler.fp),"packages":{},"src_cache_hint":cache.join("src")});
    let version = compiler.version.clone();
    let mut g = Graph {
        workspace,
        compiler,
        cache,
        dir: dir.clone(),
        index,
        previous,
        active: Default::default(),
        done: Map::new(),
        root: root.clone(),
        frozen,
        lock: json!({"schema":1,"toolchain":{"nanojs":version},"manifest":hash(root.to_string()),"package":[]}),
    };
    if let Some(tag) = release {
        let commit = fs::read_to_string(g.compiler.bin.with_file_name(".commit"))?;
        if g.previous["toolchain"]["release"] == tag {
            ensure!(
                g.previous["toolchain"]["commit"] == commit,
                "runtime tag now points at a different commit"
            )
        }
        g.lock["toolchain"]["release"] = json!(tag);
        g.lock["toolchain"]["commit"] = json!(commit);
    }
    if !frozen || g.previous["toolchain"].get("esbuild").is_some() {
        g.lock["toolchain"]["esbuild"] = json!(toolchain::ESBUILD);
        g.lock["toolchain"]["tsgo"] = json!(toolchain::TSGO);
    }

    if !matches!(cmd.as_str(), "run" | "bin") && args.iter().any(|s| s == "--no-cooldown") {
        g.root["security"]["cooldown"] = json!("0h")
    }
    fs::create_dir_all(&dir)?;
    let mut routes = g.resolve_projects(&root)?;
    // Compatible edges can share the highest of their minimum versions.
    // Revisit transitive edges when an upgrade changes the dependency graph.
    for pass in 0..32 {
        let Some(selection) = registry::unify(&g.lock)? else {
            break;
        };
        ensure!(!frozen && pass < 31, "inconsistent version selection");
        g.previous = selection;
        g.lock["package"] = json!([]);
        g.index["packages"] = json!({});
        g.done.clear();
        routes = g.resolve_projects(&root)?;
    }

    if frozen {
        ensure!(g.lock == g.previous, "frozen lock mismatch")
    } else if (!g.workspace.members.is_empty()
        || project.exists()
        || Path::new("package.json").exists())
        && !single
        || cmd == "lock"
    {
        atomic(&lock, toml::to_string_pretty(&g.lock)?.as_bytes())?
    }
    let entry = if let Some(tmp) = &isolated {
        tmp.path().to_owned()
    } else if matches!(cmd.as_str(), "run" | "build") {
        path.canonicalize()?
    } else {
        env::current_dir()?
    };
    let dir = g.install_indexes(routes, &entry)?;
    if matches!(cmd.as_str(), "bin" | "install") {
        return commands::commands(&mut g, &args, cmd == "install");
    }
    if cmd == "build" {
        return app::build(&g, &path, &args);
    }
    if cmd == "run" {
        let mut command = Command::new(&g.compiler.bin);
        command.arg("--deps-dir").arg(dir);
        let tmp;
        if path
            .extension()
            .is_some_and(|x| matches!(x.to_str(), Some("ts" | "tsx" | "jsx" | "mts")))
        {
            tmp = tempfile::Builder::new()
                .suffix(".mjs")
                .tempfile_in(path.parent().unwrap())?;
            fs::write(tmp.path(), archive::transform(&path, true)?)?;
            command.arg(tmp.path());
        } else {
            command.arg(path);
        }
        let status = command.args(args.iter().skip(1)).status()?;
        drop(command);
        return if status.success() {
            Ok(())
        } else {
            std::process::exit(status.code().unwrap_or(1))
        };
    }
    Ok(())
}
