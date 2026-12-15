//! File-descriptor registry and synchronous handle operations.
//!
//! `fs.openSync`/`fs.promises.open` allocate a virtual descriptor owned by this
//! module instead of exposing the raw OS descriptor. Keeping ownership here
//! makes double-close, stale-handle, and concurrent close/read behavior
//! deterministic and prevents accidental closes of stdio descriptors.
//!
//! The registry is process-global, like a process file-descriptor table. JS
//! values never cross a thread boundary; asynchronous callers move only the
//! numeric descriptor and owned byte buffers.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use rquickjs::{Ctx, Object, Result, TypedArray, Value};

use super::{throw, StatData, SysError};

#[derive(Debug)]
struct HandleState {
    file: Option<File>,
}

#[derive(Debug)]
struct Handle {
    owner: Arc<()>,
    path: String,
    state: Mutex<HandleState>,
}

/// Only the owning engine holds this guard. Other engines may still use a
/// shared descriptor while its owner is alive.
#[derive(Default)]
pub(crate) struct FileOwner(Arc<()>);

impl Drop for FileOwner {
    fn drop(&mut self) {
        lock_registry().retain(|_, handle| !Arc::ptr_eq(&handle.owner, &self.0));
    }
}

static REGISTRY: LazyLock<Mutex<HashMap<u32, Arc<Handle>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_FD: AtomicU32 = AtomicU32::new(3);

fn registry() -> &'static Mutex<HashMap<u32, Arc<Handle>>> {
    &REGISTRY
}

fn lock_registry() -> std::sync::MutexGuard<'static, HashMap<u32, Arc<Handle>>> {
    registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn bad_descriptor(syscall: &'static str) -> SysError {
    SysError::new("EBADF", "bad file descriptor", "", syscall)
}

fn invalid_value(syscall: &'static str, message: &str) -> SysError {
    SysError::new("EINVAL", message, "", syscall)
}

fn syscall_error(syscall: &'static str, path: &str, error: io::Error) -> SysError {
    SysError::io(syscall, path, error)
}

impl Handle {
    fn with_file<T>(
        &self,
        syscall: &'static str,
        operation: impl FnOnce(&mut File) -> io::Result<T>,
    ) -> std::result::Result<T, SysError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let file = state.file.as_mut().ok_or_else(|| bad_descriptor(syscall))?;
        operation(file).map_err(|error| syscall_error(syscall, &self.path, error))
    }
}

fn allocate_fd(map: &HashMap<u32, Arc<Handle>>) -> u32 {
    loop {
        let candidate = NEXT_FD.fetch_add(1, Ordering::Relaxed);
        if candidate >= 3 && !map.contains_key(&candidate) {
            return candidate;
        }
    }
}

pub(crate) fn register(ctx: &Ctx, path: &str, file: File) -> Result<f64> {
    let owner = crate::native::shared(ctx)?.files.0.clone();
    let handle = Arc::new(Handle {
        owner,
        path: path.to_string(),
        state: Mutex::new(HandleState { file: Some(file) }),
    });
    let mut map = lock_registry();
    let fd = allocate_fd(&map);
    map.insert(fd, handle);
    Ok(fd as f64)
}

fn lookup(fd: u32, syscall: &'static str) -> std::result::Result<Arc<Handle>, SysError> {
    lock_registry()
        .get(&fd)
        .cloned()
        .ok_or_else(|| bad_descriptor(syscall))
}

/// Translate Node's flag strings into `OpenOptions`.
pub(crate) fn open_options(
    flags: &str,
    mode: Option<u32>,
) -> std::result::Result<OpenOptions, SysError> {
    let mut options = OpenOptions::new();
    match flags {
        "r" | "rs" | "sr" => {
            options.read(true);
        }
        "r+" | "rs+" | "sr+" => {
            options.read(true).write(true);
        }
        "w" | "wx" | "xw" => {
            options.write(true).create(true).truncate(true);
            if flags.contains('x') {
                options.create_new(true);
            }
        }
        "w+" | "wx+" | "xw+" => {
            options.read(true).write(true).create(true).truncate(true);
            if flags.contains('x') {
                options.create_new(true);
            }
        }
        "a" | "ax" | "xa" => {
            options.write(true).create(true).append(true);
            if flags.contains('x') {
                options.create_new(true);
            }
        }
        "a+" | "ax+" | "xa+" => {
            options.read(true).write(true).create(true).append(true);
            if flags.contains('x') {
                options.create_new(true);
            }
        }
        _ => {
            return Err(invalid_value(
                "open",
                "unsupported file open flags; use r, r+, w, w+, a, a+ with optional x",
            ));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode.unwrap_or(0o666) & 0o7777);
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
    }
    Ok(options)
}

