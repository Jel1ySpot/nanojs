use super::*;
/// Descriptor selected by the position of "ipc" in the child stdio array.
#[cfg(unix)]
pub(super) const IPC_ENV: &str = "NANOJS_IPC_FD";
/// Bound the encoded size of JSON, advanced and internal control frames.
#[cfg(unix)]
const MAX_IPC_FRAME: usize = 16 * 1024 * 1024;

/// One end of the framed IPC channel. Reads and writes take the stream out of
/// the slot for the duration of their future; `shutdown` wakes a pending read
/// without closing a borrowed descriptor.
#[cfg(unix)]
pub(super) struct IpcChannel {
    read_stream: RefCell<Option<Async<UnixStream>>>,
    write_stream: RefCell<Option<Async<UnixStream>>>,
    read_fd: RawFd,
    busy_read: Cell<bool>,
    busy_write: Cell<bool>,
    closed: Cell<bool>,
    eof: Cell<bool>,
    refed: Cell<bool>,
    pending_read_task: Cell<u64>,
    pub(super) received: Cell<Option<OwnedFd>>,
}

#[cfg(unix)]
impl IpcChannel {
    pub(super) fn new(stream: Async<UnixStream>) -> io::Result<Self> {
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

    pub(super) fn shutdown(&self) {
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

#[cfg(unix)]
pub(super) fn take_child_ipc() -> Option<Rc<IpcChannel>> {
    let raw = std::env::var_os(IPC_ENV)?;
    let fd: RawFd = raw.to_str()?.parse().ok()?;
    if !(0..=i32::from(u16::MAX)).contains(&fd) {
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
pub(super) fn take_inherited_socket(fd: RawFd) -> Option<OwnedFd> {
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
pub(super) fn create_ipc_pair() -> io::Result<(OwnedFd, OwnedFd)> {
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

#[cfg(unix)]
fn ipc_closed(ctx: &Ctx) -> rquickjs::Error {
    throw_with_code(ctx, "ERR_IPC_CHANNEL_CLOSED", "IPC channel is closed")
}

#[cfg(unix)]
fn spawn_ipc_read<'js>(ctx: &Ctx<'js>, channel: Rc<IpcChannel>) -> Result<rquickjs::Promise<'js>> {
    if channel.eof.get() || channel.closed.get() {
        let future = async { TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone()))) };
        return crate::native::promise::spawn_promise(ctx, true, future);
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
    let (promise, task) = crate::native::promise::spawn_tracked(ctx, refed, future)?;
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
        None => crate::native::promise::spawn_promise(ctx, true, write),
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
    let fd = transfer_fd(&ctx, socket, kind)?;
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
            let shared = crate::native::shared(&ctx)?;
            shared.event_loop.borrow_mut().set_task_ref(task, refed);
        }
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn child_ipc(ctx: &Ctx<'_>) -> Option<Rc<IpcChannel>> {
    crate::native::state::<ChildData>(ctx)
        .child_ipc
        .borrow()
        .clone()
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
    kind: Option<String>,
) -> Result<rquickjs::Promise<'js>> {
    let Some(channel) = child_ipc(&ctx) else {
        return Err(ipc_closed(&ctx));
    };
    let fd = transfer_fd(&ctx, socket, kind)?;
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
            let shared = crate::native::shared(&ctx)?;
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

#[cfg(unix)]
fn transfer_fd(ctx: &Ctx, socket: Option<u64>, kind: Option<String>) -> Result<Option<OwnedFd>> {
    socket
        .map(|id| match kind.as_deref() {
            Some("listener") => crate::native::node_net::duplicate_socket(ctx, id, true),
            Some("stream") => crate::native::node_net::duplicate_socket(ctx, id, false),
            Some("bound") => crate::native::node_net::bound::duplicate_bound(ctx, id),
            Some("udp") => crate::native::node_dgram::duplicate_udp(ctx, id),
            _ => Err(Exception::throw_type(ctx, "invalid IPC handle kind")),
        })
        .transpose()
}
