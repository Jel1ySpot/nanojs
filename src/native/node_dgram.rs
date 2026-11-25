//! UDP socket bridge for `node:dgram`.
//!
//! The native layer owns one `async-net` [`UdpSocket`] per bound JS handle.
//! Datagrams are received one at a time; a zero-length datagram is a normal
//! message, never EOF. Every async operation settles a JS callback with an
//! owned payload, and cancellation is a closed `async-channel` so `close()`
//! wakes pending bind/send/recv/connect futures.
//!
//! A handle is created unbound. `bind()` resolves the requested host, creates
//! and binds the OS socket itself (so `reuseAddr`, `ipv6Only`, and the socket
//! buffer sizes are applied before `bind(2)`), and then atomically publishes
//! the socket to the handle. An operation that races with `close()` observes a
//! closed handle and rejects with `ERR_SOCKET_DGRAM_NOT_RUNNING` instead of
//! addressing a newer socket (handle ids are never reused).
//!
//! `unref()` flips the stored event-loop reference flag and the liveness of
//! every in-flight task for that handle, including the pending receive.

use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV6};
use std::str::FromStr;

use async_channel::{Receiver, Sender};
use async_net::UdpSocket;
use futures_util::future::{select, Either};
use rquickjs::{Ctx, Exception, Function, IntoJs, Object, Result, TypedArray};

use crate::engine::event_loop::TaskDelivery;

/// Largest datagram buffer used for one receive. UDP payloads cannot exceed
/// 65,507 bytes on IPv4, so this is a hard, fixed bound rather than a JS
/// supplied allocation size.
const RECV_LIMIT: usize = 64 * 1024;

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

#[derive(Clone, Copy)]
struct BindOptions {
    reuse_addr: bool,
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
    tasks: Vec<u64>,
    connected: bool,
    options: BindOptions,
}

struct State {
    next_id: u64,
    sockets: HashMap<u64, SocketEntry>,
}

impl State {
    fn new() -> Self {
        Self {
            next_id: 1,
            sockets: HashMap::new(),
        }
    }

    fn allocate_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }

    fn clear(&mut self) {
        for (_, entry) in self.sockets.drain() {
            entry.cancel.close();
            if let Some(cancel) = entry.recv_cancel {
                cancel.close();
            }
        }
        self.next_id = 1;
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::new());
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    STATE.with(|state| state.borrow_mut().clear());

    let dgram = Object::new(ctx.clone())?;
    dgram.set("_create", js_create)?;
    dgram.set("_bind", js_bind)?;
    dgram.set("_bindSync", js_bind_sync)?;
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
    njs.set("dgram", dgram)?;
    Ok(())
}

#[rquickjs::function]
pub fn create(
    ctx: Ctx<'_>,
    kind: String,
    reuse_addr: bool,
    ipv6_only: bool,
    recv_buffer_size: f64,
    send_buffer_size: f64,
) -> Result<f64> {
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
        ipv6_only,
        recv_buffer_size: optional_buffer_size(&ctx, recv_buffer_size)?,
        send_buffer_size: optional_buffer_size(&ctx, send_buffer_size)?,
    };
    let id = STATE.with(|state| {
        let mut state = state.borrow_mut();
        let id = state.allocate_id();
        state.sockets.insert(
            id,
            SocketEntry {
                socket: None,
                family,
                cancel: Cancel::new(),
                recv_cancel: None,
                refed: true,
                tasks: Vec::new(),
                connected: false,
                options,
            },
        );
        id
    });
    Ok(id as f64)
}