/// Translate a numeric `O_*` mask (Linux/POSIX values) into `OpenOptions`.
///
/// Only compiled where `libc::open` is unavailable. Unix builds with libc pass
/// the caller's mask through unchanged in [`open_numeric`], because
/// `OpenOptions` cannot represent flags such as `O_NONBLOCK` without changing
/// access-mode semantics.
#[cfg(not(all(unix, any(feature = "async-io", feature = "node"))))]
pub(crate) fn open_options_numeric(
    flags: i32,
    mode: Option<u32>,
) -> std::result::Result<OpenOptions, SysError> {
    const O_ACCMODE: i32 = 0o3;
    const O_CREAT: i32 = 0o100;
    const O_EXCL: i32 = 0o200;
    const O_TRUNC: i32 = 0o1000;
    const O_APPEND: i32 = 0o2000;

    let mut options = OpenOptions::new();
    match flags & O_ACCMODE {
        0 => {
            options.read(true);
        }
        1 => {
            options.write(true);
        }
        2 => {
            options.read(true).write(true);
        }
        _ => {
            return Err(invalid_value(
                "open",
                "invalid access mode in numeric flags",
            ))
        }
    }
    if flags & O_CREAT != 0 {
        options.create(true);
    }
    if flags & O_EXCL != 0 {
        options.create_new(true);
    }
    if flags & O_TRUNC != 0 {
        options.truncate(true);
    }
    if flags & O_APPEND != 0 {
        options.append(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode.unwrap_or(0o666) & 0o7777);
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
    }
    Ok(options)
}

pub(crate) fn open(
    path: &str,
    flags: &str,
    mode: Option<u32>,
) -> std::result::Result<File, SysError> {
    open_options(flags, mode)?
        .open(path)
        .map_err(|error| syscall_error("open", path, error))
}

/// Open with the caller's raw `O_*` mask.
///
/// `OpenOptions` rewrites the mask (access mode, creation flags, truncation)
/// and cannot carry bits such as `O_NONBLOCK`, which silently turns a
/// nonblocking device read into a blocking one. Pass the mask to `open(2)`
/// unchanged and add `O_CLOEXEC`, matching libuv and std so spawned processes
/// do not inherit the descriptor.
#[cfg(all(unix, any(feature = "async-io", feature = "node")))]
fn open_numeric_file(
    path: &str,
    flags: i32,
    mode: Option<u32>,
) -> std::result::Result<File, SysError> {
    use std::ffi::CString;
    use std::os::unix::io::FromRawFd;

    let c_path = CString::new(path)
        .map_err(|_| invalid_value("open", "path must not contain null bytes"))?;
    let raw = unsafe {
        libc::open(
            c_path.as_ptr(),
            flags | libc::O_CLOEXEC,
            (mode.unwrap_or(0o666) & 0o7777) as libc::mode_t,
        )
    };
    if raw < 0 {
        return Err(syscall_error("open", path, io::Error::last_os_error()));
    }
    Ok(unsafe { File::from_raw_fd(raw) })
}

pub(crate) fn open_numeric(
    path: &str,
    flags: i32,
    mode: Option<u32>,
) -> std::result::Result<File, SysError> {
    #[cfg(all(unix, any(feature = "async-io", feature = "node")))]
    {
        open_numeric_file(path, flags, mode)
    }
    #[cfg(not(all(unix, any(feature = "async-io", feature = "node"))))]
    {
        open_options_numeric(flags, mode)?
            .open(path)
            .map_err(|error| syscall_error("open", path, error))
    }
}

pub(crate) fn close(fd: u32) -> std::result::Result<(), SysError> {
    let handle = lock_registry()
        .remove(&fd)
        .ok_or_else(|| bad_descriptor("close"))?;
    let mut state = handle
        .state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.file.take();
    Ok(())
}

