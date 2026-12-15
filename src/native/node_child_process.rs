//! `node:child_process` native bridge.
//!
//! Children are spawned with `async-process` (which uses the same `async-io`
//! reactor and reaper as the rest of nanojs). Only owned payloads cross task
//! boundaries: pipes stay in this module's per-context state, and the event
//! loop delivers bytes, exit records, and I/O errors as JavaScript values.
//!
//! Each spawned child is moved into the future returned by `wait()`. The
//! command is configured with `kill_on_drop(true)`, so dropping the event loop
//! (for example after `process.exit()` or a fatal error) terminates the child
//! and lets async-process reap it. Pipes are dropped separately so a child
//! blocked on I/O is not kept alive by its own descriptors.

use super::handle::HandleTable;
use std::cell::{Cell, RefCell};
use std::io::{self, Read, Write};
use std::pin::Pin;
use std::process::{Child as StdChild, Command as StdCommand, Stdio as StdStdio};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(unix)]
use async_io::Async;
use async_process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use futures_lite::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use rquickjs::{Array, Ctx, Exception, FromJs, IntoJs, Object, Result, TypedArray, Value};

use crate::engine::event_loop::TaskDelivery;

const READ_CHUNK: usize = 64 * 1024;

const STDIO_PIPE: i32 = 0;
const STDIO_IGNORE: i32 = 1;
const STDIO_INHERIT: i32 = 2;

/// Descriptor the forked child inherits for the IPC channel. The parent always
/// moves the child end here with `dup2` inside `pre_exec`, so lowering the
/// soft descriptor limit below 4 is the only way to make a fork fail.
#[cfg(unix)]
const IPC_CHILD_FD: RawFd = 3;
/// Private environment marker consumed by the child bootstrap and removed
/// before user code runs. It never carries a descriptor below stdio.
#[cfg(unix)]
const IPC_ENV: &str = "NANOJS_IPC_FD";
/// Bound the encoded size of JSON, advanced and internal control frames.
#[cfg(unix)]
const MAX_IPC_FRAME: usize = 4 * 1024 * 1024;

/// One end of the framed IPC channel. Reads and writes take the stream out of
/// the slot for the duration of their future; `shutdown` wakes a pending read
/// without closing a borrowed descriptor.
#[cfg(unix)]
struct IpcChannel {
    read_stream: RefCell<Option<Async<UnixStream>>>,
    write_stream: RefCell<Option<Async<UnixStream>>>,
    read_fd: RawFd,
    busy_read: Cell<bool>,
    busy_write: Cell<bool>,
    closed: Cell<bool>,
    eof: Cell<bool>,
    refed: Cell<bool>,
    pending_read_task: Cell<u64>,
    received: Cell<Option<OwnedFd>>,
}

#[cfg(unix)]
impl IpcChannel {
    fn new(stream: Async<UnixStream>) -> io::Result<Self> {
        // Reads keep one descriptor busy for the lifetime of their future.
        // A duplicated descriptor lets writes proceed concurrently without
        // borrowing the read half. Both descriptors share the socket.
        let write_stream = Async::new(stream.get_ref().try_clone()?)?;
        let read_fd = stream.get_ref().as_raw_fd();
        Ok(Self {
            read_stream: RefCell::new(Some(stream)),
            write_stream: RefCell::new(Some(write_stream)),
            read_fd,
            busy_read: Cell::new(false),
            busy_write: Cell::new(false),
            closed: Cell::new(false),
            eof: Cell::new(false),
            refed: Cell::new(true),
            pending_read_task: Cell::new(0),
            received: Cell::new(None),
        })
    }

    fn shutdown(&self) {
        if self.closed.replace(true) {
            return;
        }
        self.eof.set(true);
        // The read side is retained until shutdown, even on EOF. Both halves
        // refer to this socket. A failed write may already have dropped its fd.
        unsafe {
            libc::shutdown(self.read_fd, libc::SHUT_RDWR);
        }
        self.received.take();
        self.read_stream.borrow_mut().take();
        self.write_stream.borrow_mut().take();
    }

    fn take_read_stream(&self) -> Option<Async<UnixStream>> {
        self.read_stream.borrow_mut().take()
    }

    fn put_read_stream(&self, stream: Async<UnixStream>) {
        if !self.closed.get() {
            self.read_stream.borrow_mut().replace(stream);
        }
    }

    fn take_write_stream(&self) -> Option<Async<UnixStream>> {
        self.write_stream.borrow_mut().take()
    }

    fn put_write_stream(&self, stream: Async<UnixStream>) {
        if !self.closed.get() {
            self.write_stream.borrow_mut().replace(stream);
        }
    }
}

#[cfg(unix)]
#[derive(Debug)]
enum FrameError {
    Io(io::Error),
    TruncatedHeader,
    TooLarge(usize),
    InvalidUtf8,
}

#[cfg(unix)]
impl FrameError {
    fn into_child_error(self) -> ChildError {
        match self {
            FrameError::Io(error) => ChildError::from_io("read", None, error),
            FrameError::TruncatedHeader => ChildError {
                code: "ERR_CHILD_IPC_TRUNCATED",
                message: "IPC frame ended inside its length header".to_string(),
                errno: None,
                syscall: "read",
                path: None,
            },
            FrameError::TooLarge(length) => ChildError {
                code: "ERR_CHILD_IPC_MESSAGE_TOO_LARGE",
                message: format!(
                    "IPC message of {length} bytes exceeds the {MAX_IPC_FRAME} byte nanojs limit"
                ),
                errno: None,
                syscall: "read",
                path: None,
            },
            FrameError::InvalidUtf8 => ChildError {
                code: "ERR_CHILD_IPC_INVALID_MESSAGE",
                message: "IPC frame is not valid UTF-8 JSON".to_string(),
                errno: None,
                syscall: "read",
                path: None,
            },
        }
    }
}

#[cfg(unix)]
async fn read_frame(
    stream: &mut Async<UnixStream>,
    channel: &IpcChannel,
) -> std::result::Result<Option<Vec<u8>>, FrameError> {
    let mut header = [0_u8; 4];
    let mut filled = 0;
    while filled < header.len() {
        match stream.read(&mut header[filled..]).await {
            Ok(0) if filled == 0 => return Ok(None),
            // Unix stream peers closing with unread data may reset instead
            // of sending EOF. A partial frame is still an IPC failure.
            Err(error) if filled == 0 && error.kind() == io::ErrorKind::ConnectionReset => {
                return Ok(None)
            }
            Ok(0) => return Err(FrameError::TruncatedHeader),
            Ok(count) => filled += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(FrameError::Io(error)),
        }
    }
    // A set high bit marks a descriptor following the payload. Keep the
    // ancillary data on a separate byte, never split across partial reads.
    let has_fd = header[0] & 0x80 != 0;
    header[0] &= 0x7f;
    let length = u32::from_be_bytes(header) as usize;
    if length > MAX_IPC_FRAME {
        return Err(FrameError::TooLarge(length));
    }
    let mut payload = vec![0_u8; length];
    stream
        .read_exact(&mut payload)
        .await
        .map_err(FrameError::Io)?;
    if has_fd {
        let fd = stream.read_with(receive_fd).await.map_err(FrameError::Io)?;
        channel.received.set(Some(fd));
    }
    Ok(Some(payload))
}