#[rquickjs::function]
pub fn bind<'js>(
    ctx: Ctx<'js>,
    id: f64,
    address: String,
    port: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_id(&ctx, id)?;
    let port = bind_port(&ctx, port)?;
    if address.is_empty() {
        return Err(Exception::throw_type(
            &ctx,
            "bind address must not be empty",
        ));
    }
    let (cancel, refed, family, options) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.socket.is_some() {
            return Err(Exception::throw_type(&ctx, "Socket is already bound"));
        }
        Ok((
            entry.cancel.clone(),
            entry.refed,
            entry.family,
            entry.options,
        ))
    })?;

    let host = address.clone();
    let future = async move {
        let resolved = cancellable(&cancel, async_net::resolve((host.clone(), port))).await;
        let addresses = match resolved {
            None => return closed_delivery("bind"),
            Some(Err(error)) => {
                let code = error_code(&error);
                return error_delivery(
                    code,
                    format!("getaddrinfo {code} {host}"),
                    "getaddrinfo",
                    Some(host),
                    Some(port),
                    error.raw_os_error(),
                );
            }
            Some(Ok(addresses)) => addresses,
        };

        let mut last_error = None;
        let mut attempted = false;
        for target in addresses {
            if !family_matches(family, target) {
                continue;
            }
            attempted = true;
            match bind_socket(target, options) {
                Ok(socket) => {
                    let local = socket.local_addr().unwrap_or(target);
                    let stored = STATE.with(|state| {
                        let mut state = state.borrow_mut();
                        match state.sockets.get_mut(&id) {
                            Some(entry) if entry.socket.is_none() => {
                                entry.socket = Some(socket);
                                true
                            }
                            _ => false,
                        }
                    });
                    if stored {
                        return address_delivery(local);
                    }
                    return closed_delivery("bind");
                }
                Err(error) => last_error = Some(error),
            }
        }

        if !attempted {
            return error_delivery(
                "EAI_ADDRFAMILY",
                format!("no address of family {family} for {host}"),
                "getaddrinfo",
                Some(host),
                Some(port),
                None,
            );
        }
        io_error_delivery(
            last_error.unwrap_or_else(|| io::Error::other("bind failed")),
            "bind",
            Some(host),
            Some(port),
        )
    };
    schedule(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn bind_sync<'js>(ctx: Ctx<'js>, id: f64, address: String, port: f64) -> Result<Object<'js>> {
    let id = parse_id(&ctx, id)?;
    let port = bind_port(&ctx, port)?;
    let (family, options) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        if entry.socket.is_some() {
            return Err(Exception::throw_type(&ctx, "Socket is already bound"));
        }
        Ok((entry.family, entry.options))
    })?;
    let ip = match address.parse::<IpAddr>() {
        Ok(ip) => ip,
        Err(_) => {
            return sync_error(
                &ctx,
                "EINVAL",
                format!("bind EINVAL {address}"),
                "bind",
                None,
            )
        }
    };
    let target = SocketAddr::new(ip, port);
    if !family_matches(family, target) {
        return sync_error(
            &ctx,
            "EINVAL",
            format!("bind EINVAL {address}"),
            "bind",
            None,
        );
    }
    let socket = match bind_socket(target, options) {
        Ok(socket) => socket,
        Err(error) => return sync_io_error(&ctx, &error, "bind"),
    };
    let local = socket.local_addr().unwrap_or(target);
    let stored = STATE.with(|state| {
        let mut state = state.borrow_mut();
        match state.sockets.get_mut(&id) {
            Some(entry) if entry.socket.is_none() => {
                entry.socket = Some(socket);
                true
            }
            _ => false,
        }
    });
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
pub fn send<'js>(
    ctx: Ctx<'js>,
    id: f64,
    data: TypedArray<'js, u8>,
    address: Option<String>,
    port: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_id(&ctx, id)?;
    let bytes = super::copy_typed_bytes(&data);
    let (socket, cancel, refed, family, connected) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry.socket.clone().ok_or_else(|| {
            Exception::throw_type(&ctx, "Socket is not bound; call bind() before send()")
        })?;
        Ok((
            socket,
            entry.cancel.clone(),
            entry.refed,
            entry.family,
            entry.connected,
        ))
    })?;
    let target_port = if address.is_some() {
        target_port(&ctx, port)?
    } else {
        0
    };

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

        let resolved = cancellable(&cancel, async_net::resolve((host.clone(), target_port))).await;
        let addresses = match resolved {
            None => return closed_delivery("send"),
            Some(Err(error)) => {
                let code = error_code(&error);
                return error_delivery(
                    code,
                    format!("getaddrinfo {code} {host}"),
                    "getaddrinfo",
                    Some(host),
                    Some(target_port),
                    error.raw_os_error(),
                );
            }
            Some(Ok(addresses)) => addresses,
        };

        let mut last_error = None;
        let mut attempted = false;
        for target in addresses {
            if !family_matches(family, target) {
                continue;
            }
            attempted = true;
            match cancellable(&cancel, socket.send_to(&bytes, target)).await {
                None => return closed_delivery("send"),
                Some(Ok(count)) => return bytes_delivery(count),
                Some(Err(error)) => last_error = Some(error),
            }
        }
        if !attempted {
            return error_delivery(
                "EAI_ADDRFAMILY",
                format!("no address of family {family} for {host}"),
                "getaddrinfo",
                Some(host),
                Some(target_port),
                None,
            );
        }
        io_error_delivery(
            last_error.unwrap_or_else(|| io::Error::other("send failed")),
            "send",
            Some(host),
            Some(target_port),
        )
    };
    schedule(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn recv<'js>(
    ctx: Ctx<'js>,
    id: f64,
    max_bytes: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_id(&ctx, id)?;
    let limit = recv_limit(max_bytes);
    let (socket, refed) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry
            .socket
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "Socket is not bound"))?;
        Ok((socket, entry.refed))
    })?;
    let cancel = Cancel::new();
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
            entry.recv_cancel = Some(cancel.clone());
        }
    });

    let future = async move {
        let mut buffer = vec![0u8; limit];
        let result = cancellable(&cancel, socket.recv_from(&mut buffer)).await;
        STATE.with(|state| {
            if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                entry.recv_cancel = None;
            }
        });
        match result {
            None => closed_delivery("recvfrom"),
            Some(Err(error)) => io_error_delivery(error, "recvfrom", None, None),
            Some(Ok((count, from))) => {
                buffer.truncate(count);
                message_delivery(buffer, from)
            }
        }
    };
    schedule(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn recv_stop(id: f64) {
    let Some(id) = numeric_id(id) else {
        return;
    };
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
            if let Some(cancel) = entry.recv_cancel.take() {
                cancel.close();
            }
        }
    });
}

