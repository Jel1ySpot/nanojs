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

use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr};
use std::str::FromStr;

use async_channel::{Receiver, Sender};
#[cfg(unix)]
use async_net::unix::{UnixListener, UnixStream};
use async_net::{TcpListener, TcpStream};
use futures_lite::io::{AsyncReadExt, AsyncWriteExt};
use futures_util::future::{select, Either};
use rquickjs::{Ctx, Exception, Function, IntoJs, Object, Result, TypedArray};

use crate::engine::event_loop::TaskDelivery;

const DEFAULT_READ_LIMIT: usize = 64 * 1024;
const MAX_READ_LIMIT: usize = 1024 * 1024;

#[derive(Clone)]
struct Cancel {
    tx: Sender<()>,
    rx: Receiver<()>,
}

impl Cancel {
    fn new() -> Self {
        let (tx, rx) = async_channel::bounded(1);
        Self { tx, rx }
    }

    fn close(&self) {
        self.tx.close();
    }
}

#[derive(Clone)]
enum Stream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(UnixStream),
}

#[derive(Clone)]
enum Listener {
    Tcp(TcpListener),
    #[cfg(unix)]
    Unix(UnixListener),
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
            #[cfg(unix)]
            Stream::Unix(_) => None,
        }
    }

    fn remote(&self) -> Option<SocketAddr> {
        match self {
            Stream::Tcp(stream) => stream.peer_addr().ok(),
            #[cfg(unix)]
            Stream::Unix(_) => None,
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
            #[cfg(unix)]
            Stream::Unix(stream) => stream.shutdown(Shutdown::Write),
        }
    }

    fn shutdown_both(&self) -> io::Result<()> {
        match self {
            Stream::Tcp(stream) => stream.shutdown(Shutdown::Both),
            #[cfg(unix)]
            Stream::Unix(stream) => stream.shutdown(Shutdown::Both),
        }
    }

    #[cfg(unix)]
    fn raw_fd(&self) -> Option<std::os::fd::RawFd> {
        use std::os::fd::AsRawFd;
        match self {
            Stream::Tcp(stream) => Some(stream.as_raw_fd()),
            Stream::Unix(_) => None,
        }
    }
}

struct SocketEntry {
    stream: Option<Stream>,
    cancel: Cancel,
    refed: bool,
    tasks: Vec<u64>,
}

struct ServerEntry {
    listener: Option<Listener>,
    cancel: Cancel,
    refed: bool,
    tasks: Vec<u64>,
    #[cfg(unix)]
    path: Option<String>,
}

struct State {
    next_id: u64,
    sockets: HashMap<u64, SocketEntry>,
    servers: HashMap<u64, ServerEntry>,
}

impl State {
    fn new() -> Self {
        Self {
            next_id: 1,
            sockets: HashMap::new(),
            servers: HashMap::new(),
        }
    }

    fn allocate_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }

    fn clear(&mut self) {
        self.sockets.clear();
        self.servers.clear();
        self.next_id = 1;
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::new());
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    STATE.with(|state| state.borrow_mut().clear());

    let net = Object::new(ctx.clone())?;
    net.set("_createSocket", js_create_socket)?;
    net.set("_connect", js_connect)?;
    net.set("_connectPath", js_connect_path)?;
    net.set("_read", js_read)?;
    net.set("_write", js_write)?;
    net.set("_shutdown", js_shutdown)?;
    net.set("_destroy", js_destroy)?;
    net.set("_setNoDelay", js_set_no_delay)?;
    net.set("_setKeepAlive", js_set_keep_alive)?;
    net.set("_setRef", js_set_ref)?;
    net.set("_hasRef", js_has_ref)?;
    net.set("_createServer", js_create_server)?;
    net.set("_bind", js_bind)?;
    net.set("_bindPath", js_bind_path)?;
    net.set("_accept", js_accept)?;
    net.set("_closeServer", js_close_server)?;
    net.set("_isIP", js_is_ip)?;
    njs.set("net", net)?;
    Ok(())
}

#[rquickjs::function]
pub fn create_socket() -> f64 {
    let id = STATE.with(|state| {
        let mut state = state.borrow_mut();
        let id = state.allocate_id();
        state.sockets.insert(
            id,
            SocketEntry {
                stream: None,
                cancel: Cancel::new(),
                refed: true,
                tasks: Vec::new(),
            },
        );
        id
    });
    id as f64
}

