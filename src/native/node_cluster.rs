//! TCP and Unix listeners for direct binds, shared listening descriptors (SCHED_NONE)
//! and streams accepted by the primary (SCHED_RR). The regular protocol
//! drivers retain ownership of cancellation, ref state and TLS handshakes.
use async_channel::{Receiver, Sender};
#[cfg(unix)]
use async_net::unix::{UnixListener, UnixStream};
use async_net::{TcpListener, TcpStream, UdpSocket};
use rquickjs::Exception;
use rquickjs::{Ctx, Object, Result};
use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::SocketAddr;

#[derive(Clone)]
pub(super) enum ServerListener {
    Local(TcpListener),
    Distributed(SocketAddr, Receiver<TcpStream>),
}

impl ServerListener {
    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        match self {
            Self::Local(listener) => listener.local_addr(),
            Self::Distributed(addr, _) => Ok(*addr),
        }
    }

    pub async fn accept(&self) -> io::Result<(TcpStream, SocketAddr)> {
        match self {
            Self::Local(listener) => listener.accept().await,
            Self::Distributed(_, incoming) => {
                let stream = incoming
                    .recv()
                    .await
                    .map_err(|_| io::ErrorKind::NotConnected)?;
                let address = stream.peer_addr()?;
                Ok((stream, address))
            }
        }
    }
}

#[cfg(unix)]
#[derive(Clone)]
pub(super) enum PipeListener {
    Local(UnixListener),
    Distributed(Receiver<UnixStream>),
}

#[cfg(unix)]
impl PipeListener {
    pub async fn accept(&self) -> io::Result<UnixStream> {
        match self {
            Self::Local(listener) => listener.accept().await.map(|(stream, _)| stream),
            Self::Distributed(rx) => rx
                .recv()
                .await
                .map_err(|_| io::ErrorKind::NotConnected.into()),
        }
    }
}

#[cfg(unix)]
pub(super) fn pipe_listener(path: &str) -> io::Result<UnixListener> {
    #[cfg(target_os = "linux")]
    if path.starts_with('\0') {
        use rustix::net::{self, AddressFamily, SocketFlags, SocketType};
        let fd = net::socket_with(
            AddressFamily::UNIX,
            SocketType::STREAM,
            SocketFlags::CLOEXEC,
            None,
        )?;
        net::bind(&fd, &super::node_net::bound::unix_address(path)?)?;
        net::listen(&fd, 511)?;
        return UnixListener::try_from(fd);
    }
    UnixListener::bind(path)
}
#[cfg(unix)]
pub(super) fn bind_pipe(
    ctx: &Ctx,
    path: String,
    request: u64,
    backlog: i32,
) -> impl Future<Output = io::Result<PipeListener>> + 'static {
    let pending = (request != 0).then(|| {
        let (tx, rx) = async_channel::bounded(1);
        super::state::<Slots>(ctx)
            .borrow_mut()
            .insert(request, Slot::PipeBinding(tx));
        rx
    });
    let local = pending.is_none().then(|| {
        let listener = pipe_listener(&path)?;
        if backlog > 0 {
            if let Err(err) = rustix::net::listen(&listener, backlog) {
                let _ = std::fs::remove_file(path);
                return Err(err.into());
            }
        }
        Ok(PipeListener::Local(listener))
    });
    async move {
        match pending {
            Some(rx) => rx.recv().await.map_err(|_| io::ErrorKind::Interrupted)?,
            None => local.unwrap(),
        }
    }
}

enum Slot {
    #[cfg(unix)]
    PipeBinding(Sender<io::Result<PipeListener>>),
    #[cfg(unix)]
    PipeListening(Sender<UnixStream>),
    Binding(Sender<io::Result<ServerListener>>),
    Datagram(Sender<io::Result<UdpSocket>>),
    Listening(Sender<TcpStream>),
}
type Slots = RefCell<HashMap<u64, Slot>>;

pub(super) fn datagram(ctx: &Ctx, request: u64) -> Receiver<io::Result<UdpSocket>> {
    let (tx, rx) = async_channel::bounded(1);
    super::state::<Slots>(ctx)
        .borrow_mut()
        .insert(request, Slot::Datagram(tx));
    rx
}

#[cfg(unix)]
pub(super) fn reuse_port(fd: &impl std::os::fd::AsFd) -> io::Result<()> {
    #[cfg(not(any(target_os = "solaris", target_os = "illumos", target_os = "cygwin")))]
    return Ok(rustix::net::sockopt::set_socket_reuseport(fd, true)?);
    #[cfg(any(target_os = "solaris", target_os = "illumos", target_os = "cygwin"))]
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(windows)]
pub(super) use super::windows::net::tcp_listener;
#[cfg(unix)]
pub(super) fn tcp_listener(
    addr: SocketAddr,
    backlog: i32,
    ipv6_only: bool,
    reuse: bool,
) -> io::Result<TcpListener> {
    use rustix::net::{self, sockopt, AddressFamily, SocketType};
    let family = if addr.is_ipv6() {
        AddressFamily::INET6
    } else {
        AddressFamily::INET
    };
    let socket = net::socket(family, SocketType::STREAM, None)?;
    rustix::io::fcntl_setfd(&socket, rustix::io::FdFlags::CLOEXEC)?;
    sockopt::set_socket_reuseaddr(&socket, true)?;
    if reuse {
        reuse_port(&socket)?;
    }
    if addr.is_ipv6() && ipv6_only {
        sockopt::set_ipv6_v6only(&socket, true)?;
    }
    net::bind(&socket, &addr)?;
    net::listen(&socket, if backlog > 0 { backlog } else { 511 })?;
    TcpListener::try_from(socket)
}

