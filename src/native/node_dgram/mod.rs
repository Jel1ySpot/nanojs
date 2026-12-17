//! UDP socket bridge for `node:dgram`.
//!
//! The native layer owns one `async-net` [`UdpSocket`] per bound JS handle.
//! Datagrams are received one at a time; a zero-length datagram is a normal
//! message, never EOF. Every async operation settles a JS callback with an
//! owned payload, and cancellation is a closed `async-channel` so `close()`
//! wakes pending bind/send/recv/connect futures.
//!
//! A handle is created unbound. `bind()` takes a resolved address, creates
//! and binds the OS socket itself (so `reuseAddr`, `ipv6Only`, and the socket
//! buffer sizes are applied before `bind(2)`), and then atomically publishes
//! the socket to the handle. An operation that races with `close()` observes a
//! closed handle and rejects with `ERR_SOCKET_DGRAM_NOT_RUNNING` instead of
//! addressing a newer socket (handle ids are never reused).
//!
//! `unref()` affects pending receives. Bind, connect and send requests stay live.

mod multicast;
mod socket;
#[cfg(windows)]
mod windows;
use super::socket_addr::{display_ip, endpoint};
#[cfg(unix)]
use super::socket_addr::{scope_id, sockaddr_storage};
use multicast::{membership, set_interface, source_membership};
use socket::*;
use std::cell::RefCell;
use std::future::Future;
use std::io;
#[cfg(target_os = "linux")]
use std::net::SocketAddrV6;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;

use async_net::UdpSocket;
use futures_util::future::{select, Either};
use rquickjs::{Ctx, Exception, IntoJs, Object, Promise, Result, TypedArray};

use crate::engine::event_loop::TaskDelivery;

/// Largest datagram buffer used for one receive. UDP payloads cannot exceed
/// 65,507 bytes on IPv4, so this is a hard, fixed bound rather than a JS
/// supplied allocation size.
const RECV_LIMIT: usize = 64 * 1024;

use super::handle::{CancelToken as Cancel, HandleTable, HandleTasks};

#[derive(Clone, Copy)]
struct BindOptions {
    reuse_addr: bool,
    reuse_port: bool,
    ipv6_only: bool,
    recv_buffer_size: Option<u32>,
    send_buffer_size: Option<u32>,
}

struct SocketEntry {
    socket: Option<UdpSocket>,
    family: u8,
    cancel: Cancel,
    recv_cancel: Option<Cancel>,
    refed: bool,
    tasks: HandleTasks,
    connected: bool,
    options: BindOptions,
}

#[derive(Default)]
struct State {
    sockets: HandleTable<SocketEntry>,
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let dgram = Object::new(ctx.clone())?;
    dgram.set("_create", js_create)?;
    dgram.set("_receive", js_receive)?;
    dgram.set("_bind", js_bind)?;
    dgram.set("_bindSync", js_bind_sync)?;
    dgram.set("_trySend", js_try_send)?;
    dgram.set("_send", js_send)?;
    dgram.set("_recv", js_recv)?;
    dgram.set("_recvStop", js_recv_stop)?;
    dgram.set("_connect", js_connect)?;
    dgram.set("_connectSync", js_connect_sync)?;
    dgram.set("_disconnect", js_disconnect)?;
    dgram.set("_close", js_close)?;
    dgram.set("_setBroadcast", js_set_broadcast)?;
    dgram.set("_setTTL", js_set_ttl)?;
    dgram.set("_setMulticastTTL", js_set_multicast_ttl)?;
    dgram.set("_setMulticastLoopback", js_set_multicast_loopback)?;
    dgram.set("_addMembership", js_add_membership)?;
    dgram.set("_dropMembership", js_drop_membership)?;
    dgram.set("_setMulticastInterface", js_set_multicast_interface)?;
    dgram.set(
        "_addSourceSpecificMembership",
        js_add_source_specific_membership,
    )?;
    dgram.set(
        "_dropSourceSpecificMembership",
        js_drop_source_specific_membership,
    )?;
    dgram.set("_getRecvBufferSize", js_get_recv_buffer_size)?;
    dgram.set("_setRecvBufferSize", js_set_recv_buffer_size)?;
    dgram.set("_getSendBufferSize", js_get_send_buffer_size)?;
    dgram.set("_setSendBufferSize", js_set_send_buffer_size)?;
    dgram.set("_setRef", js_set_ref)?;
    Ok(dgram)
}