/// Registers an already-connected TCP stream under a new node:net handle.
/// Used by `node:http`/`node:https` when an HTTP connection is upgraded to a
/// raw duplex socket.
pub(crate) fn adopt_tcp_stream(stream: TcpStream) -> u64 {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let id = state.allocate_id();
        state.sockets.insert(
            id,
            SocketEntry {
                stream: Some(Stream::Tcp(stream)),
                cancel: Cancel::new(),
                refed: true,
                tasks: Vec::new(),
            },
        );
        id
    })
}

#[cfg(test)]
pub(crate) fn destroy_adopted_socket(id: u64) {
    remove_socket(id);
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
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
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

    let (cancel, refed) = STATE.with(|state| -> Result<(Cancel, bool)> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.stream.is_some() {
            return Err(Exception::throw_type(&ctx, "socket is already connected"));
        }
        Ok((entry.cancel.clone(), entry.refed))
    })?;

    let host_for_error = host.clone();
    let future = async move {
        let resolved = cancellable(&cancel, async_net::resolve((host.clone(), port))).await;
        let addresses = match resolved {
            None => return closed_delivery("connect", "Socket has been destroyed", None),
            Some(Err(error)) => {
                remove_socket(id);
                return io_error_delivery(error, "getaddrinfo", Some(host_for_error), Some(port));
            }
            Some(Ok(addresses)) => addresses,
        };
        let addresses: Vec<SocketAddr> = addresses
            .into_iter()
            .filter(|address| match family {
                4 => address.is_ipv4(),
                6 => address.is_ipv6(),
                _ => true,
            })
            .collect();
        if addresses.is_empty() {
            remove_socket(id);
            return error_delivery(
                "EAI_ADDRFAMILY",
                format!("no address of family {family} for {host}"),
                "getaddrinfo",
                Some(host),
                Some(port),
                None,
            );
        }

        let mut last_error = None;
        for address in addresses {
            let local = match local_ip {
                Some(ip) => Some(SocketAddr::new(ip, local_port)),
                None if local_port != 0 => {
                    let ip = if address.is_ipv4() {
                        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
                    } else {
                        IpAddr::V6(Ipv6Addr::UNSPECIFIED)
                    };
                    Some(SocketAddr::new(ip, local_port))
                }
                None => None,
            };
            match cancellable(&cancel, connect_one(address, local)).await {
                None => {
                    remove_socket(id);
                    return closed_delivery("connect", "Socket has been destroyed", None);
                }
                Some(Ok(stream)) => {
                    let stream = Stream::Tcp(stream);
                    let info = stream.info();
                    let stored = STATE.with(|state| {
                        let mut state = state.borrow_mut();
                        match state.sockets.get_mut(&id) {
                            Some(entry) => {
                                entry.stream = Some(stream);
                                true
                            }
                            None => false,
                        }
                    });
                    if stored {
                        return socket_info_delivery(info);
                    }
                    return closed_delivery("connect", "Socket has been destroyed", info.remote);
                }
                Some(Err(error)) => last_error = Some(error),
            }
        }
        remove_socket(id);
        io_error_delivery(
            last_error.unwrap_or_else(|| io::Error::other("connection failed")),
            "connect",
            Some(host),
            Some(port),
        )
    };
    schedule_socket(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn connect_path<'js>(
    ctx: Ctx<'js>,
    id: f64,
    path: String,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    if path.is_empty() || path.as_bytes().contains(&0) {
        return Err(Exception::throw_type(
            &ctx,
            "Unix socket path must be a non-empty string without null bytes",
        ));
    }
    let (cancel, refed) = STATE.with(|state| -> Result<(Cancel, bool)> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.stream.is_some() {
            return Err(Exception::throw_type(&ctx, "socket is already connected"));
        }
        Ok((entry.cancel.clone(), entry.refed))
    })?;

    let error_path = path.clone();
    let future = async move {
        #[cfg(unix)]
        {
            match cancellable(&cancel, UnixStream::connect(path)).await {
                None => closed_delivery("connect", "Socket has been destroyed", None),
                Some(Err(error)) => {
                    remove_socket(id);
                    io_error_delivery(error, "connect", Some(error_path), None)
                }
                Some(Ok(stream)) => {
                    let stream = Stream::Unix(stream);
                    let info = stream.info();
                    let stored = STATE.with(|state| {
                        let mut state = state.borrow_mut();
                        match state.sockets.get_mut(&id) {
                            Some(entry) => {
                                entry.stream = Some(stream);
                                true
                            }
                            None => false,
                        }
                    });
                    if stored {
                        socket_info_delivery(info)
                    } else {
                        closed_delivery("connect", "Socket has been destroyed", None)
                    }
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = (cancel, id);
            error_delivery(
                "ERR_NANOJS_UNSUPPORTED",
                "Unix domain sockets are only supported on Unix".to_string(),
                "connect",
                Some(error_path),
                None,
                None,
            )
        }
    };
    schedule_socket(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn read<'js>(
    ctx: Ctx<'js>,
    id: f64,
    max_bytes: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    let limit = read_limit(max_bytes);
    let (stream, cancel, refed) = STATE.with(|state| -> Result<(Stream, Cancel, bool)> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let stream = entry
            .stream
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "socket is not connected"))?;
        Ok((stream, entry.cancel.clone(), entry.refed))
    })?;

    let future = async move {
        let info = stream.info();
        let mut stream = stream;
        let mut buffer = vec![0u8; limit];
        let read = async {
            match &mut stream {
                Stream::Tcp(tcp) => tcp.read(&mut buffer).await,
                #[cfg(unix)]
                Stream::Unix(unix) => unix.read(&mut buffer).await,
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
    schedule_socket(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn write<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: TypedArray<'js, u8>,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    let bytes = super::copy_typed_bytes(&data);
    let (stream, cancel, refed) = STATE.with(|state| -> Result<(Stream, Cancel, bool)> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let stream = entry
            .stream
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "socket is not connected"))?;
        Ok((stream, entry.cancel.clone(), entry.refed))
    })?;

    let future = async move {
        let info = stream.info();
        let mut stream = stream;
        let written = async {
            match &mut stream {
                Stream::Tcp(tcp) => tcp.write_all(&bytes).await,
                #[cfg(unix)]
                Stream::Unix(unix) => unix.write_all(&bytes).await,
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
    schedule_socket(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn shutdown<'js>(ctx: Ctx<'js>, id: f64) -> Result<()> {
    let Some(id) = numeric_id(id) else {
        return Ok(());
    };
    let stream = STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.clone())
    });
    if let Some(stream) = stream {
        match stream.shutdown_write() {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotConnected => {}
            Err(error) => {
                return Err(Exception::throw_message(
                    &ctx,
                    &format!("socket shutdown failed: {error}"),
                ));
            }
        }
    }
    Ok(())
}

#[rquickjs::function]
pub fn destroy(id: f64) {
    let Some(id) = numeric_id(id) else {
        return;
    };
    remove_socket(id);
}

#[rquickjs::function]
pub fn set_no_delay<'js>(ctx: Ctx<'js>, id: f64, no_delay: bool) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    let stream = STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.clone())
    });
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
) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    let stream = STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.clone())
    });
    #[cfg(unix)]
    if let Some(stream) = stream {
        if let Some(fd) = stream.raw_fd() {
            set_keepalive_fd(fd, enable, initial_delay_ms).map_err(|error| {
                Exception::throw_message(&ctx, &format!("setKeepAlive failed: {error}"))
            })?;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (ctx, enable, initial_delay_ms, stream);
    }
    Ok(())
}