#[cfg(unix)]
fn receive_fd(stream: &UnixStream) -> io::Result<OwnedFd> {
    use rustix::net::{recvmsg, RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags};
    let mut space = [std::mem::MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut ancillary = RecvAncillaryBuffer::new(&mut space);
    #[cfg(target_os = "linux")]
    let flags = RecvFlags::CMSG_CLOEXEC;
    #[cfg(not(target_os = "linux"))]
    let flags = RecvFlags::empty();
    recvmsg(
        stream,
        &mut [io::IoSliceMut::new(&mut [0])],
        &mut ancillary,
        flags,
    )?;
    for message in ancillary.drain() {
        if let RecvAncillaryMessage::ScmRights(mut fds) = message {
            if let Some(fd) = fds.next() {
                #[cfg(not(target_os = "linux"))]
                rustix::io::fcntl_setfd(&fd, rustix::io::FdFlags::CLOEXEC)?;
                return Ok(fd);
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "missing IPC descriptor",
    ))
}

#[cfg(unix)]
fn send_fd(stream: &UnixStream, fd: &OwnedFd) -> io::Result<()> {
    use rustix::net::{sendmsg, SendAncillaryBuffer, SendAncillaryMessage, SendFlags};
    use std::os::fd::AsFd;
    let mut space = [std::mem::MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut ancillary = SendAncillaryBuffer::new(&mut space);
    let fds = [fd.as_fd()];
    if !ancillary.push(SendAncillaryMessage::ScmRights(&fds)) {
        return Err(io::Error::other("IPC descriptor does not fit"));
    }
    if sendmsg(
        stream,
        &[io::IoSlice::new(&[0])],
        &mut ancillary,
        SendFlags::empty(),
    )? != 1
    {
        return Err(io::ErrorKind::WriteZero.into());
    }
    Ok(())
}

#[cfg(unix)]
async fn write_frame(
    stream: &mut Async<UnixStream>,
    payload: &[u8],
    fd: Option<OwnedFd>,
) -> io::Result<()> {
    let mut header = (payload.len() as u32).to_be_bytes();
    if fd.is_some() {
        header[0] |= 0x80;
    }
    stream.write_all(&header).await?;
    stream.write_all(payload).await?;
    if let Some(fd) = fd {
        stream.write_with(|stream| send_fd(stream, &fd)).await?;
    }
    stream.flush().await
}

enum Pipe {
    Stdout(ChildStdout),
    Stderr(ChildStderr),
}

impl AsyncRead for Pipe {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buffer: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Pipe::Stdout(stream) => Pin::new(stream).poll_read(cx, buffer),
            Pipe::Stderr(stream) => Pin::new(stream).poll_read(cx, buffer),
        }
    }
}

struct ChildHandle {
    pid: u32,
    exited: Cell<bool>,
    child: RefCell<Option<Child>>,
    stdin: RefCell<Option<ChildStdin>>,
    stdin_busy: Cell<bool>,
    stdin_closed: Cell<bool>,
    stdout: RefCell<Option<Pipe>>,
    stdout_busy: Cell<bool>,
    stdout_eof: Cell<bool>,
    stderr: RefCell<Option<Pipe>>,
    stderr_busy: Cell<bool>,
    stderr_eof: Cell<bool>,
    /// Event-loop task that waits for the child. `ChildProcess.ref()` and
    /// `unref()` flip its liveness just like Node's process handle.
    wait_task: Cell<u64>,
    refed: Cell<bool>,
    #[cfg(unix)]
    ipc: Option<Rc<IpcChannel>>,
}

type PipeSlot<'a> = (&'a RefCell<Option<Pipe>>, &'a Cell<bool>, &'a Cell<bool>);

impl ChildHandle {
    fn pipe_slot(&self, which: i32) -> Option<PipeSlot<'_>> {
        match which {
            1 => Some((&self.stdout, &self.stdout_busy, &self.stdout_eof)),
            2 => Some((&self.stderr, &self.stderr_busy, &self.stderr_eof)),
            _ => None,
        }
    }
}

#[derive(Default)]
struct ChildData {
    handles: RefCell<HandleTable<Rc<ChildHandle>>>,
    #[cfg(unix)]
    child_ipc: RefCell<Option<Rc<IpcChannel>>>,
    #[cfg(unix)]
    pipes: RefCell<std::collections::HashMap<RawFd, OwnedFd>>,
}

fn lookup(ctx: &Ctx, id: f64) -> Result<Rc<ChildHandle>> {
    if !id.is_finite() || id < 1.0 {
        return Err(Exception::throw_type(ctx, "invalid child process handle"));
    }
    let all = super::state::<ChildData>(ctx);
    let found = all.handles.borrow().get(&(id as u64)).cloned();
    found.ok_or_else(|| Exception::throw_type(ctx, "child process handle is closed"))
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    #[cfg(unix)]
    super::state::<ChildData>(ctx)
        .child_ipc
        .replace(take_child_ipc());
    #[cfg(unix)]
    if let Ok(count) = std::env::var("NANOJS_IPC_PIPES") {
        std::env::remove_var("NANOJS_IPC_PIPES");
        if child_ipc(ctx).is_some() {
            let state = super::state::<ChildData>(ctx);
            for fd in 4..4 + count.parse::<u16>().unwrap_or(0) as i32 {
                let Some(pipe) = take_inherited_socket(fd) else {
                    break;
                };
                state.pipes.borrow_mut().insert(fd, pipe);
            }
        }
    }
    let child_process = Object::new(ctx.clone())?;
    child_process.set("spawn", js_spawn)?;
    child_process.set("spawnSync", js_spawn_sync)?;
    child_process.set("wait", js_wait)?;
    child_process.set("read", js_read)?;
    child_process.set("write", js_write)?;
    child_process.set("endStdin", js_end_stdin)?;
    child_process.set("closeStdin", js_close_stdin)?;
    child_process.set("closeRead", js_close_read)?;
    child_process.set("kill", js_kill)?;
    child_process.set("setRef", js_set_ref)?;
    child_process.set("release", js_release)?;
    child_process.set("forkSupported", js_fork_supported)?;
    child_process.set("execPath", js_exec_path)?;
    child_process.set("ipcRead", js_ipc_read)?;
    child_process.set("ipcWrite", js_ipc_write)?;
    child_process.set("ipcClose", js_ipc_close)?;
    child_process.set("ipcSetRef", js_ipc_set_ref)?;
    child_process.set("ipcChildAvailable", js_ipc_child_available)?;
    child_process.set("ipcChildRead", js_ipc_child_read)?;
    child_process.set("ipcChildWrite", js_ipc_child_write)?;
    child_process.set("ipcChildClose", js_ipc_child_close)?;
    child_process.set("ipcChildSetRef", js_ipc_child_set_ref)?;
    child_process.set("installProcessIpc", js_install_process_ipc)?;
    Ok(child_process)
}

#[cfg(unix)]
fn take_child_ipc() -> Option<Rc<IpcChannel>> {
    let raw = std::env::var_os(IPC_ENV)?;
    let fd: RawFd = raw.to_str()?.parse().ok()?;
    if fd != IPC_CHILD_FD {
        return None;
    }
    let stream = UnixStream::from(take_inherited_socket(fd)?);
    std::env::remove_var(IPC_ENV);
    std::env::remove_var("NANOJS_IPC_SERIALIZATION");
    Async::new(stream)
        .ok()
        .and_then(|stream| IpcChannel::new(stream).ok())
        .map(Rc::new)
}

