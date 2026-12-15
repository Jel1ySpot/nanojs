//! Read-only NJC v2 routing. The CLI supplies trusted local compiler output.
//! The digest detects corruption, it cannot authenticate QuickJS bytecode.
use super::{bytecode::njs_read_entry, loader::normalize_lexical};
use rquickjs::{qjs, Ctx, Exception, Function, Module, Result, TypedArray, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    ffi::{CStr, CString},
    ops::Range,
    path::{Path, PathBuf},
};

type Map = HashMap<String, String>;
type Checked<T> = std::result::Result<T, String>;
const ENGINE: &[u8; 8] = include_bytes!(concat!(env!("OUT_DIR"), "/engine.id"));

/// An immutable view into a disk archive or the current executable.
pub struct ArchiveBytes {
    map: std::sync::Arc<memmap2::Mmap>,
    range: Range<usize>,
}

impl ArchiveBytes {
    pub fn new(map: std::sync::Arc<memmap2::Mmap>, range: Range<usize>) -> Option<Self> {
        map.get(range.clone())?;
        Some(Self { map, range })
    }

    fn open(path: &Path) -> std::io::Result<Self> {
        let file = std::fs::File::open(path)?;
        // SAFETY: with_packages requires immutable trusted archives for the
        // lifetime of the engine. njx publishes replacements by atomic rename.
        let map = unsafe { memmap2::Mmap::map(&file)? };
        let range = 0..map.len();
        Ok(Self {
            map: map.into(),
            range,
        })
    }
}
impl std::ops::Deref for ArchiveBytes {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.map[self.range.clone()]
    }
}

struct File {
    kind: u8,
    names: String,
    range: Range<usize>,
}
struct Package {
    logical: String,
    self_name: Option<String>,
    missing_peers: Vec<String>,
    root: PathBuf,
    deps: Map,
    exports: [Map; 2],
    files: HashMap<String, File>,
    data: ArchiveBytes,
}
struct Archive {
    path: PathBuf,
    hash: String,
    instance: String,
    sha: Option<String>,
    embedded: std::cell::Cell<Option<ArchiveBytes>>,
    package: std::cell::OnceCell<Checked<Package>>,
}
pub(super) struct Packages {
    root: Map,
    src: PathBuf,
    by_hash: Map,
    packages: HashMap<String, Archive>,
}
// Contains only Rust-owned data.
unsafe impl<'js> rquickjs::JsLifetime<'js> for Packages {
    type Changed<'to> = Self;
}

