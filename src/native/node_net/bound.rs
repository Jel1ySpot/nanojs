use super::*;
use crate::native::state;
use rustix::net::{self, AddressFamily, SocketAddrUnix, SocketType};
use std::os::fd::{AsRawFd, OwnedFd};

pub(crate) struct Bound {
    pub(super) fd: OwnedFd,
    path: Option<String>,
}
impl Drop for Bound {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            if !path.starts_with('\0') {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}
pub(in crate::native) fn unix_address(path: &str) -> io::Result<SocketAddrUnix> {
    #[cfg(target_os = "linux")]
    if let Some(name) = path.strip_prefix('\0') {
        return Ok(SocketAddrUnix::new_abstract_name(name.as_bytes())?);
    }
    Ok(SocketAddrUnix::new(path)?)
}
fn reserve(
    host: &str,
    port: u16,
    path: Option<String>,
    ipv6: bool,
    reuse: bool,
) -> io::Result<Bound> {
    let ip = endpoint(host, port, 0).ok_or(io::ErrorKind::InvalidInput)?;
    let family = if path.is_some() {
        AddressFamily::UNIX
    } else if ip.is_ipv4() {
        AddressFamily::INET
    } else {
        AddressFamily::INET6
    };
    let fd = net::socket(family, SocketType::STREAM, None)?;
    rustix::io::fcntl_setfd(&fd, rustix::io::FdFlags::CLOEXEC)?;
    if let Some(path) = &path {
        net::bind(&fd, &unix_address(path)?)?;
    } else {
        net::sockopt::set_socket_reuseaddr(&fd, true)?;
        if ipv6 {
            net::sockopt::set_ipv6_v6only(&fd, true)?;
        }
        if reuse {
            crate::native::node_cluster::reuse_port(&fd)?;
        }
        net::bind(&fd, &ip)?;
    }
    Ok(Bound { fd, path })
}
fn store<'js>(ctx: &Ctx<'js>, bound: Bound) -> Result<Object<'js>> {
    let record = Object::new(ctx.clone())?;
    if let Some(path) = &bound.path {
        record.set("address", path.as_str())?;
    } else {
        let fd = bound
            .fd
            .try_clone()
            .map_err(|err| Exception::throw_message(ctx, &err.to_string()))?;
        let address = std::net::TcpStream::from(fd)
            .local_addr()
            .map_err(|err| Exception::throw_message(ctx, &err.to_string()))?;
        record.set("address", display_ip(address))?;
        record.set("family", family(address))?;
        record.set("port", address.port())?;
    }
    record.set("fd", bound.fd.as_raw_fd())?;
    let id = state::<RefCell<State>>(ctx).borrow_mut().bound.add(bound);
    record.set("id", id)?;
    Ok(record)
}
#[rquickjs::function]
pub(super) fn reserve_socket<'js>(
    ctx: Ctx<'js>,
    host: String,
    port: u16,
    path: Option<String>,
    ipv6: bool,
    reuse: bool,
) -> Result<Object<'js>> {
    match reserve(&host, port, path, ipv6, reuse) {
        Ok(bound) => store(&ctx, bound),
        Err(err) => {
            let code = match err.raw_os_error() {
                Some(libc::ENOENT) => "EACCES",
                Some(libc::ENAMETOOLONG) => "EINVAL",
                _ => error_code(&err),
            };
            let error = Object::new(ctx.clone())?;
            error.set("code", code)?;
            error.set("message", format!("bind {code}"))?;
            error.set("syscall", "bind")?;
            Ok(error)
        }
    }
}
#[rquickjs::function]
pub(super) fn release_bound(ctx: Ctx<'_>, id: u64) {
    state::<RefCell<State>>(&ctx).borrow_mut().bound.remove(&id);
}
pub(crate) fn duplicate_bound(ctx: &Ctx, id: u64) -> Result<OwnedFd> {
    let state = state::<RefCell<State>>(ctx);
    let state = state.borrow();
    let bound = state
        .bound
        .get(&id)
        .ok_or_else(|| Exception::throw_type(ctx, "Missing bound socket"))?;
    bound
        .fd
        .try_clone()
        .map_err(|e| Exception::throw_message(ctx, &e.to_string()))
}
fn take(ctx: &Ctx, id: u64) -> Result<Bound> {
    state::<RefCell<State>>(ctx)
        .borrow_mut()
        .bound
        .remove(&id)
        .ok_or_else(|| Exception::throw_type(ctx, "socket already adopted"))
}
#[rquickjs::function]
pub(super) fn adopt_listener<'js>(
    ctx: Ctx<'js>,
    id: u64,
    reserved: u64,
    backlog: i32,
) -> Result<()> {
    let mut bound = take(&ctx, reserved)?;
    let listen = || -> io::Result<Listener> {
        net::listen(&bound.fd, backlog)?;
        let fd = bound.fd.try_clone()?;
        if bound.path.is_some() {
            Ok(Listener::Pipe(PipeListener::Local(
                async_net::unix::UnixListener::try_from(fd)?,
            )))
        } else {
            Ok(Listener::Tcp(ServerListener::Local(
                async_net::TcpListener::try_from(fd)?,
            )))
        }
    };
    let listener = listen().map_err(|err| Exception::throw_message(&ctx, &err.to_string()))?;
    let state = state::<RefCell<State>>(&ctx);
    let mut state = state.borrow_mut();
    let entry = state
        .servers
        .get_mut(&id)
        .ok_or_else(|| Exception::throw_type(&ctx, "server has closed"))?;
    entry.listener = Some(listener);
    entry.path = bound.path.take().filter(|name| !name.starts_with('\0'));
    Ok(())
}
#[rquickjs::function]
pub(super) fn adopt_client(ctx: Ctx<'_>, id: u64, reserved: u64) -> Result<()> {
    let bound = take(&ctx, reserved)?;
    state::<RefCell<State>>(&ctx)
        .borrow_mut()
        .clients
        .insert(id, bound);
    Ok(())
}

