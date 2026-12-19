//! Terminal primitives for `node:tty`.
//!
//! `tty.isatty` and termios/window-size operations are synchronous syscalls.
//! Reading is registered with the `async-io` reactor so a TTY or pipe is
//! integrated with the nanojs event loop instead of blocking it. Descriptors
//! the reactor cannot watch, such as regular files and `/dev/null`, are read
//! through an owned duplicate on the blocking pool. Each read task carries the
//! stream's referenced state, so `ref`/`unref` flips liveness of that exact
//! read without touching the descriptor. Writing uses the raw fd because
//! `process.stdout` must not lose data if a script exits immediately after
//! `console.log`.
//!
//! Caller file descriptors are borrowed, never owned: nanojs never closes fd
//! 0/1/2 (or any other fd passed by the caller), so the host process keeps its
//! standard streams. `setRawMode` saves the original termios once and restores
//! it when raw mode is disabled or the stream is destroyed.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io;

use super::handle::CancelToken;
use rquickjs::{Ctx, Exception, Object, Result, TypedArray};

use crate::engine::event_loop::TaskDelivery;

const DEFAULT_READ: usize = 64 * 1024;
const MAX_READ: usize = 1024 * 1024;

struct ReadSlot {
    id: u64,
    task_id: u64,
    cancel: CancelToken,
    #[cfg(windows)]
    reader: Option<windows_read::Reader>,
}

#[derive(Default)]
struct TtyState {
    next_read: u64,
    reads: HashMap<i32, ReadSlot>,
    #[cfg(unix)]
    saved_termios: HashMap<i32, libc::termios>,
    #[cfg(windows)]
    modes: HashMap<i32, super::windows::console::ConsoleMode>,
}

impl Drop for TtyState {
    fn drop(&mut self) {
        for (_, slot) in self.reads.drain() {
            slot.cancel.close();
        }
        #[cfg(unix)]
        for (fd, original) in self.saved_termios.drain() {
            unsafe {
                libc::tcsetattr(fd, libc::TCSANOW, &original);
            }
        }
    }
}

struct TtyError {
    code: &'static str,
    message: String,
    syscall: &'static str,
    errno: Option<i32>,
}

impl TtyError {
    fn new(code: &'static str, message: impl Into<String>, syscall: &'static str) -> Self {
        Self {
            code,
            message: message.into(),
            syscall,
            errno: None,
        }
    }

    fn from_io(syscall: &'static str, error: io::Error) -> Self {
        #[cfg(windows)]
        {
            use super::windows::errno;
            let code = errno::code(&error).unwrap_or_else(|| io_code(&error));
            Self {
                code,
                message: errno::message(code).to_owned(),
                syscall,
                errno: Some(errno::number(code)),
            }
        }
        #[cfg(not(windows))]
        Self {
            code: io_code(&error),
            message: error.to_string(),
            syscall,
            errno: error.raw_os_error(),
        }
    }

    fn cancelled() -> Self {
        Self::new("ECANCELLED", "The operation was cancelled", "read")
    }

    fn delivery(self) -> TaskDelivery {
        TaskDelivery::reject(move |ctx| {
            let object = Object::new(ctx.clone())?;
            object.set("code", self.code)?;
            object.set("message", self.message.as_str())?;
            object.set("syscall", self.syscall)?;
            if let Some(errno) = self.errno {
                object.set("errno", errno)?;
            }
            Ok(object.into_value())
        })
    }
}

fn throw_tt<'js>(ctx: &Ctx<'js>, error: TtyError) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), &error.message) {
        Ok(exception) => {
            let object = exception.as_object();
            let _ = object.set("code", error.code);
            let _ = object.set("syscall", error.syscall);
            if let Some(errno) = error.errno {
                let _ = object.set("errno", errno);
            }
            exception.throw()
        }
        Err(caught) => caught,
    }
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let tty = Object::new(ctx.clone())?;
    tty.set("_isatty", js_is_tty)?;
    tty.set("_getWindowSize", js_get_window_size)?;
    tty.set("_setRawMode", js_set_raw_mode)?;
    tty.set("_writeSync", js_write_sync)?;
    tty.set("_read", js_read)?;
    tty.set("_setReadRef", js_set_read_ref)?;
    tty.set("_cancelRead", js_cancel_read)?;
    Ok(tty)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn is_tty(fd: f64) -> bool {
    let Some(fd) = fd_number(fd) else {
        return false;
    };
    unsafe { libc::isatty(fd) == 1 }
}

