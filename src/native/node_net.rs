//! TCP and Unix-domain socket bridge for `node:net`.
//!
//! The native layer owns the `async-net` listener and stream handles. Every
//! operation settles a JS callback with an owned payload; no `Ctx`, JS object,
//! or registry borrow crosses an `await`.
//!
//! Cancellation is a closed `async-channel`. Closing wakes any pending accept,
//! connect, read, or write so the future is dropped and its reactor interest is
//! unregistered. Handles are never reused, so a stale operation cannot address
//! a newer socket or server.
//!
//! Pending operations carry an explicit event-loop reference flag. `unref()`
//! flips both the flag stored on the handle and the liveness of its in-flight
//! tasks, so an idle unreferenced socket cannot keep the process alive while a
//! referenced handle still does.

use std::cell::{Cell, RefCell};
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr};
use std::rc::Rc;
use std::str::FromStr;

#[cfg(unix)]
use super::node_cluster::PipeListener;
use super::node_cluster::ServerListener;
#[cfg(unix)]
use super::socket_addr::sockaddr_storage;
use super::socket_addr::{display_ip, endpoint};
pub(super) mod blocklist;
#[cfg(unix)]
pub(crate) mod bound;
#[cfg(windows)]
#[path = "node_net/windows_bound.rs"]
pub(crate) mod bound;
mod local;
mod options;
pub(crate) mod transfer;

#[cfg(windows)]
use super::windows::pipe::{Listener as PipeListener, Pipe as WindowsPipe};
#[cfg(unix)]
use async_net::unix::UnixStream;
use async_net::TcpStream;
use futures_lite::io::{AsyncReadExt, AsyncWriteExt};
use futures_util::future::{select, Either};
use rquickjs::{Ctx, Exception, Function, IntoJs, Object, Promise, Result, TypedArray};

use crate::engine::event_loop::TaskDelivery;

const DEFAULT_READ_LIMIT: usize = 64 * 1024;
const MAX_READ_LIMIT: usize = 1024 * 1024;

use super::handle::{CancelToken as Cancel, HandleTable, HandleTasks};

#[derive(Clone)]
enum Stream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Pipe(UnixStream),
    #[cfg(windows)]
    Pipe(WindowsPipe),
}

#[derive(Clone)]
enum Listener {
    Tcp(ServerListener),
    Pipe(PipeListener),
}

#[derive(Clone, Default)]
struct SocketInfo {
    local: Option<SocketAddr>,
    remote: Option<SocketAddr>,
}

impl Stream {
    fn local(&self) -> Option<SocketAddr> {
        match self {
            Stream::Tcp(stream) => stream.local_addr().ok(),
            Stream::Pipe(_) => None,
        }
    }

    fn remote(&self) -> Option<SocketAddr> {
        match self {
            Stream::Tcp(stream) => stream.peer_addr().ok(),
            Stream::Pipe(_) => None,
        }
    }

    fn info(&self) -> SocketInfo {
        SocketInfo {
            local: self.local(),
            remote: self.remote(),
        }
    }

    fn shutdown_write(&self) -> io::Result<()> {
        match self {
            Stream::Tcp(stream) => stream.shutdown(Shutdown::Write),
            Stream::Pipe(stream) => stream.shutdown(Shutdown::Write),
        }
    }

    fn shutdown_both(&self) -> io::Result<()> {
        match self {
            Stream::Tcp(stream) => stream.shutdown(Shutdown::Both),
            Stream::Pipe(stream) => stream.shutdown(Shutdown::Both),
        }
    }

    #[cfg(unix)]
    fn raw_fd(&self) -> Option<std::os::fd::RawFd> {
        use std::os::fd::AsRawFd;
        match self {
            Stream::Tcp(stream) => Some(stream.as_raw_fd()),
            Stream::Pipe(_) => None,
        }
    }
}

struct SocketEntry {
    queued: Rc<Cell<usize>>,
    stream: Option<Stream>,
    cancel: Cancel,
    refed: bool,
    tasks: HandleTasks,
}

type PendingAccept = std::pin::Pin<Box<dyn Future<Output = TaskDelivery>>>;

struct ServerEntry {
    accept: Option<std::rc::Weak<RefCell<Option<PendingAccept>>>>,
    listener: Option<Listener>,
    cancel: Cancel,
    refed: bool,
    tasks: HandleTasks,
    path: Option<String>,
}

impl Drop for ServerEntry {
    fn drop(&mut self) {
        self.cancel.close();
        // Drop the listener clone before JS can rebind in the close callback.
        if let Some(accept) = self.accept.take().and_then(|slot| slot.upgrade()) {
            accept.borrow_mut().take();
        }
        #[cfg(unix)]
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[derive(Default)]
struct State {
    sockets: HandleTable<SocketEntry>,
    servers: HandleTable<ServerEntry>,
    bound: HandleTable<bound::Bound>,
    clients: std::collections::HashMap<u64, bound::Bound>,
}

#[rquickjs::function]
fn queue_close<'js>(ctx: Ctx<'js>, callback: Function<'js>) -> Result<()> {
    super::shared(&ctx)?
        .event_loop
        .borrow_mut()
        .queue_close(&ctx, callback);
    Ok(())
}
#[rquickjs::function]
pub(super) fn active_resources(ctx: Ctx<'_>) -> Vec<String> {
    let state = super::state::<RefCell<State>>(&ctx);
    let state = state.borrow();
    let mut resources = Vec::new();
    for socket in state.sockets.values().filter(|s| s.refed) {
        resources.push(
            if matches!(socket.stream, Some(Stream::Tcp(_)) | None) {
                "TCPSocketWrap"
            } else {
                "PipeWrap"
            }
            .to_owned(),
        );
    }
    for server in state.servers.values().filter(|s| s.refed) {
        resources.push(
            if matches!(server.listener, Some(Listener::Tcp(_)) | None) {
                "TCPServerWrap"
            } else {
                "PipeServerWrap"
            }
            .to_owned(),
        );
    }
    resources
}
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let net = Object::new(ctx.clone())?;
    net.set("blockList", blocklist::js_block_list)?;
    net.set("_queueClose", js_queue_close)?;
    net.set("_releaseSocket", js_release_socket)?;
    {
        net.set("_receiveSocket", js_receive_socket)?;
        net.set("_reserve", bound::js_reserve_socket)?;
        net.set("_releaseBound", bound::js_release_bound)?;
        net.set("_adoptListener", bound::js_adopt_listener)?;
        net.set("_adoptClient", bound::js_adopt_client)?;
        net.set("_receiveServer", bound::js_receive_server)?;
    }
    net.set("_openPipe", js_open_pipe)?;
    #[cfg(unix)]
    {
        net.set("_descriptor", options::js_descriptor)?;
    }
    #[cfg(any(unix, windows))]
    net.set("_peerEnded", options::js_peer_ended)?;
    net.set("_detachSocket", js_detach_socket)?;
    net.set("_createSocket", js_create_socket)?;
    net.set("_connect", js_connect)?;
    net.set("_connectPath", js_connect_path)?;
    net.set("_read", js_read)?;
    net.set("_write", js_write)?;
    net.set("_writeQueueSize", js_write_queue_size)?;
    net.set("_shutdown", js_shutdown)?;
    net.set("_destroy", js_destroy)?;
    net.set("_setNoDelay", js_set_no_delay)?;
    net.set("_setKeepAlive", js_set_keep_alive)?;
    net.set("_setRef", js_set_ref)?;
    net.set("_hasRef", js_has_ref)?;
    net.set("_createServer", js_create_server)?;
    net.set("_bindLocal", local::js_bind_local)?;
    net.set("_reset", options::js_reset)?;
    net.set("_typeOfService", options::js_type_of_service)?;
    net.set("_hasPendingRead", options::js_has_pending_read)?;
    net.set("_bind", js_bind)?;
    net.set("_bindPath", js_bind_path)?;
    net.set("_accept", js_accept)?;
    net.set("_closeServer", js_close_server)?;
    net.set("_isIP", js_is_ip)?;
    Ok(net)
}