#[rquickjs::function]
pub fn connect<'js>(
    ctx: Ctx<'js>,
    id: f64,
    address: String,
    port: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_id(&ctx, id)?;
    let port = target_port(&ctx, port)?;
    let (socket, cancel, refed, family) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry
            .socket
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "Socket is not bound"))?;
        Ok((socket, entry.cancel.clone(), entry.refed, entry.family))
    })?;

    let host = address.clone();
    let future = async move {
        let resolved = cancellable(&cancel, async_net::resolve((host.clone(), port))).await;
        let addresses = match resolved {
            None => return closed_delivery("connect"),
            Some(Err(error)) => {
                let code = error_code(&error);
                return error_delivery(
                    code,
                    format!("getaddrinfo {code} {host}"),
                    "getaddrinfo",
                    Some(host),
                    Some(port),
                    error.raw_os_error(),
                );
            }
            Some(Ok(addresses)) => addresses,
        };

        let mut last_error = None;
        let mut attempted = false;
        for target in addresses {
            if !family_matches(family, target) {
                continue;
            }
            attempted = true;
            match cancellable(&cancel, socket.connect(target)).await {
                None => return closed_delivery("connect"),
                Some(Ok(())) => {
                    let stored = STATE.with(|state| {
                        let mut state = state.borrow_mut();
                        match state.sockets.get_mut(&id) {
                            Some(entry) => {
                                entry.connected = true;
                                true
                            }
                            None => false,
                        }
                    });
                    if stored {
                        return connected_delivery(&socket, target);
                    }
                    return closed_delivery("connect");
                }
                Some(Err(error)) => last_error = Some(error),
            }
        }
        if !attempted {
            return error_delivery(
                "EAI_ADDRFAMILY",
                format!("no address of family {family} for {host}"),
                "getaddrinfo",
                Some(host),
                Some(port),
                None,
            );
        }
        io_error_delivery(
            last_error.unwrap_or_else(|| io::Error::other("connect failed")),
            "connect",
            Some(host),
            Some(port),
        )
    };
    schedule(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn connect_sync<'js>(
    ctx: Ctx<'js>,
    id: f64,
    address: String,
    port: f64,
) -> Result<Object<'js>> {
    let id = parse_id(&ctx, id)?;
    let port = target_port(&ctx, port)?;
    let (socket, family) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(&ctx, "socket handle is not registered"))?;
        let socket = entry
            .socket
            .clone()
            .ok_or_else(|| Exception::throw_type(&ctx, "Socket is not bound"))?;
        Ok((socket, entry.family))
    })?;
    let ip = match address.parse::<IpAddr>() {
        Ok(ip) => ip,
        Err(_) => {
            return sync_error(
                &ctx,
                "EINVAL",
                format!("connect EINVAL {address}"),
                "connect",
                None,
            )
        }
    };
    let target = SocketAddr::new(ip, port);
    if !family_matches(family, target) {
        return sync_error(
            &ctx,
            "EINVAL",
            format!("connect EINVAL {address}"),
            "connect",
            None,
        );
    }
    match connect_socket(&socket, target) {
        Ok(()) => {
            STATE.with(|state| {
                if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                    entry.connected = true;
                }
            });
            sync_ok(&ctx, connected_value(&ctx, &socket, target)?)
        }
        Err(error) => sync_io_error(&ctx, &error, "connect"),
    }
}