#[cfg(windows)]
#[rquickjs::function]
pub fn is_tty(fd: f64) -> bool {
    fd_number(fd).is_some_and(super::windows::console::terminal)
}

#[cfg(not(any(unix, windows)))]
#[rquickjs::function]
pub fn is_tty(fd: f64) -> bool {
    use std::io::IsTerminal;
    match fd_number(fd) {
        Some(0) => std::io::stdin().is_terminal(),
        Some(1) => std::io::stdout().is_terminal(),
        Some(2) => std::io::stderr().is_terminal(),
        _ => false,
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn get_window_size<'js>(ctx: Ctx<'js>, fd: f64) -> Result<Object<'js>> {
    let fd = require_fd(&ctx, fd)?;
    let mut size: libc::winsize = unsafe { std::mem::zeroed() };
    let result = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut size) };
    if result != 0 {
        return Err(throw_tt(
            &ctx,
            TtyError::from_io("ioctl", io::Error::last_os_error()),
        ));
    }
    let object = Object::new(ctx.clone())?;
    object.set("columns", size.ws_col)?;
    object.set("rows", size.ws_row)?;
    Ok(object)
}

#[cfg(windows)]
#[rquickjs::function]
pub fn get_window_size<'js>(ctx: Ctx<'js>, fd: f64) -> Result<Object<'js>> {
    let fd = require_fd(&ctx, fd)?;
    let (columns, rows) = super::windows::console::window_size(fd).map_err(|_| {
        throw_tt(
            &ctx,
            TtyError::new("ENOTTY", "inappropriate ioctl for device", "ioctl"),
        )
    })?;
    let object = Object::new(ctx.clone())?;
    object.set("columns", columns)?;
    object.set("rows", rows)?;
    Ok(object)
}

#[cfg(not(any(unix, windows)))]
#[rquickjs::function]
pub fn get_window_size<'js>(ctx: Ctx<'js>, _fd: f64) -> Result<Object<'js>> {
    Err(throw_tt(
        &ctx,
        TtyError::new(
            "ENOTSUP",
            "tty window size is not implemented on this platform",
            "ioctl",
        ),
    ))
}