#[rquickjs::function]
pub fn create_socket(ctx: Ctx<'_>) -> f64 {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = {
        let mut state = state.borrow_mut();
        let id = state.sockets.allocate();
        state.sockets.insert(
            id,
            SocketEntry {
                queued: Rc::default(),
                stream: None,
                cancel: Cancel::new(),
                refed: true,
                tasks: HandleTasks::default(),
            },
        );
        id
    };
    id as f64
}

fn adopt_stream(ctx: &Ctx, stream: Stream) -> u64 {
    let state = super::state::<RefCell<State>>(ctx);
    {
        let mut state = state.borrow_mut();
        let id = state.sockets.allocate();
        state.sockets.insert(
            id,
            SocketEntry {
                queued: Rc::default(),
                stream: Some(stream),
                cancel: Cancel::new(),
                refed: true,
                tasks: HandleTasks::default(),
            },
        );
        id
    }
}

#[rquickjs::function]
pub fn connect<'js>(
    ctx: Ctx<'js>,
    id: f64,
    host: String,
    port: f64,
    family: i32,
    local_address: Option<String>,
    local_port: f64,
    timeout: u32,
) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_socket_id(&ctx, id)?;
    let port = port_number(&ctx, port)?;
    if family != 0 && family != 4 && family != 6 {
        return Err(Exception::throw_type(&ctx, "family must be 0, 4, or 6"));
    }
    let local_port = if local_port.is_finite()
        && local_port >= 0.0
        && local_port <= u16::MAX as f64
        && local_port.fract() == 0.0
    {
        local_port as u16
    } else {
        return Err(Exception::throw_type(
            &ctx,
            "localPort must be an integer from 0 to 65535",
        ));
    };
    let local_ip =
        match local_address.as_deref() {
            Some(text) => Some(IpAddr::from_str(text).map_err(|_| {
                Exception::throw_type(&ctx, "localAddress must be a valid IP address")
            })?),
            None => None,
        };

    let (cancel, refed) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.stream.is_some() {
            return Err(Exception::throw_type(&ctx, "socket is already connected"));
        }
        (entry.cancel.clone(), entry.refed)
    };

    let Some(address) = endpoint(&host, port, family as u8) else {
        return Err(Exception::throw_type(&ctx, "invalid remote socket address"));
    };
    // Winsock rejects wildcard destinations. As in libuv, connect to
    // loopback in the requested family and keep local bind addresses intact.
    #[cfg(windows)]
    let address = if address.ip().is_unspecified() {
        SocketAddr::new(
            if address.is_ipv4() {
                IpAddr::V4(Ipv4Addr::LOCALHOST)
            } else {
                IpAddr::V6(Ipv6Addr::LOCALHOST)
            },
            address.port(),
        )
    } else {
        address
    };
    let local = match local_ip {
        Some(ip) => Some(SocketAddr::new(ip, local_port)),
        None if local_port != 0 => Some(SocketAddr::new(
            if address.is_ipv4() {
                IpAddr::V4(Ipv4Addr::UNSPECIFIED)
            } else {
                IpAddr::V6(Ipv6Addr::UNSPECIFIED)
            },
            local_port,
        )),
        _ => None,
    };
    let bound = state.borrow_mut().clients.remove(&id);
    let future = async move {
        let attempt = async {
            let connect = async move {
                if let Some(bound) = bound {
                    return bound::connect_tcp(bound, address).await;
                }
                connect_one(address, local).await
            };
            if timeout == 0 {
                return connect.await;
            }
            let delay = async_io::Timer::after(std::time::Duration::from_millis(timeout.into()));
            match select(Box::pin(connect), delay).await {
                Either::Left((result, _)) => result,
                Either::Right(_) => Err(io::ErrorKind::TimedOut.into()),
            }
        };
        match cancellable(&cancel, attempt).await {
            None => closed_delivery("connect", "Socket has been destroyed", None),
            Some(Err(error)) => io_error_delivery(error, "connect", Some(host), Some(port)),
            Some(Ok(stream)) => {
                let stream = Stream::Tcp(stream);
                let info = stream.info();
                let mut state = state.borrow_mut();
                if let Some(entry) = state.sockets.get_mut(&id) {
                    entry.stream = Some(stream);
                    socket_info_delivery(info)
                } else {
                    closed_delivery("connect", "Socket has been destroyed", info.remote)
                }
            }
        }
    };
    schedule_socket(&ctx, id, refed, future)
}