pub(super) fn bind_tcp(
    ctx: &Ctx,
    host: String,
    port: u16,
    request: u64,
    backlog: i32,
    ipv6_only: bool,
    reuse: bool,
) -> impl Future<Output = io::Result<ServerListener>> + 'static {
    let pending = (request != 0).then(|| {
        let (tx, rx) = async_channel::bounded(1);
        super::state::<Slots>(ctx)
            .borrow_mut()
            .insert(request, Slot::Binding(tx));
        rx
    });
    async move {
        match pending {
            #[cfg(any(unix, windows))]
            None => {
                let mut last = io::ErrorKind::AddrNotAvailable.into();
                for addr in async_net::resolve((host, port)).await? {
                    match tcp_listener(addr, backlog, ipv6_only, reuse) {
                        Ok(listener) => return Ok(ServerListener::Local(listener)),
                        Err(err) => last = err,
                    }
                }
                Err(last)
            }
            #[cfg(not(any(unix, windows)))]
            None if ipv6_only || reuse => Err(io::ErrorKind::Unsupported.into()),
            #[cfg(not(any(unix, windows)))]
            None => TcpListener::bind((host, port))
                .await
                .map(ServerListener::Local),
            Some(rx) => rx.recv().await.map_err(|_| io::ErrorKind::Interrupted)?,
        }
    }
}

pub(super) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("deliver", js_deliver)?;
    object.set("decline", js_decline)?;
    object.set("close", js_close)?;
    Ok(object)
}

#[rquickjs::function]
fn close(ctx: Ctx<'_>, request: u64) {
    super::state::<Slots>(&ctx).borrow_mut().remove(&request);
}

#[rquickjs::function]
fn decline(ctx: Ctx<'_>) {
    drop(super::node_child_process::take_received_fd(&ctx));
}

#[rquickjs::function]
fn deliver(
    ctx: Ctx<'_>,
    request: u64,
    address: Option<String>,
    port: Option<u16>,
    errno: Option<i32>,
    code: Option<String>,
) -> Result<()> {
    let fd = super::node_child_process::take_received_fd(&ctx);
    let state = super::state::<Slots>(&ctx);
    let mut slots = state.borrow_mut();
    // A libuv errno on the wire is not a Win32 system error.
    #[cfg(windows)]
    let errno = errno.filter(|_| code.is_none());
    let error = errno
        .map(|n| io::Error::from_raw_os_error(n.saturating_abs()))
        .or_else(|| {
            code.map(|code| {
                let kind = if code == "EADDRINUSE" {
                    io::ErrorKind::AddrInUse
                } else {
                    io::ErrorKind::Other
                };
                io::Error::new(kind, code)
            })
        });
    match slots.remove(&request) {
        None => {} // Closed while the response was in flight.
        #[cfg(unix)]
        Some(Slot::PipeBinding(tx)) => {
            let result = if let Some(error) = error {
                Err(error)
            } else if let Some(fd) = fd {
                UnixListener::try_from(fd).map(PipeListener::Local)
            } else {
                let (incoming, rx) = async_channel::unbounded();
                slots.insert(request, Slot::PipeListening(incoming));
                Ok(PipeListener::Distributed(rx))
            };
            if tx.try_send(result).is_err() {
                slots.remove(&request);
            }
        }
        #[cfg(unix)]
        Some(Slot::PipeListening(tx)) => {
            let fd = fd.ok_or_else(|| Exception::throw_type(&ctx, "missing cluster pipe"))?;
            let stream = UnixStream::try_from(fd)
                .map_err(|error| Exception::throw_message(&ctx, &error.to_string()))?;
            if tx.try_send(stream).is_ok() {
                slots.insert(request, Slot::PipeListening(tx));
            }
        }
        Some(Slot::Datagram(tx)) => {
            let result = match error {
                Some(error) => Err(error),
                None => fd
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))
                    .and_then(UdpSocket::try_from),
            };
            // The socket may have been closed while the bind was pending.
            let _ = tx.try_send(result);
        }
        Some(Slot::Binding(tx)) => {
            let result = if let Some(error) = error {
                Err(error)
            } else if let Some(fd) = fd {
                TcpListener::try_from(fd).map(ServerListener::Local)
            } else {
                let ip = address
                    .and_then(|s| s.parse().ok())
                    .ok_or_else(|| Exception::throw_type(&ctx, "invalid cluster address"))?;
                let (incoming, rx) = async_channel::unbounded();
                slots.insert(request, Slot::Listening(incoming));
                Ok(ServerListener::Distributed(
                    SocketAddr::new(ip, port.unwrap_or_default()),
                    rx,
                ))
            };
            if tx.try_send(result).is_err() {
                slots.remove(&request);
            }
        }
        Some(Slot::Listening(tx)) => {
            let fd = fd.ok_or_else(|| Exception::throw_type(&ctx, "missing cluster stream"))?;
            let stream = TcpStream::try_from(fd)
                .map_err(|error| Exception::throw_message(&ctx, &error.to_string()))?;
            if tx.try_send(stream).is_ok() {
                slots.insert(request, Slot::Listening(tx));
            }
        }
    }
    Ok(())
}