#[rquickjs::function]
pub fn set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> Result<()> {
    let Some(id) = numeric_id(id) else {
        return Ok(());
    };
    let tasks = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if let Some(entry) = state.sockets.get_mut(&id) {
            entry.refed = refed;
            return entry.tasks.clone();
        }
        if let Some(entry) = state.servers.get_mut(&id) {
            entry.refed = refed;
            return entry.tasks.clone();
        }
        Vec::new()
    });
    if tasks.is_empty() {
        return Ok(());
    }
    let shared = super::shared(&ctx)?;
    let mut event_loop = shared.event_loop.borrow_mut();
    for task in tasks {
        event_loop.set_task_ref(task, refed);
    }
    Ok(())
}

#[rquickjs::function]
pub fn has_ref(id: f64) -> bool {
    let Some(id) = numeric_id(id) else {
        return false;
    };
    STATE.with(|state| {
        let state = state.borrow();
        if let Some(entry) = state.sockets.get(&id) {
            return entry.refed;
        }
        if let Some(entry) = state.servers.get(&id) {
            return entry.refed;
        }
        false
    })
}

#[rquickjs::function]
pub fn create_server() -> f64 {
    let id = STATE.with(|state| {
        let mut state = state.borrow_mut();
        let id = state.allocate_id();
        state.servers.insert(
            id,
            ServerEntry {
                listener: None,
                cancel: Cancel::new(),
                refed: true,
                tasks: Vec::new(),
                #[cfg(unix)]
                path: None,
            },
        );
        id
    });
    id as f64
}