#[rquickjs::function]
pub fn connect_path<'js>(ctx: Ctx<'js>, id: f64, path: String) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_socket_id(&ctx, id)?;
    if path.is_empty() || path.as_bytes()[1..].contains(&0) {
        return Err(Exception::throw_type(
            &ctx,
            "Unix socket path must be a non-empty string without null bytes",
        ));
    }
    let (cancel, refed) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.stream.is_some() {
            return Err(Exception::throw_type(&ctx, "socket is already connected"));
        }
        (entry.cancel.clone(), entry.refed)
    };

    let error_path = path.clone();
    let future = async move {
        {
            #[cfg(unix)]
            let connection = bound::connect_pipe(state.borrow_mut().clients.remove(&id), path);
            #[cfg(windows)]
            let connection = WindowsPipe::connect_local(path.clone());
            match cancellable(&cancel, connection).await {
                None => closed_delivery("connect", "Socket has been destroyed", None),
                Some(Err(error)) => {
                    remove_socket(&state, id);
                    io_error_delivery(error, "connect", Some(error_path), None)
                }
                Some(Ok(stream)) => {
                    let stream = Stream::Pipe(stream);
                    let info = stream.info();
                    let stored = {
                        let mut state = state.borrow_mut();
                        match state.sockets.get_mut(&id) {
                            Some(entry) => {
                                entry.stream = Some(stream);
                                true
                            }
                            None => false,
                        }
                    };
                    if stored {
                        socket_info_delivery(info)
                    } else {
                        closed_delivery("connect", "Socket has been destroyed", None)
                    }
                }
            }
        }
    };
    schedule_socket(&ctx, id, refed, future)
}

#[rquickjs::function]
pub fn read<'js>(ctx: Ctx<'js>, id: f64, max_bytes: f64) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_socket_id(&ctx, id)?;
    let limit = read_limit(max_bytes);
    let (stream, cancel, refed) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let stream = entry
            .stream
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "socket is not connected"))?;
        (stream, entry.cancel.clone(), entry.refed)
    };

    let future = async move {
        let info = stream.info();
        let mut stream = stream;
        let mut buffer = vec![0u8; limit];
        let read = async {
            match &mut stream {
                Stream::Tcp(tcp) => {
                    let result = tcp.read(&mut buffer).await;
                    // Like libuv's TCP read path, report an aborted established
                    // stream as a reset. Keep connect, UDP and writes distinct.
                    #[cfg(windows)]
                    if result.as_ref().is_err_and(|e| {
                        e.raw_os_error()
                            == Some(windows_sys::Win32::Networking::WinSock::WSAECONNABORTED)
                    }) {
                        return Err(io::ErrorKind::ConnectionReset.into());
                    }
                    result
                }
                Stream::Pipe(unix) => unix.read(&mut buffer).await,
            }
        };
        match cancellable(&cancel, read).await {
            None => closed_delivery("read", "Socket has been closed", info.remote),
            Some(Err(error)) => {
                io_error_delivery(error, "read", address_of(info.remote), port_of(info.remote))
            }
            Some(Ok(0)) => eof_delivery(),
            Some(Ok(count)) => {
                buffer.truncate(count);
                data_delivery(buffer)
            }
        }
    };
    schedule_socket(&ctx, id, refed, future)
}

#[rquickjs::function]
fn write_queue_size(ctx: Ctx<'_>, id: u64) -> usize {
    super::state::<RefCell<State>>(&ctx)
        .borrow()
        .sockets
        .get(&id)
        .map_or(0, |entry| entry.queued.get())
}

// Count only the unsent suffix of each operation. Dropping a cancelled
// future releases its remaining bytes, even if the handle was detached.
struct PendingWrite {
    queued: Rc<Cell<usize>>,
    remaining: usize,
}
impl PendingWrite {
    fn new(queued: Rc<Cell<usize>>, remaining: usize) -> Self {
        queued.set(queued.get() + remaining);
        Self { queued, remaining }
    }
    async fn send(
        &mut self,
        stream: &mut (impl futures_lite::io::AsyncWrite + Unpin),
        bytes: &[u8],
    ) -> io::Result<()> {
        while self.remaining != 0 {
            match stream.write(&bytes[bytes.len() - self.remaining..]).await {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => {
                    self.remaining -= n;
                    self.queued.set(self.queued.get() - n);
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}
impl Drop for PendingWrite {
    fn drop(&mut self) {
        self.queued.set(self.queued.get() - self.remaining);
    }
}

#[rquickjs::function]
pub fn write<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: TypedArray<'js, u8>,
    eager: bool,
) -> Result<rquickjs::Value<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_socket_id(&ctx, id)?;
    let (stream, cancel, refed, queued) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let stream = entry
            .stream
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "socket is not connected"))?;
        (
            stream,
            entry.cancel.clone(),
            entry.refed,
            entry.queued.clone(),
        )
    };

    // Send a ready prefix before yielding; only the pending tail crosses an await.
    let bytes = unsafe { data.as_bytes() }
        .ok_or_else(|| Exception::throw_type(&ctx, "Detached write buffer"))?;
    #[cfg(target_os = "linux")]
    let sent: io::Result<usize> = if eager && bytes.len() <= DEFAULT_READ_LIMIT {
        use std::os::fd::AsFd;
        let socket = match &stream {
            Stream::Tcp(tcp) => tcp.as_fd(),
            Stream::Pipe(unix) => unix.as_fd(),
        };
        rustix::net::send(
            socket,
            bytes,
            rustix::net::SendFlags::DONTWAIT | rustix::net::SendFlags::NOSIGNAL,
        )
        .map_err(Into::into)
    } else {
        Ok(0)
    };
    #[cfg(windows)]
    let sent: io::Result<usize> = match &stream {
        // async-net registers nonblocking sockets. Submit before yielding so
        // peers can observe a ready write during this turn of the event loop.
        Stream::Tcp(tcp) if eager => socket2::SockRef::from(tcp).send(bytes),
        _ => Ok(0),
    };
    #[cfg(not(any(target_os = "linux", windows)))]
    let sent: io::Result<usize> = {
        let _ = eager;
        Ok(0)
    };
    let bytes = match sent {
        Ok(n) if n == bytes.len() => {
            // A fully accepted nonblocking Winsock send can release the
            // writable buffer now. Writable defers the user callback itself.
            if cfg!(windows) && eager {
                return Ok(rquickjs::Value::new_bool(ctx, true));
            }
            let (promise, resolve, _) = Promise::new(&ctx)?;
            resolve.call::<_, ()>(())?;
            return Ok(promise.into_value());
        }
        Ok(n) => bytes[n..].to_vec(),
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => bytes.to_vec(),
        Err(e) => {
            let info = stream.info();
            return schedule_socket(&ctx, id, refed, async move {
                io_error_delivery(e, "write", address_of(info.remote), port_of(info.remote))
            })
            .map(|promise| promise.into_value());
        }
    };
    let mut pending = PendingWrite::new(queued, bytes.len());
    let future = async move {
        let info = stream.info();
        let mut stream = stream;
        let written = async {
            match &mut stream {
                Stream::Tcp(tcp) => pending.send(tcp, &bytes).await,
                Stream::Pipe(pipe) => {
                    pending.send(pipe, &bytes).await?;
                    pipe.flush().await
                }
            }
        };
        match cancellable(&cancel, written).await {
            None => closed_delivery("write", "Socket has been closed", info.remote),
            Some(Err(error)) => io_error_delivery(
                error,
                "write",
                address_of(info.remote),
                port_of(info.remote),
            ),
            Some(Ok(())) => unit_delivery(),
        }
    };
    schedule_socket(&ctx, id, refed, future).map(|promise| promise.into_value())
}