#[cfg(unix)]
fn take_inherited_socket(fd: RawFd) -> Option<OwnedFd> {
    // The parent's dup2 targets survive exec. Descriptors opened by the
    // runtime (including the IPC write clone) already have CLOEXEC set.
    // A stale environment marker must never give us a second owner.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags < 0 || flags & libc::FD_CLOEXEC != 0 || !socket_is_ipc_stream(fd) {
            return None;
        }
        if libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0 {
            return None;
        }
        Some(OwnedFd::from_raw_fd(fd))
    }
}

#[cfg(unix)]
unsafe fn socket_is_ipc_stream(fd: RawFd) -> bool {
    let mut socket_type: libc::c_int = 0;
    let mut type_len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    if libc::getsockopt(
        fd,
        libc::SOL_SOCKET,
        libc::SO_TYPE,
        &mut socket_type as *mut _ as *mut libc::c_void,
        &mut type_len,
    ) != 0
        || socket_type != libc::SOCK_STREAM
    {
        return false;
    }
    let mut address: libc::sockaddr_storage = std::mem::zeroed();
    let mut address_len = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    if libc::getpeername(
        fd,
        &mut address as *mut _ as *mut libc::sockaddr,
        &mut address_len,
    ) != 0
    {
        return false;
    }
    address.ss_family == libc::AF_UNIX as libc::sa_family_t
}

#[cfg(unix)]
fn create_ipc_pair() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [-1 as RawFd; 2];
    let result = unsafe {
        libc::socketpair(
            libc::AF_UNIX,
            libc::SOCK_STREAM | libc::SOCK_CLOEXEC,
            0,
            fds.as_mut_ptr(),
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    // A caller with closed stdio can make socketpair hand out 0/1/2. Move
    // those descriptors above stdio before they are mistaken for the child's
    // standard streams.
    let parent = ensure_above_stdio(unsafe { OwnedFd::from_raw_fd(fds[0]) })?;
    let child = ensure_above_stdio(unsafe { OwnedFd::from_raw_fd(fds[1]) })?;
    Ok((parent, child))
}

#[cfg(unix)]
fn ensure_above_stdio(fd: OwnedFd) -> io::Result<OwnedFd> {
    if fd.as_raw_fd() >= 3 {
        return Ok(fd);
    }
    let duplicated = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
    if duplicated < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(duplicated) })
}

#[derive(Clone, Debug)]
struct ChildError {
    code: &'static str,
    message: String,
    errno: Option<i32>,
    syscall: &'static str,
    path: Option<String>,
}

impl ChildError {
    fn from_io(syscall: &'static str, path: Option<&str>, error: io::Error) -> Self {
        let errno = error.raw_os_error();
        Self {
            code: error_code(&error),
            message: error.to_string(),
            errno,
            syscall,
            path: path.map(str::to_string),
        }
    }

    fn to_js_value<'js>(&self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let exception = Exception::from_message(
            ctx.clone(),
            &format!("{}{}: {}", self.syscall, error_target(self), self.message),
        )?;
        let object = exception.as_object();
        object.set("code", self.code)?;
        object.set("syscall", self.syscall)?;
        object.set("message", self.message.as_str())?;
        match self.errno {
            Some(value) => object.set("errno", value)?,
            None => object.set("errno", Value::new_null(ctx.clone()))?,
        }
        match &self.path {
            Some(path) => object.set("path", path.as_str())?,
            None => object.set("path", Value::new_null(ctx.clone()))?,
        }
        Ok(object.clone().into_value())
    }
}

fn error_target(error: &ChildError) -> String {
    match &error.path {
        Some(path) => format!(" '{}'", path),
        None => String::new(),
    }
}

fn error_code(error: &io::Error) -> &'static str {
    #[cfg(unix)]
    if let Some(raw) = error.raw_os_error() {
        let code = match raw {
            libc::EPERM => "EPERM",
            libc::ENOENT => "ENOENT",
            libc::EINTR => "EINTR",
            libc::EIO => "EIO",
            libc::ENXIO => "ENXIO",
            libc::E2BIG => "E2BIG",
            libc::ENOEXEC => "ENOEXEC",
            libc::EBADF => "EBADF",
            libc::ECHILD => "ECHILD",
            libc::EAGAIN => "EAGAIN",
            libc::ENOMEM => "ENOMEM",
            libc::EACCES => "EACCES",
            libc::EFAULT => "EFAULT",
            libc::ENOTDIR => "ENOTDIR",
            libc::EISDIR => "EISDIR",
            libc::EINVAL => "EINVAL",
            libc::ENFILE => "ENFILE",
            libc::EMFILE => "EMFILE",
            libc::ENOSPC => "ENOSPC",
            libc::EPIPE => "EPIPE",
            libc::ECONNRESET => "ECONNRESET",
            libc::ENOTCONN => "ENOTCONN",
            libc::ENAMETOOLONG => "ENAMETOOLONG",
            libc::ELOOP => "ELOOP",
            _ => "EIO",
        };
        return code;
    }

    match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::InvalidInput => "EINVAL",
        io::ErrorKind::InvalidData => "EINVAL",
        io::ErrorKind::BrokenPipe => "EPIPE",
        io::ErrorKind::WriteZero => "EIO",
        io::ErrorKind::UnexpectedEof => "EIO",
        io::ErrorKind::WouldBlock => "EAGAIN",
        _ => "EIO",
    }
}

fn reject_io(syscall: &'static str, path: Option<String>, error: io::Error) -> TaskDelivery {
    let error = ChildError::from_io(syscall, path.as_deref(), error);
    TaskDelivery::reject(move |ctx| error.to_js_value(ctx))
}

fn reject_child_error(error: ChildError) -> TaskDelivery {
    TaskDelivery::reject(move |ctx| error.to_js_value(ctx))
}

fn stdio_from_mode(mode: i32) -> Option<Stdio> {
    match mode {
        STDIO_PIPE => Some(Stdio::piped()),
        STDIO_IGNORE => Some(Stdio::null()),
        STDIO_INHERIT => Some(Stdio::inherit()),
        _ => None,
    }
}

fn read_mode<'js>(ctx: &Ctx<'js>, options: &Object<'js>, name: &str) -> Result<i32> {
    let mode: i32 = options.get(name)?;
    if stdio_from_mode(mode).is_none() {
        return Err(Exception::throw_type(
            ctx,
            "stdio mode must be 0 (pipe), 1 (ignore), or 2 (inherit)",
        ));
    }
    Ok(mode)
}

fn env_pairs<'js>(ctx: &Ctx<'js>, options: &Object<'js>) -> Result<Option<Vec<(String, String)>>> {
    let value: Value<'js> = options.get("env")?;
    if value.is_null() || value.is_undefined() {
        return Ok(None);
    }
    let array = Array::from_js(ctx, value)
        .map_err(|_| Exception::throw_type(ctx, "env must be an array of pairs"))?;
    let mut pairs = Vec::with_capacity(array.len());
    for entry in array.iter::<Array<'js>>() {
        let entry = entry?;
        let key: String = entry.get(0)?;
        let value: String = entry.get(1)?;
        pairs.push((key, value));
    }
    Ok(Some(pairs))
}

