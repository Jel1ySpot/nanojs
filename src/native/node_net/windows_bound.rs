//! Windows TCP reservations and adoption of sockets received over IPC.
use super::*;
use crate::native::{state, windows::net};
use std::os::windows::io::{AsRawSocket, AsSocket, OwnedSocket};

pub(crate) type Bound = std::net::TcpStream;

fn store<'js>(ctx: &Ctx<'js>, bound: Bound) -> Result<Object<'js>> {
    let address = bound
        .local_addr()
        .map_err(|e| Exception::throw_message(ctx, error_code(&e)))?;
    let record = Object::new(ctx.clone())?;
    record.set("address", display_ip(address))?;
    record.set("family", family(address))?;
    record.set("port", address.port())?;
    record.set("fd", bound.as_raw_socket() as u64)?;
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
    if path.is_some() || reuse {
        return Err(crate::native::node_child_process::throw_with_code(
            &ctx,
            "ENOTSUP",
            "Windows TCP reservations do not support paths or reusePort",
        ));
    }
    match net::reserve_tcp(address, ipv6, reuse) {
        Ok(socket) => store(&ctx, socket.into()),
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
    let object = Object::new(ctx.clone())?;
    object.set("reservation", store(&ctx, fd.into())?)?;
    Ok(object)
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
    let socket = socket2::Socket::from(take(&ctx, reserved)?);
    socket
        .listen(if backlog > 0 { backlog } else { 511 })
        .map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
    let listener = async_net::TcpListener::try_from(std::net::TcpListener::from(socket))
        .map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
    let state = state::<RefCell<State>>(&ctx);
    let mut state = state.borrow_mut();
    let entry = state
        .servers
        .get_mut(&id)
        .ok_or_else(|| Exception::throw_type(&ctx, "server has closed"))?;
    entry.listener = Some(Listener::Tcp(ServerListener::Local(listener)));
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

pub(super) async fn connect_tcp(bound: Bound, address: SocketAddr) -> io::Result<TcpStream> {
    net::connect_socket(bound.into(), address).await
}