#[cfg(unix)]
#[rquickjs::function]
pub fn set_raw_mode<'js>(ctx: Ctx<'js>, fd: f64, enabled: bool) -> Result<()> {
    let fd = require_fd(&ctx, fd)?;
    if unsafe { libc::isatty(fd) } != 1 {
        return Err(throw_tt(
            &ctx,
            TtyError::new(
                "ERR_TTY_INVALID_FD",
                "setRawMode EIO: Cannot set raw mode on a non-TTY",
                "setRawMode",
            ),
        ));
    }
    let mut current: libc::termios = unsafe { std::mem::zeroed() };
    if unsafe { libc::tcgetattr(fd, &mut current) } != 0 {
        return Err(throw_tt(
            &ctx,
            TtyError::from_io("tcgetattr", io::Error::last_os_error()),
        ));
    }
    if enabled {
        let original = {
            let state = super::state::<RefCell<TtyState>>(&ctx);
            let mut state = state.borrow_mut();
            *state.saved_termios.entry(fd).or_insert(current)
        };
        let mut raw = original;
        unsafe { libc::cfmakeraw(&mut raw) };
        if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &raw) } != 0 {
            return Err(throw_tt(
                &ctx,
                TtyError::from_io("tcsetattr", io::Error::last_os_error()),
            ));
        }
    } else {
        let original = super::state::<RefCell<TtyState>>(&ctx)
            .borrow_mut()
            .saved_termios
            .remove(&fd);
        if let Some(original) = original {
            if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &original) } != 0 {
                return Err(throw_tt(
                    &ctx,
                    TtyError::from_io("tcsetattr", io::Error::last_os_error()),
                ));
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
#[rquickjs::function]
pub fn set_raw_mode<'js>(ctx: Ctx<'js>, fd: f64, enabled: bool) -> Result<()> {
    let number = require_fd(&ctx, fd)?;
    if !super::windows::console::input(number) {
        return Err(throw_tt(
            &ctx,
            TtyError::new(
                "ERR_TTY_INVALID_FD",
                "Expected a console input handle",
                "setRawMode",
            ),
        ));
    }
    let tty = super::state::<RefCell<TtyState>>(&ctx);
    let mut state = tty.borrow_mut();
    if enabled {
        if let std::collections::hash_map::Entry::Vacant(slot) = state.modes.entry(number) {
            let guard = super::windows::console::ConsoleMode::enable(number, true)
                .map_err(|e| throw_tt(&ctx, TtyError::from_io("setRawMode", e)))?;
            slot.insert(guard);
        }
    } else {
        state.modes.remove(&number);
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
#[rquickjs::function]
pub fn set_raw_mode<'js>(ctx: Ctx<'js>, _fd: f64, _enabled: bool) -> Result<()> {
    Err(throw_tt(
        &ctx,
        TtyError::new(
            "ENOTSUP",
            "raw mode is not implemented on this platform",
            "setRawMode",
        ),
    ))
}

#[cfg(unix)]
#[rquickjs::function]
pub fn write_sync<'js>(ctx: Ctx<'js>, fd: f64, data: TypedArray<'js, u8>) -> Result<f64> {
    let fd = require_fd(&ctx, fd)?;
    let bytes = super::copy_typed_bytes(&data);
    let mut written = 0usize;
    while written < bytes.len() {
        let result = unsafe {
            libc::write(
                fd,
                bytes[written..].as_ptr() as *const libc::c_void,
                (bytes.len() - written) as libc::size_t,
            )
        };
        if result < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(throw_tt(&ctx, TtyError::from_io("write", error)));
        }
        if result == 0 {
            break;
        }
        written += result as usize;
    }
    Ok(written as f64)
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn write_sync<'js>(ctx: Ctx<'js>, fd: f64, data: TypedArray<'js, u8>) -> Result<f64> {
    use std::io::Write;
    let fd = require_fd(&ctx, fd)?;
    let bytes = super::copy_typed_bytes(&data);
    #[cfg(windows)]
    if fd != 0 && is_tty(fd as f64) {
        use super::windows::console::ConsoleMode;
        let tty = super::state::<RefCell<TtyState>>(&ctx);
        let mut state = tty.borrow_mut();
        if let std::collections::hash_map::Entry::Vacant(slot) = state.modes.entry(fd) {
            if let Ok(mode) = ConsoleMode::enable(fd, false) {
                slot.insert(mode);
            }
        }
    }
    let mut handle: Box<dyn Write> = match fd {
        #[cfg(windows)]
        n if n > 2 => Box::new(
            super::fs::handles::duplicate(n as u32)
                .map_err(|e| throw_tt(&ctx, TtyError::from_io("write", e)))?,
        ),
        1 => Box::new(io::stdout()),
        2 => Box::new(io::stderr()),
        _ => {
            return Err(throw_tt(
                &ctx,
                TtyError::new(
                    "ENOTSUP",
                    "writing to a non-stdio descriptor is not implemented on this platform",
                    "write",
                ),
            ))
        }
    };
    handle
        .write_all(&bytes)
        // Stdout is line buffered even when redirected. A completed JS
        // write must observe a broken pipe for partial lines as well.
        .and_then(|()| handle.flush())
        .map_err(|error| throw_tt(&ctx, TtyError::from_io("write", error)))?;
    Ok(bytes.len() as f64)
}

#[rquickjs::function]
pub fn read<'js>(
    ctx: Ctx<'js>,
    fd: f64,
    max_bytes: f64,
    refed: bool,
) -> Result<rquickjs::Promise<'js>> {
    let fd = require_fd(&ctx, fd)?;
    let limit = normalize_limit(max_bytes);
    let cancel = CancelToken::new();
    let read_id = {
        let state = super::state::<RefCell<TtyState>>(&ctx);
        let mut state = state.borrow_mut();
        if let Some(previous) = state.reads.remove(&fd) {
            previous.cancel.close();
        }
        let id = state.next_read.max(1);
        state.next_read = id.wrapping_add(1).max(1);
        id
    };

    let future = {
        let cancel = cancel.clone();
        let registry = super::state::<RefCell<TtyState>>(&ctx);
        async move {
            #[cfg(windows)]
            let result = windows_read::read_fd(fd, limit, &cancel, &registry, read_id).await;
            #[cfg(not(windows))]
            let result = read_fd(fd, limit, &cancel).await;
            {
                let mut state = registry.borrow_mut();
                let remove = state
                    .reads
                    .get(&fd)
                    .map(|slot| slot.id == read_id)
                    .unwrap_or(false);
                if remove {
                    state.reads.remove(&fd);
                }
            }
            match result {
                Ok(None) => TaskDelivery::resolve(|ctx| Ok(rquickjs::Value::new_null(ctx.clone()))),
                Ok(Some(bytes)) => TaskDelivery::resolve(move |ctx| {
                    let data = TypedArray::new(ctx.clone(), bytes)?;
                    Ok(data.into_value())
                }),
                Err(error) => error.delivery(),
            }
        }
    };
    let (promise, task_id) = super::promise::spawn_tracked(&ctx, refed, future)?;
    {
        let state = super::state::<RefCell<TtyState>>(&ctx);
        state.borrow_mut().reads.insert(
            fd,
            ReadSlot {
                id: read_id,
                task_id,
                cancel,
                #[cfg(windows)]
                reader: None,
            },
        );
    };
    promise.set("readId", read_id as f64)?;
    Ok(promise)
}