#[rquickjs::function]
pub fn disconnect<'js>(ctx: Ctx<'js>, id: f64) -> Result<Object<'js>> {
    let Some(id) = numeric_id(id) else {
        return sync_error(&ctx, "EBADF", "Not running".to_string(), "disconnect", None);
    };
    let socket = STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    });
    let Some(socket) = socket else {
        return sync_error(&ctx, "EBADF", "Not running".to_string(), "disconnect", None);
    };
    match disconnect_socket(&socket) {
        Ok(()) => {
            STATE.with(|state| {
                if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                    entry.connected = false;
                }
            });
            sync_ok(&ctx, ())
        }
        Err(error) => sync_io_error(&ctx, &error, "disconnect"),
    }
}

#[rquickjs::function]
pub fn close(id: f64) {
    let Some(id) = numeric_id(id) else {
        return;
    };
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().sockets.remove(&id) {
            entry.cancel.close();
            if let Some(cancel) = entry.recv_cancel {
                cancel.close();
            }
        }
    });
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
    let tasks = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if let Some(entry) = state.sockets.get_mut(&id) {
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

fn schedule<'js, F>(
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

fn bind_socket(address: SocketAddr, options: BindOptions) -> io::Result<UdpSocket> {
    #[cfg(unix)]
    {
        use std::os::fd::{AsRawFd, FromRawFd};

        let domain = if address.is_ipv4() {
            libc::AF_INET
        } else {
            libc::AF_INET6
        };
        let fd = unsafe { libc::socket(domain, libc::SOCK_DGRAM, 0) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let owned = unsafe { std::net::UdpSocket::from_raw_fd(fd) };
        unsafe {
            libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        if options.reuse_addr {
            set_socket_option(&owned, libc::SOL_SOCKET, libc::SO_REUSEADDR, 1)?;
        }
        if options.ipv6_only && address.is_ipv6() {
            set_socket_option(&owned, libc::IPPROTO_IPV6, libc::IPV6_V6ONLY, 1)?;
        }
        if let Some(size) = options.recv_buffer_size {
            set_socket_option(&owned, libc::SOL_SOCKET, libc::SO_RCVBUF, size)?;
        }
        if let Some(size) = options.send_buffer_size {
            set_socket_option(&owned, libc::SOL_SOCKET, libc::SO_SNDBUF, size)?;
        }
        let (storage, length) = sockaddr_storage(address);
        let result = unsafe {
            libc::bind(
                owned.as_raw_fd(),
                &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
                length,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        UdpSocket::try_from(owned)
    }
    #[cfg(not(unix))]
    {
        let _ = options;
        let socket = std::net::UdpSocket::bind(address)?;
        UdpSocket::try_from(socket)
    }
}

#[cfg(unix)]
fn set_socket_option(
    socket: &std::net::UdpSocket,
    level: libc::c_int,
    name: libc::c_int,
    value: u32,
) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let value = libc::c_int::try_from(value).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket option value is out of range",
        )
    })?;
    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            level,
            name,
            &value as *const libc::c_int as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(unix)]
fn get_socket_option(socket: &UdpSocket, level: libc::c_int, name: libc::c_int) -> io::Result<u32> {
    use std::os::fd::AsRawFd;

    let mut value: libc::c_int = 0;
    let mut length = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            level,
            name,
            &mut value as *mut libc::c_int as *mut libc::c_void,
            &mut length,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(value.max(0) as u32)
}

#[cfg(unix)]
fn set_ipv6_option(socket: &UdpSocket, name: libc::c_int, value: u32) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let value = libc::c_int::try_from(value).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket option value is out of range",
        )
    })?;
    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::IPPROTO_IPV6,
            name,
            &value as *const libc::c_int as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(unix))]