#[rquickjs::function]
pub fn create(
    ctx: Ctx<'_>,
    kind: String,
    reuse_addr: bool,
    reuse_port: bool,
    ipv6_only: bool,
    recv_buffer_size: f64,
    send_buffer_size: f64,
) -> Result<f64> {
    let state = super::state::<RefCell<State>>(&ctx);
    let family = match kind.as_str() {
        "udp4" => 4,
        "udp6" => 6,
        _ => {
            return Err(Exception::throw_type(
                &ctx,
                "socket type must be 'udp4' or 'udp6'",
            ))
        }
    };
    let options = BindOptions {
        reuse_addr,
        reuse_port,
        ipv6_only,
        recv_buffer_size: optional_buffer_size(&ctx, recv_buffer_size)?,
        send_buffer_size: optional_buffer_size(&ctx, send_buffer_size)?,
    };
    let id = {
        let mut state = state.borrow_mut();
        let id = state.sockets.allocate();
        state.sockets.insert(
            id,
            SocketEntry {
                socket: None,
                family,
                cancel: Cancel::new(),
                recv_cancel: None,
                refed: true,
                tasks: HandleTasks::default(),
                connected: false,
                options,
            },
        );
        id
    };
    Ok(id as f64)
}

#[rquickjs::function]
pub fn bind<'js>(
    ctx: Ctx<'js>,
    id: f64,
    address: String,
    port: f64,
    request: u64,
) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_id(&ctx, id)?;
    let port = bind_port(&ctx, port)?;
    if address.is_empty() {
        return Err(Exception::throw_type(
            &ctx,
            "bind address must not be empty",
        ));
    }
    let (cancel, family, options) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.socket.is_some() {
            return Err(Exception::throw_type(&ctx, "Socket is already bound"));
        }
        (entry.cancel.clone(), entry.family, entry.options)
    };

    let host = address;
    let shared = (request != 0).then(|| super::node_cluster::datagram(&ctx, request));
    let future = async move {
        if let Some(rx) = shared {
            return match cancellable(&cancel, rx.recv()).await {
                Some(Ok(Ok(socket))) => store_bound(&state, id, socket),
                Some(Ok(Err(error))) => io_error_delivery(error, "bind", Some(host), Some(port)),
                _ => closed_delivery("bind"),
            };
        }
        let Some(target) = endpoint(&host, port, family) else {
            return invalid_endpoint("bind", host, port);
        };
        match bind_socket(target, options) {
            Ok(socket) => store_bound(&state, id, socket),
            Err(error) => io_error_delivery(error, "bind", Some(host), Some(port)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn bind_sync<'js>(ctx: Ctx<'js>, id: f64, address: String, port: f64) -> Result<Object<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_id(&ctx, id)?;
    let port = bind_port(&ctx, port)?;
    let (family, options) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.socket.is_some() {
            return Err(Exception::throw_type(&ctx, "Socket is already bound"));
        }
        (entry.family, entry.options)
    };
    let Some(target) = endpoint(&address, port, family) else {
        return sync_error(
            &ctx,
            "EINVAL",
            format!("bind EINVAL {address}"),
            "bind",
            None,
        );
    };
    let socket = match bind_socket(target, options) {
        Ok(socket) => socket,
        Err(error) => return sync_io_error(&ctx, &error, "bind"),
    };
    let local = socket.local_addr().unwrap_or(target);
    let stored = {
        let mut state = state.borrow_mut();
        match state.sockets.get_mut(&id) {
            Some(entry) if entry.socket.is_none() => {
                entry.socket = Some(socket);
                true
            }
            _ => false,
        }
    };
    if !stored {
        return sync_error(
            &ctx,
            "ERR_SOCKET_DGRAM_NOT_RUNNING",
            "Not running".to_string(),
            "bind",
            None,
        );
    }
    sync_ok(&ctx, address_value(&ctx, local)?)
}

