use super::*;
use semver::Version;
use std::io::Read;
pub fn split(s: &str) -> (&str, &str) {
    match s.rsplit_once('@') {
        Some((n, v)) if !n.is_empty() && !n.ends_with(':') => (n, v),
        _ => (s, "*"),
    }
}
pub fn spec(k: &str, v: &V) -> Result<(String, String)> {
    if !k.contains(':') {
        valid_npm(k)?
    }
    if let Some(git) = v["git"].as_str() {
        ensure!(
            v.get("version").is_none() || v.get("tag").is_none(),
            "choose version or tag"
        );
        return Ok((
            format!("git:{git}"),
            v["version"]
                .as_str()
                .or(v["tag"].as_str())
                .context("missing git version")?
                .trim_start_matches('v')
                .into(),
        ));
    }
    let s = v.as_str().unwrap_or("*");
    if s.starts_with("npm:") || s.starts_with("git:") || s.starts_with("jsr:") {
        let (n, r) = split(s);
        return Ok((n.into(), r.into()));
    }
    Ok((
        if k.contains(':') {
            k.into()
        } else {
            format!("npm:{k}")
        },
        s.into(),
    ))
}
pub fn matches(range: &str, v: &Version) -> Result<bool> {
    let range = range.trim();
    if let Ok(exact) = Version::parse(range.trim_start_matches('v')) {
        return Ok(*v == exact);
    }
    Ok(
        node_semver::Range::parse(if range.is_empty() { "*" } else { range })?
            .satisfies(&node_semver::Version::parse(v.to_string())?),
    )
}
fn valid_npm(k: &str) -> Result<()> {
    ensure!(
        safe(k)
            && if k.starts_with('@') {
                k.split_once('/')
                    .is_some_and(|(a, b)| a.len() > 1 && !b.contains('/'))
            } else {
                !k.contains('/')
            },
        "invalid npm name {k}"
    );
    Ok(())
}
pub fn platform_matches(m: &V) -> bool {
    [
        (
            "os",
            match env::consts::OS {
                "macos" => "darwin",
                os => os,
            },
        ),
        (
            "cpu",
            match env::consts::ARCH {
                "x86_64" => "x64",
                "aarch64" => "arm64",
                c => c,
            },
        ),
    ]
    .into_iter()
    .all(|(k, value)| {
        m[k].as_array().is_none_or(|a| {
            !a.iter().any(|x| x == &format!("!{value}"))
                && (a
                    .iter()
                    .all(|x| x.as_str().is_some_and(|s| s.starts_with('!')))
                    || a.iter().any(|x| x == value))
        })
    })
}
pub fn get(rel: &str, url: &str) -> Result<Vec<u8>> {
    let mut last = None;
    for proxy in env::var("NJX_PROXY")
        .unwrap_or_else(|_| "direct".into())
        .split(',')
    {
        let url = if proxy == "direct" {
            url.to_owned()
        } else {
            format!("{}/{rel}", proxy.trim_end_matches('/'))
        };
        let result = output(Command::new("curl").args([
            "-q",
            "-gfsSL",
            "--proto",
            "=https,http",
            "--max-time",
            "90",
            "--",
            &url,
        ]));
        match result {
            Ok(data) => return Ok(data),
            Err(e) => last = Some(e),
        }
    }
    Err(last.context("empty NJX_PROXY")?)
}
pub fn unpack(reader: impl Read, dest: &Path, npm: bool) -> Result<()> {
    let mut extracted = BTreeSet::new();
    for entry in tar::Archive::new(reader).entries()? {
        let mut e = entry?;
        if e.header().entry_type().is_dir() || e.header().entry_type().is_pax_global_extensions() {
            continue;
        }
        ensure!(
            e.header().entry_type().is_file(),
            "unsupported archive entry"
        );
        let p = e.path()?;
        let name = p.to_str().context("non UTF-8 archive")?;
        let name = if npm {
            name.split_once('/')
                .context("missing npm prefix")?
                .1
                .trim_start_matches("./")
        } else {
            name
        };
        ensure!(safe(name), "invalid archive path {name:?}");
        let target = dest.join(name);
        if npm && !extracted.insert(target.clone()) {
            // npm may pack both "./dist/file.js" and "dist/file.js".
            // Accept identical aliases without overwriting earlier contents.
            let mut original = Sha256::new();
            let mut duplicate = Sha256::new();
            std::io::copy(&mut fs::File::open(&target)?, &mut original)?;
            std::io::copy(&mut e, &mut duplicate)?;
            ensure!(
                original.finalize() == duplicate.finalize(),
                "conflicting archive entries for {}",
                target.display()
            );
            continue;
        }
        fs::create_dir_all(target.parent().unwrap())?;
        std::io::copy(&mut e, &mut fs::File::create_new(target)?)?;
    }
    Ok(())
}
fn eligible(g: &Graph, source: &str, published: Option<&str>) -> Result<bool> {
    let security = &g.root["security"];
    if security["allow_fresh"]
        .as_array()
        .is_some_and(|a| a.iter().any(|x| x == source))
    {
        return Ok(true);
    }
    let hours = security["cooldown"]
        .as_str()
        .unwrap_or("0h")
        .strip_suffix('h')
        .context("expected cooldown in hours")?
        .parse::<i64>()?;
    if hours == 0 {
        return Ok(true);
    }
    ensure!(hours > 0, "negative cooldown");
    let t = time::OffsetDateTime::parse(
        published.context("missing publication time")?,
        &time::format_description::well_known::Rfc3339,
    )?;
    Ok((time::OffsetDateTime::now_utc() - t).whole_hours() >= hours)
}
fn latest_versions(value: &V, range: &str) -> Result<Vec<Version>> {
    let mut candidates = vec![];
    for k in value
        .as_object()
        .context("invalid registry versions")?
        .keys()
    {
        if let Ok(v) = Version::parse(k) {
            if matches(range, &v)? {
                candidates.push(v)
            }
        }
    }
    candidates.sort_by(|a, b| b.cmp(a));
    Ok(candidates)
}
// Git and JSR use minimum version selection for explicit constraints.
fn mvs_versions(value: &V, range: &str) -> Result<Vec<Version>> {
    let mut candidates = latest_versions(value, range)?;
    if !matches!(range.trim(), "*" | "") {
        candidates.reverse()
    }
    Ok(candidates)
}
fn jsr_dependencies(info: &V, m: &mut V) -> Result<()> {
    for graph in ["moduleGraph2", "moduleGraph1"] {
        for module in info[graph].as_object().into_iter().flat_map(|o| o.values()) {
            for dep in module["dependencies"].as_array().into_iter().flatten() {
                let Some(spec) = dep["specifier"].as_str() else {
                    continue;
                };
                let Some((scheme, bare)) = spec.split_once(':') else {
                    continue;
                };
                if !matches!(scheme, "jsr" | "npm") {
                    continue;
                }
                let end = bare
                    .match_indices('/')
                    .nth(usize::from(bare.starts_with('@')))
                    .map_or(bare.len(), |(i, _)| i);
                let key = format!("{scheme}:{}", &bare[..end]);
                let (source, range) = split(&key);
                valid_npm(source.split_once(':').unwrap().1)?;
                m["dependencies"][&key] = json!(format!("{source}@{range}"));
            }
        }
    }
    Ok(())
}