fn std_stdio_from_mode(mode: i32) -> StdStdio {
    match mode {
        STDIO_PIPE => StdStdio::piped(),
        STDIO_IGNORE => StdStdio::null(),
        _ => StdStdio::inherit(),
    }
}

fn read_limited<R: Read>(mut reader: R, limit: usize, exceeded: &AtomicBool) -> Vec<u8> {
    let mut retained = Vec::new();
    let mut buffer = [0_u8; READ_CHUNK];
    let mut total: usize = 0;
    loop {
        let count = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        total = total.saturating_add(count);
        if retained.len() < limit {
            let take = count.min(limit - retained.len());
            retained.extend_from_slice(&buffer[..take]);
        }
        if total > limit {
            exceeded.store(true, Ordering::Relaxed);
        }
    }
    retained
}

fn default_kill_signal() -> i32 {
    #[cfg(unix)]
    {
        libc::SIGTERM
    }
    #[cfg(not(unix))]
    {
        15
    }
}

fn kill_sync(child: &mut StdChild, signal: i32) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        let result = unsafe { libc::kill(-pid, signal) };
        if result != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ESRCH) {
                unsafe {
                    libc::kill(pid, signal);
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = signal;
        let _ = child.kill();
    }
}

/// Blocking `spawnSync`. Pipes are drained on dedicated threads while the
/// calling thread polls `try_wait`, so neither side can deadlock on a full
/// pipe. The JS thread is expected to block; this is a synchronous API.
#[rquickjs::function]
pub fn spawn_sync<'js>(ctx: Ctx<'js>, options: Object<'js>) -> Result<Object<'js>> {
    let file: String = options.get("file")?;
    let args: Array<'js> = options.get("args")?;
    let mut argv = Vec::with_capacity(args.len());
    for argument in args.iter::<String>() {
        argv.push(argument?);
    }

    let mut command = StdCommand::new(&file);
    command.args(&argv);
    #[cfg(unix)]
    command.process_group(0);

    let cwd: Value<'js> = options.get("cwd")?;
    if !cwd.is_null() && !cwd.is_undefined() {
        let cwd: String = cwd.get()?;
        command.current_dir(cwd);
    }
    if let Some(pairs) = env_pairs(&ctx, &options)? {
        command.env_clear();
        command.envs(pairs);
    }

    let stdin_mode = read_mode(&ctx, &options, "stdin")?;
    let stdout_mode = read_mode(&ctx, &options, "stdout")?;
    let stderr_mode = read_mode(&ctx, &options, "stderr")?;

    let input_value: Value<'js> = options.get("input")?;
    let input = if input_value.is_null() || input_value.is_undefined() {
        None
    } else {
        let data: TypedArray<'js, u8> = TypedArray::from_js(&ctx, input_value)
            .map_err(|_| Exception::throw_type(&ctx, "input must be a Uint8Array"))?;
        Some(super::copy_typed_bytes(&data))
    };
    command.stdin(if input.is_some() || stdin_mode == STDIO_PIPE {
        StdStdio::piped()
    } else {
        std_stdio_from_mode(stdin_mode)
    });
    command.stdout(std_stdio_from_mode(stdout_mode));
    command.stderr(std_stdio_from_mode(stderr_mode));

    let timeout_ms: f64 = options.get("timeout")?;
    let max_buffer: f64 = options.get("maxBuffer")?;
    let kill_signal: Value<'js> = options.get("killSignal")?;
    let kill_signal = if kill_signal.is_string() {
        let text: String = kill_signal.get()?;
        signal_number(&text)
            .or_else(|| text.parse::<i32>().ok())
            .unwrap_or_else(default_kill_signal)
    } else if kill_signal.is_number() {
        let number: f64 = kill_signal.get()?;
        if number.fract() == 0.0 && number > 0.0 && number <= i32::MAX as f64 {
            number as i32
        } else {
            default_kill_signal()
        }
    } else {
        default_kill_signal()
    };
    let limit = if max_buffer.is_finite() && max_buffer >= 0.0 {
        max_buffer as usize
    } else {
        1024 * 1024
    };
    let timeout = if timeout_ms.is_finite() && timeout_ms > 0.0 {
        Some(Duration::from_millis((timeout_ms as u64).max(1)))
    } else {
        None
    };

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let output = Object::new(ctx.clone())?;
            output.set("ok", false)?;
            let detail = Object::new(ctx.clone())?;
            detail.set("code", error_code(&error))?;
            detail.set("message", error.to_string())?;
            detail.set("syscall", "spawnSync")?;
            detail.set("path", file.as_str())?;
            if let Some(errno) = error.raw_os_error() {
                detail.set("errno", -errno)?;
            }
            output.set("error", detail)?;
            return Ok(output);
        }
    };
    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let exceeded = Arc::new(AtomicBool::new(false));
    let mut status = None;
    let mut timed_out = false;
    let mut buffer_exceeded = false;
    let mut wait_error = None;

    let (stdout_bytes, stderr_bytes) = std::thread::scope(|scope| {
        let stdout_flag = exceeded.clone();
        let stdout_thread =
            stdout.map(|pipe| scope.spawn(move || read_limited(pipe, limit, &stdout_flag)));
        let stderr_flag = exceeded.clone();
        let stderr_thread =
            stderr.map(|pipe| scope.spawn(move || read_limited(pipe, limit, &stderr_flag)));
        let input_thread = stdin.map(move |mut pipe| {
            let data = input.unwrap_or_default();
            scope.spawn(move || {
                let _ = pipe.write_all(&data);
                let _ = pipe.flush();
            })
        });

        let deadline = timeout.map(|timeout| Instant::now() + timeout);
        loop {
            match child.try_wait() {
                Ok(Some(exit)) => {
                    status = Some(exit);
                    break;
                }
                Ok(None) => {}
                Err(error) => {
                    wait_error = Some(error);
                    kill_sync(&mut child, kill_signal);
                    let _ = child.wait();
                    break;
                }
            }
            if exceeded.load(Ordering::Relaxed) {
                buffer_exceeded = true;
                kill_sync(&mut child, kill_signal);
                status = child.wait().ok();
                break;
            }
            if let Some(deadline) = deadline {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill_sync(&mut child, kill_signal);
                    status = child.wait().ok();
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }

        let stdout_bytes = stdout_thread
            .map(|handle| handle.join().unwrap_or_default())
            .unwrap_or_default();
        let stderr_bytes = stderr_thread
            .map(|handle| handle.join().unwrap_or_default())
            .unwrap_or_default();
        if let Some(handle) = input_thread {
            let _ = handle.join();
        }
        (stdout_bytes, stderr_bytes)
    });

    if exceeded.load(Ordering::Relaxed) {
        buffer_exceeded = true;
    }

    let output = Object::new(ctx.clone())?;
    output.set("ok", true)?;
    output.set("pid", pid as f64)?;
    match status.as_ref().and_then(|status| status.code()) {
        Some(code) => output.set("status", code)?,
        None => output.set("status", Value::new_null(ctx.clone()))?,
    }
    match status.as_ref().and_then(exit_signal) {
        Some(signal) => output.set("signal", signal_name(signal))?,
        None => output.set("signal", Value::new_null(ctx.clone()))?,
    }
    output.set("stdout", TypedArray::new(ctx.clone(), stdout_bytes)?)?;
    output.set("stderr", TypedArray::new(ctx.clone(), stderr_bytes)?)?;
    output.set("timedOut", timed_out)?;
    output.set("maxBufferExceeded", buffer_exceeded)?;
    if let Some(error) = wait_error {
        let detail = Object::new(ctx.clone())?;
        detail.set("code", error_code(&error))?;
        detail.set("message", error.to_string())?;
        detail.set("syscall", "waitpid")?;
        if let Some(errno) = error.raw_os_error() {
            detail.set("errno", -errno)?;
        }
        output.set("waitError", detail)?;
    }
    Ok(output)
}