#[rquickjs::function]
pub fn shutdown<'js>(ctx: Ctx<'js>, id: f64) -> Result<()> {
    let state = super::state::<RefCell<State>>(&ctx);
    let Some(id) = numeric_id(id) else {
        return Ok(());
    };
    let stream = {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.clone())
    };
    if let Some(stream) = stream {
        match stream.shutdown_write() {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotConnected => {}
            Err(error) => {
                return Err(Exception::throw_message(
                    &ctx,
                    &format!("shutdown {}", error_code(&error)),
                ));
            }
        }
    }
    Ok(())
}

#[rquickjs::function]
pub fn destroy(ctx: Ctx<'_>, id: f64) {
    let state = super::state::<RefCell<State>>(&ctx);
    let Some(id) = numeric_id(id) else {
        return;
    };
    remove_socket(&state, id);
}

#[rquickjs::function]
pub fn set_no_delay<'js>(ctx: Ctx<'js>, id: f64, no_delay: bool) -> Result<()> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_socket_id(&ctx, id)?;
    let stream = {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.clone())
    };
    if let Some(Stream::Tcp(stream)) = stream {
        stream.set_nodelay(no_delay).map_err(|error| {
            Exception::throw_message(&ctx, &format!("setNoDelay failed: {error}"))
        })?;
    }
    Ok(())
}

#[rquickjs::function]
pub fn set_keep_alive<'js>(
    ctx: Ctx<'js>,
    id: f64,
    enable: bool,
    initial_delay_ms: f64,
    interval: Option<i32>,
    count: Option<i32>,
) -> Result<()> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_socket_id(&ctx, id)?;
    let stream = {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.clone())
    };
    #[cfg(unix)]
    if let Some(stream) = stream {
        if let Some(fd) = stream.raw_fd() {
            #[cfg(any(target_os = "linux", target_os = "android"))]
            if enable {
                for (key, value) in [
                    (libc::TCP_KEEPINTVL, interval.unwrap_or(1)),
                    (libc::TCP_KEEPCNT, count.unwrap_or(10)),
                ] {
                    options::set_int(fd, libc::IPPROTO_TCP, key, value)
                        .map_err(|e| Exception::throw_message(&ctx, &e.to_string()))?;
                }
            }
            set_keepalive_fd(fd, enable, initial_delay_ms).map_err(|error| {
                Exception::throw_message(&ctx, &format!("setKeepAlive failed: {error}"))
            })?;
        }
    }
    #[cfg(windows)]
    if let Some(Stream::Tcp(tcp)) = stream {
        super::windows::net::keep_alive(&tcp, enable, initial_delay_ms)
            .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    let _ = (interval, count);
    Ok(())
}

#[rquickjs::function]
pub fn set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> Result<()> {
    let Some(id) = numeric_id(id) else {
        return Ok(());
    };
    let state = super::state::<RefCell<State>>(&ctx);
    let mut state = state.borrow_mut();
    if let Some(entry) = state.sockets.get_mut(&id) {
        entry.refed = refed;
        return entry.tasks.set_ref(&ctx, refed);
    }
    if let Some(entry) = state.servers.get_mut(&id) {
        entry.refed = refed;
        return entry.tasks.set_ref(&ctx, refed);
    }
    Ok(())
}

#[rquickjs::function]
pub fn has_ref(ctx: Ctx<'_>, id: f64) -> bool {
    let state = super::state::<RefCell<State>>(&ctx);
    let Some(id) = numeric_id(id) else {
        return false;
    };
    {
        let state = state.borrow();
        if let Some(entry) = state.sockets.get(&id) {
            return entry.refed;
        }
        if let Some(entry) = state.servers.get(&id) {
            return entry.refed;
        }
        false
    }
}

#[rquickjs::function]
pub fn create_server(ctx: Ctx<'_>) -> f64 {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = {
        let mut state = state.borrow_mut();
        let id = state.sockets.allocate();
        state.servers.insert(
            id,
            ServerEntry {
                accept: None,
                listener: None,
                cancel: Cancel::new(),
                refed: true,
                tasks: HandleTasks::default(),
                path: None,
            },
        );
        id
    };
    id as f64
}