/// Flip event-loop liveness for the exact read generation that started on
/// `fd`. A stale generation belongs to a replaced or completed read and is
/// ignored so another stream's pending read is never affected.
#[rquickjs::function]
pub fn set_read_ref(ctx: Ctx<'_>, fd: f64, read_id: f64, refed: bool) -> bool {
    let Some(fd) = fd_number(fd) else {
        return false;
    };
    if !read_id.is_finite() || read_id < 1.0 || read_id.fract() != 0.0 {
        return false;
    }
    let read_id = read_id as u64;
    let Ok(shared) = super::shared(&ctx) else {
        return false;
    };
    let task_id = {
        super::state::<RefCell<TtyState>>(&ctx)
            .borrow()
            .reads
            .get(&fd)
            .filter(|slot| slot.id == read_id)
            .map(|slot| slot.task_id)
    };
    let Some(task_id) = task_id else {
        return false;
    };
    let mut event_loop = shared.event_loop.borrow_mut();
    if !event_loop.has_task(task_id) {
        return false;
    }
    event_loop.set_task_ref(task_id, refed);
    true
}

#[rquickjs::function]
pub fn cancel_read(ctx: Ctx<'_>, fd: f64, read_id: u64) {
    let Some(fd) = fd_number(fd) else { return };
    {
        let state = super::state::<RefCell<TtyState>>(&ctx);
        let mut state = state.borrow_mut();
        if !state.reads.get(&fd).is_some_and(|slot| slot.id == read_id) {
            return;
        }
        if let Some(slot) = state.reads.remove(&fd) {
            slot.cancel.close();
        }
    };
}

#[cfg(unix)]
async fn read_fd(
    fd: i32,
    limit: usize,
    cancel: &CancelToken,
) -> std::result::Result<Option<Vec<u8>>, TtyError> {
    use std::os::fd::BorrowedFd;

    // Set O_NONBLOCK explicitly instead of letting `Async::new` do it so a
    // failed registration can restore the caller's flags before falling back.
    let original_flags = status_flags(fd).map_err(|error| TtyError::from_io("read", error))?;
    let was_nonblocking = original_flags & libc::O_NONBLOCK != 0;
    if !was_nonblocking {
        set_status_flags(fd, original_flags | libc::O_NONBLOCK)
            .map_err(|error| TtyError::from_io("read", error))?;
    }

    let borrowed = unsafe { BorrowedFd::borrow_raw(fd) };
    let source = match async_io::Async::new_nonblocking(borrowed) {
        Ok(source) => source,
        Err(error) => {
            if !was_nonblocking {
                set_status_flags(fd, original_flags)
                    .map_err(|restore| TtyError::from_io("read", restore))?;
            }
            if !is_nonpollable_error(&error) {
                return Err(TtyError::from_io("read", error));
            }
            // Regular files and nonpollable devices such as /dev/null cannot be
            // registered with the reactor. Read a private duplicate on the
            // blocking pool so the host keeps fd 0 (including its close/flags)
            // and cancellation still returns through the existing slot.
            return read_nonpollable(fd, limit, cancel).await;
        }
    };

    let mut buffer = vec![0u8; limit];
    loop {
        let ready = Box::pin(source.readable());
        let closed = Box::pin(cancel.cancelled());
        match futures_util::future::select(ready, closed).await {
            futures_util::future::Either::Right((_, _)) => return Err(TtyError::cancelled()),
            futures_util::future::Either::Left((Err(error), _)) => {
                // kqueue reports an unsupported read filter when the interest
                // is first registered, so the fallback decision can surface
                // here rather than during `Async::new_nonblocking`.
                if !is_nonpollable_error(&error) {
                    return Err(TtyError::from_io("read", error));
                }
                if !was_nonblocking {
                    set_status_flags(fd, original_flags)
                        .map_err(|restore| TtyError::from_io("read", restore))?;
                }
                return read_nonpollable(fd, limit, cancel).await;
            }
            futures_util::future::Either::Left((Ok(_guard), _)) => {
                match read_once(fd, &mut buffer) {
                    Ok(0) => return Ok(None),
                    Ok(read) => {
                        buffer.truncate(read);
                        return Ok(Some(buffer));
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                    Err(error) => return Err(TtyError::from_io("read", error)),
                }
            }
        }
    }
}

#[cfg(unix)]
async fn read_nonpollable(
    fd: i32,
    limit: usize,
    cancel: &CancelToken,
) -> std::result::Result<Option<Vec<u8>>, TtyError> {
    use std::os::fd::AsRawFd;

    let duplicate = duplicate_fd(fd).map_err(|error| TtyError::from_io("read", error))?;
    let read = blocking::unblock(move || {
        let mut buffer = vec![0u8; limit];
        loop {
            match read_once(duplicate.as_raw_fd(), &mut buffer) {
                Ok(0) => return Ok(None),
                Ok(read) => {
                    buffer.truncate(read);
                    return Ok(Some(buffer));
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(TtyError::from_io("read", error)),
            }
        }
    });
    let ready = Box::pin(read);
    let closed = Box::pin(cancel.cancelled());
    match futures_util::future::select(ready, closed).await {
        futures_util::future::Either::Right((_, _)) => Err(TtyError::cancelled()),
        futures_util::future::Either::Left((result, _)) => result,
    }
}

/// One raw `read(2)` with no retry policy; callers decide how to handle errors.
#[cfg(unix)]
fn read_once(fd: i32, buffer: &mut [u8]) -> io::Result<usize> {
    let result = unsafe {
        libc::read(
            fd,
            buffer.as_mut_ptr() as *mut libc::c_void,
            buffer.len() as libc::size_t,
        )
    };
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result as usize)
    }
}