#[rquickjs::function]
pub fn spawn<'js>(ctx: Ctx<'js>, options: Object<'js>) -> Result<Object<'js>> {
    let file: String = options.get("file")?;
    let args: Array<'js> = options.get("args")?;
    let mut argv = Vec::with_capacity(args.len());
    for argument in args.iter::<String>() {
        argv.push(argument?);
    }

    let mut command = StdCommand::new(&file);
    command.args(&argv);
    #[cfg(unix)]
    if options.get::<_, bool>("detached")? {
        // setsid requires that the child is not already a group leader.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
    } else {
        command.process_group(0);
    }

    let cwd: Value<'js> = options.get("cwd")?;
    if !cwd.is_null() && !cwd.is_undefined() {
        let cwd: String = cwd.get()?;
        command.current_dir(cwd);
    }

    if let Some(pairs) = env_pairs(&ctx, &options)? {
        command.env_clear();
        command.envs(pairs);
    }

    let ipc_value: Value<'js> = options.get("ipc")?;
    let ipc = ipc_value.as_bool().unwrap_or(false);
    #[cfg(unix)]
    let mut pipes = Vec::new();
    #[cfg(unix)]
    let mut ipc_setup: Option<(Rc<IpcChannel>, OwnedFd)> = None;
    #[cfg(unix)]
    if ipc {
        let (parent, child_end) = create_ipc_pair().map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_IPC",
                &format!("cannot create the IPC socket pair: {error}"),
            )
        })?;
        let parent_stream = Async::new(UnixStream::from(parent)).map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_IPC",
                &format!("cannot register the IPC socket: {error}"),
            )
        })?;
        let channel = Rc::new(IpcChannel::new(parent_stream).map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_IPC",
                &format!("cannot inspect the IPC socket: {error}"),
            )
        })?);
        command.env(IPC_ENV, IPC_CHILD_FD.to_string());
        command.env(
            "NANOJS_IPC_SERIALIZATION",
            if options.get::<_, bool>("advanced")? {
                "advanced"
            } else {
                "json"
            },
        );
        let child_fd = child_end.as_raw_fd();
        // Runs after stdio duplication and before exec. The child end starts
        // close-on-exec; dup2 clears that on the stable fd 3 (or the fd is
        // already 3 and only its flag needs clearing).
        unsafe {
            command.pre_exec(move || {
                if child_fd == IPC_CHILD_FD {
                    let flags = libc::fcntl(child_fd, libc::F_GETFD);
                    if flags < 0
                        || libc::fcntl(child_fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0
                    {
                        return Err(io::Error::last_os_error());
                    }
                } else if libc::dup2(child_fd, IPC_CHILD_FD) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let count: u16 = options.get("extraPipes")?;
        command.env_remove("NANOJS_IPC_PIPES");
        if count != 0 {
            command.env("NANOJS_IPC_PIPES", count.to_string());
            for index in 0..i32::from(count) {
                let (parent, child) = create_ipc_pair()
                    .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
                // Keep every source outside the entire dup2 destination range.
                let source = rustix::io::fcntl_dupfd_cloexec(child, 4 + i32::from(count))
                    .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
                let raw = source.as_raw_fd();
                unsafe {
                    command.pre_exec(move || {
                        if libc::dup2(raw, 4 + index) < 0 {
                            return Err(io::Error::last_os_error());
                        }
                        Ok(())
                    });
                }
                pipes.push((parent, source));
            }
        }
        ipc_setup = Some((channel, child_end));
    }
    #[cfg(not(unix))]
    if ipc {
        return Err(throw_with_code(
            &ctx,
            "ERR_UNSUPPORTED_OPERATION",
            "child_process IPC channels are only supported on Unix",
        ));
    }

    let stdin_mode = read_mode(&ctx, &options, "stdin")?;
    let stdout_mode = read_mode(&ctx, &options, "stdout")?;
    let stderr_mode = read_mode(&ctx, &options, "stderr")?;
    let mut command = Command::from(command);
    command.kill_on_drop(!options.get::<_, bool>("detached")?);
    command.stdin(stdio_from_mode(stdin_mode).expect("validated stdin mode"));
    command.stdout(stdio_from_mode(stdout_mode).expect("validated stdout mode"));
    command.stderr(stdio_from_mode(stderr_mode).expect("validated stderr mode"));
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let value = ChildError::from_io("spawn", Some(&file), error).to_js_value(&ctx)?;
            let value = value.into_object().ok_or_else(|| {
                Exception::throw_internal(&ctx, "spawn error object is not an object")
            })?;
            value.set("ok", false)?;
            return Ok(value);
        }
    };

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().map(Pipe::Stdout);
    let stderr = child.stderr.take().map(Pipe::Stderr);

    // The child has its own duplicated end. Closing the parent's copy keeps
    // EOF accurate and prevents an unrelated process from holding the
    // channel open.
    #[cfg(unix)]
    let ipc_channel = ipc_setup.map(|(channel, child_end)| {
        drop(child_end);
        channel
    });

    let all = super::state::<ChildData>(&ctx);

    let handle = Rc::new(ChildHandle {
        pid,
        exited: Cell::new(false),
        child: RefCell::new(Some(child)),
        stdin: RefCell::new(stdin),
        stdin_busy: Cell::new(false),
        stdin_closed: Cell::new(false),
        stdout: RefCell::new(stdout),
        stdout_busy: Cell::new(false),
        stdout_eof: Cell::new(false),
        stderr: RefCell::new(stderr),
        stderr_busy: Cell::new(false),
        stderr_eof: Cell::new(false),
        wait_task: Cell::new(0),
        refed: Cell::new(true),
        #[cfg(unix)]
        ipc: ipc_channel,
    });
    let id = all.handles.borrow_mut().add(handle);

    let output = Object::new(ctx.clone())?;
    output.set("ok", true)?;
    output.set("id", id as f64)?;
    output.set("pid", pid as f64)?;
    output.set("stdin", stdin_mode == STDIO_PIPE)?;
    output.set("stdout", stdout_mode == STDIO_PIPE)?;
    output.set("stderr", stderr_mode == STDIO_PIPE)?;
    output.set("ipc", ipc)?;
    #[cfg(unix)]
    if !pipes.is_empty() {
        let ids = Array::new(ctx.clone())?;
        for (index, (pipe, _)) in pipes.into_iter().enumerate() {
            ids.set(index, super::node_net::adopt_pipe(&ctx, pipe)?)?;
        }
        output.set("pipes", ids)?;
    }
    Ok(output)
}

