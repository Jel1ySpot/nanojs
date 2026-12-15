use super::*;

fn home() -> Result<PathBuf> {
    Ok(env::var_os("HOME").context("missing HOME")?.into())
}
fn bin_dir() -> Result<PathBuf> {
    let root = match env::var_os("NJX_ROOT") {
        Some(p) => PathBuf::from(p),
        None => home()?.join(".njx"),
    };
    Ok(std::path::absolute(root)?.join("bin"))
}

pub fn setup() -> Result<()> {
    let bin = bin_dir()?;
    fs::create_dir_all(&bin)?;
    for name in ["src", "njc", "scripts", "toolchains"] {
        fs::create_dir_all(cache_dir()?.join(name))?
    }
    let (runtime, _) = toolchain::compiler(&V::Null, &V::Null, false)?;
    for (name, path) in [
        ("njx", env::current_exe()?),
        ("nanojs", runtime),
        ("esbuild", tool("esbuild")?),
        ("tsgo", tool("tsc")?),
    ] {
        let dest = bin.join(name);
        if dest.canonicalize().ok().as_ref() == Some(&path.canonicalize()?) {
            continue;
        }
        #[cfg(unix)]
        {
            ensure!(
                !dest.exists() || dest.is_symlink(),
                "refusing to overwrite {}",
                dest.display()
            );
            let tmp = tempfile::tempdir_in(&bin)?;
            std::os::unix::fs::symlink(path.canonicalize()?, tmp.path().join(name))?;
            fs::rename(tmp.path().join(name), dest)?;
        }
        #[cfg(not(unix))]
        fs::copy(path, dest)?;
    }
    let profile = home()?.join(
        match env::var("SHELL").unwrap_or_default().rsplit('/').next() {
            Some("zsh") => ".zshrc",
            Some("bash") => ".bashrc",
            _ => ".profile",
        },
    );
    let path = bin.to_str().context("invalid PATH")?;
    ensure!(!path.contains([':', '\n', '\r']), "invalid PATH");
    let line = format!("export PATH='{}':\"$PATH\"", path.replace('\'', "'\"'\"'"));
    if !fs::read_to_string(&profile)
        .unwrap_or_default()
        .lines()
        .any(|l| l == line)
    {
        writeln!(
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&profile)?,
            "\n{line}"
        )?;
    }
    println!("{}\n{line}", profile.display());
    Ok(())
}

fn run(mut cmd: Command) -> Result<()> {
    let status = cmd.status()?;
    if !status.success() {
        std::process::exit(status.code().unwrap_or(1))
    }
    Ok(())
}
pub fn task(args: &[String]) -> Result<()> {
    let (name, rest) = args.split_first().context("usage: njx task NAME [args]")?;
    let m = manifest(Path::new("."))?;
    let script = m["tasks"][name].as_str().context("unknown task")?;
    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(format!("{script} \"$@\""))
        .arg(name)
        .args(rest);
    let path = env::var_os("PATH").unwrap_or_default();
    cmd.env(
        "PATH",
        env::join_paths(
            [env::current_exe()?.parent().unwrap().to_owned(), bin_dir()?]
                .into_iter()
                .chain(env::split_paths(&path)),
        )?,
    );
    run(cmd)
}

fn bins(m: &V) -> Result<Map> {
    let mut bins = Map::new();
    if let Some(path) = m["bin"].as_str() {
        let name = m["name"]
            .as_str()
            .context("unnamed bin")?
            .rsplit('/')
            .next()
            .unwrap();
        bins.insert(name.into(), path.into());
    } else if let Some(table) = m.get("bin") {
        bins = serde_json::from_value(table.clone())?;
    }
    for (name, path) in &mut bins {
        ensure!(
            safe(name) && !name.contains('/') && !name.starts_with('-'),
            "invalid bin name"
        );
        *path = path.strip_prefix("./").unwrap_or(path).to_owned();
        ensure!(safe(path), "invalid bin entry");
    }
    Ok(bins)
}

pub fn commands(g: &mut Graph, args: &[String], install: bool) -> Result<()> {
    let requested = args.first().context("missing command")?;
    let mut candidates = vec![];
    if requested == "." && install || !install && bins(&g.root)?.contains_key(requested) {
        candidates.push((
            env::current_dir()?,
            g.root.clone(),
            g.index["root_deps"].clone(),
        ));
    } else {
        for (alias, file) in serde_json::from_value::<Map>(g.index["root_deps"].clone())? {
            if install && alias != *requested {
                continue;
            }
            let dir = g.source(&file)?;
            let m = manifest(&dir)?;
            if !install && !bins(&m)?.contains_key(requested) {
                continue;
            }
            let routes = g.routes(&file)?;
            candidates.push((dir, m, json!(routes)));
        }
    }
    ensure!(
        candidates.len() == 1,
        "unknown or ambiguous command/package {requested}"
    );
    let (dir, m, deps) = candidates.pop().unwrap();
    let entries = bins(&m)?;
    ensure!(!entries.is_empty(), "package has no bin entries");
    g.root = m;
    g.index["root_deps"] = deps;
    let temp = tempfile::tempdir()?;
    for (name, path) in entries {
        if !install && name != *requested {
            continue;
        }
        let dest = if install {
            bin_dir()?.join(&name)
        } else {
            temp.path().join(&name)
        };
        app::build_at(
            g,
            &dir,
            &dir.join(&path),
            &[
                path,
                "-o".into(),
                dest.to_str().context("invalid destination")?.into(),
            ],
        )?;
        if !install {
            let mut cmd = Command::new(dest);
            cmd.args(&args[1..]);
            return run(cmd);
        }
        println!("{}", dest.display());
    }
    Ok(())
}