fn releases(name: &str, explicit: Option<&str>) -> Result<V> {
    let repo = name.strip_suffix(".git").context("expected .git")?;
    let (host, path) = repo.split_once('/').context("missing host")?;
    let mut all = json!({});
    let mut seen = BTreeSet::new();
    for page in 1.. {
        let url = if host == "github.com" {
            format!("https://api.github.com/repos/{path}/releases?per_page=100&page={page}")
        } else {
            format!("https://{host}/api/v1/repos/{path}/releases?limit=50&page={page}")
        };
        let suffix = if page == 1 {
            "list".into()
        } else {
            format!("list?page={page}")
        };
        let list = get(&format!("git/{name}/@v/{suffix}"), &url)?;
        let Ok(items) = serde_json::from_slice::<Vec<V>>(&list) else {
            for line in std::str::from_utf8(&list)?.lines() {
                let v = line.trim_start_matches('v');
                if Version::parse(v).is_ok() {
                    all[v] = json!({"tag":format!("v{v}")})
                }
            }
            break;
        };
        if !seen.insert(hash(&list)) {
            break;
        }
        for item in &items {
            if item["draft"] == true {
                continue;
            }
            if let Some(t) = item["tag_name"].as_str() {
                let v = t.strip_prefix('v').unwrap_or(t);
                if Version::parse(v).is_err()
                    || all[v]["tag"].as_str().is_some_and(|s| Some(s) == explicit)
                {
                    continue;
                }
                all[v] = json!({"tag":t,"signed":item["assets"].as_array().is_some_and(|a|a.iter().any(|x|x["name"]=="provenance.intoto.jsonl"))});
            }
        }
        if items.len() < (if host == "github.com" { 100 } else { 50 }) {
            break;
        }
    }
    if let Some(tag) = explicit {
        let v = tag.strip_prefix('v').unwrap_or(tag);
        all[v]["tag"] = json!(tag);
    }
    Ok(all)
}
fn release_url(name: &str, all: &V, v: &str) -> String {
    format!(
        "https://{}/releases/download/{}",
        name.trim_end_matches(".git"),
        all[v]["tag"].as_str().unwrap()
    )
}
fn withdrawn(doc: &V, v: &Version) -> Result<bool> {
    for r in doc["retract"].as_array().into_iter().flatten() {
        if matches(
            r["version"]
                .as_str()
                .or(r["range"].as_str())
                .context("invalid retract")?,
            v,
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}
fn pseudo(v: &str) -> Option<(&str, &str)> {
    let (date, sha) = v.strip_prefix("0.0.0-")?.split_once('-')?;
    (date.len() == 14
        && date.bytes().all(|b| b.is_ascii_digit())
        && sha.len() == 12
        && sha.bytes().all(|b| b.is_ascii_hexdigit()))
    .then_some((date, sha))
}
fn snapshot(name: &str, version: &str, dest: &Path, meta: &mut V) -> Result<()> {
    let (date, sha) = pseudo(version).context("invalid pseudo-version")?;
    let repo = tempfile::tempdir()?;
    // Use a bare repository so no checkout filters or package hooks run.
    output(
        Command::new("git")
            .args(["clone", "--bare", "--filter=blob:none", "--"])
            .arg(format!("https://{name}"))
            .arg(repo.path()),
    )?;
    let git = |args: &[&str]| output(Command::new("git").current_dir(repo.path()).args(args));
    let commit = String::from_utf8(git(&[
        "rev-parse",
        "--verify",
        &format!("{sha}^{{commit}}"),
    ])?)?;
    let commit = commit.trim();
    ensure!(commit.starts_with(sha), "commit mismatch");
    let ts = String::from_utf8(git(&["show", "-s", "--format=%ct", commit])?)?;
    let time = time::OffsetDateTime::from_unix_timestamp(ts.trim().parse()?)?;
    let stamp = time.format(&time::format_description::parse(
        "[year][month][day][hour][minute][second]",
    )?)?;
    ensure!(stamp == date, "pseudo-version timestamp mismatch");
    let archive = git(&["archive", "--format=tar", commit])?;
    unpack(&archive[..], dest, false)?;
    meta["pseudo"] = json!(true);
    meta["commit"] = json!(commit);
    meta["published_at"] = json!(time.format(&time::format_description::well_known::Rfc3339)?);
    Ok(())
}
#[derive(Debug)]
pub struct Unavailable(String);
impl std::fmt::Display for Unavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "no eligible version of {}", self.0)
    }
}
impl std::error::Error for Unavailable {}
pub fn fetch(
    g: &Graph,
    source: &str,
    range: &str,
    tag: Option<&str>,
) -> Result<(PathBuf, String, V)> {
    let (scheme, name) = source.split_once(':').context("missing source")?;
    ensure!(
        safe(name)
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._/@".contains(c)),
        "invalid package name {name}"
    );
    if scheme == "npm" {
        valid_npm(name)?
    }
    if scheme == "git" {
        ensure!(!name.contains('@'), "invalid git hostname")
    }
    if let Some(t) = tag {
        Version::parse(t.strip_prefix('v').unwrap_or(t))?;
    }
    let required = g.root["security"]["require_attestation"] == true;
    ensure!(
        !required || scheme == "git",
        "required GitHub SLSA provenance unavailable for {source}"
    );
    let prior = g.previous["package"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(
            g.lock["package"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|_| scheme == "npm" && !g.frozen),
        )
        .find(|v| {
            v["source"] == source
                && tag.is_none_or(|t| v["tag"] == t)
                && (v["range"] == range
                    || v["ranges"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|x| x == range)))
        });
    if let Some(old) = prior {
        let h = STANDARD.decode(
            old["dirhash"]
                .as_str()
                .context("missing hash")?
                .strip_prefix("h1:")
                .context("expected h1")?,
        )?;
        ensure!(h.len() == 32, "invalid dirhash");
        let path = g.cache.join("src").join(hex(&h[..8]));
        ensure!(
            matches(
                range,
                &Version::parse(old["version"].as_str().context("missing locked version")?)?
            )?,
            "locked version violates constraint"
        );
        let mut ready = path.exists();
        if let Some(pin) = old["provenance"].as_str() {
            ensure!(
                pin.len() == 64 && pin.bytes().all(|b| b.is_ascii_hexdigit()),
                "bad provenance pin"
            );
            let proof = g.cache.join("proofs").join(&pin[..16]);
            ready &= proof.exists();
            if ready {
                let release: V =
                    serde_json::from_slice(&fs::read(proof.join("nano-release.json"))?)?;
                let ver = old["version"].as_str().unwrap();
                ensure!(
                    release["name"] == source
                        && release["version"] == ver
                        && release["archive"]["dirhash"] == old["dirhash"]
                        && release["archive"]["sha256"] == old["archive_sha256"]
                        && release["commit"] == old["commit"]
                        && hash(fs::read(proof.join("provenance.intoto.jsonl"))?) == pin,
                    "cached provenance differs from lock"
                );
                let ts = provenance::package(
                    g,
                    name.strip_suffix(".git").context("expected git")?,
                    old["tag"].as_str().context("missing locked tag")?,
                    &release,
                    &proof,
                )?;
                ensure!(
                    old["published_at"] == ts,
                    "pinned Sigstore timestamp mismatch"
                );
            }
        } else if required {
            ready = false
        }
        if ready && scheme == "git" && old["pseudo"] != true {
            let notice = g.cache.join("notices").join(hash(source));
            if !g.frozen {
                // Refresh withdrawal notices on sync. Frozen builds remain offline.
                if let Ok(all) = releases(name, tag) {
                    if let Some(latest) = latest_versions(&all, "*")?.first() {
                        let v = latest.to_string();
                        let url = release_url(name, &all, &v);
                        if let Ok(raw) = get(
                            &format!("git/{name}/@v/{v}.json"),
                            &format!("{url}/nano-release.json"),
                        ) {
                            let doc: V = serde_json::from_slice(&raw)?;
                            if doc["name"] == source && doc["version"] == v {
                                atomic(&notice, &raw)?
                            }
                        }
                    }
                }
            }
            if notice.exists() {
                let doc: V = serde_json::from_slice(&fs::read(notice)?)?;
                if withdrawn(&doc, &Version::parse(old["version"].as_str().unwrap())?)? {
                    eprintln!("warning: {} was retracted", old["id"])
                }
            }
        }
        if ready {
            let mut data = old.clone();
            data["range"] = json!(range);
            return Ok((path, old["id"].as_str().context("missing id")?.into(), data));
        }
    } else {
        ensure!(!g.frozen, "missing lock for {source}")
    }
    let pin = prior.and_then(|v| v["version"].as_str()).unwrap_or(range);
    let tmp = tempfile::tempdir_in(g.cache.join("src"))?;
    let mut meta = json!({"source":source,"range":range});
    let ver = match scheme {
        "npm" => {
            let url = format!("https://registry.npmjs.org/{name}");
            let doc: V = serde_json::from_slice(&get(&format!("npm/{name}"), &url)?)?;
            let mut found = None;
            for v in latest_versions(&doc["versions"], pin)? {
                let version = v.to_string();
                if prior.is_some()
                    || platform_matches(&doc["versions"][&version])
                        && eligible(g, source, doc["time"][&version].as_str())?
                {
                    found = Some(version);
                    break;
                }
            }
            let v = found.ok_or_else(|| Unavailable(format!("{source}@{pin}")))?;
            let dist = &doc["versions"][&v]["dist"];
            let file = format!("{}-{v}.tgz", name.rsplit('/').next().unwrap());
            let bytes = get(&format!("npm/{name}/-/{file}"), &format!("{url}/-/{file}"))?;
            let sri = dist["integrity"]
                .as_str()
                .and_then(|x| x.strip_prefix("sha512-"))
                .context("npm requires SHA-512 integrity")?;
            ensure!(
                STANDARD.encode(sha2::Sha512::digest(&bytes)) == sri,
                "npm integrity mismatch"
            );
            meta["archive_sha256"] = json!(hash(&bytes));
            meta["published_at"] = doc["time"][&v].clone();
            unpack(flate2::read::GzDecoder::new(&bytes[..]), tmp.path(), true)
                .with_context(|| format!("unpacking {source}@{v}"))?;
            v
        }
        "git" if pseudo(pin).is_some() && tag.is_none() => {
            ensure!(!required, "commit snapshots lack release provenance");
            ensure!(
                name.ends_with(".git") && !name.contains('@'),
                "invalid git source"
            );
            snapshot(name, pin, tmp.path(), &mut meta)?;
            ensure!(
                prior.is_some() || eligible(g, source, meta["published_at"].as_str())?,
                "commit in cooldown"
            );
            pin.to_owned()
        }
        "git" => {
            let repo = name.strip_suffix(".git").context("expected .git")?;
            let rel = format!("git/{name}/@v");
            let all = releases(name, tag)?;
            let mut found = None;
            let mut latest_doc = V::Null;
            let mut order = mvs_versions(&all, pin)?;
            if let Some(latest) = latest_versions(&all, "*")?.into_iter().next() {
                order.insert(0, latest)
            }
            let mut latest_metadata = None;
            for (i, version) in order.into_iter().enumerate() {
                let v = version.to_string();
                let url = release_url(name, &all, &v);
                let actual_tag = all[&v]["tag"].as_str().unwrap();
                let raw =
                    if let Some((_, raw)) = latest_metadata.as_ref().filter(|(ver, _)| ver == &v) {
                        Vec::<u8>::clone(raw)
                    } else {
                        get(
                            &format!("{rel}/{v}.json"),
                            &format!("{url}/nano-release.json"),
                        )?
                    };
                let release: V = serde_json::from_slice(&raw)?;
                ensure!(
                    release["name"] == source && release["version"] == v,
                    "release identity mismatch"
                );
                let notice = i == 0 && version.pre.is_empty();
                if !notice && g.compatible(&release).is_err() {
                    continue;
                }
                if !notice && withdrawn(&latest_doc, &version)? {
                    if prior.is_none() {
                        continue;
                    }
                    eprintln!("warning: {source}@{v} was retracted");
                }
                let signed = required
                    || release.get("attestation").is_some()
                    || all[&v]["signed"] == true
                    || prior.is_some_and(|p| p["provenance"].is_string());
                if !notice
                    && prior.is_none()
                    && tag.is_none()
                    && !signed
                    && !eligible(g, source, release["published_at"].as_str())?
                {
                    continue;
                }
                let mut attested = None;
                let mut published = release["published_at"].clone();
                let file = release["archive"]["file"]
                    .as_str()
                    .context("missing archive")?;
                ensure!(
                    safe(file) && !file.contains('/') && file.ends_with(".njp"),
                    "invalid archive"
                );
                if signed {
                    let bundle = get(
                        &format!("{rel}/{v}.intoto.jsonl"),
                        &format!("{url}/provenance.intoto.jsonl"),
                    )?;
                    let pin = hash(&bundle);
                    let base = g.cache.join("proofs");
                    fs::create_dir_all(&base)?;
                    let temp = tempfile::tempdir_in(&base)?;
                    let dir = temp.path();
                    atomic(&dir.join("nano-release.json"), &raw)?;
                    atomic(&dir.join("provenance.intoto.jsonl"), &bundle)?;
                    if notice {
                        provenance::metadata(g, repo, actual_tag, &release, dir)?;
                        latest_metadata = Some((v.clone(), raw));
                        latest_doc = release;
                        continue;
                    }
                    let bytes = if base.join(&pin[..16]).join(file).is_file() {
                        fs::read(base.join(&pin[..16]).join(file))?
                    } else {
                        get(&format!("{rel}/{v}.njp"), &format!("{url}/{file}"))?
                    };
                    atomic(&dir.join(file), &bytes)?;
                    published = json!(provenance::package(g, repo, actual_tag, &release, dir)?);
                    if !base.join(&pin[..16]).exists() {
                        fs::rename(dir, base.join(&pin[..16]))?
                    }
                    attested = Some((pin, bytes));
                }
                if notice {
                    latest_metadata = Some((v.clone(), raw));
                    latest_doc = release;
                    continue;
                }
                if signed
                    && prior.is_none()
                    && tag.is_none()
                    && !eligible(g, source, published.as_str())?
                {
                    continue;
                }
                meta["tag"] = json!(actual_tag);
                let bytes = if let Some((pin, bytes)) = attested {
                    meta["provenance"] = json!(pin);
                    meta["commit"] = release["commit"].clone();
                    bytes
                } else {
                    get(&format!("{rel}/{v}.njp"), &format!("{url}/{file}"))?
                };
                ensure!(
                    release["archive"]["sha256"] == hash(&bytes),
                    "release integrity mismatch"
                );
                meta["archive_sha256"] = json!(hash(&bytes));
                meta["published_at"] = published;
                unpack(zstd::Decoder::new(&bytes[..])?, tmp.path(), false)?;
                ensure!(
                    release["archive"]["dirhash"]
                        == format!("h1:{}", STANDARD.encode(digest(&files(tmp.path())?))),
                    "release dirhash mismatch"
                );
                found = Some(v);
                break;
            }
            found.context("no eligible Git release")?
        }
        "jsr" => {
            let fetch = |file: &str| {
                get(
                    &format!("jsr/{name}/{file}"),
                    &format!("https://jsr.io/{name}/{file}"),
                )
            };
            let doc: V = serde_json::from_slice(&fetch("meta.json")?)?;
            let mut found = None;
            for v in mvs_versions(&doc["versions"], pin)? {
                let v = v.to_string();
                let info = &doc["versions"][&v];
                if prior.is_some()
                    || info["yanked"] != true && eligible(g, source, info["createdAt"].as_str())?
                {
                    found = Some(v);
                    break;
                }
            }
            let v = found.context("no eligible JSR version")?;
            let info: V = serde_json::from_slice(&fetch(&format!("{v}_meta.json"))?)?;
            meta["published_at"] = doc["versions"][&v]["createdAt"].clone();
            let mut m = json!({"schema":1,"exports":info["exports"]});
            jsr_dependencies(&info, &mut m)?;
            let entries: Vec<_> = info["manifest"]
                .as_object()
                .context("missing JSR manifest")?
                .iter()
                .collect();
            for chunk in entries.chunks(8) {
                std::thread::scope(|scope| -> Result<()> {
                    let mut jobs = vec![];
                    for &(k, item) in chunk {
                        let path = k.trim_start_matches('/');
                        ensure!(safe(path), "invalid JSR path");
                        let file = format!("{v}/{path}");
                        let dest = tmp.path().join(path);
                        let fetch = &fetch;
                        jobs.push(scope.spawn(move || -> Result<()> {
                            let b = fetch(&file)?;
                            ensure!(
                                item["checksum"] == format!("sha256-{}", hash(&b)),
                                "JSR checksum mismatch {path}"
                            );
                            atomic(&dest, &b)
                        }));
                    }
                    for job in jobs {
                        job.join()
                            .map_err(|_| anyhow::anyhow!("JSR worker failed"))??
                    }
                    Ok(())
                })?;
            }
            for dep in info["dependencies"].as_array().into_iter().flatten() {
                let key = format!(
                    "{}:{}",
                    dep["kind"].as_str().context("dependency kind")?,
                    dep["name"].as_str().context("dependency name")?
                );
                m["dependencies"][key] = dep["constraint"].clone();
            }
            atomic(
                &tmp.path().join("nano.toml"),
                toml::to_string(&m)?.as_bytes(),
            )?;
            v
        }
        _ => bail!("unsupported source {source}"),
    };
    meta["version"] = json!(ver);
    meta.as_object_mut().unwrap().retain(|_, v| !v.is_null());
    if let Some(old) = prior {
        ensure!(
            old["archive_sha256"] == meta["archive_sha256"]
                && (old["pseudo"] != true || old["commit"] == meta["commit"]),
            "locked archive changed"
        )
    }
    let content = digest(&files(tmp.path())?);
    let dest = g.cache.join("src").join(hex(&content[..8]));
    if dest.exists() {
        ensure!(digest(&files(&dest)?) == content, "corrupted source cache")
    }
    if !dest.exists() {
        for k in files(tmp.path())?.keys() {
            let path = tmp.path().join(k);
            let mut perms = path.metadata()?.permissions();
            perms.set_readonly(true);
            fs::set_permissions(&path, perms)?;
        }
        fs::rename(tmp.path(), &dest)?
    }
    Ok((dest, format!("{source}@{ver}"), meta))
}
pub fn pack() -> Result<()> {
    let mut m = manifest(Path::new("."))?;
    validate(&m)?;
    let mut files = files(Path::new("."))?;
    if let Some(exports) = m["exports"].as_object_mut() {
        let patterns: Vec<_> = exports
            .keys()
            .filter(|k| k.contains('*'))
            .cloned()
            .collect();
        for key in patterns {
            let value = exports.remove(&key).unwrap();
            let (prefix, suffix) = value
                .as_str()
                .and_then(|v| v.strip_prefix("./"))
                .and_then(|v| v.split_once('*'))
                .context("wildcard export requires ./path/*")?;
            ensure!(
                key.starts_with("./") && key.matches('*').count() == 1 && !suffix.contains('*'),
                "invalid wildcard"
            );
            let mut found = false;
            for path in files.keys() {
                if let Some(part) = path
                    .strip_prefix(prefix)
                    .and_then(|p| p.strip_suffix(suffix))
                {
                    if !archive::js(path) && !path.ends_with(".json") {
                        continue;
                    }
                    let public = key.replace('*', part);
                    ensure!(safe(&public[2..]), "invalid wildcard export");
                    exports.entry(public).or_insert(json!(format!("./{path}")));
                    found = true;
                }
            }
            ensure!(found, "unmatched export {key}");
        }
        let mut packed = m.clone();
        packed.as_object_mut().unwrap().remove("nano");
        files.insert(
            "nano.toml".into(),
            toml::to_string_pretty(&packed)?.into_bytes(),
        );
    }
    let name = m["package"]["name"]
        .as_str()
        .context("missing package name")?;
    let version = Version::parse(
        m["package"]["version"]
            .as_str()
            .context("missing version")?,
    )?;
    let short = name
        .rsplit('/')
        .next()
        .unwrap()
        .strip_suffix(".git")
        .context("expected git package")?;
    ensure!(safe(short), "invalid name");
    let temp = tempfile::tempdir()?;
    let meta = temp.path().join("meta.json");
    let mut cmd = Command::new(tool("esbuild")?);
    cmd.args([
        "--bundle",
        "--platform=node",
        "--packages=external",
        "--format=esm",
        "--outbase=.",
    ])
    .arg(format!("--outdir={}", temp.path().join("out").display()))
    .arg(format!("--metafile={}", meta.display()));
    let mut entries = BTreeSet::new();
    for key in ["exports", "bin"] {
        for item in m[key].as_object().into_iter().flat_map(|v| v.values()) {
            let path = item
                .as_str()
                .and_then(|v| v.strip_prefix("./"))
                .context("package entries must start with ./")?;
            ensure!(safe(path) && !path.contains('*'), "invalid entry path");
            entries.insert(format!("./{path}"));
        }
    }
    ensure!(!entries.is_empty(), "package requires exports or bin");
    output(cmd.args(&entries))?;
    let declarations = temp.path().join("declarations");
    let sources: Vec<_> = entries.iter().filter(|p| archive::js(p)).collect();
    if !sources.is_empty() {
        output(
            Command::new(tool("tsc")?)
                .args([
                    "--ignoreConfig",
                    "--allowJs",
                    "--declaration",
                    "--emitDeclarationOnly",
                    "--noCheck",
                    "--rootDir",
                    ".",
                    "--outDir",
                ])
                .arg(&declarations)
                .args(sources),
        )
        .context("generating declarations with tsgo")?;
    }
    let graph: V = serde_json::from_slice(&fs::read(meta)?)?;
    let inputs = graph["inputs"].as_object().context("missing inputs")?;
    ensure!(
        inputs.keys().all(|name| safe(name)),
        "source outside package"
    );
    let mut patterns = archive::patterns(&m, "include")?;
    patterns.extend(archive::patterns(&m, "embed")?);
    files.retain(|k, _| {
        k == "nano.toml" || patterns.iter().any(|p| p.matches(k)) || inputs.contains_key(k)
    });
    if declarations.exists() {
        for (path, data) in archive::files(&declarations)? {
            ensure!(
                !files.contains_key(&path),
                "declaration conflicts with {path}"
            );
            files.insert(path, data);
        }
    }
    let mut tar = tar::Builder::new(zstd::Encoder::new(Vec::new(), 9)?);
    for (k, b) in &files {
        let mut h = tar::Header::new_gnu();
        h.set_size(b.len() as u64);
        let mut mode = 0o644;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::metadata(k).is_ok_and(|v| v.permissions().mode() & 0o111 != 0) {
                mode = 0o755;
            }
        }
        h.set_mode(mode);
        h.set_cksum();
        tar.append_data(&mut h, k, &b[..])?
    }
    let bytes = tar.into_inner()?.finish()?;
    let file = format!("{short}-{version}.njp");
    let mut meta = json!({"schema":1,"name":name,"version":version.to_string(),"tag":format!("v{version}"),"dependencies":m["dependencies"],"runtime":m["runtime"],"retract":m["retract"],"archive":{"file":file,"sha256":hash(&bytes),"size":bytes.len(),"dirhash":format!("h1:{}",STANDARD.encode(digest(&files)))}});
    if let Some(commit) = env::var("GITHUB_SHA").ok().or_else(|| {
        String::from_utf8(output(Command::new("git").args(["rev-parse", "HEAD"])).ok()?)
            .ok()
            .map(|s| s.trim().to_owned())
    }) {
        meta["commit"] = json!(commit)
    }
    if let Ok(ts) = env::var("NJX_PUBLISHED_AT") {
        meta["published_at"] = json!(ts)
    }
    atomic(Path::new(&file), &bytes)?;
    atomic(
        Path::new("nano-release.json"),
        &serde_json::to_vec_pretty(&meta)?,
    )
}