#[rquickjs::function]
fn try_send<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: TypedArray<'js, u8>,
    address: Option<String>,
    port: u16,
) -> Result<Object<'js>> {
    use futures_util::FutureExt;
    let socket = socket_of(&ctx, id)?;
    // The borrowed view cannot escape this single poll or re-enter JS.
    let bytes = unsafe { data.as_bytes() }.unwrap_or_default();
    let result = if let Some(host) = &address {
        let Some(target) = endpoint(host, port, socket_family(&ctx, id)?) else {
            return sync_io_error(&ctx, &io::Error::from(io::ErrorKind::InvalidInput), "send");
        };
        socket.send_to(bytes, target).now_or_never()
    } else {
        socket.send(bytes).now_or_never()
    };
    match result {
        None => sync_ok(&ctx, -1),
        Some(Ok(count)) => sync_ok(&ctx, count as u32),
        Some(Err(error)) => {
            let code = error_code(&error);
            let message = io_message("send", code, address.as_deref(), Some(port));
            let error = sync_error(&ctx, code, message, "send", error.raw_os_error())?;
            if let Some(host) = address {
                error.set("address", host)?;
                error.set("port", port)?;
            }
            Ok(error)
        }
    }
}

#[rquickjs::function]
pub fn send<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: TypedArray<'js, u8>,
    address: Option<String>,
    port: f64,
) -> Result<rquickjs::Object<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_id(&ctx, id)?;
    let bytes = super::copy_typed_bytes(&data);
    let (socket, cancel, family, connected) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry.socket.clone().ok_or_else(|| {
            Exception::throw_type(&ctx, "Socket is not bound; call bind() before send()")
        })?;
        (socket, entry.cancel.clone(), entry.family, entry.connected)
    };
    let target_port = if address.is_some() {
        target_port(&ctx, port)?
    } else {
        0
    };

    let size = bytes.len();
    let future = async move {
        let Some(host) = address else {
            if !connected {
                return error_delivery(
                    "ENOTCONN",
                    "Socket is not connected".to_string(),
                    "send",
                    None,
                    None,
                    None,
                );
            }
            return match cancellable(&cancel, socket.send(&bytes)).await {
                None => closed_delivery("send"),
                Some(Ok(count)) => bytes_delivery(count),
                Some(Err(error)) => io_error_delivery(error, "send", None, None),
            };
        };

        let Some(target) = endpoint(&host, target_port, family) else {
            return invalid_endpoint("send", host, target_port);
        };
        match cancellable(&cancel, socket.send_to(&bytes, target)).await {
            None => closed_delivery("send"),
            Some(Ok(count)) => bytes_delivery(count),
            Some(Err(error)) => io_error_delivery(error, "send", Some(host), Some(target_port)),
        }
    };
    // On Windows submit the send immediately, keeping completion delivery
    // asynchronous. Only a pending send still owns queued payload bytes.
    #[cfg(windows)]
    let (completion, queued) = {
        use futures_util::FutureExt;
        let mut future = Box::pin(future);
        match future.as_mut().now_or_never() {
            Some(delivery) => (
                super::promise::spawn_promise(&ctx, true, std::future::ready(delivery))?,
                0,
            ),
            None => (super::promise::spawn_promise(&ctx, true, future)?, size),
        }
    };
    #[cfg(not(windows))]
    let (completion, queued) = (super::promise::spawn_promise(&ctx, true, future)?, size);
    let request = rquickjs::Object::new(ctx.clone())?;
    request.set("completion", completion)?;
    request.set("queued", queued)?;
    Ok(request)
}