fn set_ipv6_option(_socket: &UdpSocket, _name: i32, _value: u32) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "IPv6 socket options require Unix",
    ))
}

#[cfg(unix)]
fn libc_ipv6_unicast_hops() -> libc::c_int {
    libc::IPV6_UNICAST_HOPS
}

#[cfg(not(unix))]
fn libc_ipv6_unicast_hops() -> i32 {
    16
}

#[cfg(unix)]
fn libc_ipv6_multicast_hops() -> libc::c_int {
    libc::IPV6_MULTICAST_HOPS
}

#[cfg(not(unix))]
fn libc_ipv6_multicast_hops() -> i32 {
    18
}

#[cfg(unix)]
fn disconnect_socket(socket: &UdpSocket) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::connect(
            socket.as_raw_fd(),
            &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
            std::mem::size_of::<libc::sockaddr>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(unix))]
fn disconnect_socket(_socket: &UdpSocket) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "disconnecting a UDP socket requires Unix",
    ))
}

#[cfg(unix)]
fn connect_socket(socket: &UdpSocket, target: SocketAddr) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let (storage, length) = sockaddr_storage(target);
    let result = unsafe {
        libc::connect(
            socket.as_raw_fd(),
            &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
            length,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(unix))]
fn connect_socket(_socket: &UdpSocket, _target: SocketAddr) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "connecting a UDP socket synchronously requires Unix",
    ))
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

fn membership<'js>(
    ctx: &Ctx<'js>,
    id: f64,
    group: &str,
    interface: Option<&str>,
    join: bool,
) -> Result<Object<'js>> {
    let syscall = if join {
        "addMembership"
    } else {
        "dropMembership"
    };
    let Some(id) = numeric_id(id) else {
        return sync_error(ctx, "EBADF", "Not running".to_string(), syscall, None);
    };
    let (socket, family) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(ctx, "socket handle is not registered"))?;
        match entry.socket.clone() {
            Some(socket) => Ok((socket, entry.family)),
            None => Err(Exception::throw_type(ctx, "Socket is not bound")),
        }
    })?;

    let result = if family == 4 {
        let Ok(group) = Ipv4Addr::from_str(group) else {
            return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None);
        };
        let interface = match interface {
            None => Ipv4Addr::UNSPECIFIED,
            Some(value) => match Ipv4Addr::from_str(value) {
                Ok(address) => address,
                Err(_) => {
                    return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None)
                }
            },
        };
        if join {
            socket.join_multicast_v4(group, interface)
        } else {
            socket.leave_multicast_v4(group, interface)
        }
    } else {
        let Ok(group) = Ipv6Addr::from_str(group) else {
            return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None);
        };
        let index = match interface {
            None => 0,
            Some(value) => match Ipv6Addr::from_str(value) {
                Ok(address) if address.is_unspecified() => 0,
                Ok(address) => match ipv6_interface_index(address) {
                    Ok(index) => index,
                    Err(_) => {
                        return sync_error(
                            ctx,
                            "EINVAL",
                            format!("{syscall} EINVAL"),
                            syscall,
                            None,
                        )
                    }
                },
                Err(_) => {
                    return sync_error(ctx, "EINVAL", format!("{syscall} EINVAL"), syscall, None)
                }
            },
        };
        if join {
            socket.join_multicast_v6(&group, index)
        } else {
            socket.leave_multicast_v6(&group, index)
        }
    };
    match result {
        Ok(()) => sync_ok(ctx, ()),
        Err(error) => sync_io_error(ctx, &error, syscall),
    }
}