// Only merge versions in the same major when each edge accepts the result.
pub fn unify(lock: &V) -> Result<Option<V>> {
    let mut groups: BTreeMap<(&str, u64), Vec<(Version, &V)>> = BTreeMap::new();
    for p in lock["package"].as_array().unwrap() {
        if let Some(v) = p["version"].as_str() {
            let version = Version::parse(v)?;
            groups
                .entry((p["source"].as_str().unwrap(), version.major))
                .or_default()
                .push((version, p));
        }
    }
    let mut selected = vec![];
    let mut changed = false;
    for mut group in groups.into_values() {
        group.sort_by(|a, b| a.0.cmp(&b.0));
        let (max, p) = group.last().unwrap();
        let mut merged = (*p).clone();
        for (_, other) in &group[..group.len() - 1] {
            let ranges = other["ranges"].as_array().unwrap();
            if ranges
                .iter()
                .all(|r| matches(r.as_str().unwrap(), max).unwrap_or(false))
            {
                merged["ranges"]
                    .as_array_mut()
                    .unwrap()
                    .extend(ranges.clone());
                changed = true;
            } else {
                selected.push((*other).clone())
            }
        }
        selected.push(merged)
    }
    Ok(changed.then(|| json!({"package":selected})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn npm_archive_aliases_must_agree() {
        for content in [b"a", b"b"] {
            let mut archive = tar::Builder::new(Vec::new());
            for (name, bytes) in [("package/./file.js", b"a"), ("package/file.js", content)] {
                let mut header = tar::Header::new_gnu();
                header.set_size(1);
                header.set_mode(0o644);
                header.set_cksum();
                archive.append_data(&mut header, name, &bytes[..]).unwrap();
            }
            let dir = tempfile::tempdir().unwrap();
            let data = archive.into_inner().unwrap();
            assert_eq!(unpack(&data[..], dir.path(), true).is_ok(), content == b"a");
            assert_eq!(fs::read(dir.path().join("file.js")).unwrap(), b"a");
        }
    }
    #[test]
    fn scoped_imports_and_constraints() {
        assert_eq!(split("npm:@scope/pkg"), ("npm:@scope/pkg", "*"));
        assert_eq!(split("jsr:@std/path@^1.0"), ("jsr:@std/path", "^1.0"));
        assert!(matches(">=0.2.0 <0.2.3", &Version::parse("0.2.2").unwrap()).unwrap());
        assert!(!matches("1.0.0", &Version::parse("1.0.1").unwrap()).unwrap());
    }
    #[test]
    fn npm_ranges_and_latest() {
        let version = Version::parse("1.2.3").unwrap();
        for r in ["1.2.0 - 2.3.4", ">= 1.0.0", "v1.2.3", "", "1.2.x"] {
            assert!(matches(r, &version).unwrap(), "{r}")
        }
        let versions_doc = json!({"1.2.0":{},"1.2.3":{},"1.3.0-beta.1":{}});
        for range in ["*", "", ">=0", "^1", "~1.2", "1.2.x", ">=1.2 <2"] {
            assert_eq!(
                latest_versions(&versions_doc, range).unwrap()[0],
                version,
                "{range}"
            );
        }
        assert_eq!(
            latest_versions(&versions_doc, "1.2.0").unwrap()[0].to_string(),
            "1.2.0"
        );
        assert_eq!(
            mvs_versions(&versions_doc, "^1").unwrap()[0].to_string(),
            "1.2.0"
        );
        assert_eq!(mvs_versions(&versions_doc, "*").unwrap()[0], version);
        assert!(spec("owner/repo", &json!("*")).is_err());
        assert!(spec("@owner/repo", &json!("*")).is_ok());
    }
    #[test]
    fn jsr_graph() {
        let mut m = json!({});
        jsr_dependencies(&json!({"moduleGraph2":{"/walk.ts":{"dependencies":[{"specifier":"jsr:@std/path@^1.1.1/join"},{"specifier":"./local.ts"}]}}}),&mut m).unwrap();
        assert_eq!(
            m["dependencies"],
            json!({"jsr:@std/path@^1.1.1":"jsr:@std/path@^1.1.1"})
        );
    }
    #[test]
    fn minimum_compatible_versions() {
        let lock = json!({"package":[
        {"source":"npm:a","version":"1.0.0","ranges":["^1"]},
        {"source":"npm:a","version":"1.3.0","ranges":["^1.3"]},
        {"source":"npm:a","version":"2.0.0","ranges":["^2"]}
        ]});
        let selection = unify(&lock).unwrap().unwrap();
        assert_eq!(selection["package"][0]["version"], "1.3.0");
        assert_eq!(selection["package"][1]["version"], "2.0.0");
        assert!(unify(&selection).unwrap().is_none());
    }
}