#[rquickjs::function]
pub fn recv<'js>(ctx: Ctx<'js>, id: f64, max_bytes: f64) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_id(&ctx, id)?;
    let limit = recv_limit(max_bytes);
    let (socket, refed) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry
            .socket
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "Socket is not bound"))?;
        (socket, entry.refed)
    };
    let cancel = Cancel::new();
    {
        if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
            entry.recv_cancel = Some(cancel.clone());
        }
    };

    let future = async move {
        let mut buffer = vec![0u8; limit];
        let result = cancellable(&cancel, socket.recv_from(&mut buffer)).await;
        {
            if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                entry.recv_cancel = None;
            }
        };
        match result {
            None => closed_delivery("recvfrom"),
            Some(Err(error)) => io_error_delivery(error, "recvfrom", None, None),
            Some(Ok((count, from))) => {
                buffer.truncate(count);
                message_delivery(buffer, from)
            }
        }
    };
    schedule(&ctx, id, refed, future)
}

#[rquickjs::function]
pub fn recv_stop(ctx: Ctx<'_>, id: f64) {
    let state = super::state::<RefCell<State>>(&ctx);
    let Some(id) = numeric_id(id) else {
        return;
    };
    {
        if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
            if let Some(cancel) = entry.recv_cancel.take() {
                cancel.close();
            }
        }
    };
}

#[rquickjs::function]
pub fn connect<'js>(ctx: Ctx<'js>, id: f64, address: String, port: f64) -> Result<Promise<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_id(&ctx, id)?;
    let port = target_port(&ctx, port)?;
    let (socket, cancel, family) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry
            .socket
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "Socket is not bound"))?;
        (socket, entry.cancel.clone(), entry.family)
    };

    let host = address;
    let future = async move {
        let Some(target) = endpoint(&host, port, family) else {
            return invalid_endpoint("connect", host, port);
        };
        match cancellable(&cancel, socket.connect(target)).await {
            None => closed_delivery("connect"),
            Some(Ok(())) => {
                let mut state = state.borrow_mut();
                let Some(entry) = state.sockets.get_mut(&id) else {
                    return closed_delivery("connect");
                };
                entry.connected = true;
                connected_delivery(&socket, target)
            }
            Some(Err(error)) => io_error_delivery(error, "connect", Some(host), Some(port)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[rquickjs::function]
pub fn connect_sync<'js>(
    ctx: Ctx<'js>,
    id: f64,
    address: String,
    port: f64,
) -> Result<Object<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let id = parse_id(&ctx, id)?;
    let port = target_port(&ctx, port)?;
    let (socket, family) = {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry
            .socket
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "Socket is not bound"))?;
        (socket, entry.family)
    };
    let Some(target) = endpoint(&address, port, family) else {
        return sync_error(
            &ctx,
            "EINVAL",
            format!("connect EINVAL {address}"),
            "connect",
            None,
        );
    };
    match connect_socket(&socket, target) {
        Ok(()) => {
            {
                if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                    entry.connected = true;
                }
            };
            sync_ok(&ctx, connected_value(&ctx, &socket, target)?)
        }
        Err(error) => sync_io_error(&ctx, &error, "connect"),
    }
}

#[rquickjs::function]
pub fn disconnect<'js>(ctx: Ctx<'js>, id: f64) -> Result<Object<'js>> {
    let state = super::state::<RefCell<State>>(&ctx);
    let Some(id) = numeric_id(id) else {
        return sync_error(&ctx, "EBADF", "Not running".to_string(), "disconnect", None);
    };
    let socket = {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    };
    let Some(socket) = socket else {
        return sync_error(&ctx, "EBADF", "Not running".to_string(), "disconnect", None);
    };
    match disconnect_socket(&socket) {
        Ok(()) => {
            {
                if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                    entry.connected = false;
                }
            };
            sync_ok(&ctx, ())
        }
        Err(error) => sync_io_error(&ctx, &error, "disconnect"),
    }
}

