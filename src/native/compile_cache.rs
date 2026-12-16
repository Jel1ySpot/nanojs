//! Reuse QuickJS compiler buffer sizes, never executable bytes from disk.
use rquickjs::{qjs, Ctx, Object, Result};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_FUNCTIONS: usize = 16384;
const MAX_RESERVE: usize = 8 * 1024 * 1024;
const MAGIC: &[u8] = b"NJSP\x01";
const ENGINE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/engine.id"));

#[repr(C)]
struct Profile {
    sizes: *mut u32,
    capacity: usize,
    used: usize,
}
extern "C" {
    fn njs_set_compile_profile(ctx: *mut qjs::JSContext, profile: *mut Profile);
}

struct Reset(*mut qjs::JSContext);
impl Drop for Reset {
    fn drop(&mut self) {
        // A failed evaluation may return before the parser consumes the profile.
        unsafe { njs_set_compile_profile(self.0, std::ptr::null_mut()) };
    }
}

struct Entry {
    name: String,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct Cache {
    directory: PathBuf,
    portable: bool,
    debug: bool,
    pending: HashMap<PathBuf, Entry>,
}

impl Cache {
    fn log(&self, message: std::fmt::Arguments) {
        if self.debug {
            let _ = writeln!(io::stderr().lock(), "[compile_cache] {message}");
        }
    }
    fn key(&self, name: &Path, kind: &str) -> PathBuf {
        let mut hash = Sha256::new();
        hash.update(kind);
        if self.portable {
            let shared = self
                .directory
                .components()
                .zip(name.components())
                .take_while(|(a, b)| a == b)
                .count();
            for _ in self.directory.components().skip(shared) {
                hash.update(b"../");
            }
            for part in name.components().skip(shared) {
                hash.update(part.as_os_str().as_encoded_bytes());
                hash.update(b"/");
            }
        } else {
            hash.update(name.as_os_str().as_encoded_bytes());
        }
        self.directory.join(format!("{:x}", hash.finalize()))
    }
    fn flush(&mut self) {
        for (path, entry) in std::mem::take(&mut self.pending) {
            match persist(&path, &entry.bytes) {
                Ok(()) => self.log(format_args!(
                    "writing cache for {} to {}: success",
                    entry.name,
                    path.display()
                )),
                Err(error) => self.log(format_args!(
                    "writing cache for {} failed: {error}",
                    entry.name
                )),
            }
        }
    }
}
impl Drop for Cache {
    fn drop(&mut self) {
        self.flush();
    }
}

fn persist(path: &Path, bytes: &[u8]) -> io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let temp = path.with_extension(format!(
        "{}-{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = file.write_all(bytes);
    drop(file);
    let result = result.and_then(|_| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn read_profile(path: &Path) -> io::Result<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("not a regular file"));
    }
    let mut bytes = Vec::new();
    file.take((MAX_FUNCTIONS * 4 + MAGIC.len() + 32 + 1) as u64)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[rquickjs::function]
fn enable(ctx: Ctx<'_>, directory: String, portable: bool, debug: bool) -> Option<String> {
    let directory = PathBuf::from(directory);
    if let Err(error) = fs::create_dir_all(&directory) {
        return Some(format!("Cannot create cache directory: {error}"));
    }
    let cache = super::state::<RefCell<Cache>>(&ctx);
    *cache.borrow_mut() = Cache {
        directory,
        portable,
        debug,
        pending: HashMap::new(),
    };
    None
}
#[rquickjs::function]
fn flush(ctx: Ctx<'_>) {
    if let Some(cache) = super::state::existing::<RefCell<Cache>>(&ctx) {
        let mut cache = cache.borrow_mut();
        cache.flush();
        cache.log(format_args!("module.flushCompileCache() finished"));
    }
}
#[rquickjs::function]
fn disable(ctx: Ctx<'_>) {
    if let Some(cache) = super::state::existing::<RefCell<Cache>>(&ctx) {
        let mut cache = cache.borrow_mut();
        cache.pending.clear();
        cache.directory.clear();
    }
}
pub(crate) fn install(hooks: &Object) -> Result<()> {
    hooks.set(
        "cacheTag",
        format!("{:x}", Sha256::digest(ENGINE))[..16].to_owned(),
    )?;
    hooks.set("enableCache", js_enable)?;
    hooks.set("flushCache", js_flush)?;
    hooks.set("disableCache", js_disable)
}

pub(crate) struct Compilation<'a, 'js> {
    ctx: &'a Ctx<'js>,
    cache: Rc<RefCell<Cache>>,
    path: PathBuf,
    name: String,
    digest: [u8; 32],
    previous: Vec<u8>,
    sizes: Vec<u32>,
}

pub(crate) fn begin<'a, 'js>(
    ctx: &'a Ctx<'js>,
    filename: &str,
    kind: &str,
    source: &str,
) -> Option<Compilation<'a, 'js>> {
    let state = super::state::existing::<RefCell<Cache>>(ctx)?;
    let cache = state.borrow();
    if cache.directory.as_os_str().is_empty() || !Path::new(filename).is_absolute() {
        return None;
    }
    let path = cache.key(Path::new(filename), kind);
    let name = format!("{kind} {filename}");
    let digest: [u8; 32] = Sha256::digest(source.as_bytes()).into();
    let mut sizes = vec![0; (source.len() / 4 + 4).min(MAX_FUNCTIONS)];
    let mut previous = if let Some(entry) = cache.pending.get(&path) {
        entry.bytes.clone()
    } else {
        match read_profile(&path) {
            Ok(bytes) => bytes,
            Err(error) => {
                cache.log(format_args!(
                    "reading cache from {} for {name}: {error}",
                    path.display()
                ));
                Vec::new()
            }
        }
    };
    let payload = previous
        .strip_prefix(MAGIC)
        .and_then(|bytes| bytes.strip_prefix(&digest[..]));
    if let Some(bytes) =
        payload.filter(|b| !b.is_empty() && b.len() % 4 == 0 && b.len() / 4 <= sizes.len())
    {
        let mut budget = (source.len().saturating_mul(8).saturating_add(1024)).min(MAX_RESERVE);
        for (slot, chunk) in sizes.iter_mut().zip(bytes.chunks_exact(4)) {
            let reserve = (u32::from_le_bytes(chunk.try_into().unwrap()) as usize).min(budget);
            *slot = reserve as u32;
            budget -= reserve;
        }
        cache.log(format_args!(
            "reading cache from {} for {name}: success",
            path.display()
        ));
    } else {
        if !previous.is_empty() {
            cache.log(format_args!(
                "reading cache from {} for {name}: code hash mismatch: ignoring stale profile",
                path.display()
            ));
        }
        previous.clear();
        cache.log(format_args!(
            "{name} was not initialized, initializing the in-memory entry"
        ));
    }
    drop(cache);
    Some(Compilation {
        ctx,
        cache: state,
        path,
        name,
        digest,
        previous,
        sizes,
    })
}

impl Compilation<'_, '_> {
    pub(crate) fn compile<T>(mut self, compile: impl FnOnce() -> Result<T>) -> Result<T> {
        let mut profile = Profile {
            sizes: self.sizes.as_mut_ptr(),
            capacity: self.sizes.len(),
            used: 0,
        };
        let raw = self.ctx.as_raw().as_ptr();
        // The parser borrows these two allocations synchronously and never retains them in bytecode.
        unsafe { njs_set_compile_profile(raw, &mut profile) };
        let reset = Reset(raw);
        let result = compile();
        drop(reset);
        let mut cache = self.cache.borrow_mut();
        if cache.directory.as_os_str().is_empty() {
            return result;
        }
        if result.is_err() || profile.used == 0 {
            cache.log(format_args!(
                "skip {} because the cache was not initialized",
                self.name
            ));
            return result;
        }
        let mut bytes = Vec::with_capacity(MAGIC.len() + 32 + profile.used * 4);
        bytes.extend_from_slice(MAGIC);
        bytes.extend_from_slice(&self.digest);
        for size in &self.sizes[..profile.used] {
            bytes.extend_from_slice(&size.to_le_bytes());
        }
        if bytes == self.previous {
            cache.log(format_args!(
                "compiler profile cache for {} was accepted, keeping the in-memory entry",
                self.name
            ));
            cache.log(format_args!(
                "skip persisting {} because cache was the same",
                self.name
            ));
        } else {
            cache.pending.insert(
                self.path,
                Entry {
                    name: self.name,
                    bytes,
                },
            );
        }
        result
    }
}