#[rquickjs::function]
pub fn bind<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    host: String,
    port: f64,
    backlog: f64,
    request: u64,
    ipv6_only: bool,
    reuse_port: bool,
) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let server_id = parse_server_id(&ctx, server_id)?;
    let port = port_number(&ctx, port)?;
    if !backlog.is_finite() || backlog < 0.0 || backlog.fract() != 0.0 {
        return Err(Exception::throw_type(
            &ctx,
            "backlog must be a non-negative integer",
        ));
    }
    let (cancel, refed) = {
        let state = state.borrow();
        let entry = state
            .servers
            .get(&server_id)
            .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
        if entry.listener.is_some() {
            return Err(Exception::throw_type(&ctx, "server is already listening"));
        }
        (entry.cancel.clone(), entry.refed)
    };

    let address = host.clone();
    let binding = super::node_cluster::bind_tcp(
        &ctx,
        host,
        port,
        request,
        backlog as i32,
        ipv6_only,
        reuse_port,
    );
    let future = async move {
        match cancellable(&cancel, binding).await {
            None => server_closed_delivery("listen", None, None),
            Some(Err(error)) => {
                remove_server(&state, server_id);
                io_error_delivery(error, "listen", Some(address), Some(port))
            }
            Some(Ok(listener)) => {
                let local = match listener.local_addr() {
                    Ok(local) => local,
                    Err(error) => {
                        return io_error_delivery(error, "listen", Some(address), Some(port));
                    }
                };
                let stored = {
                    let mut state = state.borrow_mut();
                    match state.servers.get_mut(&server_id) {
                        Some(entry) => {
                            entry.listener = Some(Listener::Tcp(listener));
                            true
                        }
                        None => false,
                    }
                };
                if stored {
                    bound_delivery(local)
                } else {
                    server_closed_delivery("listen", Some(local), None)
                }
            }
        }
    };
    schedule_server(&ctx, server_id, refed, future)
}

#[rquickjs::function]
pub fn bind_path<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    path: String,
    backlog: i32,
    request: u64,
) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let server_id = parse_server_id(&ctx, server_id)?;
    if path.is_empty() || path.as_bytes().contains(&0) {
        return Err(Exception::throw_type(
            &ctx,
            "Unix socket path must be a non-empty string without null bytes",
        ));
    }
    let (cancel, refed) = {
        let state = state.borrow();
        let entry = state
            .servers
            .get(&server_id)
            .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
        if entry.listener.is_some() {
            return Err(Exception::throw_type(&ctx, "server is already listening"));
        }
        (entry.cancel.clone(), entry.refed)
    };

    #[cfg(unix)]
    let binding = super::node_cluster::bind_pipe(&ctx, path.clone(), request, backlog);
    #[cfg(windows)]
    let binding = {
        let name = path.clone();
        let _ = backlog;
        async move {
            if request != 0 {
                Err(io::ErrorKind::Unsupported.into())
            } else {
                PipeListener::bind(name)
            }
        }
    };
    let future = async move {
        {
            let error_path = path.clone();
            match cancellable(&cancel, binding).await {
                None => return server_closed_delivery("listen", None, Some(path)),
                Some(result) => match result {
                    Err(error) => {
                        remove_server(&state, server_id);
                        io_error_delivery(error, "listen", Some(error_path), None)
                    }
                    Ok(listener) => {
                        let stored = {
                            let mut state = state.borrow_mut();
                            match state.servers.get_mut(&server_id) {
                                Some(entry) => {
                                    entry.listener = Some(Listener::Pipe(listener));
                                    entry.path = (request == 0 && !path.starts_with('\0'))
                                        .then(|| path.clone());
                                    true
                                }
                                None => false,
                            }
                        };
                        if stored {
                            bound_path_delivery(path)
                        } else {
                            #[cfg(unix)]
                            if request == 0 {
                                let _ = std::fs::remove_file(&path);
                            }
                            server_closed_delivery("listen", None, Some(path))
                        }
                    }
                },
            }
        }
    };
    schedule_server(&ctx, server_id, refed, future)
}

#[rquickjs::function]
pub fn accept<'js>(ctx: Ctx<'js>, server_id: f64) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let server_id = parse_server_id(&ctx, server_id)?;
    let (listener, cancel, refed) = {
        let state = state.borrow();
        let entry = state
            .servers
            .get(&server_id)
            .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
        let listener = entry
            .listener
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "server is not listening"))?;
        (listener, entry.cancel.clone(), entry.refed)
    };

    let future = async move {
        match listener {
            Listener::Tcp(listener) => {
                let listener_address = listener.local_addr().ok();
                match cancellable(&cancel, listener.accept()).await {
                    None => server_closed_delivery("accept", listener_address, None),
                    Some(Err(error)) => io_error_delivery(
                        error,
                        "accept",
                        address_of(listener_address),
                        port_of(listener_address),
                    ),
                    Some(Ok((stream, remote))) => {
                        let local = match stream.local_addr() {
                            Ok(local) => local,
                            Err(error) => {
                                return io_error_delivery(
                                    error,
                                    "accept",
                                    address_of(listener_address),
                                    port_of(listener_address),
                                );
                            }
                        };
                        let info = SocketInfo {
                            local: Some(local),
                            remote: Some(remote),
                        };
                        match store_accepted(&state, server_id, Stream::Tcp(stream)) {
                            Some(socket_id) => accepted_delivery(socket_id, info),
                            None => server_closed_delivery("accept", Some(local), None),
                        }
                    }
                }
            }
            Listener::Pipe(listener) => {
                let local_path = state
                    .borrow()
                    .servers
                    .get(&server_id)
                    .and_then(|entry| entry.path.clone());
                match cancellable(&cancel, listener.accept()).await {
                    None => server_closed_delivery("accept", None, local_path),
                    Some(Err(error)) => io_error_delivery(error, "accept", local_path, None),
                    Some(Ok(stream)) => {
                        match store_accepted(&state, server_id, Stream::Pipe(stream)) {
                            Some(socket_id) => accepted_delivery(socket_id, SocketInfo::default()),
                            None => server_closed_delivery("accept", None, local_path),
                        }
                    }
                }
            }
        }
    };
    let slot = std::rc::Rc::new(RefCell::new(Some(Box::pin(future) as PendingAccept)));
    super::state::<RefCell<State>>(&ctx)
        .borrow_mut()
        .servers
        .get_mut(&server_id)
        .unwrap()
        .accept = Some(std::rc::Rc::downgrade(&slot));
    schedule_server(
        &ctx,
        server_id,
        refed,
        std::future::poll_fn(move |cx| match slot.borrow_mut().as_mut() {
            Some(accept) => accept.as_mut().poll(cx),
            None => std::task::Poll::Ready(server_closed_delivery("accept", None, None)),
        }),
    )
}