#[rquickjs::function]
pub fn close(ctx: Ctx<'_>, id: f64) {
    let state = super::state::<RefCell<State>>(&ctx);
    let Some(id) = numeric_id(id) else {
        return;
    };
    {
        if let Some(entry) = state.borrow_mut().sockets.remove(&id) {
            entry.cancel.close();
            if let Some(cancel) = entry.recv_cancel {
                cancel.close();
            }
        }
    };
}

#[rquickjs::function]
pub fn set_broadcast<'js>(ctx: Ctx<'js>, id: f64, broadcast: bool) -> Result<Object<'js>> {
    let socket = socket_of(&ctx, id)?;
    match socket.set_broadcast(broadcast) {
        Ok(()) => sync_ok(&ctx, ()),
        Err(error) => sync_io_error(&ctx, &error, "setBroadcast"),
    }
}

#[rquickjs::function]
pub fn set_ttl<'js>(ctx: Ctx<'js>, id: f64, ttl: f64) -> Result<Object<'js>> {
    let ttl = ttl_value(&ctx, ttl, "ttl")?;
    let family = socket_family(&ctx, id)?;
    let socket = socket_of(&ctx, id)?;
    let result = if family == 6 {
        set_ipv6_option(&socket, libc_ipv6_unicast_hops(), ttl)
    } else {
        socket.set_ttl(ttl)
    };
    match result {
        Ok(()) => sync_ok(&ctx, ttl),
        Err(error) => sync_io_error(&ctx, &error, "setTTL"),
    }
}

#[rquickjs::function]
pub fn set_multicast_ttl<'js>(ctx: Ctx<'js>, id: f64, ttl: f64) -> Result<Object<'js>> {
    let ttl = ttl_value(&ctx, ttl, "ttl")?;
    let family = socket_family(&ctx, id)?;
    let socket = socket_of(&ctx, id)?;
    let result = if family == 6 {
        set_ipv6_option(&socket, libc_ipv6_multicast_hops(), ttl)
    } else {
        socket.set_multicast_ttl_v4(ttl)
    };
    match result {
        Ok(()) => sync_ok(&ctx, ttl),
        Err(error) => sync_io_error(&ctx, &error, "setMulticastTTL"),
    }
}

#[rquickjs::function]
pub fn set_multicast_loopback<'js>(ctx: Ctx<'js>, id: f64, enabled: bool) -> Result<Object<'js>> {
    let family = socket_family(&ctx, id)?;
    let socket = socket_of(&ctx, id)?;
    let result = if family == 6 {
        socket.set_multicast_loop_v6(enabled)
    } else {
        socket.set_multicast_loop_v4(enabled)
    };
    match result {
        Ok(()) => sync_ok(&ctx, enabled),
        Err(error) => sync_io_error(&ctx, &error, "setMulticastLoopback"),
    }
}

#[rquickjs::function]
pub fn add_membership<'js>(
    ctx: Ctx<'js>,
    id: f64,
    group: String,
    interface: Option<String>,
) -> Result<Object<'js>> {
    membership(&ctx, id, &group, interface.as_deref(), true)
}

#[rquickjs::function]
pub fn drop_membership<'js>(
    ctx: Ctx<'js>,
    id: f64,
    group: String,
    interface: Option<String>,
) -> Result<Object<'js>> {
    membership(&ctx, id, &group, interface.as_deref(), false)
}

#[rquickjs::function]
pub fn set_multicast_interface<'js>(
    ctx: Ctx<'js>,
    id: f64,
    interface: String,
) -> Result<Object<'js>> {
    let family = socket_family(&ctx, id)?;
    let socket = socket_of(&ctx, id)?;
    match set_interface(&socket, family, &interface) {
        Ok(()) => sync_ok(&ctx, ()),
        Err(error) => sync_io_error(&ctx, &error, "setMulticastInterface"),
    }
}