#[cfg(unix)]
fn status_flags(fd: i32) -> io::Result<i32> {
    loop {
        let result = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if result >= 0 {
            return Ok(result);
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        return Err(error);
    }
}

#[cfg(unix)]
fn set_status_flags(fd: i32, flags: i32) -> io::Result<()> {
    loop {
        let result = unsafe { libc::fcntl(fd, libc::F_SETFL, flags) };
        if result >= 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        return Err(error);
    }
}

/// Duplicates a borrowed descriptor for use on a worker thread. The duplicate
/// is owned and closed by the closure; nanojs never closes the original fd.
#[cfg(unix)]
fn duplicate_fd(fd: i32) -> io::Result<std::os::fd::OwnedFd> {
    use std::os::fd::FromRawFd;

    loop {
        let result = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
        if result >= 0 {
            return Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(result) });
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        return Err(error);
    }
}

/// Registration failures that mean the descriptor is valid but cannot be
/// watched by the platform poller. Other failures are real errors and are
/// propagated instead of silently falling back to a blocking read.
#[cfg(unix)]
fn is_nonpollable_error(error: &io::Error) -> bool {
    let Some(errno) = error.raw_os_error() else {
        return false;
    };
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        // epoll_ctl(EPOLL_CTL_ADD) rejects regular files, /dev/null, and other
        // descriptors without poll support with EPERM.
        errno == libc::EPERM
    }
    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly",
    ))]
    {
        // kqueue reports unsupported vnode/descriptor registrations as EINVAL
        // and some kernels as ENOTSUP.
        errno == libc::EINVAL || errno == libc::ENOTSUP
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly",
    )))]
    {
        let _ = errno;
        false
    }
}

#[cfg(windows)]
mod windows_read {
    use super::*;
    use std::io::Read;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::IO::CancelSynchronousIo;
    // A private reader thread cannot be recycled for another operation while
    // cancellation targets its handle. Dropping the future also cancels it.
    use std::sync::{
        atomic::{AtomicU8, Ordering},
        Arc,
    };
    use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
    const STARTING: u8 = 0;
    const READING: u8 = 1;
    const STOPPED: u8 = 2;
    pub(super) struct Reader(std::thread::JoinHandle<()>, Arc<AtomicU8>);
    impl Drop for Reader {
        fn drop(&mut self) {
            // Cancellation before submission is sticky. During submission
            // ERROR_NOT_FOUND can mean ReadFile hasn't entered the kernel
            // yet. Retry only that race until the kernel accepts cancellation
            // or the reader publishes completion. Never target a pool thread.
            if self
                .1
                .compare_exchange(STARTING, STOPPED, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return;
            }
            while self.1.load(Ordering::Acquire) == READING {
                // SAFETY: self owns the thread handle throughout the call.
                if unsafe { CancelSynchronousIo(self.0.as_raw_handle()) } != 0
                    || io::Error::last_os_error().raw_os_error() != Some(ERROR_NOT_FOUND as i32)
                {
                    break;
                }
                std::thread::yield_now();
            }
        }
    }