#[rquickjs::function]
pub fn close_server(ctx: Ctx<'_>, server_id: f64) {
    let state = super::state::<RefCell<State>>(&ctx);
    let Some(server_id) = numeric_id(server_id) else {
        return;
    };
    remove_server(&state, server_id);
}

#[rquickjs::function]
pub fn is_ip(value: String) -> i32 {
    match IpAddr::from_str(&value) {
        Ok(IpAddr::V4(_)) => 4,
        Ok(IpAddr::V6(_)) => 6,
        Err(_) => 0,
    }
}

fn store_accepted(state: &RefCell<State>, server_id: u64, stream: Stream) -> Option<u64> {
    {
        let mut state = state.borrow_mut();
        if !state.servers.contains_key(&server_id) {
            let _ = stream.shutdown_both();
            return None;
        }
        let socket_id = state.sockets.allocate();
        state.sockets.insert(
            socket_id,
            SocketEntry {
                queued: Rc::default(),
                stream: Some(stream),
                cancel: Cancel::new(),
                refed: true,
                tasks: HandleTasks::default(),
            },
        );
        Some(socket_id)
    }
}

fn schedule_socket<'js, F>(ctx: &Ctx<'js>, id: u64, refed: bool, future: F) -> Result<Promise<'js>>
where
    F: Future<Output = TaskDelivery> + 'static,
{
    let (promise, task) = super::promise::spawn_tracked(ctx, refed, future)?;
    if let Some(entry) = super::state::<RefCell<State>>(ctx)
        .borrow_mut()
        .sockets
        .get_mut(&id)
    {
        entry.tasks.track(ctx, task)?;
    }
    Ok(promise)
}

fn schedule_server<'js, F>(ctx: &Ctx<'js>, id: u64, refed: bool, future: F) -> Result<Promise<'js>>
where
    F: Future<Output = TaskDelivery> + 'static,
{
    let (promise, task) = super::promise::spawn_tracked(ctx, refed, future)?;
    if let Some(entry) = super::state::<RefCell<State>>(ctx)
        .borrow_mut()
        .servers
        .get_mut(&id)
    {
        entry.tasks.track(ctx, task)?;
    }
    Ok(promise)
}

pub(super) async fn connect_one(
    address: SocketAddr,
    local: Option<SocketAddr>,
) -> io::Result<TcpStream> {
    match local {
        Some(local) => connect_bound(address, local).await,
        #[cfg(windows)]
        None if address.ip().is_loopback() => {
            let socket = socket2::Socket::new(
                socket2::Domain::for_address(address),
                socket2::Type::STREAM,
                None,
            )?;
            super::windows::net::connect_socket(socket, address).await
        }
        None => TcpStream::connect(address).await,
    }
}

#[cfg(unix)]
async fn connect_bound(address: SocketAddr, local: SocketAddr) -> io::Result<TcpStream> {
    use std::os::fd::FromRawFd;

    if local.is_ipv4() != address.is_ipv4() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "localAddress family does not match the remote address",
        ));
    }
    let domain = if address.is_ipv4() {
        libc::AF_INET
    } else {
        libc::AF_INET6
    };
    let fd = unsafe { libc::socket(domain, libc::SOCK_STREAM, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let owned = unsafe { std::net::TcpStream::from_raw_fd(fd) };
    owned.set_nonblocking(true)?;
    unsafe {
        libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
    }
    let reuse: libc::c_int = 1;
    unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_REUSEADDR,
            &reuse as *const libc::c_int as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );
    }
    let (storage, length) = sockaddr_storage(local);
    let result = unsafe {
        libc::bind(
            fd,
            &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
            length,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    let (storage, length) = sockaddr_storage(address);
    let result = unsafe {
        libc::connect(
            fd,
            &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
            length,
        )
    };
    if result != 0 {
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINPROGRESS)
            | Some(libc::EWOULDBLOCK)
            | Some(libc::EALREADY)
            | Some(libc::EINTR) => {}
            _ => return Err(error),
        }
    }

    let io = async_io::Async::new(owned)?;
    io.writable().await?;
    let stream = io.into_inner()?;
    if let Some(error) = stream.take_error()? {
        return Err(error);
    }
    TcpStream::try_from(stream)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error.to_string()))
}

#[cfg(windows)]
use super::windows::net::connect_bound;
#[cfg(not(any(unix, windows)))]
async fn connect_bound(_address: SocketAddr, _local: SocketAddr) -> io::Result<TcpStream> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "binding a local address requires Unix",
    ))
}

#[cfg(unix)]
pub(crate) fn set_keepalive_fd(
    fd: std::os::fd::RawFd,
    enable: bool,
    initial_delay_ms: f64,
) -> io::Result<()> {
    let value: libc::c_int = i32::from(enable);
    let result = unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_KEEPALIVE,
            &value as *const libc::c_int as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    if enable && initial_delay_ms.is_finite() && initial_delay_ms > 0.0 {
        let seconds = ((initial_delay_ms / 1000.0).ceil() as libc::c_int).max(1);
        #[cfg(any(target_os = "linux", target_os = "android"))]
        {
            let result = unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_TCP,
                    libc::TCP_KEEPIDLE,
                    &seconds as *const libc::c_int as *const libc::c_void,
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                )
            };
            if result != 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

async fn cancellable<T, F>(cancel: &Cancel, future: F) -> Option<T>
where
    F: Future<Output = T>,
{
    let future = Box::pin(future);
    let closed = Box::pin(cancel.cancelled());
    // A detached IPC socket can become readable before cancellation is
    // polled. Leave that data for the process receiving the descriptor.
    match select(closed, future).await {
        Either::Left((_, _)) => None,
        Either::Right((value, _)) => Some(value),
    }
}

fn remove_socket(state: &RefCell<State>, id: u64) {
    state.borrow_mut().clients.remove(&id);
    {
        if let Some(entry) = state.borrow_mut().sockets.remove(&id) {
            if let Some(stream) = entry.stream {
                let _ = stream.shutdown_both();
            }
            entry.cancel.close();
        }
    };
}

fn remove_server(state: &RefCell<State>, id: u64) {
    state.borrow_mut().servers.remove(&id);
}

fn parse_socket_id(ctx: &Ctx<'_>, value: f64) -> Result<u64> {
    numeric_id(value).ok_or_else(|| Exception::throw_type(ctx, "invalid socket handle"))
}

fn parse_server_id(ctx: &Ctx<'_>, value: f64) -> Result<u64> {
    numeric_id(value).ok_or_else(|| Exception::throw_type(ctx, "invalid server handle"))
}

fn numeric_id(value: f64) -> Option<u64> {
    if value.is_finite() && value >= 1.0 && value.fract() == 0.0 && value <= u64::MAX as f64 {
        Some(value as u64)
    } else {
        None
    }
}

fn port_number(ctx: &Ctx<'_>, value: f64) -> Result<u16> {
    if value.is_finite() && value >= 0.0 && value <= u16::MAX as f64 && value.fract() == 0.0 {
        Ok(value as u16)
    } else {
        Err(Exception::throw_type(
            ctx,
            "port must be an integer from 0 to 65535",
        ))
    }
}

fn read_limit(value: f64) -> usize {
    if !value.is_finite() || value <= 0.0 {
        DEFAULT_READ_LIMIT
    } else {
        (value as usize).clamp(1, MAX_READ_LIMIT)
    }
}

fn family(address: SocketAddr) -> &'static str {
    if address.is_ipv4() {
        "IPv4"
    } else {
        "IPv6"
    }
}