#[rquickjs::function]
pub fn add_source_specific_membership<'js>(
    ctx: Ctx<'js>,
    id: f64,
    source: String,
    group: String,
    interface: Option<String>,
) -> Result<Object<'js>> {
    source_membership(&ctx, id, &source, &group, interface.as_deref(), true)
}

#[rquickjs::function]
pub fn drop_source_specific_membership<'js>(
    ctx: Ctx<'js>,
    id: f64,
    source: String,
    group: String,
    interface: Option<String>,
) -> Result<Object<'js>> {
    source_membership(&ctx, id, &source, &group, interface.as_deref(), false)
}

#[rquickjs::function]
pub fn get_recv_buffer_size<'js>(ctx: Ctx<'js>, id: f64) -> Result<Object<'js>> {
    buffer_size(&ctx, id, true)
}

#[rquickjs::function]
pub fn set_recv_buffer_size<'js>(ctx: Ctx<'js>, id: f64, size: f64) -> Result<Object<'js>> {
    set_buffer_size(&ctx, id, size, true)
}

#[rquickjs::function]
pub fn get_send_buffer_size<'js>(ctx: Ctx<'js>, id: f64) -> Result<Object<'js>> {
    buffer_size(&ctx, id, false)
}

#[rquickjs::function]
pub fn set_send_buffer_size<'js>(ctx: Ctx<'js>, id: f64, size: f64) -> Result<Object<'js>> {
    set_buffer_size(&ctx, id, size, false)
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
    Ok(())
}

fn schedule<'js, F>(ctx: &Ctx<'js>, id: u64, refed: bool, future: F) -> Result<Promise<'js>>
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

fn socket_of(ctx: &Ctx<'_>, id: f64) -> Result<UdpSocket> {
    let state = super::state::<RefCell<State>>(ctx);
    let Some(id) = numeric_id(id) else {
        return Err(Exception::throw_message(ctx, "Not running"));
    };
    let socket = {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    };
    socket.ok_or_else(|| Exception::throw_message(ctx, "Not running"))
}

fn socket_family(ctx: &Ctx<'_>, id: f64) -> Result<u8> {
    let state = super::state::<RefCell<State>>(ctx);
    let Some(id) = numeric_id(id) else {
        return Err(Exception::throw_message(ctx, "Not running"));
    };
    {
        let state = state.borrow();
        state
            .sockets
            .get(&id)
            .map(|entry| entry.family)
            .ok_or_else(|| Exception::throw_message(ctx, "Not running"))
    }
}

fn sync_ok<'js, T: IntoJs<'js>>(ctx: &Ctx<'js>, value: T) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("ok", true)?;
    object.set("value", value)?;
    Ok(object)
}

fn sync_error<'js>(
    ctx: &Ctx<'js>,
    code: &'static str,
    message: String,
    syscall: &'static str,
    errno: Option<i32>,
) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("ok", false)?;
    object.set("code", code)?;
    object.set("message", message.as_str())?;
    object.set("syscall", syscall)?;
    #[cfg(windows)]
    let errno = errno.map(|_| super::windows::errno::number(code));
    if let Some(errno) = errno {
        object.set("errno", -errno.abs())?;
    }
    Ok(object)
}

fn sync_io_error<'js>(
    ctx: &Ctx<'js>,
    error: &io::Error,
    syscall: &'static str,
) -> Result<Object<'js>> {
    sync_error(
        ctx,
        error_code(error),
        format!("{syscall} {}", error_code(error)),
        syscall,
        error.raw_os_error(),
    )
}

async fn cancellable<T, F>(cancel: &Cancel, future: F) -> Option<T>
where
    F: Future<Output = T>,
{
    let future = Box::pin(future);
    let closed = Box::pin(cancel.cancelled());
    match select(future, closed).await {
        Either::Left((value, _)) => Some(value),
        Either::Right((_, _)) => None,
    }
}