    pub(super) async fn read_fd(
        fd: i32,
        limit: usize,
        cancel: &CancelToken,
        registry: &RefCell<TtyState>,
        read_id: u64,
    ) -> std::result::Result<Option<Vec<u8>>, TtyError> {
        // A queued future can first be polled after destroy() or replacement.
        if !registry
            .borrow()
            .reads
            .get(&fd)
            .is_some_and(|slot| slot.id == read_id)
        {
            return Err(TtyError::cancelled());
        }
        let mut file = std::fs::File::from(
            crate::native::windows::console::descriptor(fd)
                .map_err(|e| TtyError::from_io("read", e))?,
        );
        let state = Arc::new(AtomicU8::new(STARTING));
        let worker = state.clone();
        let (tx, rx) = async_channel::bounded(1);
        let reader = Reader(
            std::thread::Builder::new()
                .name("nanojs-tty".into())
                .spawn(move || {
                    let mut buffer = vec![0; limit];
                    if worker
                        .compare_exchange(STARTING, READING, Ordering::AcqRel, Ordering::Acquire)
                        .is_err()
                    {
                        return;
                    }
                    let read = file.read(&mut buffer);
                    worker.store(STOPPED, Ordering::Release);
                    let result = read
                        .map(|count| {
                            buffer.truncate(count);
                            (count != 0).then_some(buffer)
                        })
                        .map_err(|e| TtyError::from_io("read", e));
                    let _ = tx.try_send(result);
                })
                .map_err(|e| TtyError::from_io("read", e))?,
            state,
        );
        // The stream's synchronous cancellation must reach ReadFile before
        // another stream can consume the same descriptor.
        registry.borrow_mut().reads.get_mut(&fd).unwrap().reader = Some(reader);
        let result =
            match futures_util::future::select(Box::pin(rx.recv()), Box::pin(cancel.cancelled()))
                .await
            {
                futures_util::future::Either::Right(_) => Err(TtyError::cancelled()),
                futures_util::future::Either::Left((result, _)) => {
                    result.unwrap_or_else(|_| Err(TtyError::cancelled()))
                }
            };
        rx.close();
        result
    }
}

#[cfg(not(any(unix, windows)))]
async fn read_fd(
    _fd: i32,
    _limit: usize,
    _cancel: &CancelToken,
) -> std::result::Result<Option<Vec<u8>>, TtyError> {
    Err(TtyError::new(
        "ENOTSUP",
        "reading from a descriptor is not implemented on this platform",
        "read",
    ))
}

fn normalize_limit(value: f64) -> usize {
    if !value.is_finite() || value <= 0.0 {
        DEFAULT_READ
    } else {
        (value as usize).clamp(1, MAX_READ)
    }
}

fn fd_number(value: f64) -> Option<i32> {
    if value.is_finite() && value >= 0.0 && value <= i32::MAX as f64 && value.fract() == 0.0 {
        Some(value as i32)
    } else {
        None
    }
}

fn require_fd(ctx: &Ctx<'_>, value: f64) -> Result<i32> {
    fd_number(value).ok_or_else(|| {
        throw_tt(
            ctx,
            TtyError::new(
                "ERR_INVALID_ARG_TYPE",
                "The file descriptor must be a non-negative integer",
                "tty",
            ),
        )
    })
}

fn io_code(error: &io::Error) -> &'static str {
    use io::ErrorKind::*;
    match error.kind() {
        PermissionDenied => "EACCES",
        NotFound => "ENOENT",
        BrokenPipe => "EPIPE",
        ConnectionReset => "ECONNRESET",
        TimedOut => "ETIMEDOUT",
        WouldBlock => "EAGAIN",
        Interrupted => "EINTR",
        InvalidInput | InvalidData => "EINVAL",
        _ => {
            #[cfg(unix)]
            {
                match error.raw_os_error() {
                    Some(libc::EBADF) => "EBADF",
                    Some(libc::ENOTTY) => "ENOTTY",
                    Some(libc::EIO) => "EIO",
                    Some(libc::ENOSPC) => "ENOSPC",
                    _ => "EIO",
                }
            }
            #[cfg(not(unix))]
            {
                "EIO"
            }
        }
    }
}
