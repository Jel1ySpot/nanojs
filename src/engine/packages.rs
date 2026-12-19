//! Read-only NJC v2 routing. The CLI supplies trusted local compiler output.
//! The digest detects corruption, it cannot authenticate QuickJS bytecode.
use super::{bytecode::njs_read_entry, loader::normalize_lexical};
use nanojs_format::{
    archive::{self, File},
    index::Index,
};
use nanojs_package_json::{
    legacy, resolve_exports, resolve_imports, Error as PackageError, PackageJson, Target,
};
use rquickjs::{qjs, Ctx, Exception, Function, Module, Result, TypedArray, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    ffi::{CStr, CString},
    ops::Range,
    path::{Path, PathBuf},
};

type Map = HashMap<String, String>;
type Route<T> = std::result::Result<T, &'static str>;
type Checked<T> = std::result::Result<T, String>;
const ENGINE: &[u8; 8] = include_bytes!(concat!(env!("OUT_DIR"), "/engine.id"));

/// An immutable view into a disk archive or the current executable.
#[derive(Clone)]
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

struct Package {
    logical: String,
    manifest: Option<PackageJson>,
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
    embedded: Option<ArchiveBytes>,
    package: std::sync::OnceLock<Checked<Package>>,
}
#[derive(Clone)]
pub(crate) struct Packages {
    root: Map,
    src: PathBuf,
    by_hash: Map,
    packages: HashMap<String, std::sync::Arc<Archive>>,
}
// Contains only Rust-owned data.
unsafe impl<'js> rquickjs::JsLifetime<'js> for Packages {
    type Changed<'to> = Self;
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|v| format!("{v:02x}")).collect()
}
fn valid(path: &str) -> bool {
    !path.contains(['\\', ':', '\0']) && path.split('/').all(|p| !matches!(p, "" | "." | ".."))
}
impl Package {
    fn parse(data: ArchiveBytes, root: PathBuf, hash: &str) -> Checked<Self> {
        let archive::Archive {
            logical,
            deps,
            exports,
            files,
        } = archive::parse(ENGINE, &data, hash)?;
        // A package can use its own public name only through its exports map.
        let mut missing_peers = Vec::new();
        let manifest = files
            .get("package.json")
            .filter(|f| f.kind == 2)
            .map(|f| -> Checked<PackageJson> {
                let bytes = &data[f.range.clone()];
                let value: serde_json::Value =
                    serde_json::from_slice(nanojs_package_json::strip_bom(bytes))
                        .map_err(|_| PackageError::Config.to_string())?;
                if let Some(peers) = value["peerDependencies"].as_object() {
                    missing_peers
                        .extend(peers.keys().filter(|key| !deps.contains_key(*key)).cloned());
                }
                PackageJson::from_value(&value).map_err(|e| e.to_string())
            })
            .transpose()?;
        Ok(Self {
            logical,
            manifest,
            missing_peers,
            root,
            deps,
            exports,
            files,
            data,
        })
    }
    fn file(&self, key: &str) -> Option<String> {
        self.files
            .get(key)
            .filter(|f| f.kind != 4)
            .map(|_| self.filename(key))
    }
    fn entry(&self, dir: &str, main: Option<&str>) -> Route<String> {
        legacy::entry(dir, main, |k| self.file(k))
            .map_err(PackageError::code)?
            .ok_or(PackageError::MissingCjs.code())
    }
    fn lookup(&self, key: &str, cjs: bool, allow_legacy: bool) -> Route<String> {
        let directory_only = key.ends_with('/');
        let key = key.trim_end_matches('/');
        if !key.is_empty() && !valid(key) {
            return Err(PackageError::Target.code());
        }
        if !directory_only && !key.is_empty() {
            if let Some(path) = self.file(key) {
                return Ok(path);
            }
            if cjs && allow_legacy {
                if let Some(path) = legacy::with_extensions(key, |k| self.file(k)) {
                    return Ok(path);
                }
            }
        }
        let prefix = if key.is_empty() {
            String::new()
        } else {
            format!("{key}/")
        };
        if !cjs || !allow_legacy {
            if !cjs && self.files.keys().any(|s| s.starts_with(&prefix)) {
                return Err(PackageError::Directory.code());
            }
            return Err(PackageError::MissingCjs.code());
        }
        let nested;
        let manifest = if key.is_empty() {
            self.manifest.as_ref()
        } else if let Some(f) = self
            .files
            .get(&format!("{prefix}package.json"))
            .filter(|f| f.kind == 2)
        {
            nested = PackageJson::parse(&self.data[f.range.clone()]).map_err(PackageError::code)?;
            Some(&nested)
        } else {
            None
        };
        self.entry(key, manifest.and_then(|m| m.main.as_deref()))
    }
    fn filename(&self, key: &str) -> String {
        // Archive keys use slash separators even on Windows.
        normalize_lexical(&self.root.join(key))
            .to_string_lossy()
            .into_owned()
    }
    fn relative<'a>(&self, path: &'a Path) -> Option<std::borrow::Cow<'a, str>> {
        nanojs_format::archive_path(path.strip_prefix(&self.root).ok()?)
    }
}
impl Packages {
    pub(super) fn read(
        dir: &Path,
        index: &[u8],
        mut blobs: Option<HashMap<String, ArchiveBytes>>,
    ) -> Checked<Self> {
        let j = Index::parse(index, ENGINE)?;
        let src = j
            .extract_root
            .or_else(|| std::env::var_os("NJX_SRC_CACHE").map(PathBuf::from))
            .or(j.src_cache_hint)
            .unwrap_or_else(|| nanojs_format::index::cache_dir().join("src"));
        let src = std::path::absolute(src).map_err(|e| e.to_string())?;
        let root = j.root_deps.into_iter().collect();
        let mut packages = HashMap::new();
        let mut by_hash = Map::new();
        for (name, meta) in j.packages {
            // A source may have separate module identities under different peer providers.
            let instance = meta.instance().to_owned();
            by_hash.insert(instance[..16].into(), name.clone());
            let embedded = match &mut blobs {
                Some(m) => Some(m.remove(&name).ok_or("missing embedded NJC")?),
                None => None,
            };
            packages.insert(
                name.clone(),
                std::sync::Arc::new(Archive {
                    path: dir.join(&name),
                    hash: meta.src_hash,
                    instance,
                    sha: meta.sha256,
                    embedded,
                    package: Default::default(),
                }),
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
                let data = match a.embedded.clone() {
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
            .map_err(|msg| {
                if msg == PackageError::Config.code() {
                    PackageError::Config.code()
                } else {
                    "ERR_INVALID_NJC"
                }
            })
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
        let f = p.files.get(p.relative(path)?.as_ref())?;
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
        ctx: &Ctx,
        base: &str,
        s: &str,
        cjs: bool,
        conditions: &[&str],
    ) -> std::result::Result<Option<String>, &'static str> {
        let base = Path::new(base);
        let owner = self.owner(base);
        let missing = "MODULE_NOT_FOUND";
        if matches!(s, "." | "..")
            || s.starts_with("./")
            || s.starts_with("../")
            || cfg!(windows) && (s.starts_with(".\\") || s.starts_with("..\\"))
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
            let mut rel = p.relative(&path).ok_or(missing)?;
            if matches!(
                s.rsplit(|c| c == '/' || (cfg!(windows) && c == '\\'))
                    .next(),
                Some("" | "." | "..")
            ) {
                rel.to_mut().push('/');
            }
            // Absolute disk paths can also name assets omitted from a nano
            // archive. Let the normal filesystem loader check those files.
            if !rel.ends_with('/')
                && Path::new(s).is_absolute()
                && !p.files.contains_key(rel.as_ref())
                && path.is_file()
            {
                return Ok(None);
            }
            return p.lookup(&rel, cjs, true).map(Some);
        }
        let external;
        let s = if s.starts_with('#') {
            let p = owner.ok_or(PackageError::Undefined.code())?;
            if let Some(m) = &p.manifest {
                match resolve_imports(
                    m.imports.as_ref().unwrap_or(&serde_json::Value::Null),
                    s,
                    conditions,
                )
                .map_err(PackageError::code)?
                {
                    Target::Local(path) => return p.lookup(&path, cjs, false).map(Some),
                    Target::External(spec) if spec.starts_with("node:") => return Ok(Some(spec)),
                    Target::External(spec) => {
                        if let crate::builtins::Resolution::Enabled(id) =
                            crate::builtins::resolve(ctx, &spec)
                        {
                            return Ok(Some(id.to_owned()));
                        }
                        external = spec;
                        external.as_str()
                    }
                }
            } else {
                let file = p.exports[cjs as usize]
                    .get(s)
                    .ok_or(PackageError::Undefined.code())?;
                return Ok(Some(p.filename(file)));
            }
        } else {
            s
        };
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
        let p = if let Some(p) = owner.filter(|p| {
            p.manifest
                .as_ref()
                .is_some_and(|m| m.exports.is_some() && m.name.as_deref() == Some(key))
        }) {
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
        // A standalone app's boot edge always points to the compiled entry.
        if let Some(m) = p
            .manifest
            .as_ref()
            .filter(|_| !(owner.is_none() && p.logical == "root"))
        {
            if let Some(exports) = &m.exports {
                let target =
                    resolve_exports(exports, &sub, conditions).map_err(PackageError::code)?;
                return p.lookup(&target, cjs, false).map(Some);
            }
            if sub == "." {
                return p.entry("", m.main.as_deref()).map(Some);
            }
            return p.lookup(&sub[2..], cjs, true).map(Some);
        }
        let file = p.exports[cjs as usize]
            .get(&sub)
            .ok_or("ERR_PACKAGE_PATH_NOT_EXPORTED")?;
        Ok(Some(p.filename(file)))
    }
}
pub(super) fn resolve(ctx: &Ctx, base: &str, s: &str, cjs: bool) -> Result<Option<String>> {
    let Some(pkgs) = ctx.userdata::<Packages>() else {
        return Ok(None);
    };
    if s.starts_with("file:") || s.starts_with("data:") {
        return Ok(None);
    }
    let conditions = vec![
        "node",
        "module-sync",
        if cjs { "require" } else { "import" },
    ];
    #[cfg(feature = "node")]
    let startup = ctx.userdata::<super::Startup>();
    #[cfg(feature = "node")]
    let conditions = {
        let mut conditions = conditions;
        if let Some(options) = startup.as_ref() {
            conditions.extend(options.package_conditions());
            if !options.no_addons
                && (!options.permission || options.grants.iter().any(|(k, _)| *k == "addon"))
            {
                conditions.push("node-addons");
            }
        } else {
            conditions.push("node-addons")
        }
        conditions
    };
    #[cfg(feature = "node")]
    let scoped = if pkgs.owner(Path::new(base)).is_none()
        && !Path::new(s).is_absolute()
        && !s.starts_with('.')
        && Path::new(base).is_absolute()
    {
        match crate::native::hook(ctx, "packageScope")? {
            Some(check) => check.call::<_, Option<String>>((s, base, !cjs))?,
            None => None,
        }
    } else {
        None
    };
    #[cfg(feature = "node")]
    let s = if let Some(target) = scoped.as_deref() {
        if target.starts_with("node:") || Path::new(target).is_absolute() {
            return Ok(Some(target.to_owned()));
        }
        target
    } else {
        s
    };
    match pkgs.route(ctx, base, s, cjs, &conditions) {
        Ok(x) => Ok(x),
        Err(code) => {
            let code = if !cjs && code == "MODULE_NOT_FOUND" {
                PackageError::Missing.code()
            } else {
                code
            };
            let e = Exception::from_message(
                ctx.clone(),
                &format!("{code}: {s} from {}", pkgs.debug_name(base)),
            )?;
            e.as_object().set("code", code)?;
            Err(e.throw())
        }
    }
}

pub(super) fn kind(ctx: Ctx, name: String) -> Option<u8> {
    ctx.userdata::<Packages>()?.get(&name).map(|(f, _)| f.kind)
}

pub(super) fn manifest(ctx: Ctx, base: String, key: String) -> Option<String> {
    let pkgs = ctx.userdata::<Packages>()?;
    let owner = pkgs.owner(Path::new(&base));
    let package = if key.is_empty()
        || owner.is_some_and(|p| {
            p.manifest
                .as_ref()
                .is_some_and(|m| m.name.as_ref() == Some(&key) && m.exports.is_some())
        }) {
        owner?
    } else {
        let deps = owner.map_or(&pkgs.root, |p| &p.deps);
        pkgs.open(deps.get(&key)?).ok()?
    };
    package
        .manifest
        .as_ref()
        .map(|_| package.filename("package.json"))
}

// Keep the full URL as the QuickJS module ID. Only archive lookup and
// debug information use the underlying path.
fn archive_path(id: &str) -> std::borrow::Cow<'_, str> {
    #[cfg(feature = "node")]
    if id.starts_with("file:") {
        if let Ok(path) = crate::node_url::to_file_path(id) {
            return path.to_string_lossy().into_owned().into();
        }
    }
    id.into()
}

#[cfg(feature = "node")]
pub(super) fn exports(ctx: &Ctx, path: &str) -> Option<Vec<String>> {
    let packages = ctx.userdata::<Packages>()?;
    let (file, _) = packages.get(path)?;
    Some(
        file.names
            .split(',')
            .filter(|s| file.kind == 1 && !s.is_empty())
            .map(str::to_owned)
            .collect(),
    )
}

// Called synchronously by Module::from_load_fn with the validated archive path.
unsafe extern "C" fn read_module(
    raw: *mut qjs::JSContext,
    name: *const std::ffi::c_char,
) -> *mut qjs::JSModuleDef {
    let ctx = Ctx::from_raw(std::ptr::NonNull::new_unchecked(raw));
    let pkgs = ctx.userdata::<Packages>().unwrap();
    let path = archive_path(CStr::from_ptr(name).to_str().unwrap());
    let (_, bytes) = pkgs.get(&path).unwrap();
    let debug = CString::new(pkgs.debug_name(&path)).unwrap();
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

pub(super) fn load<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    format: Option<&str>,
) -> Result<Option<Module<'js>>> {
    let Some(pkgs) = ctx.userdata::<Packages>() else {
        return Ok(None);
    };
    let path = archive_path(name);
    let Some((file, data)) = pkgs.get(&path) else {
        return Ok(None);
    };
    let kind = file.kind;
    // Bytecode is tied to the original parse goal. A different format
    // requires source from the materialized package, never reinterpret bytecode.
    if let Some(requested) = format {
        if ["module", "commonjs", "json"].get(kind as usize).copied() != Some(requested) {
            if Path::new(path.as_ref()).is_file() {
                return Ok(None);
            }
            let error = Exception::from_message(
                ctx.clone(),
                "Changing the format of archived bytecode requires source",
            )?;
            error.as_object().set("code", "ERR_NANOJS_UNSUPPORTED")?;
            return Err(error.throw());
        }
    }
    let module = match kind {
        // SAFETY: archives are installed only by Engine::with_packages.
        0 => unsafe { Module::from_load_fn(ctx.clone(), name, read_module)? },
        1 => Module::declare(
            ctx.clone(),
            name,
            super::loader::cjs_facade(&path, file.names.split(',').filter(|s| !s.is_empty())),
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
        3 => return load_error(ctx, &path, data),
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
        let debug = CString::new(pkgs.debug_name(&path))?;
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
    super::loader::install_file_meta(ctx, &module, name)?;
    let root = pkgs.owner(Path::new(path.as_ref())).unwrap().root.clone();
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
    if kind == 1 {
        super::loader::install_cjs_loader(ctx, &module)?;
    }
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
    if kind == archive::DISK_FILE {
        return Ok(None);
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