fn address_of(address: Option<SocketAddr>) -> Option<String> {
    address.map(|address| address.ip().to_string())
}

fn port_of(address: Option<SocketAddr>) -> Option<u16> {
    address.map(|address| address.port())
}

fn bound_delivery(address: SocketAddr) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let object = Object::new(ctx.clone())?;
        object.set("address", address.ip().to_string())?;
        object.set("family", family(address))?;
        object.set("port", address.port() as u32)?;
        Ok(object.into_value())
    })
}

fn bound_path_delivery(path: String) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| Ok(path.into_js(ctx)?))
}

fn socket_info_delivery(info: SocketInfo) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| Ok(socket_info_value(ctx, &info)?.into_value()))
}

fn accepted_delivery(id: u64, info: SocketInfo) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let object = socket_info_value(ctx, &info)?;
        object.set("id", id as f64)?;
        Ok(object.into_value())
    })
}

fn socket_info_value<'js>(ctx: &Ctx<'js>, info: &SocketInfo) -> rquickjs::Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    if let Some(local) = info.local {
        object.set("localAddress", local.ip().to_string())?;
        object.set("localFamily", family(local))?;
        object.set("localPort", local.port() as u32)?;
    }
    if let Some(remote) = info.remote {
        object.set("remoteAddress", remote.ip().to_string())?;
        object.set("remoteFamily", family(remote))?;
        object.set("remotePort", remote.port() as u32)?;
    }
    Ok(object)
}

fn eof_delivery() -> TaskDelivery {
    TaskDelivery::resolve(|ctx| {
        let data = TypedArray::new(ctx.clone(), Vec::<u8>::new())?;
        let object = Object::new(ctx.clone())?;
        object.set("data", data)?;
        object.set("eof", true)?;
        Ok(object.into_value())
    })
}

fn data_delivery(bytes: Vec<u8>) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let data = TypedArray::new(ctx.clone(), bytes)?;
        let object = Object::new(ctx.clone())?;
        object.set("data", data)?;
        object.set("eof", false)?;
        Ok(object.into_value())
    })
}

fn unit_delivery() -> TaskDelivery {
    TaskDelivery::resolve(|ctx| ().into_js(ctx))
}

fn closed_delivery(
    syscall: &'static str,
    message: &'static str,
    remote: Option<SocketAddr>,
) -> TaskDelivery {
    error_delivery(
        "ERR_SOCKET_CLOSED",
        message.to_string(),
        syscall,
        address_of(remote),
        port_of(remote),
        None,
    )
}

fn server_closed_delivery(
    syscall: &'static str,
    local: Option<SocketAddr>,
    path: Option<String>,
) -> TaskDelivery {
    error_delivery(
        "ERR_SERVER_CLOSED",
        "Server has been closed".to_string(),
        syscall,
        path.or_else(|| address_of(local)),
        port_of(local),
        None,
    )
}

fn io_error_delivery(
    error: io::Error,
    syscall: &'static str,
    address: Option<String>,
    port: Option<u16>,
) -> TaskDelivery {
    let code = error_code(&error);
    let message = match (syscall, address.as_deref(), port) {
        ("listen", Some(host), port) => local::listen_message(code, host, port),
        ("connect", Some(host), Some(port)) => format!("connect {code} {host}:{port}"),
        ("connect", Some(path), None) => format!("connect {code} {path}"),
        _ => format!("{syscall} {code}"),
    };
    #[cfg(windows)]
    let errno = Some(-super::windows::errno::number(code));
    #[cfg(not(windows))]
    let errno = error.raw_os_error().map(|value| -value.abs());
    error_delivery(code, message, syscall, address, port, errno)
}

fn error_delivery(
    code: &'static str,
    message: String,
    syscall: &'static str,
    address: Option<String>,
    port: Option<u16>,
    errno: Option<i32>,
) -> TaskDelivery {
    TaskDelivery::reject(move |ctx| {
        let object = Object::new(ctx.clone())?;
        object.set("code", code)?;
        object.set("message", message.as_str())?;
        object.set("syscall", syscall)?;
        if let Some(address) = address.as_deref() {
            object.set("address", address)?;
        }
        if let Some(port) = port {
            object.set("port", port as u32)?;
        }
        if let Some(errno) = errno {
            object.set("errno", errno)?;
        }
        Ok(object.into_value())
    })
}