#[rquickjs::function]
pub fn bind<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    host: String,
    port: f64,
    backlog: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let server_id = parse_server_id(&ctx, server_id)?;
    let port = port_number(&ctx, port)?;
    if !backlog.is_finite() || backlog < 0.0 || backlog.fract() != 0.0 {
        return Err(Exception::throw_type(
            &ctx,
            "backlog must be a non-negative integer",
        ));
    }
    let (cancel, refed) = STATE.with(|state| -> Result<(Cancel, bool)> {
        let state = state.borrow();
        let entry = state
            .servers
            .get(&server_id)
            .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
        if entry.listener.is_some() {
            return Err(Exception::throw_type(&ctx, "server is already listening"));
        }
        Ok((entry.cancel.clone(), entry.refed))
    })?;

    let address = host.clone();
    let future = async move {
        match cancellable(&cancel, TcpListener::bind((host, port))).await {
            None => server_closed_delivery("listen", None, None),
            Some(Err(error)) => {
                remove_server(server_id);
                io_error_delivery(error, "listen", Some(address), Some(port))
            }
            Some(Ok(listener)) => {
                let local = match listener.local_addr() {
                    Ok(local) => local,
                    Err(error) => {
                        return io_error_delivery(error, "listen", Some(address), Some(port));
                    }
                };
                let stored = STATE.with(|state| {
                    let mut state = state.borrow_mut();
                    match state.servers.get_mut(&server_id) {
                        Some(entry) => {
                            entry.listener = Some(Listener::Tcp(listener));
                            true
                        }
                        None => false,
                    }
                });
                if stored {
                    bound_delivery(local)
                } else {
                    server_closed_delivery("listen", Some(local), None)
                }
            }
        }
    };
    schedule_server(&ctx, server_id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn bind_path<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    path: String,
    _backlog: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let server_id = parse_server_id(&ctx, server_id)?;
    if path.is_empty() || path.as_bytes().contains(&0) {
        return Err(Exception::throw_type(
            &ctx,
            "Unix socket path must be a non-empty string without null bytes",
        ));
    }
    let (cancel, refed) = STATE.with(|state| -> Result<(Cancel, bool)> {
        let state = state.borrow();
        let entry = state
            .servers
            .get(&server_id)
            .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
        if entry.listener.is_some() {
            return Err(Exception::throw_type(&ctx, "server is already listening"));
        }
        Ok((entry.cancel.clone(), entry.refed))
    })?;

    let future = async move {
        let _ = &cancel;
        #[cfg(unix)]
        {
            let error_path = path.clone();
            match UnixListener::bind(&path) {
                Err(error) => {
                    remove_server(server_id);
                    io_error_delivery(error, "listen", Some(error_path), None)
                }
                Ok(listener) => {
                    let stored = STATE.with(|state| {
                        let mut state = state.borrow_mut();
                        match state.servers.get_mut(&server_id) {
                            Some(entry) => {
                                entry.listener = Some(Listener::Unix(listener));
                                entry.path = Some(path.clone());
                                true
                            }
                            None => false,
                        }
                    });
                    if stored {
                        bound_path_delivery(path)
                    } else {
                        let _ = std::fs::remove_file(&path);
                        server_closed_delivery("listen", None, Some(path))
                    }
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = (cancel, server_id);
            error_delivery(
                "ERR_NANOJS_UNSUPPORTED",
                "Unix domain sockets are only supported on Unix".to_string(),
                "listen",
                Some(path),
                None,
                None,
            )
        }
    };
    schedule_server(&ctx, server_id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn accept<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let server_id = parse_server_id(&ctx, server_id)?;
    let (listener, cancel, refed) = STATE.with(|state| -> Result<(Listener, Cancel, bool)> {
        let state = state.borrow();
        let entry = state
            .servers
            .get(&server_id)
            .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
        let listener = entry
            .listener
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "server is not listening"))?;
        Ok((listener, entry.cancel.clone(), entry.refed))
    })?;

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
                        match store_accepted(server_id, Stream::Tcp(stream)) {
                            Some(socket_id) => accepted_delivery(socket_id, info),
                            None => server_closed_delivery("accept", Some(local), None),
                        }
                    }
                }
            }
            #[cfg(unix)]
            Listener::Unix(listener) => {
                let local_path = listener.local_addr().ok().and_then(|address| {
                    address
                        .as_pathname()
                        .map(|path| path.to_string_lossy().into_owned())
                });
                match cancellable(&cancel, listener.accept()).await {
                    None => server_closed_delivery("accept", None, local_path),
                    Some(Err(error)) => io_error_delivery(error, "accept", local_path, None),
                    Some(Ok((stream, _remote))) => {
                        match store_accepted(server_id, Stream::Unix(stream)) {
                            Some(socket_id) => accepted_delivery(socket_id, SocketInfo::default()),
                            None => server_closed_delivery("accept", None, local_path),
                        }
                    }
                }
            }
        }
    };
    schedule_server(&ctx, server_id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn close_server(server_id: f64) {
    let Some(server_id) = numeric_id(server_id) else {
        return;
    };
    remove_server(server_id);
}

#[rquickjs::function]
pub fn is_ip(value: String) -> i32 {
    match IpAddr::from_str(&value) {
        Ok(IpAddr::V4(_)) => 4,
        Ok(IpAddr::V6(_)) => 6,
        Err(_) => 0,
    }
}

fn store_accepted(server_id: u64, stream: Stream) -> Option<u64> {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if !state.servers.contains_key(&server_id) {
            let _ = stream.shutdown_both();
            return None;
        }
        let socket_id = state.allocate_id();
        state.sockets.insert(
            socket_id,
            SocketEntry {
                stream: Some(stream),
                cancel: Cancel::new(),
                refed: true,
                tasks: Vec::new(),
            },
        );
        Some(socket_id)
    })
}

