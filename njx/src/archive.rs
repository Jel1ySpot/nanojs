//! Assemble NJC v2 modules, file tables, dependency routes and signature blocks.
use crate::{
    compiler::{transform, CompileError, Compiler},
    exports::exports,
    files::{digest, js, patterns, Files},
    util::hash,
    Map,
};
use anyhow::{ensure, Context, Result};
use nanojs::{cjs_exports, signatures};
use serde_json::Value as V;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
};
fn named_exports(files: &Files, entry: &str) -> String {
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
        let exports = cjs_exports::scan(source);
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

impl Compiler {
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
