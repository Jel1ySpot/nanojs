use super::*;
use semver::{Version, VersionReq};
use std::io::Read;
pub fn split(s: &str) -> (&str, &str) {
    match s.rsplit_once('@') {
        Some((n, v)) if !n.is_empty() && !n.ends_with(':') => (n, v),
        _ => (s, "*"),
    }
}
pub fn spec(k: &str, v: &V) -> Result<(String, String)> {
    if let Some(git) = v["git"].as_str() {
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
    for item in range.split("||") {
        let item = item.trim();
        if let Ok(exact) = Version::parse(item) {
            if exact == *v {
                return Ok(true);
            }
            continue;
        }
        let r = item.split_whitespace().collect::<Vec<_>>().join(", ");
        if VersionReq::parse(&r)?.matches(v) {
            return Ok(true);
        }
    }
    Ok(false)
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
            "-fsSL",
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
    for entry in tar::Archive::new(reader).entries()? {
        let mut e = entry?;
        if e.header().entry_type().is_dir() {
            continue;
        }
        ensure!(
            e.header().entry_type().is_file(),
            "unsupported archive entry"
        );
        let p = e.path()?;
        let name = p.to_str().context("non UTF-8 archive")?;
        let name = if npm {
            name.split_once('/').context("missing npm prefix")?.1
        } else {
            name
        };
        ensure!(safe(name), "invalid archive path");
        let target = dest.join(name);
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
fn versions(value: &V, range: &str) -> Result<Vec<Version>> {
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
    candidates.sort();
    Ok(candidates)
}
pub fn fetch(g: &Graph, source: &str, range: &str) -> Result<(PathBuf, String, V)> {
    let (scheme, name) = source.split_once(':').context("missing source")?;
    ensure!(
        safe(name)
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._/@".contains(c)),
        "invalid package name {name}"
    );
    let required = g.root["security"]["require_attestation"] == true;
    ensure!(
        !required || scheme == "git",
        "required GitHub SLSA provenance unavailable for {source}"
    );
    let prior = g.previous["package"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| {
            v["source"] == source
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
        let path = g.cache.join("src").join(hex(&h));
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
            let proof = g.cache.join("proofs").join(pin);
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
                    ver,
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
            for v in versions(&doc["versions"], pin)? {
                let version = v.to_string();
                if prior.is_some() || eligible(g, source, doc["time"][&version].as_str())? {
                    found = Some(version);
                    break;
                }
            }
            let v = found.with_context(|| format!("no eligible {source}@{pin}"))?;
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
            unpack(flate2::read::GzDecoder::new(&bytes[..]), tmp.path(), true)?;
            v
        }
        "git" => {
            let repo = name.strip_suffix(".git").context("expected .git")?;
            let rel = format!("git/{name}/@v");
            let list = get(
                &format!("{rel}/list"),
                &format!(
                    "https://api.github.com/repos/{}/releases?per_page=100",
                    repo.strip_prefix("github.com/").unwrap_or(repo)
                ),
            )?;
            let mut all = json!({});
            if let Ok(releases) = serde_json::from_slice::<Vec<V>>(&list) {
                for release in releases {
                    if let Some(tag) = release["tag_name"].as_str() {
                        all[tag.trim_start_matches('v')] =
                            json!(release["assets"].as_array().is_some_and(|a| a
                                .iter()
                                .any(|item| item["name"] == "provenance.intoto.jsonl")))
                    }
                }
            } else {
                for v in std::str::from_utf8(&list)?.lines() {
                    all[v] = json!(false)
                }
            }
            let mut found = None;
            let mut retracted = vec![];
            let mut order = versions(&all, pin)?;
            if let Some(latest) = versions(&all, "*")?.pop() {
                order.insert(0, latest)
            }
            let mut latest_metadata = None;
            for (i, version) in order.into_iter().enumerate() {
                let v = version.to_string();
                let url = format!("https://{repo}/releases/download/v{v}");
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
                let signed = required
                    || release.get("attestation").is_some()
                    || all[&v] == true
                    || prior.is_some_and(|p| p["provenance"].is_string());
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
                    let bytes = if base.join(&pin).join(file).is_file() {
                        fs::read(base.join(&pin).join(file))?
                    } else {
                        get(&format!("{rel}/{v}.njp"), &format!("{url}/{file}"))?
                    };
                    atomic(&dir.join(file), &bytes)?;
                    published = json!(provenance::package(g, repo, &v, &release, dir)?);
                    if !base.join(&pin).exists() {
                        fs::rename(dir, base.join(&pin))?
                    }
                    attested = Some((pin, bytes));
                }
                if i == 0 && version.pre.is_empty() {
                    latest_metadata = Some((v.clone(), raw));
                    for r in release["retract"].as_array().into_iter().flatten() {
                        retracted.push(
                            r["version"]
                                .as_str()
                                .or(r["range"].as_str())
                                .context("invalid retract")?
                                .to_owned(),
                        )
                    }
                    continue;
                }
                if prior.is_none()
                    && (!eligible(g, source, published.as_str())?
                        || retracted
                            .iter()
                            .any(|r| matches(r, &version).unwrap_or(true)))
                {
                    continue;
                }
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
            for v in versions(&doc["versions"], pin)? {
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
            let mut m = json!({"schema":1,"exports":info["exports"]});
            for (k, item) in info["manifest"]
                .as_object()
                .context("missing JSR manifest")?
            {
                let path = k.trim_start_matches('/');
                ensure!(safe(path), "invalid JSR path");
                let b = fetch(&format!("{v}/{path}"))?;
                ensure!(
                    item["checksum"] == format!("sha256-{}", hash(&b)),
                    "JSR checksum mismatch"
                );
                atomic(&tmp.path().join(path), &b)?;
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
            old["archive_sha256"] == meta["archive_sha256"],
            "locked archive changed"
        )
    }
    let content = digest(&files(tmp.path())?);
    let dest = g.cache.join("src").join(hex(&content));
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
    let m = manifest(Path::new("."))?;
    validate(&m)?;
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
    output(cmd.args(entries))?;
    let graph: V = serde_json::from_slice(&fs::read(meta)?)?;
    let inputs = graph["inputs"].as_object().context("missing inputs")?;
    ensure!(
        inputs.keys().all(|name| safe(name)),
        "source outside package"
    );
    let mut files = files(Path::new("."))?;
    let mut patterns = archive::patterns(&m, "include")?;
    patterns.extend(archive::patterns(&m, "embed")?);
    files.retain(|k, _| {
        k == "nano.toml" || patterns.iter().any(|p| p.matches(k)) || inputs.contains_key(k)
    });
    let mut tar = tar::Builder::new(zstd::Encoder::new(Vec::new(), 9)?);
    for (k, b) in &files {
        let mut h = tar::Header::new_gnu();
        h.set_size(b.len() as u64);
        h.set_mode(0o644);
        h.set_cksum();
        tar.append_data(&mut h, k, &b[..])?
    }
    let bytes = tar.into_inner()?.finish()?;
    let file = format!("{short}-{version}.njp");
    let mut meta = json!({"schema":1,"name":name,"version":version.to_string(),"tag":format!("v{version}"),"dependencies":m["dependencies"],"runtime":m["runtime"],"retract":m["retract"],"archive":{"file":file,"sha256":hash(&bytes),"size":bytes.len(),"dirhash":format!("h1:{}",STANDARD.encode(digest(&files)))}});
    if let Some(commit) = env::var_os("GITHUB_SHA") {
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
    fn scoped_imports_and_constraints() {
        assert_eq!(split("npm:@scope/pkg"), ("npm:@scope/pkg", "*"));
        assert_eq!(split("jsr:@std/path@^1.0"), ("jsr:@std/path", "^1.0"));
        assert!(matches(">=0.2.0 <0.2.3", &Version::parse("0.2.2").unwrap()).unwrap());
        assert!(!matches("1.0.0", &Version::parse("1.0.1").unwrap()).unwrap());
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
