use super::*;

#[path = "../../src/engine/cjs_exports.rs"]
mod analysis;

fn named_exports(files: &Files, entry: &str) -> String {
    use std::collections::BTreeSet;
    let mut names = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut pending = vec![entry.to_owned()];
    while let Some(name) = pending.pop() {
        if !seen.insert(name.clone()) {
            continue;
        }
        let Some(source) = files.get(&name).and_then(|b| std::str::from_utf8(b).ok()) else {
            continue;
        };
        let exports = analysis::scan(source);
        names.extend(exports.names);
        for spec in exports.reexports {
            if !spec.starts_with("./") && !spec.starts_with("../") {
                continue;
            }
            let mut dir = Path::new(&name).parent().unwrap().to_owned();
            for part in spec.split('/') {
                match part {
                    "." => (),
                    ".." => {
                        dir.pop();
                    }
                    path => dir.push(path),
                }
            }
            for suffix in ["", ".js", ".cjs", "/index.js"] {
                let path = format!("{}{suffix}", dir.display());
                if files.contains_key(&path) {
                    pending.push(path);
                    break;
                }
            }
        }
    }
    names.into_iter().collect::<Vec<_>>().join(",")
}

pub type Files = BTreeMap<String, Vec<u8>>;
pub fn files(dir: &Path) -> Result<Files> {
    fn visit(root: &Path, dir: &Path, out: &mut Files) -> Result<()> {
        for e in fs::read_dir(dir)? {
            let e = e?;
            let p = e.path();
            let ty = e.file_type()?;
            if matches!(
                e.file_name().to_str(),
                Some(
                    "node_modules"
                        | ".git"
                        | "target"
                        | "deps"
                        | "nano.lock"
                        | "nano-release.json"
                        | ".env"
                )
            ) || p.extension().is_some_and(|e| e == "njp" || e == "njc")
            {
                continue;
            }
            ensure!(!ty.is_symlink(), "symlink in package: {}", p.display());
            if ty.is_dir() {
                visit(root, &p, out)?
            } else if ty.is_file() {
                let name = p.strip_prefix(root)?.to_str().context("non-UTF8 path")?;
                ensure!(safe(name), "invalid path {name}");
                out.insert(name.into(), fs::read(p)?);
            }
        }
        Ok(())
    }
    let mut out = Files::new();
    visit(dir, dir, &mut out)?;
    Ok(out)
}
pub fn digest(files: &Files) -> [u8; 32] {
    let mut h = Sha256::new();
    for (path, b) in files {
        h.update(format!("{}  {path}\n", hex(&Sha256::digest(b))))
    }
    h.finalize().into()
}
pub fn patterns(m: &V, field: &str) -> Result<Vec<glob::Pattern>> {
    m["assets"][field]
        .as_array()
        .into_iter()
        .flatten()
        .map(|p| {
            Ok(glob::Pattern::new(
                p.as_str().context("invalid asset pattern")?,
            )?)
        })
        .collect()
}
pub fn js(name: &str) -> bool {
    !name.ends_with(".d.ts")
        && !name.ends_with(".d.mts")
        && !name.ends_with(".d.cts")
        && matches!(
            name.rsplit('.').next(),
            Some("js" | "jsx" | "cjs" | "mjs" | "ts" | "mts" | "tsx")
        )
}
pub fn transform(path: &Path, bundle: bool) -> Result<Vec<u8>> {
    let mut cmd = Command::new(tool("esbuild")?);
    cmd.arg(path)
        .args(["--target=es2022", "--platform=node", "--format=esm"]);
    if bundle {
        cmd.args(["--bundle", "--packages=external"]);
    }
    output(&mut cmd)
}
#[derive(Debug)]
struct CompileError(String);
impl std::fmt::Display for CompileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for CompileError {}