fn read_file_at(file: &mut File, buffer: &mut [u8], position: u64) -> io::Result<usize> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.read_at(buffer, position)
    }
    #[cfg(not(unix))]
    {
        use std::io::{Seek, SeekFrom};
        file.seek(SeekFrom::Start(position))?;
        file.read(buffer)
    }
}

fn write_file_at(file: &mut File, data: &[u8], position: u64) -> io::Result<usize> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.write_at(data, position)
    }
    #[cfg(not(unix))]
    {
        use std::io::{Seek, SeekFrom};
        file.seek(SeekFrom::Start(position))?;
        file.write(data)
    }
}

/// Read up to `length` bytes. A negative `position` reads from and advances
/// the shared file cursor.
pub(crate) fn read(
    fd: u32,
    length: usize,
    position: f64,
) -> std::result::Result<Vec<u8>, SysError> {
    if length > 1 << 30 {
        return Err(invalid_value("read", "read length is too large"));
    }
    let mut buffer = vec![0u8; length];
    let handle = lookup_optional(fd);
    if let Some(handle) = handle {
        let count = handle.with_file("read", |file| {
            if position < 0.0 {
                file.read(&mut buffer)
            } else {
                read_file_at(file, &mut buffer, position as u64)
            }
        })?;
        buffer.truncate(count);
        return Ok(buffer);
    }
    #[cfg(all(unix, any(feature = "async-io", feature = "node")))]
    {
        let count = if position < 0.0 {
            unsafe { libc::read(fd as i32, buffer.as_mut_ptr().cast(), buffer.len()) }
        } else {
            unsafe {
                libc::pread(
                    fd as i32,
                    buffer.as_mut_ptr().cast(),
                    buffer.len(),
                    position as libc::off_t,
                )
            }
        };
        if count < 0 {
            return Err(SysError::io("read", "", io::Error::last_os_error()));
        }
        buffer.truncate(count as usize);
        return Ok(buffer);
    }
    #[cfg(not(all(unix, any(feature = "async-io", feature = "node"))))]
    {
        let _ = position;
        Err(bad_descriptor("read"))
    }
}

fn lookup_optional(fd: u32) -> Option<Arc<Handle>> {
    lock_registry().get(&fd).cloned()
}

/// Write all bytes. A negative `position` writes at and advances the shared
/// file cursor.
pub(crate) fn write(fd: u32, data: &[u8], position: f64) -> std::result::Result<usize, SysError> {
    if let Some(handle) = lookup_optional(fd) {
        return handle.with_file("write", |file| {
            if position < 0.0 {
                file.write_all(data)?;
                Ok(data.len())
            } else {
                let mut written = 0usize;
                while written < data.len() {
                    let count =
                        write_file_at(file, &data[written..], position as u64 + written as u64)?;
                    if count == 0 {
                        return Err(io::Error::from(io::ErrorKind::WriteZero));
                    }
                    written += count;
                }
                Ok(written)
            }
        });
    }
    #[cfg(all(unix, any(feature = "async-io", feature = "node")))]
    {
        let count = if position < 0.0 {
            unsafe { libc::write(fd as i32, data.as_ptr().cast(), data.len()) }
        } else {
            unsafe {
                libc::pwrite(
                    fd as i32,
                    data.as_ptr().cast(),
                    data.len(),
                    position as libc::off_t,
                )
            }
        };
        if count < 0 {
            return Err(SysError::io("write", "", io::Error::last_os_error()));
        }
        Ok(count as usize)
    }
    #[cfg(not(all(unix, any(feature = "async-io", feature = "node"))))]
    {
        let _ = position;
        Err(bad_descriptor("write"))
    }
}

pub(crate) fn fstat(fd: u32) -> std::result::Result<StatData, SysError> {
    if let Some(handle) = lookup_optional(fd) {
        return handle
            .with_file("fstat", |file| file.metadata())
            .map(|metadata| StatData::from_metadata(&metadata, false));
    }
    #[cfg(all(unix, any(feature = "async-io", feature = "node")))]
    {
        use std::mem::ManuallyDrop;
        use std::os::fd::FromRawFd;
        let file = ManuallyDrop::new(unsafe { File::from_raw_fd(fd as i32) });
        return file
            .metadata()
            .map(|metadata| StatData::from_metadata(&metadata, false))
            .map_err(|error| SysError::io("fstat", "", error));
    }
    #[cfg(not(all(unix, any(feature = "async-io", feature = "node"))))]
    {
        Err(bad_descriptor("fstat"))
    }
}