fn schedule_socket<'js, F>(
    ctx: &Ctx<'js>,
    id: u64,
    refed: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
    future: F,
) -> Result<()>
where
    F: Future<Output = TaskDelivery> + 'static,
{
    let shared = super::shared(ctx)?;
    let task = shared
        .event_loop
        .borrow_mut()
        .spawn_task_with_ref(ctx, resolve, reject, future, refed)?;
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
            let event_loop = shared.event_loop.borrow();
            entry.tasks.retain(|task| event_loop.has_task(*task));
            entry.tasks.push(task);
        }
    });
    Ok(())
}

fn schedule_server<'js, F>(
    ctx: &Ctx<'js>,
    id: u64,
    refed: bool,
    resolve: Function<'js>,
    reject: Function<'js>,
    future: F,
) -> Result<()>
where
    F: Future<Output = TaskDelivery> + 'static,
{
    let shared = super::shared(ctx)?;
    let task = shared
        .event_loop
        .borrow_mut()
        .spawn_task_with_ref(ctx, resolve, reject, future, refed)?;
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().servers.get_mut(&id) {
            let event_loop = shared.event_loop.borrow();
            entry.tasks.retain(|task| event_loop.has_task(*task));
            entry.tasks.push(task);
        }
    });
    Ok(())
}

async fn connect_one(address: SocketAddr, local: Option<SocketAddr>) -> io::Result<TcpStream> {
    match local {
        Some(local) => connect_bound(address, local).await,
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

#[cfg(unix)]
fn sockaddr_storage(address: SocketAddr) -> (libc::sockaddr_storage, libc::socklen_t) {
    unsafe {
        let mut storage: libc::sockaddr_storage = std::mem::zeroed();
        match address {
            SocketAddr::V4(address) => {
                let raw =
                    &mut *(&mut storage as *mut libc::sockaddr_storage as *mut libc::sockaddr_in);
                raw.sin_family = libc::AF_INET as libc::sa_family_t;
                raw.sin_port = address.port().to_be();
                raw.sin_addr.s_addr = u32::from_ne_bytes(address.ip().octets());
                (
                    storage,
                    std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
                )
            }
            SocketAddr::V6(address) => {
                let raw =
                    &mut *(&mut storage as *mut libc::sockaddr_storage as *mut libc::sockaddr_in6);
                raw.sin6_family = libc::AF_INET6 as libc::sa_family_t;
                raw.sin6_port = address.port().to_be();
                raw.sin6_flowinfo = address.flowinfo();
                raw.sin6_addr.s6_addr = address.ip().octets();
                raw.sin6_scope_id = address.scope_id();
                (
                    storage,
                    std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t,
                )
            }
        }
    }
}

#[cfg(not(unix))]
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
    let closed = Box::pin(cancel.rx.recv());
    match select(future, closed).await {
        Either::Left((value, _)) => Some(value),
        Either::Right((_, _)) => None,
    }
}

fn remove_socket(id: u64) {
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().sockets.remove(&id) {
            if let Some(stream) = entry.stream {
                let _ = stream.shutdown_both();
            }
            entry.cancel.close();
        }
    });
}

fn remove_server(id: u64) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if let Some(entry) = state.servers.remove(&id) {
            entry.cancel.close();
            #[cfg(unix)]
            if let Some(path) = entry.path {
                let _ = std::fs::remove_file(path);
            }
        }
    });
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
    let message = error.to_string();
    let errno = error.raw_os_error();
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
    use io::ErrorKind::*;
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