#[cfg(unix)]
fn setsockopt_raw<T>(
    socket: &UdpSocket,
    level: libc::c_int,
    name: libc::c_int,
    value: &T,
) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let result = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            level,
            name,
            value as *const T as *const libc::c_void,
            std::mem::size_of::<T>() as libc::socklen_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn invalid_input(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

#[cfg(unix)]
fn set_interface(socket: &UdpSocket, family: u8, value: &str) -> io::Result<()> {
    if family == 4 {
        let address = value
            .parse::<Ipv4Addr>()
            .map_err(|_| invalid_input("invalid IPv4 interface address"))?;
        let raw = libc::in_addr {
            s_addr: u32::from_ne_bytes(address.octets()),
        };
        setsockopt_raw(socket, libc::IPPROTO_IP, libc::IP_MULTICAST_IF, &raw)
    } else {
        let address = value
            .parse::<Ipv6Addr>()
            .map_err(|_| invalid_input("invalid IPv6 interface address"))?;
        let index = if address.is_unspecified() {
            0
        } else {
            ipv6_interface_index(address)?
        };
        setsockopt_raw(
            socket,
            libc::IPPROTO_IPV6,
            libc::IPV6_MULTICAST_IF,
            &(index as libc::c_int),
        )
    }
}

#[cfg(not(unix))]
fn set_interface(_socket: &UdpSocket, _family: u8, _value: &str) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "multicast interface selection requires Unix",
    ))
}

#[cfg(unix)]
fn ipv6_interface_index(address: Ipv6Addr) -> io::Result<u32> {
    use std::ffi::CStr;

    let mut interfaces: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut interfaces) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mut current = interfaces;
    let mut found = None;
    while !current.is_null() {
        let interface = unsafe { &*current };
        if !interface.ifa_addr.is_null() {
            let link = unsafe { &*interface.ifa_addr };
            if link.sa_family as libc::c_int == libc::AF_INET6 {
                let raw = unsafe { &*(interface.ifa_addr as *const libc::sockaddr_in6) };
                if Ipv6Addr::from(raw.sin6_addr.s6_addr) == address {
                    let name = unsafe { CStr::from_ptr(interface.ifa_name) };
                    let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
                    if index != 0 {
                        found = Some(index);
                    }
                }
            }
        }
        current = interface.ifa_next;
    }
    unsafe { libc::freeifaddrs(interfaces) };
    found.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "IPv6 interface address is not assigned to a local interface",
        )
    })
}

#[cfg(not(unix))]
fn ipv6_interface_index(_address: Ipv6Addr) -> io::Result<u32> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "IPv6 interface lookup requires Unix",
    ))
}