fn parse_id(ctx: &Ctx<'_>, value: f64) -> Result<u64> {
    numeric_id(value).ok_or_else(|| Exception::throw_type(ctx, "invalid socket handle"))
}

fn numeric_id(value: f64) -> Option<u64> {
    if value.is_finite() && value >= 1.0 && value.fract() == 0.0 && value <= u64::MAX as f64 {
        Some(value as u64)
    } else {
        None
    }
}

fn bind_port(ctx: &Ctx<'_>, value: f64) -> Result<u16> {
    if value.is_finite() && value >= 0.0 && value <= u16::MAX as f64 && value.fract() == 0.0 {
        Ok(value as u16)
    } else {
        Err(Exception::throw_type(
            ctx,
            "port must be an integer from 0 to 65535",
        ))
    }
}

fn target_port(ctx: &Ctx<'_>, value: f64) -> Result<u16> {
    if value.is_finite() && value >= 1.0 && value <= u16::MAX as f64 && value.fract() == 0.0 {
        Ok(value as u16)
    } else {
        Err(Exception::throw_type(
            ctx,
            "port must be an integer from 1 to 65535",
        ))
    }
}

fn ttl_value(ctx: &Ctx<'_>, value: f64, name: &str) -> Result<u32> {
    if value.is_finite() && value >= 0.0 && value <= u8::MAX as f64 && value.fract() == 0.0 {
        Ok(value as u32)
    } else {
        Err(Exception::throw_type(
            ctx,
            &format!("{name} must be an integer from 0 to 255"),
        ))
    }
}

fn optional_buffer_size(ctx: &Ctx<'_>, value: f64) -> Result<Option<u32>> {
    if value == 0.0 {
        return Ok(None);
    }
    if value.is_finite() && value > 0.0 && value.fract() == 0.0 && value <= i32::MAX as f64 {
        Ok(Some(value as u32))
    } else {
        Err(Exception::throw_type(
            ctx,
            "buffer size must be a positive integer",
        ))
    }
}

fn recv_limit(value: f64) -> usize {
    if !value.is_finite() || value <= 0.0 {
        RECV_LIMIT
    } else {
        (value as usize).clamp(1, RECV_LIMIT)
    }
}

fn invalid_endpoint(syscall: &'static str, host: String, port: u16) -> TaskDelivery {
    error_delivery(
        "EINVAL",
        format!("{syscall} EINVAL {host}"),
        syscall,
        Some(host),
        Some(port),
        None,
    )
}
fn family(address: SocketAddr) -> &'static str {
    if address.is_ipv4() {
        "IPv4"
    } else {
        "IPv6"
    }
}

fn address_value<'js>(ctx: &Ctx<'js>, address: SocketAddr) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("address", display_ip(address))?;
    object.set("family", family(address))?;
    object.set("port", address.port() as u32)?;
    Ok(object)
}

fn connected_value<'js>(
    ctx: &Ctx<'js>,
    socket: &UdpSocket,
    remote: SocketAddr,
) -> Result<Object<'js>> {
    let object = address_value(ctx, remote)?;
    if let Ok(local) = socket.local_addr() {
        object.set("localAddress", local.ip().to_string())?;
        object.set("localFamily", family(local))?;
        object.set("localPort", local.port() as u32)?;
    }
    Ok(object)
}

fn address_delivery(address: SocketAddr) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| Ok(address_value(&ctx, address)?.into_value()))
}

fn connected_delivery(socket: &UdpSocket, remote: SocketAddr) -> TaskDelivery {
    let local = socket.local_addr().ok();
    TaskDelivery::resolve(move |ctx| {
        let object = address_value(&ctx, remote)?;
        if let Some(local) = local {
            object.set("localAddress", local.ip().to_string())?;
            object.set("localFamily", family(local))?;
            object.set("localPort", local.port() as u32)?;
        }
        Ok(object.into_value())
    })
}