async fn connect_fd(fd: &OwnedFd, target: &impl net::addr::SocketAddrArg) -> io::Result<OwnedFd> {
    let io = async_io::Async::new(fd.try_clone()?)?;
    match net::connect(fd, target) {
        Ok(()) | Err(rustix::io::Errno::INPROGRESS) => {}
        Err(err) => return Err(err.into()),
    }
    io.writable().await?;
    let result = io.into_inner()?;
    net::sockopt::socket_error(&result)??;
    Ok(result)
}
pub(super) async fn connect_tcp(bound: Bound, address: SocketAddr) -> io::Result<TcpStream> {
    TcpStream::try_from(connect_fd(&bound.fd, &address).await?)
}
pub(super) async fn connect_pipe(bound: Option<Bound>, path: String) -> io::Result<UnixStream> {
    if bound.is_none() && !path.starts_with('\0') {
        return UnixStream::connect(path).await;
    }
    let target = unix_address(&path)?;
    let owner = match bound {
        Some(bound) => bound,
        None => Bound {
            fd: net::socket(AddressFamily::UNIX, SocketType::STREAM, None)?,
            path: None,
        },
    };
    UnixStream::try_from(connect_fd(&owner.fd, &target).await?)
}

pub(crate) enum Moved {
    Bound(Bound),
    Server(OwnedFd),
    Socket(OwnedFd),
}
pub(crate) fn take_handle(ctx: &Ctx, kind: &str, id: u64) -> Result<Moved> {
    match kind {
        "bound" => take(ctx, id).map(Moved::Bound),
        "server" => {
            let fd = duplicate_socket(ctx, id, true)?;
            remove_server(&state::<RefCell<State>>(ctx), id);
            Ok(Moved::Server(fd))
        }
        "socket" => {
            let fd = duplicate_socket(ctx, id, false)?;
            if let Some(entry) = state::<RefCell<State>>(ctx)
                .borrow_mut()
                .sockets
                .remove(&id)
            {
                entry.cancel.close();
            }
            Ok(Moved::Socket(fd))
        }
        _ => Err(Exception::throw_type(ctx, "invalid handle type")),
    }
}
pub(crate) fn received<'js>(ctx: &Ctx<'js>, moved: Moved) -> Result<Object<'js>> {
    let (kind, info) = match moved {
        Moved::Bound(bound) => ("bound", store(ctx, bound)?),
        Moved::Server(fd) => {
            let obj = Object::new(ctx.clone())?;
            let bound = Bound { fd, path: None };
            obj.set("reservation", store(ctx, bound)?)?;
            ("server", obj)
        }
        Moved::Socket(fd) => {
            let tcp = TcpStream::try_from(fd)
                .map_err(|e| Exception::throw_message(ctx, &e.to_string()))?;
            let stream = Stream::Tcp(tcp);
            let info = socket_info_value(ctx, &stream.info())?;
            info.set("handle", adopt_stream(ctx, stream))?;
            ("socket", info)
        }
    };
    info.set("kind", kind)?;
    Ok(info)
}
#[rquickjs::function]
pub(super) fn receive_server<'js>(ctx: Ctx<'js>, child: Option<f64>) -> Result<Object<'js>> {
    let fd = crate::native::node_child_process::received_socket(&ctx, child)?;
    received(&ctx, Moved::Server(fd))
}