fn field<const N: usize>(b: &[u8], i: usize) -> Checked<[u8; N]> {
    b.get(i..i.checked_add(N).ok_or("NJC overflow")?)
        .and_then(|x| x.try_into().ok())
        .ok_or("truncated NJC".into())
}
fn word(b: &[u8], i: usize) -> Checked<usize> {
    Ok(u32::from_le_bytes(field(b, i)?) as usize)
}
fn size(b: &[u8], i: usize) -> Checked<usize> {
    u64::from_le_bytes(field(b, i)?)
        .try_into()
        .map_err(|_| "NJC overflow".into())
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|v| format!("{v:02x}")).collect()
}
fn valid(path: &str) -> bool {
    !path.contains(['\\', ':', '\0']) && path.split('/').all(|p| !matches!(p, "" | "." | ".."))
}
impl Package {
    fn parse(data: ArchiveBytes, root: PathBuf, hash: &str) -> Checked<Self> {
        let b = &data[..];
        if &field::<10>(b, 0)? != b"NJSQBC\0\0\x02\0"
            || !matches!(field::<2>(b, 10)?, [0 | 2, 0])
            || word(b, 12)? != 64
            || &field::<8>(b, 24)? != ENGINE
            || hex(&field::<32>(b, 68)?) != hash
        {
            return Err("invalid NJC header, engine or digest".into());
        }
        let end = size(b, 16)?
            .checked_add(64)
            .filter(|&v| v <= b.len())
            .ok_or("invalid NJC metadata")?;
        let n = word(b, 112)?;
        let start = end
            .checked_sub(word(b, 116)?)
            .filter(|&s| s >= 120)
            .ok_or("invalid string pool")?;
        let tables = [word(b, 100)?, word(b, 104)?, word(b, 108)?];
        if tables.iter().map(|&x| x as u64).sum::<u64>() * 8 + n as u64 * 28 + 120 != start as u64 {
            return Err("invalid table lengths".into());
        }
        let string = |i| -> Checked<String> {
            let s = b[start..end]
                .get(word(b, i)?..)
                .ok_or("bad NJC string offset")?;
            let z = s
                .iter()
                .position(|&v| v == 0)
                .ok_or("unterminated NJC string")?;
            String::from_utf8(s[..z].to_vec()).map_err(|e| e.to_string())
        };
        let logical = string(64)?;
        let mut files = HashMap::new();
        let mut names: Vec<String> = Vec::new();
        let mut last = end;
        for i in (start - 28 * n..start).step_by(28) {
            let name = string(i)?;
            let kind = b[i + 4];
            let off = size(b, i + 8)?;
            let limit = off.checked_add(size(b, i + 16)?).ok_or("NJC overflow")?;
            if !valid(&name)
                || kind > 4
                || off % 8 != 0
                || off < last
                || limit > b.len()
                || names.last().is_some_and(|x| x >= &name)
            {
                return Err("invalid NJC file".into());
            }
            last = limit;
            files.insert(
                name.clone(),
                File {
                    kind,
                    names: if kind == 1 && word(b, i + 24)? != 0 {
                        let names = string(i + 24)?;
                        if !names.split(',').all(|name| {
                            !name.is_empty()
                                && name
                                    .bytes()
                                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$'))
                        }) {
                            return Err("invalid CJS export name".into());
                        }
                        names
                    } else {
                        String::new()
                    },
                    range: off..limit,
                },
            );
            names.push(name);
        }
        crate::signatures::signatures(&b[last..])?;
        if field::<32>(b, 32)?[..] != Sha256::digest(&b[64..last])[..] {
            return Err("NJC checksum mismatch".into());
        }
        let mut deps = Map::new();
        let mut exports = [Map::new(), Map::new()];
        let mut i = 120;
        for (t, len) in tables.into_iter().enumerate() {
            for _ in 0..len {
                let key = string(i)?;
                let old = if t == 0 {
                    deps.insert(key, string(i + 4)?)
                } else {
                    exports[t - 1].insert(
                        key,
                        names.get(word(b, i + 4)?).ok_or("invalid export")?.clone(),
                    )
                };
                if old.is_some() {
                    return Err("duplicate NJC key".into());
                }
                i += 8;
            }
        }
        // A package can use its own public name only through its exports map.
        let mut missing_peers = Vec::new();
        let self_name = files
            .get("package.json")
            .filter(|f| f.kind == 2)
            .and_then(|f| {
                let manifest: serde_json::Value =
                    serde_json::from_slice(&data[f.range.clone()]).ok()?;
                if let Some(peers) = manifest["peerDependencies"].as_object() {
                    missing_peers
                        .extend(peers.keys().filter(|key| !deps.contains_key(*key)).cloned());
                }
                if manifest["exports"].is_null() {
                    return None;
                }
                manifest["name"].as_str().map(str::to_owned)
            });
        Ok(Self {
            logical,
            self_name,
            missing_peers,
            root,
            deps,
            exports,
            files,
            data,
        })
    }
    fn relative<'a>(&self, path: &'a Path) -> Option<&'a str> {
        path.strip_prefix(&self.root).ok()?.to_str()
    }
}
impl Packages {
    pub(super) fn read(
        dir: &Path,
        index: &[u8],
        mut blobs: Option<HashMap<String, ArchiveBytes>>,
    ) -> Checked<Self> {
        let j: serde_json::Value = serde_json::from_slice(index).map_err(|e| e.to_string())?;
        if j["schema"] != 1 || j["engine_fingerprint"] != hex(ENGINE) {
            return Err("incompatible index.njl".into());
        }
        let src = j["extract_root"]
            .as_str()
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("NJX_SRC_CACHE").map(PathBuf::from))
            .or_else(|| j["src_cache_hint"].as_str().map(PathBuf::from))
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".cache/njx/src")
            });
        let src = std::path::absolute(src).map_err(|e| e.to_string())?;
        let root: Map =
            serde_json::from_value(j["root_deps"].clone()).map_err(|e| e.to_string())?;
        let mut packages = HashMap::new();
        let mut by_hash = Map::new();
        for (name, meta) in j["packages"].as_object().ok_or("invalid packages")? {
            if !valid(name) || name.contains('/') || !name.ends_with(".njc") {
                return Err("invalid NJC name".into());
            }
            let hash = meta["src_hash"].as_str().ok_or("missing src_hash")?;
            // A source may have separate module identities under different peer providers.
            let instance = meta["instance_hash"].as_str().unwrap_or(hash);
            if [hash, instance]
                .iter()
                .any(|s| s.len() != 64 || !s.bytes().all(|c| c.is_ascii_hexdigit()))
                || by_hash
                    .insert(instance[..16].into(), name.clone())
                    .is_some()
            {
                return Err("invalid or ambiguous source directory".into());
            }
            let embedded = match &mut blobs {
                Some(m) => Some(m.remove(name).ok_or("missing embedded NJC")?),
                None => None,
            };
            packages.insert(
                name.clone(),
                Archive {
                    path: dir.join(name),
                    hash: hash.into(),
                    instance: instance.into(),
                    sha: meta["sha256"].as_str().map(str::to_owned),
                    embedded: std::cell::Cell::new(embedded),
                    package: Default::default(),
                },
            );
        }
        Ok(Self {
            root,
            src,
            by_hash,
            packages,
        })
    }
    fn open(&self, id: &str) -> std::result::Result<&Package, &'static str> {
        let a = if let Some(hash) = id.strip_prefix("src:") {
            hash.get(..16)
                .and_then(|key| self.by_hash.get(key))
                .and_then(|file| self.packages.get(file))
                .filter(|a| a.instance == hash)
        } else {
            self.packages.get(id)
        }
        .ok_or("MODULE_NOT_FOUND")?;
        a.package
            .get_or_init(|| {
                let data = match a.embedded.take() {
                    Some(v) => v,
                    None => ArchiveBytes::open(&a.path).map_err(|e| e.to_string())?,
                };
                if a.sha
                    .as_ref()
                    .is_some_and(|s| *s != hex(&Sha256::digest(&*data)))
                {
                    return Err("archive digest mismatch".into());
                }
                Package::parse(data, self.src.join(&a.instance[..16]), &a.hash)
            })
            .as_ref()
            .map_err(|_| "ERR_INVALID_NJC")
    }
    fn owner(&self, path: &Path) -> Option<&Package> {
        let hash = path.strip_prefix(&self.src).ok()?.iter().next()?.to_str()?;
        self.open(self.by_hash.get(hash)?).ok()
    }
    pub(super) fn debug_name(&self, name: &str) -> String {
        let path = Path::new(name);
        if let Some(p) = self.owner(path) {
            if let Some(rel) = p.relative(path) {
                return format!("{}/{rel}", p.logical);
            }
        }
        name.to_owned()
    }
    fn get(&self, name: &str) -> Option<(&File, &[u8])> {
        let path = Path::new(name);
        let p = self.owner(path)?;
        let f = p.files.get(p.relative(path)?)?;
        Some((f, &p.data[f.range.clone()]))
    }
    // A flattened npm install can expose a dependency of a child package.
    // Only accept a single unambiguous target in this package's own graph.
    fn hoisted(&self, parent: &Package, key: &str) -> std::result::Result<&Package, &'static str> {
        // A child's private dependency cannot supply an absent optional peer.
        if parent.missing_peers.iter().any(|name| name == key) {
            return Err("MODULE_NOT_FOUND");
        }
        let mut found: Option<&Package> = None;
        for id in parent.deps.values() {
            let child = self.open(id)?;
            if let Some(target) = child.deps.get(key) {
                let package = self.open(target)?;
                if found.is_some_and(|previous| !std::ptr::eq(previous, package)) {
                    return Err("MODULE_NOT_FOUND");
                }
                found = Some(package);
            }
        }
        found.ok_or("MODULE_NOT_FOUND")
    }
    fn route(
        &self,
        base: &str,
        s: &str,
        cjs: bool,
    ) -> std::result::Result<Option<String>, &'static str> {
        let base = Path::new(base);
        let owner = self.owner(base);
        let missing = "MODULE_NOT_FOUND";
        if matches!(s, "." | "..")
            || s.starts_with("./")
            || s.starts_with("../")
            || Path::new(s).is_absolute()
        {
            let path = normalize_lexical(&base.parent().unwrap_or(Path::new("")).join(s));
            let Some(p) = (if Path::new(s).is_absolute() {
                self.owner(&path)
            } else {
                owner.or_else(|| self.owner(&path))
            }) else {
                return Ok(None);
            };
            let rel = p.relative(&path).ok_or(missing)?;
            for suffix in [
                "",
                ".mjs",
                ".js",
                ".cjs",
                ".json",
                ".node",
                "/index.mjs",
                "/index.js",
                "/index.cjs",
                "/index.json",
                "/index.node",
            ] {
                let name = if rel.is_empty() {
                    suffix.trim_start_matches('/').to_owned()
                } else {
                    format!("{rel}{suffix}")
                };
                if p.files.get(&name).is_some_and(|f| f.kind != 4) {
                    return Ok(Some(p.root.join(name).to_string_lossy().into()));
                }
            }
            return if Path::new(s).is_absolute() {
                Ok(None)
            } else {
                Err(missing)
            };
        }
        if s.starts_with('#') {
            if let Some(p) = owner {
                let file = p.exports[cjs as usize]
                    .get(s)
                    .ok_or("ERR_PACKAGE_IMPORT_NOT_DEFINED")?;
                return Ok(Some(p.root.join(file).to_string_lossy().into()));
            }
        }
        let deps = owner.map_or(&self.root, |p| &p.deps);
        let end = if s.starts_with("git:") {
            s.match_indices(".git")
                .map(|(i, _)| i + 4)
                .find(|&i| i == s.len() || s[i..].starts_with('/'))
                .ok_or(missing)?
        } else {
            let bare = s
                .strip_prefix("npm:")
                .or_else(|| s.strip_prefix("jsr:"))
                .unwrap_or(s);
            s.match_indices('/')
                .nth(usize::from(bare.starts_with('@')))
                .map_or(s.len(), |(i, _)| i)
        };
        let key = &s[..end];
        let p = if let Some(p) = owner.filter(|p| p.self_name.as_deref() == Some(key)) {
            p
        } else if let Some(id) = deps.get(key) {
            self.open(id)?
        } else {
            self.hoisted(
                owner
                    .filter(|p| p.logical.starts_with("npm:"))
                    .ok_or(missing)?,
                key,
            )?
        };
        let sub = format!(".{}", &s[key.len()..]);
        let file = p.exports[cjs as usize]
            .get(&sub)
            .ok_or("ERR_PACKAGE_PATH_NOT_EXPORTED")?;
        Ok(Some(p.root.join(file).to_string_lossy().into()))
    }
}
pub(super) fn resolve(ctx: &Ctx, base: &str, s: &str, cjs: bool) -> Result<Option<String>> {
    let Some(pkgs) = ctx.userdata::<Packages>() else {
        return Ok(None);
    };
    match pkgs.route(base, s, cjs) {
        Ok(x) => Ok(x),
        Err(code) => {
            let e = Exception::from_message(
                ctx.clone(),
                &format!("{code}: {s} from {}", pkgs.debug_name(base)),
            )?;
            e.as_object().set("code", code)?;
            Err(e.throw())
        }
    }
}

