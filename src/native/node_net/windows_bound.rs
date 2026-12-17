//! Windows TCP reservations and adoption of sockets received over IPC.
use super::*;
use crate::native::{state, windows::net};
use std::os::windows::io::{AsRawSocket, AsSocket, OwnedSocket};

pub(crate) enum Bound {
    Tcp(std::net::TcpStream),
    Pipe(String, PipeListener),
}
pub(super) fn from_socket(socket: OwnedSocket) -> Bound {
    Bound::Tcp(socket.into())
}

pub(super) fn store<'js>(ctx: &Ctx<'js>, bound: Bound) -> Result<Object<'js>> {
    let record = Object::new(ctx.clone())?;
    match &bound {
        Bound::Pipe(path, listener) => {
            record.set("address", path.as_str())?;
            record.set("fd", listener.raw_handle() as u64)?;
        }
        Bound::Tcp(bound) => {
            let address = bound
                .local_addr()
                .map_err(|e| Exception::throw_message(ctx, error_code(&e)))?;
            record.set("address", display_ip(address))?;
            record.set("family", family(address))?;
            record.set("port", address.port())?;
            record.set("fd", bound.as_raw_socket() as u64)?;
        }
    }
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
    let address = endpoint(&host, port, 0)
        .ok_or_else(|| Exception::throw_type(&ctx, "invalid TCP address"))?;
    let bound = if let Some(path) = path {
        PipeListener::bind(path.clone()).map(|listener| Bound::Pipe(path, listener))
    } else {
        net::reserve_tcp(address, ipv6, reuse).map(|socket| Bound::Tcp(socket.into()))
    };
    match bound {
        Ok(bound) => store(&ctx, bound),
        Err(error) => {
            let code = error_code(&error);
            let object = Object::new(ctx.clone())?;
            object.set("code", code)?;
            object.set("message", format!("bind {code}"))?;
            object.set("syscall", "bind")?;
            Ok(object)
        }
    }
}
#[rquickjs::function]
pub(super) fn receive_server<'js>(ctx: Ctx<'js>, child: Option<f64>) -> Result<Object<'js>> {
    let fd = crate::native::node_child_process::received_socket(&ctx, child)?;
    transfer::received(&ctx, transfer::Moved::Server(fd))
}
#[rquickjs::function]
pub(super) fn release_bound(ctx: Ctx<'_>, id: u64) {
    state::<RefCell<State>>(&ctx).borrow_mut().bound.remove(&id);
}
pub(crate) fn duplicate_bound(ctx: &Ctx, id: u64) -> Result<OwnedSocket> {
    let state = state::<RefCell<State>>(ctx);
    let state = state.borrow();
    let socket = state
        .bound
        .get(&id)
        .ok_or_else(|| Exception::throw_type(ctx, "Missing bound socket"))?;
    let Bound::Tcp(socket) = socket else {
        return Err(Exception::throw_type(
            ctx,
            "Only TCP sockets can be transferred",
        ));
    };
    socket
        .as_socket()
        .try_clone_to_owned()
        .map_err(|e| Exception::throw_message(ctx, error_code(&e)))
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
    let (listener, path) = match take(&ctx, reserved)? {
        Bound::Pipe(path, pipe) => (Listener::Pipe(pipe), Some(path)),
        Bound::Tcp(tcp) => {
            let socket = socket2::Socket::from(tcp);
            socket
                .listen(if backlog > 0 { backlog } else { 511 })
                .map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
            let listener = async_net::TcpListener::try_from(std::net::TcpListener::from(socket))
                .map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
            (Listener::Tcp(ServerListener::Local(listener)), None)
        }
    };
    let state = state::<RefCell<State>>(&ctx);
    let mut state = state.borrow_mut();
    let entry = state
        .servers
        .get_mut(&id)
        .ok_or_else(|| Exception::throw_type(&ctx, "server has closed"))?;
    entry.listener = Some(listener);
    entry.path = path;
    Ok(())
}
#[rquickjs::function]
pub(super) fn adopt_client(ctx: Ctx<'_>, id: u64, reserved: u64) -> Result<()> {
    let bound = take(&ctx, reserved)?;
    if matches!(bound, Bound::Pipe(..)) {
        return Err(crate::native::node_child_process::throw_with_code(
            &ctx,
            "ENOTSUP",
            "Windows does not bind client pipe paths",
        ));
    }
    state::<RefCell<State>>(&ctx)
        .borrow_mut()
        .clients
        .insert(id, bound);
    Ok(())
}

pub(super) async fn connect_tcp(bound: Bound, address: SocketAddr) -> io::Result<TcpStream> {
    let Bound::Tcp(tcp) = bound else {
        return Err(io::ErrorKind::Unsupported.into());
    };
    net::connect_socket(tcp.into(), address).await
}