fn message_delivery(bytes: Vec<u8>, from: SocketAddr) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let size = bytes.len();
        let data = TypedArray::new(ctx.clone(), bytes)?;
        let object = Object::new(ctx.clone())?;
        object.set("data", data)?;
        object.set("address", display_ip(from))?;
        object.set("family", family(from))?;
        object.set("port", from.port() as u32)?;
        object.set("size", size as u32)?;
        Ok(object.into_value())
    })
}

fn bytes_delivery(count: usize) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| (count as f64).into_js(ctx))
}

fn closed_delivery(syscall: &'static str) -> TaskDelivery {
    error_delivery(
        "ERR_SOCKET_DGRAM_NOT_RUNNING",
        "Not running".to_string(),
        syscall,
        None,
        None,
        None,
    )
}

fn io_message(syscall: &str, code: &str, address: Option<&str>, port: Option<u16>) -> String {
    match (address, port) {
        (Some(host), Some(port)) if port != 0 => format!("{syscall} {code} {host}:{port}"),
        (Some(host), _) => format!("{syscall} {code} {host}"),
        _ => format!("{syscall} {code}"),
    }
}
fn io_error_delivery(
    error: io::Error,
    syscall: &'static str,
    address: Option<String>,
    port: Option<u16>,
) -> TaskDelivery {
    let code = error_code(&error);
    let port = port.filter(|&port| port != 0);
    let message = io_message(syscall, code, address.as_deref(), port);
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
        #[cfg(windows)]
        let errno = errno.map(|_| super::windows::errno::number(code));
        if let Some(errno) = errno {
            object.set("errno", -errno.abs())?;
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
    if error.raw_os_error() == Some(libc::EMSGSIZE) {
        return "EMSGSIZE";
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

fn store_bound(state: &RefCell<State>, id: u64, socket: UdpSocket) -> TaskDelivery {
    let local = match socket.local_addr() {
        Ok(local) => local,
        Err(error) => return io_error_delivery(error, "bind", None, None),
    };
    if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
        if entry.socket.is_none() {
            entry.socket = Some(socket);
            return address_delivery(local);
        }
    }
    closed_delivery("bind")
}

#[rquickjs::function]
fn receive<'js>(ctx: Ctx<'js>, id: u64, child: Option<f64>) -> Result<Object<'js>> {
    let fd = super::node_child_process::received_socket(&ctx, child)?;
    let socket =
        UdpSocket::try_from(fd).map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
    let local = socket
        .local_addr()
        .map_err(|e| Exception::throw_message(&ctx, error_code(&e)))?;
    let state = super::state::<RefCell<State>>(&ctx);
    let mut state = state.borrow_mut();
    let entry = state
        .sockets
        .get_mut(&id)
        .ok_or_else(|| Exception::throw_type(&ctx, "Unknown datagram socket"))?;
    entry.socket = Some(socket);
    address_value(&ctx, local)
}
#[cfg(unix)]
pub(super) fn duplicate_udp(ctx: &Ctx, id: u64) -> Result<std::os::fd::OwnedFd> {
    use std::os::fd::AsFd;
    socket_of(ctx, id as f64)?
        .as_fd()
        .try_clone_to_owned()
        .map_err(|err| Exception::throw_message(ctx, &err.to_string()))
}

#[cfg(windows)]
pub(super) fn duplicate_udp(ctx: &Ctx, id: u64) -> Result<std::os::windows::io::OwnedSocket> {
    use std::os::windows::io::AsSocket;
    socket_of(ctx, id as f64)?
        .as_socket()
        .try_clone_to_owned()
        .map_err(|e| {
            Exception::throw_message(
                ctx,
                crate::native::windows::errno::code(&e).unwrap_or("EIO"),
            )
        })
}