// Called synchronously by Module::from_load_fn with the validated archive path.
unsafe extern "C" fn read_module(
    raw: *mut qjs::JSContext,
    name: *const std::ffi::c_char,
) -> *mut qjs::JSModuleDef {
    let ctx = Ctx::from_raw(std::ptr::NonNull::new_unchecked(raw));
    let pkgs = ctx.userdata::<Packages>().unwrap();
    let (_, bytes) = pkgs.get(CStr::from_ptr(name).to_str().unwrap()).unwrap();
    let debug = CString::new(pkgs.debug_name(CStr::from_ptr(name).to_str().unwrap())).unwrap();
    let v = njs_read_entry(raw, bytes.as_ptr(), bytes.len() as _, name, debug.as_ptr());
    if qjs::JS_VALUE_GET_TAG(v) != qjs::JS_TAG_MODULE {
        if !qjs::JS_IsException(v) {
            qjs::JS_FreeValue(raw, v);
            Exception::throw_message(&ctx, "expected ESM bytecode");
        }
        return std::ptr::null_mut();
    }
    qjs::JS_VALUE_GET_PTR(v).cast()
}
fn load_error<T>(ctx: &Ctx, name: &str, data: &[u8]) -> Result<T> {
    let message = String::from_utf8_lossy(data);
    if name.ends_with(".node") {
        let error = Exception::from_message(ctx.clone(), &message)?;
        error.as_object().set("code", "ERR_DLOPEN_FAILED")?;
        return Err(error.throw());
    }
    Err(Exception::throw_syntax(ctx, &message))
}