#[rquickjs::function]
pub fn wait<'js>(ctx: Ctx<'js>, id: f64) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    let child = handle.child.borrow_mut().take();
    let Some(mut child) = child else {
        return Err(Exception::throw_type(
            &ctx,
            "child process is already being awaited",
        ));
    };

    let refed = handle.refed.get();
    let completion = handle.clone();
    let future = async move {
        match child.status().await {
            Ok(status) => {
                completion.exited.set(true);
                // `status()` no longer drops stdin because it was taken out
                // of the Child at spawn time. Close the parent's end here so
                // the descriptor is released together with the exit event.
                completion.stdin.borrow_mut().take();
                completion.stdin_closed.set(true);

                let code = status.code();
                let signal = exit_signal(&status).map(signal_name);
                TaskDelivery::resolve(move |ctx| {
                    let info = Object::new(ctx.clone())?;
                    match code {
                        Some(code) => info.set("exitCode", code)?,
                        None => info.set("exitCode", Value::new_null(ctx.clone()))?,
                    }
                    match signal {
                        Some(signal) => info.set("signal", signal)?,
                        None => info.set("signal", Value::new_null(ctx.clone()))?,
                    }
                    Ok(info.into_value())
                })
            }
            Err(error) => {
                completion.exited.set(true);
                reject_io("waitpid", None, error)
            }
        }
    };

    let (promise, task) = super::promise::spawn_tracked(&ctx, refed, future)?;
    handle.wait_task.set(task);
    Ok(promise)
}

fn exit_signal(status: &std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}

fn signal_name(signal: i32) -> String {
    #[cfg(unix)]
    {
        let name = match signal {
            libc::SIGHUP => "SIGHUP",
            libc::SIGINT => "SIGINT",
            libc::SIGQUIT => "SIGQUIT",
            libc::SIGILL => "SIGILL",
            libc::SIGTRAP => "SIGTRAP",
            libc::SIGABRT => "SIGABRT",
            libc::SIGBUS => "SIGBUS",
            libc::SIGFPE => "SIGFPE",
            libc::SIGKILL => "SIGKILL",
            libc::SIGUSR1 => "SIGUSR1",
            libc::SIGSEGV => "SIGSEGV",
            libc::SIGUSR2 => "SIGUSR2",
            libc::SIGPIPE => "SIGPIPE",
            libc::SIGALRM => "SIGALRM",
            libc::SIGTERM => "SIGTERM",
            libc::SIGCHLD => "SIGCHLD",
            libc::SIGCONT => "SIGCONT",
            libc::SIGSTOP => "SIGSTOP",
            libc::SIGTSTP => "SIGTSTP",
            libc::SIGTTIN => "SIGTTIN",
            libc::SIGTTOU => "SIGTTOU",
            libc::SIGURG => "SIGURG",
            libc::SIGXCPU => "SIGXCPU",
            libc::SIGXFSZ => "SIGXFSZ",
            libc::SIGVTALRM => "SIGVTALRM",
            libc::SIGPROF => "SIGPROF",
            libc::SIGWINCH => "SIGWINCH",
            libc::SIGIO => "SIGIO",
            libc::SIGSYS => "SIGSYS",
            _ => return format!("SIG{signal}"),
        };
        name.to_string()
    }
    #[cfg(not(unix))]
    {
        format!("SIG{signal}")
    }
}

fn signal_number(name: &str) -> Option<i32> {
    #[cfg(unix)]
    {
        let value = match name {
            "SIGHUP" => libc::SIGHUP,
            "SIGINT" => libc::SIGINT,
            "SIGQUIT" => libc::SIGQUIT,
            "SIGILL" => libc::SIGILL,
            "SIGTRAP" => libc::SIGTRAP,
            "SIGABRT" => libc::SIGABRT,
            "SIGBUS" => libc::SIGBUS,
            "SIGFPE" => libc::SIGFPE,
            "SIGKILL" => libc::SIGKILL,
            "SIGUSR1" => libc::SIGUSR1,
            "SIGSEGV" => libc::SIGSEGV,
            "SIGUSR2" => libc::SIGUSR2,
            "SIGPIPE" => libc::SIGPIPE,
            "SIGALRM" => libc::SIGALRM,
            "SIGTERM" => libc::SIGTERM,
            "SIGCHLD" => libc::SIGCHLD,
            "SIGCONT" => libc::SIGCONT,
            "SIGSTOP" => libc::SIGSTOP,
            "SIGTSTP" => libc::SIGTSTP,
            "SIGTTIN" => libc::SIGTTIN,
            "SIGTTOU" => libc::SIGTTOU,
            "SIGURG" => libc::SIGURG,
            "SIGXCPU" => libc::SIGXCPU,
            "SIGXFSZ" => libc::SIGXFSZ,
            "SIGVTALRM" => libc::SIGVTALRM,
            "SIGPROF" => libc::SIGPROF,
            "SIGWINCH" => libc::SIGWINCH,
            "SIGIO" => libc::SIGIO,
            "SIGSYS" => libc::SIGSYS,
            _ => return None,
        };
        Some(value)
    }
    #[cfg(not(unix))]
    {
        let _ = name;
        None
    }
}

#[rquickjs::function]
pub fn read<'js>(ctx: Ctx<'js>, id: f64, which: i32) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    let Some((_, busy, _)) = handle.pipe_slot(which) else {
        return Err(Exception::throw_type(&ctx, "read fd must be 1 or 2"));
    };
    if busy.replace(true) {
        return Err(Exception::throw_type(
            &ctx,
            "a read is already pending for this child stream",
        ));
    }

    let read_handle = handle.clone();
    let future = async move {
        let Some((slot, busy, eof)) = read_handle.pipe_slot(which) else {
            return TaskDelivery::reject(|ctx| {
                Err(Exception::throw_type(ctx, "invalid child stream"))
            });
        };
        let taken = slot.borrow_mut().take();
        let Some(mut stream) = taken else {
            busy.set(false);
            eof.set(true);
            return TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())));
        };

        let mut buffer = vec![0_u8; READ_CHUNK];
        let result = stream.read(&mut buffer).await;
        busy.set(false);
        match result {
            Ok(0) => {
                eof.set(true);
                drop(stream);
                TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())))
            }
            Ok(count) => {
                buffer.truncate(count);
                if !eof.get() {
                    slot.borrow_mut().replace(stream);
                } else {
                    drop(stream);
                }
                TaskDelivery::resolve(move |ctx| {
                    Ok(TypedArray::new(ctx.clone(), buffer)?.into_value())
                })
            }
            Err(error) => {
                eof.set(true);
                drop(stream);
                reject_io("read", None, error)
            }
        }
    };

    super::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn write<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: TypedArray<'js, u8>,
) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    if handle.stdin_closed.get() || handle.stdin.borrow().is_none() {
        return Err(throw_with_code(
            &ctx,
            "ERR_STREAM_WRITE_AFTER_END",
            "Cannot write to a closed child stdin",
        ));
    }
    if handle.stdin_busy.replace(true) {
        return Err(Exception::throw_type(
            &ctx,
            "a write is already pending for this child stdin",
        ));
    }
    let bytes = crate::native::copy_typed_bytes(&data);
    let length = bytes.len();

    let write_handle = handle.clone();
    let future = async move {
        let taken = write_handle.stdin.borrow_mut().take();
        let Some(mut stdin) = taken else {
            write_handle.stdin_busy.set(false);
            return reject_child_error(ChildError {
                code: "EPIPE",
                message: "child stdin is closed".to_string(),
                errno: Some(32),
                syscall: "write",
                path: None,
            });
        };
        let result = stdin.write_all(&bytes).await;
        write_handle.stdin_busy.set(false);
        match result {
            Ok(()) => {
                if write_handle.stdin_closed.get() {
                    drop(stdin);
                } else {
                    write_handle.stdin.borrow_mut().replace(stdin);
                }
                TaskDelivery::resolve(move |ctx| (length as f64).into_js(ctx))
            }
            Err(error) => {
                write_handle.stdin_closed.set(true);
                drop(stdin);
                reject_io("write", None, error)
            }
        }
    };

    super::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn end_stdin<'js>(ctx: Ctx<'js>, id: f64) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    handle.stdin_closed.set(true);
    let future = async move {
        let taken = handle.stdin.borrow_mut().take();
        match taken {
            Some(mut stdin) => match stdin.close().await {
                Ok(()) => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
                Err(error) => reject_io("close", None, error),
            },
            None => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn close_stdin(ctx: Ctx<'_>, id: f64) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    handle.stdin_closed.set(true);
    handle.stdin.borrow_mut().take();
    Ok(())
}

#[rquickjs::function]
pub fn close_read(ctx: Ctx<'_>, id: f64, which: i32) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    let Some((slot, _busy, eof)) = handle.pipe_slot(which) else {
        return Err(Exception::throw_type(&ctx, "read fd must be 1 or 2"));
    };
    eof.set(true);
    slot.borrow_mut().take();
    Ok(())
}

#[rquickjs::function]
pub fn fork_supported() -> bool {
    cfg!(unix)
}

#[rquickjs::function]
pub fn exec_path<'js>(ctx: Ctx<'js>) -> Result<String> {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| {
            throw_with_code(
                &ctx,
                "ERR_CHILD_PROCESS_EXEC_PATH",
                &format!("cannot resolve the nanojs executable path: {error}"),
            )
        })
}