fn source_membership<'js>(
    ctx: &Ctx<'js>,
    id: f64,
    source: &str,
    group: &str,
    interface: Option<&str>,
    join: bool,
) -> Result<Object<'js>> {
    let syscall = if join {
        "addSourceSpecificMembership"
    } else {
        "dropSourceSpecificMembership"
    };
    let Some(id) = numeric_id(id) else {
        return sync_error(ctx, "EBADF", "Not running".to_string(), syscall, None);
    };
    let (existing, family, options) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(ctx, "socket handle is not registered"))?;
        Ok((entry.socket.clone(), entry.family, entry.options))
    })?;
    // libuv lazily binds an unbound socket when source-specific membership is
    // configured, so mirror that instead of failing with EBADF.
    let socket = match existing {
        Some(socket) => socket,
        None => {
            let address = if family == 4 {
                IpAddr::V4(Ipv4Addr::UNSPECIFIED)
            } else {
                IpAddr::V6(Ipv6Addr::UNSPECIFIED)
            };
            let socket = match bind_socket(SocketAddr::new(address, 0), options) {
                Ok(socket) => socket,
                Err(error) => return sync_io_error(ctx, &error, syscall),
            };
            STATE.with(|state| {
                if let Some(entry) = state.borrow_mut().sockets.get_mut(&id) {
                    if entry.socket.is_none() {
                        entry.socket = Some(socket.clone());
                    }
                }
            });
            socket
        }
    };

    match source_membership_socket(&socket, family, source, group, interface, join) {
        Ok(()) => match socket.local_addr() {
            Ok(local) => sync_ok(ctx, address_value(ctx, local)?),
            Err(_) => sync_ok(ctx, ()),
        },
        Err(error) => sync_io_error(ctx, &error, syscall),
    }
}

#[cfg(target_os = "linux")]
fn source_membership_socket(
    socket: &UdpSocket,
    family: u8,
    source: &str,
    group: &str,
    interface: Option<&str>,
    join: bool,
) -> io::Result<()> {
    if family == 4 {
        let source = source
            .parse::<Ipv4Addr>()
            .map_err(|_| invalid_input("invalid source address"))?;
        let group = group
            .parse::<Ipv4Addr>()
            .map_err(|_| invalid_input("invalid multicast group address"))?;
        let interface = match interface {
            None => Ipv4Addr::UNSPECIFIED,
            Some(value) => value
                .parse::<Ipv4Addr>()
                .map_err(|_| invalid_input("invalid interface address"))?,
        };
        let request = libc::ip_mreq_source {
            imr_multiaddr: libc::in_addr {
                s_addr: u32::from_ne_bytes(group.octets()),
            },
            imr_interface: libc::in_addr {
                s_addr: u32::from_ne_bytes(interface.octets()),
            },
            imr_sourceaddr: libc::in_addr {
                s_addr: u32::from_ne_bytes(source.octets()),
            },
        };
        let name = if join {
            libc::IP_ADD_SOURCE_MEMBERSHIP
        } else {
            libc::IP_DROP_SOURCE_MEMBERSHIP
        };
        setsockopt_raw(socket, libc::IPPROTO_IP, name, &request)
    } else {
        let source = source
            .parse::<Ipv6Addr>()
            .map_err(|_| invalid_input("invalid source address"))?;
        let group = group
            .parse::<Ipv6Addr>()
            .map_err(|_| invalid_input("invalid multicast group address"))?;
        let interface = match interface {
            None => 0,
            Some(value) => {
                let address = value
                    .parse::<Ipv6Addr>()
                    .map_err(|_| invalid_input("invalid interface address"))?;
                if address.is_unspecified() {
                    0
                } else {
                    ipv6_interface_index(address)?
                }
            }
        };
        let mut request: libc::group_source_req = unsafe { std::mem::zeroed() };
        request.gsr_interface = interface;
        request.gsr_group = sockaddr_storage(SocketAddr::V6(SocketAddrV6::new(group, 0, 0, 0))).0;
        request.gsr_source = sockaddr_storage(SocketAddr::V6(SocketAddrV6::new(source, 0, 0, 0))).0;
        let name = if join {
            libc::MCAST_JOIN_SOURCE_GROUP
        } else {
            libc::MCAST_LEAVE_SOURCE_GROUP
        };
        setsockopt_raw(socket, libc::IPPROTO_IPV6, name, &request)
    }
}