pub(super) fn load<'js>(ctx: &Ctx<'js>, name: &str) -> Result<Option<Module<'js>>> {
    let Some(pkgs) = ctx.userdata::<Packages>() else {
        return Ok(None);
    };
    let Some((file, data)) = pkgs.get(name) else {
        return Ok(None);
    };
    let kind = file.kind;
    let module = match kind {
        // SAFETY: archives are installed only by Engine::with_packages.
        0 => unsafe { Module::from_load_fn(ctx.clone(), name, read_module)? },
        1 => Module::declare(
            ctx.clone(),
            name,
            super::loader::cjs_facade(name, file.names.split(',').filter(|s| !s.is_empty())),
        )?,
        2 => {
            let json = std::str::from_utf8(data)
                .map_err(|_| Exception::throw_message(ctx, "invalid JSON encoding"))?;
            Module::declare(
                ctx.clone(),
                name,
                format!(
                    "export default JSON.parse({});",
                    super::loader::js_string(json)
                ),
            )?
        }
        3 => return load_error(ctx, name, data),
        _ => return Err(Exception::throw_message(ctx, "asset is not a module")),
    };
    if kind != 0 {
        extern "C" {
            fn njs_facade_debug_name(
                ctx: *mut qjs::JSContext,
                name: *const std::ffi::c_char,
                debug: *const std::ffi::c_char,
            ) -> i32;
        }
        let debug = CString::new(pkgs.debug_name(name))?;
        let physical = CString::new(name)?;
        // SAFETY: the facade was declared above and both strings outlive the call.
        if unsafe {
            njs_facade_debug_name(ctx.as_raw().as_ptr(), physical.as_ptr(), debug.as_ptr())
        } < 0
        {
            return Err(rquickjs::Error::Exception);
        }
    }
    let meta = module.meta()?;
    #[cfg(feature = "node")]
    meta.set(
        "url",
        crate::node_url::from_file_path(Path::new(name))
            .map_err(|e| Exception::throw_message(ctx, e.message()))?,
    )?;
    let root = pkgs.owner(Path::new(name)).unwrap().root.clone();
    meta.set(
        "asset",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, path: String| {
            let pkgs = ctx.userdata::<Packages>().unwrap();
            let (_, bytes) = pkgs
                .get(&root.join(path.trim_start_matches("./")).to_string_lossy())
                .filter(|(file, _)| file.kind == 4 && valid(path.trim_start_matches("./")))
                .ok_or_else(|| Exception::throw_message(&ctx, "unknown embedded asset"))?;
            TypedArray::<u8>::new_copy(ctx.clone(), bytes)
        })?,
    )?;
    Ok(Some(module))
}
pub(super) fn cjs_read<'js>(ctx: Ctx<'js>, name: String) -> Result<Option<Value<'js>>> {
    let Some(pkgs) = ctx.userdata::<Packages>() else {
        return Ok(None);
    };
    let Some((file, b)) = pkgs.get(&name) else {
        return Ok(None);
    };
    let kind = file.kind;
    if kind == 2 {
        return Ok(Some(
            rquickjs::String::from_str(
                ctx.clone(),
                std::str::from_utf8(b).map_err(|_| rquickjs::Error::Unknown)?,
            )?
            .into_value(),
        ));
    }
    if kind == 3 {
        return load_error(&ctx, &name, b);
    }
    if kind != 1 {
        return Err(Exception::throw_message(&ctx, "ERR_REQUIRE_ESM"));
    }
    let debug = CString::new(pkgs.debug_name(&name))?;
    let filename = CString::new(name)?;
    // SAFETY: trusted CJS payload installed by Engine::with_packages.
    unsafe {
        let raw = ctx.as_raw().as_ptr();
        let obj = njs_read_entry(
            raw,
            b.as_ptr(),
            b.len() as _,
            filename.as_ptr(),
            debug.as_ptr(),
        );
        if qjs::JS_IsException(obj) {
            return Err(rquickjs::Error::Exception);
        }
        let v = qjs::JS_EvalFunction(raw, obj);
        if qjs::JS_IsException(v) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Some(Value::from_raw(ctx.clone(), v)))
    }
}