struct Worker(std::process::Child);
impl Drop for Worker {
    fn drop(&mut self) {
        self.0.stdin.take();
        let _ = self.0.wait();
    }
}
pub struct Compiler {
    pub bin: PathBuf,
    pub fp: Vec<u8>,
    pub version: String,
    pub features: Vec<String>,
    worker: std::cell::RefCell<Option<Worker>>,
}
impl Compiler {
    pub fn new(bin: PathBuf) -> Result<Self> {
        let info: V = serde_json::from_slice(&output(Command::new(&bin).arg("--compiler-info"))?)?;
        Ok(Self {
            bin,
            worker: Default::default(),
            fp: serde_json::from_value(info["fingerprint"].clone())?,
            version: serde_json::from_value(info["version"].clone())?,
            features: serde_json::from_value(info["features"].clone())?,
        })
    }
    fn compile(&self, src: &[u8], cjs: bool) -> Result<Vec<u8>> {
        use std::{io::Read, process::Stdio};
        let mut slot = self.worker.borrow_mut();
        if slot.is_none() {
            *slot = Some(Worker(
                Command::new(&self.bin)
                    .args(["compile", "--stdio"])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()?,
            ));
        }
        let child = &mut slot.as_mut().unwrap().0;
        let input = child.stdin.as_mut().unwrap();
        input.write_all(&[cjs as u8])?;
        input.write_all(&u32::try_from(src.len())?.to_le_bytes())?;
        input.write_all(src)?;
        let out = child.stdout.as_mut().unwrap();
        let mut head = [0; 5];
        out.read_exact(&mut head)
            .context("expected nanojs compile --stdio response")?;
        let mut b = vec![0; u32::from_le_bytes(head[1..].try_into()?) as usize];
        out.read_exact(&mut b)?;
        if head[0] == 1 {
            return Err(CompileError(String::from_utf8(b)?).into());
        }
        ensure!(head[0] == 0, "invalid compiler status");
        ensure!(
            b.len() >= 64
                && &b[..10] == b"NJSQBC\0\0\x01\0"
                && (self.fp.is_empty() || b[24..32] == self.fp)
                && Sha256::digest(&b[64..])[..] == b[32..64],
            "invalid compiler output"
        );
        Ok(b)
    }
    pub fn assemble(
        &self,
        id: &str,
        dir: &Path,
        m: &V,
        files: &Files,
        deps: &Map,
    ) -> Result<Vec<u8>> {
        let embed = patterns(m, "embed")?;
        let mut payload = BTreeMap::new();
        let npm = m.get("nano").is_none();
        for (name, bytes) in files {
            let p = dir.join(name);
            let (kind, data) = if embed.iter().any(|pat| pat.matches(name)) {
                (4, bytes.clone())
            } else if name.ends_with(".json") {
                (2, bytes.clone())
            } else if npm && name.ends_with(".node") {
                // Keep the route resolvable without embedding or executing native code.
                (
                    3,
                    format!("nanojs does not support native addons: {id}/{name}").into_bytes(),
                )
            } else if js(name) {
                if npm && name.ends_with(".ts") && files.contains_key(&name.replace(".ts", ".js")) {
                    continue;
                }
                let mode = if npm && name.ends_with(".js") {
                    commonjs(files, name)?
                } else {
                    Some(name.ends_with(".cjs"))
                };
                let transformed;
                let src = if !name.ends_with("js") || name.ends_with(".jsx") {
                    transformed = transform(&p, false)?;
                    &transformed
                } else {
                    bytes
                };
                // Let QuickJS disambiguate untyped .js files without executing them.
                let cjs = mode.unwrap_or(true);
                let compiled = self
                    .compile(src, cjs)
                    .map(|bytes| (u8::from(cjs), bytes))
                    .or_else(|err| {
                        if mode.is_some() || !err.is::<CompileError>() {
                            return Err(err);
                        }
                        self.compile(src, false)
                            .map(|bytes| (0, bytes))
                            .map_err(|other| {
                                if other.is::<CompileError>() {
                                    err
                                } else {
                                    other
                                }
                            })
                    });
                match compiled {
                    Ok((kind, bytes)) => (kind, bytes[64..].to_vec()),
                    // npm tarballs may contain intentionally invalid sources. Preserve
                    // parser errors for the exact file, including dynamic requires.
                    Err(err) if npm && err.is::<CompileError>() => {
                        (3, format!("{id}/{name}: {err}").into_bytes())
                    }
                    Err(err) => return Err(err).with_context(|| format!("compiling {id}/{name}")),
                }
            } else {
                continue;
            };
            payload.insert(name.clone(), (kind, data));
        }
        let ids: BTreeMap<_, _> = payload
            .keys()
            .enumerate()
            .map(|(i, k)| (k.clone(), i))
            .collect();
        let esm = exports(m, &ids, "import")?;
        let cjs = exports(m, &ids, "require")?;
        let mut pool = vec![];
        let mut string = |s: &str| {
            let off = pool.len();
            pool.extend(s.as_bytes());
            pool.push(0);
            off
        };
        let mut b = b"NJSQBC\0\0\x02\0".to_vec();
        b.extend(
            (if payload.values().any(|v| v.0 == 4) {
                2u16
            } else {
                0
            })
            .to_le_bytes(),
        );
        put(&mut b, 64)?;
        b.extend([0; 8]);
        b.extend(&self.fp);
        b.resize(64, 0);
        put(&mut b, string(id))?;
        b.extend(digest(files));
        for n in [deps.len(), esm.len(), cjs.len(), ids.len(), 0] {
            put(&mut b, n)?
        }
        for (k, v) in deps {
            put(&mut b, string(k))?;
            put(&mut b, string(v))?
        }
        for table in [esm, cjs] {
            for (k, v) in table {
                put(&mut b, string(&k))?;
                put(&mut b, v)?
            }
        }
        let mut pos = vec![];
        for (k, (kind, data)) in &payload {
            put(&mut b, string(k))?;
            b.extend([*kind, 0, 0, 0]);
            pos.push(b.len());
            b.extend([0; 8]);
            b.extend((data.len() as u64).to_le_bytes());
            // Zero denotes an older archive or a file without static CJS names.
            let names = if *kind == 1 {
                named_exports(files, k)
            } else {
                String::new()
            };
            put(&mut b, if names.is_empty() { 0 } else { string(&names) })?;
        }
        b[116..120].copy_from_slice(&u32::try_from(pool.len())?.to_le_bytes());
        b.extend(pool);
        let len = (b.len() - 64) as u64;
        b[16..24].copy_from_slice(&len.to_le_bytes());
        for (off, (_, data)) in pos.into_iter().zip(payload.into_values()) {
            align(&mut b);
            let offset = b.len() as u64;
            b[off..off + 8].copy_from_slice(&offset.to_le_bytes());
            b.extend(data)
        }
        let hash = Sha256::digest(&b[64..]);
        b[32..64].copy_from_slice(&hash);
        Ok(b)
    }
}
// Detached records are keyed by the full digest of the unsigned NJC.
pub fn attach(bytes: &mut Vec<u8>) -> Result<bool> {
    let Some(dir) = env::var_os("NJX_SIGNATURE_DIR") else {
        return Ok(false);
    };
    let path = PathBuf::from(dir).join(format!("{}.sig", hash(&*bytes)));
    let mut block = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    let size = block.len();
    ensure!(size <= signatures::MAX_BLOCK, "signature block too large");
    let mut rest = &block[..];
    let mut count = 0u16;
    while !rest.is_empty() {
        let (header, data) = rest
            .split_at_checked(40)
            .context("invalid signature record")?;
        let n = u32::from_le_bytes(header[4..8].try_into()?) as usize;
        rest = data.get(n..).context("truncated signature")?;
        count += 1;
    }
    block.extend(signatures::SIG_MAGIC);
    block.extend(1u16.to_le_bytes());
    block.extend(count.to_le_bytes());
    put(&mut block, size)?;
    signatures::signatures(&block).map_err(anyhow::Error::msg)?;
    bytes.extend(block);
    Ok(true)
}
pub fn align(b: &mut Vec<u8>) {
    b.resize(b.len().next_multiple_of(8), 0)
}
pub fn put(b: &mut Vec<u8>, v: usize) -> Result<()> {
    b.extend(u32::try_from(v)?.to_le_bytes());
    Ok(())
}
fn commonjs(files: &Files, name: &str) -> Result<Option<bool>> {
    for dir in Path::new(name).ancestors().skip(1) {
        if let Some(bytes) = files.get(dir.join("package.json").to_str().unwrap()) {
            return Ok(match serde_json::from_slice::<V>(bytes)?["type"].as_str() {
                Some("module") => Some(false),
                Some("commonjs") => Some(true),
                _ => None,
            });
        }
    }
    Ok(None)
}
fn select<'a>(v: &'a V, mode: &str) -> Option<&'a str> {
    if let Some(a) = v.as_array() {
        return a.iter().find_map(|x| select(x, mode));
    }
    if v.is_object() {
        return ["nanojs", "node", mode, "default"]
            .iter()
            .find_map(|k| v.get(*k).and_then(|x| select(x, mode)));
    }
    v.as_str()
}
pub fn exports(
    m: &V,
    ids: &BTreeMap<String, usize>,
    mode: &str,
) -> Result<BTreeMap<String, usize>> {
    let mut out = BTreeMap::new();
    // Private keys occupy a disjoint namespace from public "." and "./..." keys.
    if let Some(imports) = m["imports"].as_object() {
        for (key, value) in imports {
            if key.starts_with('#')
                && key.len() > 1
                && !key.starts_with("#/")
                && !key.contains('\0')
            {
                if let Some(path) = select(value, mode).and_then(|v| v.strip_prefix("./")) {
                    if let Some(&id) = ids.get(path) {
                        out.insert(key.clone(), id);
                    }
                }
            }
        }
    }
    let e = &m["exports"];
    if m.get("nano").is_none() && m.get("exports").is_none() {
        for (k, &i) in ids {
            out.insert(format!("./{k}"), i);
            if let Some((stem, _)) = k.rsplit_once('.') {
                out.entry(format!("./{stem}")).or_insert(i);
            }
        }
        // Legacy directory imports search index files after exact and
        // extensionless matches. Preserve the existing file precedence.
        for suffix in ["/index.js", "/index.json", "/index.cjs", "/index.mjs"] {
            for (k, &i) in ids {
                if let Some(dir) = k.strip_suffix(suffix) {
                    out.entry(format!("./{dir}")).or_insert(i);
                    out.entry(format!("./{dir}/")).or_insert(i);
                }
            }
        }
        let main = m["main"]
            .as_str()
            .unwrap_or("index.js")
            .trim_start_matches("./");
        if let Some(i) = out
            .get(&format!("./{main}"))
            .copied()
            .or_else(|| ids.get("index.js").copied())
        {
            out.insert(".".into(), i);
        }
        return Ok(out);
    }
    let entries = if let Some(o) = e
        .as_object()
        .filter(|o| o.keys().any(|k| k.starts_with('.')))
    {
        o.iter().map(|(k, v)| (k.as_str(), v)).collect()
    } else {
        vec![(".", e)]
    };
    let mut entries: Vec<_> = entries;
    entries.sort_by_key(|(k, _)| (!k.contains('*'), k.len()));
    for (k, v) in entries {
        // Legacy npm folder mappings are ignored by modern Node.
        if m.get("nano").is_none() && k.ends_with('/') {
            continue;
        }
        ensure!(
            k == "." || k.strip_prefix("./").is_some_and(safe),
            "invalid export {k}"
        );
        let Some(path) = select(v, mode) else {
            if v.is_null() {
                let pat = glob::Pattern::new(k)?;
                out.retain(|key, _| !pat.matches(key));
            }
            continue;
        };
        let path = path
            .strip_prefix("./")
            .context("export must start with ./")?;
        ensure!(safe(path), "invalid export path");
        if let Some((a, b)) = path.split_once('*') {
            for (name, i) in ids {
                if let Some(x) = name.strip_prefix(a).and_then(|s| s.strip_suffix(b)) {
                    out.insert(k.replace('*', x), *i);
                }
            }
        } else if let Some(i) = ids.get(path) {
            out.insert(k.into(), *i);
        } else if m.get("nano").is_some() {
            bail!("missing export {path}")
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn directory_entry_points() {
        let m = json!({"main":"./source"});
        let ids = BTreeMap::from([
            ("source/index.js".into(), 0),
            ("source/foo.js".into(), 1),
            ("source/foo/index.js".into(), 2),
        ]);
        let map = exports(&m, &ids, "require").unwrap();
        assert_eq!(map["."], 0);
        assert_eq!(map["./source/foo"], 1);
        assert_eq!(map["./source/foo/"], 2);
    }
    #[test]
    fn conditional_exports_and_exclusions() {
        let m = json!({"exports":{".":{"require":"./a.cjs","import":"./a.js"},"./*":"./*.js","./private":null}});
        let ids = BTreeMap::from([
            ("private.js".to_owned(), 0),
            ("a.cjs".into(), 1),
            ("a.js".into(), 2),
        ]);
        let esm = exports(&m, &ids, "import").unwrap();
        assert_eq!(esm["."], 2);
        assert_eq!(esm["./a"], 2);
        assert!(!esm.contains_key("./private"));
        assert_eq!(exports(&m, &ids, "require").unwrap()["."], 1);
    }
}