pub(crate) fn fsync(fd: u32) -> std::result::Result<(), SysError> {
    lookup(fd, "fsync")?.with_file("fsync", |file| file.sync_all())
}

pub(crate) fn fdatasync(fd: u32) -> std::result::Result<(), SysError> {
    lookup(fd, "fdatasync")?.with_file("fdatasync", |file| file.sync_data())
}

pub(crate) fn ftruncate(fd: u32, length: u64) -> std::result::Result<(), SysError> {
    lookup(fd, "ftruncate")?.with_file("ftruncate", |file| file.set_len(length))
}

pub(crate) fn fchmod(fd: u32, mode: u32) -> std::result::Result<(), SysError> {
    let handle = lookup(fd, "fchmod")?;
    handle.with_file("fchmod", |file| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(mode & 0o7777))
        }
        #[cfg(not(unix))]
        {
            let _ = mode;
            Ok(())
        }
    })
}

pub(crate) fn futimes(fd: u32, atime: f64, mtime: f64) -> std::result::Result<(), SysError> {
    #[cfg(all(unix, any(feature = "async-io", feature = "node")))]
    {
        use std::os::unix::io::AsRawFd;

        fn time_spec(seconds: f64) -> libc::timespec {
            const UTIME_NOW: libc::c_long = (1 << 30) - 1;
            if !seconds.is_finite() {
                return libc::timespec {
                    tv_sec: 0,
                    tv_nsec: UTIME_NOW,
                };
            }
            let whole = seconds.floor();
            let mut nanos = ((seconds - whole) * 1_000_000_000.0).round() as i64;
            let mut secs = whole as i64;
            if nanos >= 1_000_000_000 {
                nanos -= 1_000_000_000;
                secs += 1;
            }
            libc::timespec {
                tv_sec: secs as libc::time_t,
                tv_nsec: nanos as libc::c_long,
            }
        }

        let handle = lookup(fd, "futimes")?;
        handle.with_file("futimes", |file| {
            let times = [time_spec(atime), time_spec(mtime)];
            let result = unsafe { libc::futimens(file.as_raw_fd(), times.as_ptr()) };
            if result == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        })
    }
    #[cfg(not(all(unix, any(feature = "async-io", feature = "node"))))]
    {
        let _ = (fd, atime, mtime);
        Err(SysError::new(
            "ENOSYS",
            "futimes is not supported on this platform",
            "",
            "futimes",
        ))
    }
}

pub(crate) fn fchown(fd: u32, uid: u32, gid: u32) -> std::result::Result<(), SysError> {
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let handle = lookup(fd, "fchown")?;
        handle.with_file("fchown", |file| {
            let result = unsafe { sys_fchown(file.as_raw_fd(), uid, gid) };
            if result == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (fd, uid, gid);
        Err(SysError::new(
            "ENOSYS",
            "fchown is not supported on this platform",
            "",
            "fchown",
        ))
    }
}

#[cfg(unix)]
extern "C" {
    #[link_name = "fchown"]
    fn sys_fchown(fd: i32, owner: u32, group: u32) -> i32;
}

fn mode_of(value: Option<f64>) -> Option<u32> {
    value.map(|mode| (mode as i64 as u64 & 0o7777) as u32)
}

fn open_flags_value<'js>(flags: &Value<'js>) -> std::result::Result<OpenFlags, SysError> {
    if flags.is_string() {
        let text: String = flags
            .get()
            .map_err(|error| invalid_value("open", &error.to_string()))?;
        Ok(OpenFlags::Text(text))
    } else if let Some(number) = flags.as_number() {
        Ok(OpenFlags::Numeric(number as i32))
    } else {
        Err(invalid_value(
            "open",
            "file open flags must be a string or numeric O_* mask",
        ))
    }
}

enum OpenFlags {
    Text(String),
    Numeric(i32),
}