fn error_code(error: &io::Error) -> &'static str {
    #[cfg(windows)]
    if let Some(code) = crate::native::windows::errno::code(error) {
        return code;
    }
    use io::ErrorKind::*;
    #[cfg(unix)]
    match error.raw_os_error() {
        Some(libc::ENAMETOOLONG) => return "EINVAL",
        Some(libc::ENOTSOCK) => return "ENOTSOCK",
        Some(libc::EAFNOSUPPORT) => return "EAFNOSUPPORT",
        _ => {}
    }
    match error.kind() {
        ConnectionRefused => "ECONNREFUSED",
        ConnectionReset => "ECONNRESET",
        ConnectionAborted => "ECONNABORTED",
        NotConnected => "ENOTCONN",
        AddrInUse => "EADDRINUSE",
        AddrNotAvailable => "EADDRNOTAVAIL",
        PermissionDenied => "EACCES",
        TimedOut => "ETIMEDOUT",
        NetworkUnreachable => "ENETUNREACH",
        HostUnreachable => "EHOSTUNREACH",
        BrokenPipe => "EPIPE",
        UnexpectedEof => "ECONNRESET",
        WouldBlock => "EAGAIN",
        Interrupted => "EINTR",
        InvalidInput | InvalidData => "EINVAL",
        Unsupported => "ENOTSUP",
        OutOfMemory => "ENOMEM",
        NotFound => "ENOENT",
        _ => {
            let message = error.to_string().to_ascii_lowercase();
            if message.contains("name or service not known")
                || message.contains("nodename nor servname")
                || message.contains("no such host")
            {
                "ENOTFOUND"
            } else if message.contains("temporary failure in name resolution") {
                "EAI_AGAIN"
            } else {
                "EIO"
            }
        }
    }
}

// A transferred stream must be dropped without shutdown, since the worker
// now holds a descriptor referring to the same socket.
#[rquickjs::function]
fn release_socket(ctx: Ctx<'_>, id: u64) {
    super::state::<RefCell<State>>(&ctx)
        .borrow_mut()
        .sockets
        .remove(&id);
}

#[cfg(windows)]
pub(super) fn duplicate_socket(
    ctx: &Ctx,
    id: u64,
    listener: bool,
) -> Result<std::os::windows::io::OwnedSocket> {
    use std::os::windows::io::AsSocket;
    let state = super::state::<RefCell<State>>(ctx);
    let state = state.borrow();
    let unsupported = || {
        super::node_child_process::throw_with_code(
            ctx,
            "ENOTSUP",
            "Only local TCP handles can be sent over Windows IPC",
        )
    };
    let socket = if listener {
        match state
            .servers
            .get(&id)
            .and_then(|entry| entry.listener.as_ref())
        {
            Some(Listener::Tcp(ServerListener::Local(tcp))) => tcp.as_socket(),
            Some(_) => return Err(unsupported()),
            None => return Err(Exception::throw_type(ctx, "Listener is closed")),
        }
    } else {
        match state
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.as_ref())
        {
            Some(Stream::Tcp(tcp)) => tcp.as_socket(),
            Some(_) => return Err(unsupported()),
            None => return Err(Exception::throw_type(ctx, "Socket is closed")),
        }
    };
    socket
        .try_clone_to_owned()
        .map_err(|e| Exception::throw_message(ctx, error_code(&e)))
}

#[cfg(unix)]
pub(super) fn duplicate_socket(ctx: &Ctx, id: u64, listener: bool) -> Result<std::os::fd::OwnedFd> {
    use std::os::fd::AsFd;
    let state = super::state::<RefCell<State>>(ctx);
    let state = state.borrow();
    let fd = if listener {
        match state
            .servers
            .get(&id)
            .and_then(|entry| entry.listener.as_ref())
        {
            Some(Listener::Tcp(ServerListener::Local(tcp))) => tcp.as_fd(),
            Some(Listener::Pipe(PipeListener::Local(pipe))) => pipe.as_fd(),
            _ => return Err(Exception::throw_type(ctx, "Listener is closed")),
        }
    } else {
        match state
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.as_ref())
        {
            Some(Stream::Tcp(tcp)) => tcp.as_fd(),
            Some(Stream::Pipe(pipe)) => pipe.as_fd(),
            _ => return Err(Exception::throw_type(ctx, "Socket is closed")),
        }
    };
    fd.try_clone_to_owned()
        .map_err(|err| Exception::throw_message(ctx, &err.to_string()))
}

// Detach pending reads before enqueuing a descriptor. Keep ownership until
// sendmsg finishes even if this frame has to wait for an earlier write.
#[rquickjs::function]
fn detach_socket(ctx: Ctx<'_>, id: u64) {
    let state = super::state::<RefCell<State>>(&ctx);
    if let Some(entry) = state.borrow().sockets.get(&id) {
        entry.cancel.close();
    };
}

#[cfg(unix)]
pub(super) fn adopt_pipe(ctx: &Ctx, fd: std::os::fd::OwnedFd) -> Result<u64> {
    let pipe =
        UnixStream::try_from(fd).map_err(|err| Exception::throw_message(ctx, &err.to_string()))?;
    Ok(adopt_stream(ctx, Stream::Pipe(pipe)))
}

#[cfg(windows)]
pub(super) fn adopt_pipe(ctx: &Ctx, pipe: WindowsPipe) -> Result<u64> {
    Ok(adopt_stream(ctx, Stream::Pipe(pipe)))
}

#[rquickjs::function]
fn open_pipe(ctx: Ctx<'_>, fd: i32) -> Result<u64> {
    let pipe = super::node_child_process::take_pipe(&ctx, fd)
        .ok_or_else(|| Exception::throw_type(&ctx, "expected an inherited child process pipe"))?;
    adopt_pipe(&ctx, pipe)
}

#[rquickjs::function]
fn receive_socket<'js>(ctx: Ctx<'js>, child: Option<f64>) -> Result<Object<'js>> {
    let fd = super::node_child_process::received_socket(&ctx, child)?;
    #[cfg(unix)]
    let stream = {
        let peer = rustix::net::getpeername(&fd)
            .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?
            .ok_or_else(|| Exception::throw_type(&ctx, "unconnected IPC socket"))?;
        if peer.address_family() == rustix::net::AddressFamily::UNIX {
            UnixStream::try_from(fd).map(Stream::Pipe)
        } else {
            TcpStream::try_from(fd).map(Stream::Tcp)
        }
        .map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?
    };
    #[cfg(windows)]
    let stream = {
        let tcp =
            TcpStream::try_from(fd).map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
        tcp.peer_addr()
            .map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
        Stream::Tcp(tcp)
    };
    let info = socket_info_value(&ctx, &stream.info())?;
    info.set("unix", matches!(stream, Stream::Pipe(_)))?;
    info.set("handle", adopt_stream(&ctx, stream))?;
    Ok(info)
}