#[cfg(not(target_os = "linux"))]
fn source_membership_socket(
    _socket: &UdpSocket,
    _family: u8,
    _source: &str,
    _group: &str,
    _interface: Option<&str>,
    _join: bool,
) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "source-specific multicast requires Linux",
    ))
}

fn buffer_size<'js>(ctx: &Ctx<'js>, id: f64, receive: bool) -> Result<Object<'js>> {
    let syscall = if receive {
        "getRecvBufferSize"
    } else {
        "getSendBufferSize"
    };
    let Some(id) = numeric_id(id) else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    let socket = STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    });
    let Some(socket) = socket else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    #[cfg(unix)]
    {
        let name = if receive {
            libc::SO_RCVBUF
        } else {
            libc::SO_SNDBUF
        };
        match get_socket_option(&socket, libc::SOL_SOCKET, name) {
            Ok(value) => sync_ok(ctx, value),
            Err(error) => sync_error(
                ctx,
                "ERR_SOCKET_BUFFER_SIZE",
                format!("Could not get or set buffer size: {error}"),
                syscall,
                error.raw_os_error(),
            ),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = socket;
        sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Buffer size queries require Unix".to_string(),
            syscall,
            None,
        )
    }
}

fn set_buffer_size<'js>(ctx: &Ctx<'js>, id: f64, size: f64, receive: bool) -> Result<Object<'js>> {
    let syscall = if receive {
        "setRecvBufferSize"
    } else {
        "setSendBufferSize"
    };
    if !size.is_finite() || size <= 0.0 || size.fract() != 0.0 || size > i32::MAX as f64 {
        return sync_error(
            ctx,
            "ERR_SOCKET_BAD_BUFFER_SIZE",
            "Buffer size must be a positive integer".to_string(),
            syscall,
            None,
        );
    }
    let Some(id) = numeric_id(id) else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    let socket = STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    });
    let Some(socket) = socket else {
        return sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Could not get or set buffer size: EBADF".to_string(),
            syscall,
            None,
        );
    };
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;

        let name = if receive {
            libc::SO_RCVBUF
        } else {
            libc::SO_SNDBUF
        };
        let value = size as libc::c_int;
        let result = unsafe {
            libc::setsockopt(
                socket.as_raw_fd(),
                libc::SOL_SOCKET,
                name,
                &value as *const libc::c_int as *const libc::c_void,
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            )
        };
        if result == 0 {
            sync_ok(ctx, ())
        } else {
            let error = io::Error::last_os_error();
            sync_error(
                ctx,
                "ERR_SOCKET_BUFFER_SIZE",
                format!("Could not get or set buffer size: {error}"),
                syscall,
                error.raw_os_error(),
            )
        }
    }
    #[cfg(not(unix))]
    {
        let _ = socket;
        sync_error(
            ctx,
            "ERR_SOCKET_BUFFER_SIZE",
            "Buffer size changes require Unix".to_string(),
            syscall,
            None,
        )
    }
}

fn socket_of(ctx: &Ctx<'_>, id: f64) -> Result<UdpSocket> {
    let Some(id) = numeric_id(id) else {
        return Err(Exception::throw_message(ctx, "Not running"));
    };
    let socket = STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .and_then(|entry| entry.socket.clone())
    });
    socket.ok_or_else(|| Exception::throw_message(ctx, "Not running"))
}

fn socket_family(ctx: &Ctx<'_>, id: f64) -> Result<u8> {
    let Some(id) = numeric_id(id) else {
        return Err(Exception::throw_message(ctx, "Not running"));
    };
    STATE.with(|state| {
        state
            .borrow()
            .sockets
            .get(&id)
            .map(|entry| entry.family)
            .ok_or_else(|| Exception::throw_message(ctx, "Not running"))
    })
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
    if let Some(errno) = errno {
        object.set("errno", errno)?;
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
    let closed = Box::pin(cancel.rx.recv());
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

fn family_matches(family: u8, address: SocketAddr) -> bool {
    (family == 4) == address.is_ipv4()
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
    object.set("address", address.ip().to_string())?;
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
        object.set("address", from.ip().to_string())?;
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