#[cfg(unix)]
fn ipc_closed(ctx: &Ctx) -> rquickjs::Error {
    throw_with_code(ctx, "ERR_IPC_CHANNEL_CLOSED", "IPC channel is closed")
}

#[cfg(unix)]
fn spawn_ipc_read<'js>(ctx: &Ctx<'js>, channel: Rc<IpcChannel>) -> Result<rquickjs::Promise<'js>> {
    if channel.eof.get() || channel.closed.get() {
        let future = async { TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone()))) };
        return super::promise::spawn_promise(ctx, true, future);
    }
    if channel.busy_read.replace(true) {
        return Err(Exception::throw_type(
            ctx,
            "an IPC read is already pending for this channel",
        ));
    }
    let completion = channel.clone();
    let refed = channel.refed.get();
    let future = async move {
        let outcome = match completion.take_read_stream() {
            Some(mut stream) => {
                let result = read_frame(&mut stream, &completion).await;
                completion.put_read_stream(stream);
                result
            }
            None => Ok(None),
        };
        completion.busy_read.set(false);
        completion.pending_read_task.set(0);
        match outcome {
            Ok(None) => {
                completion.eof.set(true);
                TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())))
            }
            Ok(Some(bytes)) => match String::from_utf8(bytes) {
                Ok(text) => TaskDelivery::resolve(move |ctx| text.into_js(ctx)),
                Err(_) => TaskDelivery::reject(|ctx| {
                    FrameError::InvalidUtf8.into_child_error().to_js_value(ctx)
                }),
            },
            Err(error) => {
                TaskDelivery::reject(move |ctx| error.into_child_error().to_js_value(ctx))
            }
        }
    };
    let (promise, task) = super::promise::spawn_tracked(ctx, refed, future)?;
    channel.pending_read_task.set(task);
    Ok(promise)
}

#[cfg(unix)]
fn spawn_ipc_write<'js>(
    ctx: &Ctx<'js>,
    channel: Rc<IpcChannel>,
    payload: Vec<u8>,
    fd: Option<OwnedFd>,
) -> Result<rquickjs::Promise<'js>> {
    if payload.len() > MAX_IPC_FRAME {
        return Err(throw_with_code(
            ctx,
            "ERR_CHILD_IPC_MESSAGE_TOO_LARGE",
            &format!(
                "IPC message of {} bytes exceeds the {MAX_IPC_FRAME} byte nanojs limit",
                payload.len()
            ),
        ));
    }
    if channel.closed.get() {
        return Err(ipc_closed(ctx));
    }
    if channel.busy_write.replace(true) {
        return Err(Exception::throw_type(
            ctx,
            "an IPC write is already pending for this channel",
        ));
    }
    let completion = channel.clone();
    let future = async move {
        let outcome = match completion.take_write_stream() {
            Some(mut stream) => {
                let result = write_frame(&mut stream, &payload, fd).await;
                if result.is_ok() && !completion.closed.get() {
                    completion.put_write_stream(stream);
                }
                result
            }
            None => Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "IPC channel is closed",
            )),
        };
        completion.busy_write.set(false);
        match outcome {
            Ok(()) => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
            Err(error) => {
                let child_error = ChildError::from_io("write", None, error);
                TaskDelivery::reject(move |ctx| child_error.to_js_value(ctx))
            }
        }
    };
    // Attempt the nonblocking write before returning to JS. In particular,
    // the worker's online frame must reach its parent even if the entry
    // immediately starts CPU-bound work. Settle a completed write on this
    // turn so its promise reaction runs before a reply from the peer.
    use futures_util::FutureExt;
    let mut write = Box::pin(future);
    match write.as_mut().now_or_never() {
        Some(delivery) => {
            let (promise, resolve, reject) = ctx.promise()?;
            let (build, settle) = match delivery {
                TaskDelivery::Resolve(build) => (build, resolve),
                TaskDelivery::Reject(build) => (build, reject),
            };
            settle.call::<_, ()>((build(ctx)?,))?;
            Ok(promise)
        }
        None => super::promise::spawn_promise(ctx, true, write),
    }
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_read<'js>(ctx: Ctx<'js>, id: f64) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    let Some(channel) = handle.ipc.clone() else {
        return Err(ipc_closed(&ctx));
    };
    spawn_ipc_read(&ctx, channel)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_write<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: String,
    socket: Option<u64>,
    kind: Option<String>,
) -> Result<rquickjs::Promise<'js>> {
    let handle = lookup(&ctx, id)?;
    let Some(channel) = handle.ipc.clone() else {
        return Err(ipc_closed(&ctx));
    };
    let fd = socket
        .map(|id| match kind.as_deref() {
            Some("listener") => super::node_net::duplicate_socket(&ctx, id, true),
            Some("stream") => super::node_net::duplicate_socket(&ctx, id, false),
            Some("udp") => super::node_dgram::duplicate_udp(&ctx, id),
            _ => Err(Exception::throw_type(&ctx, "invalid IPC handle kind")),
        })
        .transpose()?;
    spawn_ipc_write(&ctx, channel, data.into_bytes(), fd)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_close(ctx: Ctx<'_>, id: f64) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    if let Some(channel) = &handle.ipc {
        channel.shutdown();
    }
    Ok(())
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    if let Some(channel) = &handle.ipc {
        channel.refed.set(refed);
        let task = channel.pending_read_task.get();
        if task != 0 {
            let shared = super::shared(&ctx)?;
            shared.event_loop.borrow_mut().set_task_ref(task, refed);
        }
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn take_received_fd(ctx: &Ctx) -> Option<OwnedFd> {
    child_ipc(ctx)?.received.take()
}

#[cfg(unix)]
fn child_ipc(ctx: &Ctx<'_>) -> Option<Rc<IpcChannel>> {
    super::state::<ChildData>(ctx).child_ipc.borrow().clone()
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_child_available(ctx: Ctx<'_>) -> bool {
    child_ipc(&ctx).is_some()
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_child_read<'js>(ctx: Ctx<'js>) -> Result<rquickjs::Promise<'js>> {
    let Some(channel) = child_ipc(&ctx) else {
        return Err(ipc_closed(&ctx));
    };
    spawn_ipc_read(&ctx, channel)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_child_write<'js>(
    ctx: Ctx<'js>,
    data: String,
    socket: Option<u64>,
) -> Result<rquickjs::Promise<'js>> {
    let Some(channel) = child_ipc(&ctx) else {
        return Err(ipc_closed(&ctx));
    };
    let fd = socket
        .map(|id| super::node_net::duplicate_socket(&ctx, id, false))
        .transpose()?;
    spawn_ipc_write(&ctx, channel, data.into_bytes(), fd)
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_child_close(ctx: Ctx<'_>) -> Result<()> {
    if let Some(channel) = child_ipc(&ctx) {
        channel.shutdown();
    }
    Ok(())
}

#[cfg(unix)]
#[rquickjs::function]
pub fn ipc_child_set_ref(ctx: Ctx<'_>, refed: bool) -> Result<()> {
    if let Some(channel) = child_ipc(&ctx) {
        channel.refed.set(refed);
        let task = channel.pending_read_task.get();
        if task != 0 {
            let shared = super::shared(&ctx)?;
            shared.event_loop.borrow_mut().set_task_ref(task, refed);
        }
    }
    Ok(())
}

#[rquickjs::function]
pub fn install_process_ipc<'js>(ctx: Ctx<'js>) -> Result<()> {
    crate::engine::internal::import(&ctx, "node/process_ipc.js").map(|_| ())
}