#[rquickjs::function]
pub fn open_sync(ctx: Ctx<'_>, path: String, flags: Value<'_>, mode: Option<f64>) -> Result<f64> {
    let parsed = open_flags_value(&flags).map_err(|error| throw(&ctx, error))?;
    let result = match parsed {
        OpenFlags::Text(flags) => open(&path, &flags, mode_of(mode)),
        OpenFlags::Numeric(flags) => open_numeric(&path, flags, mode_of(mode)),
    };
    match result {
        Ok(file) => register(&ctx, &path, file),
        Err(error) => Err(throw(&ctx, error)),
    }
}

#[rquickjs::function]
pub fn open_numeric_sync(ctx: Ctx<'_>, path: String, flags: f64, mode: Option<f64>) -> Result<f64> {
    match open_numeric(&path, flags as i32, mode_of(mode)) {
        Ok(file) => register(&ctx, &path, file),
        Err(error) => Err(throw(&ctx, error)),
    }
}

#[rquickjs::function]
pub fn close_sync(ctx: Ctx<'_>, fd: f64) -> Result<()> {
    close(fd as u32).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn read_sync<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    length: f64,
    position: f64,
) -> Result<TypedArray<'js, u8>> {
    let bytes =
        read(fd as u32, length.max(0.0) as usize, position).map_err(|error| throw(&ctx, error))?;
    TypedArray::new(ctx, bytes)
}

#[rquickjs::function]
pub fn write_sync<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    data: TypedArray<'js, u8>,
    position: f64,
) -> Result<f64> {
    let bytes = super::copy_typed_bytes(&data);
    write(fd as u32, &bytes, position)
        .map(|count| count as f64)
        .map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn fstat_sync<'js>(ctx: Ctx<'js>, fd: f64) -> Result<Object<'js>> {
    fstat(fd as u32)
        .map_err(|error| throw(&ctx, error))
        .and_then(|data| data.to_object(&ctx))
}

#[rquickjs::function]
pub fn fsync_sync(ctx: Ctx<'_>, fd: f64) -> Result<()> {
    fsync(fd as u32).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn fdatasync_sync(ctx: Ctx<'_>, fd: f64) -> Result<()> {
    fdatasync(fd as u32).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn ftruncate_sync(ctx: Ctx<'_>, fd: f64, length: f64) -> Result<()> {
    ftruncate(fd as u32, length.max(0.0) as u64).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn fchmod_sync(ctx: Ctx<'_>, fd: f64, mode: f64) -> Result<()> {
    fchmod(fd as u32, mode as u32).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn fchown_sync(ctx: Ctx<'_>, fd: f64, uid: f64, gid: f64) -> Result<()> {
    fchown(fd as u32, uid as u32, gid as u32).map_err(|error| throw(&ctx, error))
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, fs_object: &Object<'js>) -> Result<()> {
    // The JavaScript facade owns the public `fs.constants` table. Expose the
    // host value of the flags that select actual `open(2)` behavior so that
    // table cannot disagree with the masks this module accepts.
    #[cfg(all(unix, any(feature = "async-io", feature = "node")))]
    {
        let open_flags = Object::new(ctx.clone())?;
        open_flags.set("O_NONBLOCK", libc::O_NONBLOCK)?;
        fs_object.set("_nativeOpenFlags", open_flags)?;
    }
    #[cfg(not(all(unix, any(feature = "async-io", feature = "node"))))]
    let _ = ctx;
    fs_object.set("_openSync", js_open_sync)?;
    fs_object.set("_openNumericSync", js_open_numeric_sync)?;
    fs_object.set("_closeSync", js_close_sync)?;
    fs_object.set("_readSync", js_read_sync)?;
    fs_object.set("_writeSync", js_write_sync)?;
    fs_object.set("_fstatSync", js_fstat_sync)?;
    fs_object.set("_fsyncSync", js_fsync_sync)?;
    fs_object.set("_fdatasyncSync", js_fdatasync_sync)?;
    fs_object.set("_ftruncateSync", js_ftruncate_sync)?;
    fs_object.set("_fchmodSync", js_fchmod_sync)?;
    fs_object.set("_fchownSync", js_fchown_sync)?;
    Ok(())
}

#[cfg(all(feature = "node", feature = "wasm"))]
pub(crate) fn duplicate_for_wasi(fd: u32) -> io::Result<File> {
    lookup(fd, "dup")
        .and_then(|handle| handle.with_file("dup", |file| file.try_clone()))
        .map_err(|error| io::Error::other(error.message))
}