// Non-Unix builds keep the bridge shape so the JS module can report a clean
// unsupported error without a missing-function TypeError.
#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_read<'js>(ctx: Ctx<'js>, _id: f64) -> Result<rquickjs::Promise<'js>> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_write<'js>(ctx: Ctx<'js>, _id: f64, _data: String) -> Result<rquickjs::Promise<'js>> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_close(ctx: Ctx<'_>, _id: f64) -> Result<()> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_set_ref(ctx: Ctx<'_>, _id: f64, _refed: bool) -> Result<()> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_child_available(_ctx: Ctx<'_>) -> bool {
    false
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_child_read<'js>(ctx: Ctx<'js>) -> Result<rquickjs::Promise<'js>> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_child_write<'js>(ctx: Ctx<'js>, _data: String) -> Result<rquickjs::Promise<'js>> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_child_close(ctx: Ctx<'_>) -> Result<()> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

#[cfg(not(unix))]
#[rquickjs::function]
pub fn ipc_child_set_ref(ctx: Ctx<'_>, _refed: bool) -> Result<()> {
    Err(throw_with_code(
        &ctx,
        "ERR_UNSUPPORTED_OPERATION",
        "child_process IPC channels are only supported on Unix",
    ))
}

/// Flip whether the pending `wait()` task keeps the event loop alive. Node's
/// `ChildProcess.prototype.ref()`/`unref()` control the same liveness flag.
#[rquickjs::function]
pub fn set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> Result<()> {
    let handle = lookup(&ctx, id)?;
    handle.refed.set(refed);
    let task = handle.wait_task.get();
    if task != 0 {
        let shared = super::shared(&ctx)?;
        shared.event_loop.borrow_mut().set_task_ref(task, refed);
    }
    Ok(())
}

#[rquickjs::function]
pub fn release(ctx: Ctx<'_>, id: f64) -> Result<()> {
    if !id.is_finite() || id < 1.0 {
        return Ok(());
    }
    let all = super::state::<ChildData>(&ctx);
    let removed = all.handles.borrow_mut().remove(&(id as u64));
    if let Some(handle) = removed {
        handle.stdin_closed.set(true);
        handle.stdin.borrow_mut().take();
        handle.stdout_eof.set(true);
        handle.stdout.borrow_mut().take();
        handle.stderr_eof.set(true);
        handle.stderr.borrow_mut().take();
        #[cfg(unix)]
        if let Some(ipc) = &handle.ipc {
            ipc.shutdown();
        }
    }
    Ok(())
}

#[rquickjs::function]
pub fn kill<'js>(ctx: Ctx<'js>, id: f64, signal: Value<'js>) -> Result<bool> {
    let handle = lookup(&ctx, id)?;
    let number = if signal.is_string() {
        let text: String = signal.get()?;
        signal_number(&text).or_else(|| match text.parse::<i32>() {
            Ok(number) if number > 0 => Some(number),
            _ => None,
        })
    } else if signal.is_number() {
        let number: f64 = signal.get()?;
        if number.fract() == 0.0 && number > 0.0 && number <= i32::MAX as f64 {
            Some(number as i32)
        } else {
            None
        }
    } else {
        None
    };
    let Some(number) = number else {
        return Err(throw_with_code(
            &ctx,
            "ERR_UNKNOWN_SIGNAL",
            "Unknown signal",
        ));
    };
    if handle.exited.get() {
        return Ok(false);
    }
    {
        let mut child = handle.child.borrow_mut();
        if let Some(child) = child.as_mut() {
            if let Ok(Some(_)) = child.try_status() {
                handle.exited.set(true);
                return Ok(false);
            }
        }
    }

    #[cfg(unix)]
    {
        let pid = handle.pid as libc::pid_t;
        let result = unsafe { libc::kill(-pid, number) };
        if result == 0 {
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            let result = unsafe { libc::kill(pid, number) };
            return Ok(result == 0);
        }
        Ok(false)
    }
    #[cfg(not(unix))]
    {
        let _ = number;
        let _ = handle;
        Err(throw_with_code(
            &ctx,
            "ERR_UNSUPPORTED_OPERATION",
            "child process signals are only supported on Unix",
        ))
    }
}

fn throw_with_code<'js>(ctx: &Ctx<'js>, code: &str, message: &str) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), message) {
        Ok(exception) => {
            let object = exception.as_object();
            let _ = object.set("code", code);
            ctx.throw(object.clone().into_value())
        }
        Err(error) => error,
    }
}

#[cfg(unix)]
pub(super) fn take_pipe(ctx: &Ctx, fd: RawFd) -> Option<OwnedFd> {
    super::state::<ChildData>(ctx)
        .pipes
        .borrow_mut()
        .remove(&fd)
}

#[cfg(unix)]
pub(super) fn received_socket(ctx: &Ctx, id: Option<f64>) -> Result<OwnedFd> {
    let fd = match id {
        Some(id) => lookup(ctx, id)?
            .ipc
            .as_ref()
            .and_then(|channel| channel.received.take()),
        None => take_received_fd(ctx),
    };
    fd.ok_or_else(|| Exception::throw_type(ctx, "missing IPC descriptor"))
}
