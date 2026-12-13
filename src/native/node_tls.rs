//! TLS client and server bridge for `node:tls`.
//!
//! rustls/futures-rustls perform the handshake and record layer. The native
//! layer owns TCP sockets and TLS stream state; JavaScript owns the Node
//! `TLSSocket`/`Server` objects. Futures move only owned Rust data and never
//! hold a JS value or a `RefCell` borrow across an `await`.
//!
//! `async-dup` serializes every poll of the underlying TLS stream, so one
//! pending read and one pending write can progress independently. A close
//! sends rustls `close_notify` while leaving the read side open, matching the
//! half-close semantics of a TLS stream.

pub(crate) mod ca;
use ca::default_roots;
use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use async_channel::{Receiver, Sender};
use async_dup::{Arc as SharedStream, Mutex as SharedStreamLock};
use async_net::{TcpListener, TcpStream};
use futures_lite::io::{AsyncReadExt, AsyncWriteExt};
use futures_rustls::{TlsAcceptor, TlsConnector};
use futures_util::future::{select, Either};
use rquickjs::{Array, Ctx, Exception, Function, IntoJs, Object, Result, TypedArray};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use rustls::RootCertStore;

use crate::engine::event_loop::TaskDelivery;

const DEFAULT_HANDSHAKE_TIMEOUT_MS: f64 = 120_000.0;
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

#[derive(Clone, Default)]
struct SocketInfo {
    local: Option<SocketAddr>,
    remote: Option<SocketAddr>,
}

struct ContextEntry {
    certificates: Option<Vec<CertificateDer<'static>>>,
    key: Option<PrivateKeyDer<'static>>,
    roots: Option<Arc<RootCertStore>>,
}

type TlsStream = futures_rustls::TlsStream<TcpStream>;
type SharedTls = SharedStream<SharedStreamLock<TlsStream>>;

struct SocketEntry {
    stream: Option<SharedTls>,
    info: SocketInfo,
    cancel: Cancel,
    refed: bool,
    tasks: Vec<u64>,
}

struct RawEntry {
    tcp: TcpStream,
    info: SocketInfo,
}

struct ServerEntry {
    listener: Option<TcpListener>,
    config: Option<Arc<rustls::ServerConfig>>,
    handshake_timeout: Duration,
    raw: HashMap<u64, RawEntry>,
    cancel: Cancel,
    refed: bool,
    tasks: Vec<u64>,
}

struct State {
    ca: ca::Authorities,
    next_socket_id: u64,
    sockets: HashMap<u64, SocketEntry>,
    next_server_id: u64,
    servers: HashMap<u64, ServerEntry>,
    next_context_id: u64,
    contexts: HashMap<u64, ContextEntry>,
}

impl State {
    fn new() -> Self {
        Self {
            ca: ca::Authorities::default(),
            next_socket_id: 1,
            sockets: HashMap::new(),
            next_server_id: 1,
            servers: HashMap::new(),
            next_context_id: 1,
            contexts: HashMap::new(),
        }
    }

    fn allocate_socket_id(&mut self) -> u64 {
        let id = self.next_socket_id;
        self.next_socket_id = self.next_socket_id.wrapping_add(1).max(1);
        id
    }

    fn allocate_server_id(&mut self) -> u64 {
        let id = self.next_server_id.max(self.next_socket_id);
        self.next_server_id = id.wrapping_add(1).max(1);
        self.next_socket_id = self.next_server_id;
        id
    }

    fn allocate_context_id(&mut self) -> u64 {
        let id = self.next_context_id;
        self.next_context_id = self.next_context_id.wrapping_add(1).max(1);
        id
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::new());
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    STATE.with(|state| {
        *state.borrow_mut() = State {
            ca: ca::Authorities::new(),
            ..State::new()
        }
    });

    let tls = Object::new(ctx.clone())?;
    ca::install(&tls)?;
    tls.set("_cipherSuites", js_cipher_suites)?;
    tls.set("_certificateCompression", js_certificate_compression)?;
    tls.set("_canonicalIp", js_canonical_ip)?;
    tls.set("_createContext", js_create_context)?;
    tls.set("_createSocket", js_create_socket)?;
    tls.set("_connect", js_connect)?;
    tls.set("_read", js_read)?;
    tls.set("_write", js_write)?;
    tls.set("_shutdown", js_shutdown)?;
    tls.set("_destroy", js_destroy)?;
    tls.set("_setRef", js_set_ref)?;
    tls.set("_hasRef", js_has_ref)?;
    tls.set("_setNoDelay", js_set_no_delay)?;
    tls.set("_setKeepAlive", js_set_keep_alive)?;
    tls.set("_createServer", js_create_server)?;
    tls.set("_bind", js_bind)?;
    tls.set("_accept", js_accept)?;
    tls.set("_handshake", js_handshake)?;
    tls.set("_dropRaw", js_drop_raw)?;
    tls.set("_closeServer", js_close_server)?;
    njs.set("tls", tls)?;
    Ok(())
}

#[rquickjs::function]
pub fn create_context(
    ctx: Ctx<'_>,
    cert: Option<String>,
    key: Option<String>,
    ca: Option<String>,
) -> Result<f64> {
    let certificates = match cert.as_deref() {
        Some(pem) => Some(parse_certificates(&ctx, pem, "cert")?),
        None => None,
    };
    let key = match key.as_deref() {
        Some(pem) => Some(parse_private_key(&ctx, pem)?),
        None => None,
    };
    let roots = match ca.as_deref() {
        Some(pem) => Some(Arc::new(parse_roots(&ctx, pem)?)),
        None => None,
    };
    let id = STATE.with(|state| {
        let mut state = state.borrow_mut();
        let id = state.allocate_context_id();
        state.contexts.insert(
            id,
            ContextEntry {
                certificates,
                key,
                roots,
            },
        );
        id
    });
    Ok(id as f64)
}

#[rquickjs::function]
pub fn create_socket() -> f64 {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let id = state.allocate_socket_id();
        state.sockets.insert(
            id,
            SocketEntry {
                stream: None,
                info: SocketInfo::default(),
                cancel: Cancel::new(),
                refed: true,
                tasks: Vec::new(),
            },
        );
        id as f64
    })
}

#[rquickjs::function]
pub fn connect<'js>(
    ctx: Ctx<'js>,
    id: f64,
    options: Object<'js>,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    let host: String = options.get("host")?;
    let port = port_number(&ctx, options.get("port")?)?;
    let servername: Option<String> = options.get("servername")?;
    let ca: Option<String> = options.get("ca")?;
    let context: Option<f64> = options.get("contextId")?;
    let alpn: Array<'js> = options.get("alpn")?;
    let min_version: Option<String> = options.get("minVersion")?;
    let max_version: Option<String> = options.get("maxVersion")?;
    let reject_unauthorized: bool = options.get("rejectUnauthorized")?;
    let family: i32 = options.get("family")?;
    let handshake_timeout: f64 = options.get("handshakeTimeout")?;
    if !reject_unauthorized {
        return Err(Exception::throw_type(
            &ctx,
            "node:tls cannot disable certificate verification (rejectUnauthorized: false is unsupported)",
        ));
    }
    if family != 0 && family != 4 && family != 6 {
        return Err(Exception::throw_type(&ctx, "family must be 0, 4, or 6"));
    }
    let context = match context {
        Some(id) => Some(parse_context_id(&ctx, id)?),
        None => None,
    };
    let alpn = copy_alpn(&ctx, &alpn)?;
    let explicit_servername = servername.as_deref().filter(|name| !name.is_empty());
    let tls_name = explicit_servername.unwrap_or(&host).to_string();
    let server_name = ServerName::try_from(tls_name).map_err(|error| {
        Exception::throw_type(&ctx, &format!("invalid TLS server name: {error}"))
    })?;
    let config = build_client_config(
        &ctx,
        context,
        ca.as_deref(),
        &alpn,
        min_version.as_deref(),
        max_version.as_deref(),
        explicit_servername.is_some(),
    )?;
    let timeout = normalize_handshake_timeout(handshake_timeout);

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
                return io_error_delivery(error, "getaddrinfo", Some(host), Some(port));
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
                format!("no address of family {family} for {host_for_error}"),
                "getaddrinfo",
                Some(host_for_error),
                Some(port),
                None,
            );
        }

        let mut last_error = None;
        for address in addresses {
            match cancellable(&cancel, TcpStream::connect(address)).await {
                None => {
                    remove_socket(id);
                    return closed_delivery("connect", "Socket has been destroyed", None);
                }
                Some(Ok(tcp)) => {
                    let info = SocketInfo {
                        local: tcp.local_addr().ok(),
                        remote: tcp.peer_addr().ok(),
                    };
                    let connector = TlsConnector::from(config.clone());
                    let handshake = connector.connect(server_name.clone(), tcp);
                    let outcome = if timeout.is_zero() {
                        cancellable(&cancel, handshake).await.map(Either::Right)
                    } else {
                        let timed = async {
                            select(
                                Box::pin(handshake),
                                Box::pin(async_io::Timer::after(timeout)),
                            )
                            .await
                        };
                        match cancellable(&cancel, timed).await {
                            None => None,
                            Some(Either::Left((result, _timer))) => Some(Either::Right(result)),
                            Some(Either::Right((_timer, result))) => Some(Either::Left(result)),
                        }
                    };
                    return match outcome {
                        None => {
                            remove_socket(id);
                            closed_delivery("connect", "Socket has been destroyed", info.remote)
                        }
                        Some(Either::Left(_)) => {
                            remove_socket(id);
                            error_delivery(
                                "ETIMEDOUT",
                                "TLS handshake timed out".to_string(),
                                "connect",
                                address_of(info.remote),
                                port_of(info.remote),
                                None,
                            )
                        }
                        Some(Either::Right(Ok(stream))) => {
                            let details = client_details(stream.get_ref().1);
                            let stream: futures_rustls::TlsStream<TcpStream> = stream.into();
                            let stream = SharedStream::new(SharedStreamLock::new(stream));
                            let stored = STATE.with(|state| {
                                let mut state = state.borrow_mut();
                                match state.sockets.get_mut(&id) {
                                    Some(entry) => {
                                        entry.stream = Some(stream);
                                        entry.info = info.clone();
                                        true
                                    }
                                    None => false,
                                }
                            });
                            if stored {
                                socket_info_delivery(info, details)
                            } else {
                                closed_delivery("connect", "Socket has been destroyed", info.remote)
                            }
                        }
                        Some(Either::Right(Err(error))) => {
                            remove_socket(id);
                            tls_io_error_delivery(error, "connect", info)
                        }
                    };
                }
                Some(Err(error)) => last_error = Some(error),
            }
        }
        remove_socket(id);
        io_error_delivery(
            last_error.unwrap_or_else(|| io::Error::other("connection failed")),
            "connect",
            Some(host_for_error),
            Some(port),
        )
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
    let (stream, info, cancel, refed) = socket_parts(&ctx, id)?;
    let future = async move {
        let mut stream = stream;
        let mut buffer = vec![0u8; limit];
        match cancellable(&cancel, stream.read(&mut buffer)).await {
            None => closed_delivery("read", "Socket has been closed", info.remote),
            Some(Err(error)) => tls_io_error_delivery(error, "read", info),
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
    let (stream, info, cancel, refed) = socket_parts(&ctx, id)?;
    let future = async move {
        let mut stream = stream;
        let written = async {
            stream.write_all(&bytes).await?;
            stream.flush().await
        };
        match cancellable(&cancel, written).await {
            None => closed_delivery("write", "Socket has been closed", info.remote),
            Some(Err(error)) => tls_io_error_delivery(error, "write", info),
            Some(Ok(())) => unit_delivery(),
        }
    };
    schedule_socket(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn shutdown<'js>(
    ctx: Ctx<'js>,
    id: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    let (stream, info, cancel, refed) = socket_parts(&ctx, id)?;
    let future = async move {
        let mut stream = stream;
        let closed = async { stream.close().await };
        match cancellable(&cancel, closed).await {
            None => closed_delivery("shutdown", "Socket has been closed", info.remote),
            Some(Err(error)) => tls_io_error_delivery(error, "shutdown", info),
            Some(Ok(())) => unit_delivery(),
        }
    };
    schedule_socket(&ctx, id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn destroy(id: f64) {
    let Some(id) = numeric_id(id) else {
        return;
    };
    remove_socket(id);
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
pub fn set_no_delay<'js>(ctx: Ctx<'js>, id: f64, no_delay: bool) -> Result<()> {
    let id = parse_socket_id(&ctx, id)?;
    let stream = socket_stream(&ctx, id)?;
    if let Some(guard) = stream.0.try_lock() {
        let (tcp, _) = guard.get_ref();
        tcp.set_nodelay(no_delay).map_err(|error| {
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
    let stream = socket_stream(&ctx, id)?;
    #[cfg(unix)]
    if let Some(guard) = stream.0.try_lock() {
        use std::os::fd::AsRawFd;
        let (tcp, _) = guard.get_ref();
        super::node_net::set_keepalive_fd(tcp.as_raw_fd(), enable, initial_delay_ms).map_err(
            |error| Exception::throw_message(&ctx, &format!("setKeepAlive failed: {error}")),
        )?;
    }
    #[cfg(not(unix))]
    {
        let _ = (stream, enable, initial_delay_ms);
    }
    Ok(())
}

#[rquickjs::function]
pub fn create_server() -> f64 {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let id = state.allocate_server_id();
        state.servers.insert(
            id,
            ServerEntry {
                listener: None,
                config: None,
                handshake_timeout: Duration::from_millis(DEFAULT_HANDSHAKE_TIMEOUT_MS as u64),
                raw: HashMap::new(),
                cancel: Cancel::new(),
                refed: true,
                tasks: Vec::new(),
            },
        );
        id as f64
    })
}

#[rquickjs::function]
pub fn bind<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    options: Object<'js>,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let server_id = parse_server_id(&ctx, server_id)?;
    let host: String = options.get("host")?;
    let port = port_number(&ctx, options.get("port")?)?;
    let backlog: f64 = options.get("backlog")?;
    let context_id: f64 = options.get("contextId")?;
    let alpn: Array<'js> = options.get("alpn")?;
    let min_version: Option<String> = options.get("minVersion")?;
    let max_version: Option<String> = options.get("maxVersion")?;
    let handshake_timeout: f64 = options.get("handshakeTimeout")?;
    if !backlog.is_finite() || backlog < 0.0 || backlog.fract() != 0.0 {
        return Err(Exception::throw_type(
            &ctx,
            "backlog must be a non-negative integer",
        ));
    }
    let context_id = parse_context_id(&ctx, context_id)?;
    let alpn = copy_alpn(&ctx, &alpn)?;
    let config = build_server_config(
        &ctx,
        context_id,
        &alpn,
        min_version.as_deref(),
        max_version.as_deref(),
    )?;
    let timeout = normalize_handshake_timeout(handshake_timeout);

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
                            entry.listener = Some(listener);
                            entry.config = Some(config);
                            entry.handshake_timeout = timeout;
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
pub fn accept<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let server_id = parse_server_id(&ctx, server_id)?;
    let (listener, cancel, refed) = STATE.with(|state| -> Result<_> {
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
        let listener_address = listener.local_addr().ok();
        let (tcp, remote) = match cancellable(&cancel, listener.accept()).await {
            None => return server_closed_delivery("accept", listener_address, None),
            Some(Err(error)) => {
                return io_error_delivery(
                    error,
                    "accept",
                    address_of(listener_address),
                    port_of(listener_address),
                )
            }
            Some(Ok(accepted)) => accepted,
        };
        let local = match tcp.local_addr() {
            Ok(local) => local,
            Err(error) => {
                return io_error_delivery(
                    error,
                    "accept",
                    address_of(listener_address),
                    port_of(listener_address),
                )
            }
        };
        let info = SocketInfo {
            local: Some(local),
            remote: Some(remote),
        };
        raw_accepted_delivery(server_id, tcp, info)
    };
    schedule_server(&ctx, server_id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn handshake<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    raw_id: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let server_id = parse_server_id(&ctx, server_id)?;
    let raw_id = numeric_id(raw_id)
        .ok_or_else(|| Exception::throw_type(&ctx, "invalid raw TLS socket handle"))?;
    let (raw, config, timeout, cancel, refed) =
        STATE.with(|state| -> Result<_> {
            let mut state = state.borrow_mut();
            let entry = state
                .servers
                .get_mut(&server_id)
                .ok_or_else(|| Exception::throw_type(&ctx, "server handle is not registered"))?;
            let config = entry.config.clone().ok_or_else(|| {
                Exception::throw_type(&ctx, "server TLS configuration is missing")
            })?;
            let raw = entry.raw.remove(&raw_id).ok_or_else(|| {
                Exception::throw_type(&ctx, "raw TLS socket is no longer available")
            })?;
            Ok((
                raw,
                config,
                entry.handshake_timeout,
                entry.cancel.clone(),
                entry.refed,
            ))
        })?;

    let info = raw.info.clone();
    let future = async move {
        let acceptor = TlsAcceptor::from(config);
        let handshake = acceptor.accept(raw.tcp);
        let outcome = if timeout.is_zero() {
            cancellable(&cancel, handshake).await.map(Either::Right)
        } else {
            let timed = async {
                select(
                    Box::pin(handshake),
                    Box::pin(async_io::Timer::after(timeout)),
                )
                .await
            };
            match cancellable(&cancel, timed).await {
                None => None,
                Some(Either::Left((result, _timer))) => Some(Either::Right(result)),
                Some(Either::Right((_timer, result))) => Some(Either::Left(result)),
            }
        };
        match outcome {
            None => server_closed_delivery("handshake", info.local, None),
            Some(Either::Left(_)) => handshake_error_delivery(
                "ETIMEDOUT".to_string(),
                "TLS handshake timed out".to_string(),
                info,
            ),
            Some(Either::Right(Err(error))) => {
                let (code, message) = tls_io_error(&error);
                handshake_error_delivery(code, message, info)
            }
            Some(Either::Right(Ok(stream))) => {
                let details = server_details(stream.get_ref().1);
                let stream: futures_rustls::TlsStream<TcpStream> = stream.into();
                let stream = SharedStream::new(SharedStreamLock::new(stream));
                match store_accepted(server_id, stream, info.clone()) {
                    Some(socket_id) => accepted_delivery(socket_id, info, details),
                    None => server_closed_delivery("handshake", info.local, None),
                }
            }
        }
    };
    schedule_server(&ctx, server_id, refed, resolve, reject, future)
}

#[rquickjs::function]
pub fn drop_raw(server_id: f64, raw_id: f64) {
    let (Some(server_id), Some(raw_id)) = (numeric_id(server_id), numeric_id(raw_id)) else {
        return;
    };
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().servers.get_mut(&server_id) {
            entry.raw.remove(&raw_id);
        }
    });
}

#[rquickjs::function]
pub fn close_server(server_id: f64) {
    let Some(server_id) = numeric_id(server_id) else {
        return;
    };
    remove_server(server_id);
}

fn store_accepted(server_id: u64, stream: SharedTls, info: SocketInfo) -> Option<u64> {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if !state.servers.contains_key(&server_id) {
            return None;
        }
        let socket_id = state.allocate_socket_id();
        state.sockets.insert(
            socket_id,
            SocketEntry {
                stream: Some(stream),
                info,
                cancel: Cancel::new(),
                refed: true,
                tasks: Vec::new(),
            },
        );
        Some(socket_id)
    })
}

fn socket_parts(ctx: &Ctx<'_>, id: u64) -> Result<(SharedTls, SocketInfo, Cancel, bool)> {
    STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state
            .sockets
            .get(&id)
            .ok_or_else(|| Exception::throw_type(ctx, "socket handle is not registered"))?;
        let stream = entry
            .stream
            .clone()
            .ok_or_else(|| Exception::throw_type(ctx, "socket is not connected"))?;
        Ok((
            stream,
            entry.info.clone(),
            entry.cancel.clone(),
            entry.refed,
        ))
    })
}

fn socket_stream(ctx: &Ctx<'_>, id: u64) -> Result<SharedTls> {
    STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        state
            .sockets
            .get(&id)
            .and_then(|entry| entry.stream.clone())
            .ok_or_else(|| Exception::throw_type(ctx, "socket is not connected"))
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

fn parse_certificates(
    ctx: &Ctx<'_>,
    pem: &str,
    name: &str,
) -> Result<Vec<CertificateDer<'static>>> {
    let mut certificates = Vec::new();
    for item in CertificateDer::pem_slice_iter(pem.as_bytes()) {
        certificates.push(item.map_err(|error| {
            Exception::throw_type(ctx, &format!("invalid {name} certificate PEM: {error}"))
        })?);
    }
    if certificates.is_empty() {
        return Err(Exception::throw_type(
            ctx,
            &format!("{name} must contain at least one PEM certificate"),
        ));
    }
    Ok(certificates)
}

fn parse_private_key(ctx: &Ctx<'_>, pem: &str) -> Result<PrivateKeyDer<'static>> {
    PrivateKeyDer::from_pem_slice(pem.as_bytes())
        .map_err(|error| Exception::throw_type(ctx, &format!("invalid private key PEM: {error}")))
}

pub(super) fn parse_roots(ctx: &Ctx<'_>, pem: &str) -> Result<RootCertStore> {
    let mut roots = RootCertStore::empty();
    let mut certificates = Vec::new();
    for item in CertificateDer::pem_slice_iter(pem.as_bytes()) {
        certificates.push(item.map_err(|error| {
            Exception::throw_type(ctx, &format!("invalid CA certificate PEM: {error}"))
        })?);
    }
    if certificates.is_empty() {
        return Err(Exception::throw_type(
            ctx,
            "ca must contain at least one PEM certificate",
        ));
    }
    let (added, ignored) = roots.add_parsable_certificates(certificates);
    if added == 0 || ignored > 0 {
        return Err(Exception::throw_type(
            ctx,
            "ca contains an invalid certificate",
        ));
    }
    Ok(roots)
}

#[rquickjs::function]
pub fn canonical_ip(name: String) -> Option<String> {
    name.parse::<std::net::IpAddr>()
        .ok()
        .map(|ip| ip.to_string())
}

#[rquickjs::function]
pub fn cipher_suites() -> Vec<String> {
    rustls::crypto::CryptoProvider::get_default()
        .unwrap()
        .cipher_suites
        .iter()
        .map(|suite| {
            let (name, _) = cipher_details(Some(*suite));
            if name.starts_with("TLS_ECDHE_") {
                name.trim_start_matches("TLS_")
                    .replace("_WITH_", "-")
                    .replace("AES_", "AES")
                    .replace('_', "-")
                    .replace("CHACHA20-POLY1305-SHA256", "CHACHA20-POLY1305")
            } else {
                name
            }
        })
        .collect()
}

#[rquickjs::function]
pub fn certificate_compression() -> Vec<String> {
    rustls::compress::default_cert_compressors()
        .iter()
        .map(|c| format!("{:?}", c.algorithm()).to_lowercase())
        .collect()
}

fn protocol_versions(
    ctx: &Ctx<'_>,
    min_version: Option<&str>,
    max_version: Option<&str>,
) -> Result<Vec<&'static rustls::SupportedProtocolVersion>> {
    fn rank(ctx: &Ctx<'_>, name: &str) -> Result<u8> {
        match name {
            "TLSv1.2" => Ok(2),
            "TLSv1.3" => Ok(3),
            _ => Err(Exception::throw_type(
                ctx,
                &format!("unsupported TLS version '{name}'; node:tls supports TLSv1.2 and TLSv1.3"),
            )),
        }
    }
    let min = min_version.unwrap_or("TLSv1.2");
    let max = max_version.unwrap_or("TLSv1.3");
    let min_rank = rank(ctx, min)?;
    let max_rank = rank(ctx, max)?;
    if min_rank > max_rank {
        return Err(Exception::throw_type(
            ctx,
            "minVersion must not be greater than maxVersion",
        ));
    }
    let mut versions = Vec::new();
    if min_rank <= 2 && max_rank >= 2 {
        versions.push(&rustls::version::TLS12);
    }
    if min_rank <= 3 && max_rank >= 3 {
        versions.push(&rustls::version::TLS13);
    }
    Ok(versions)
}

fn build_client_config(
    ctx: &Ctx<'_>,
    context_id: Option<u64>,
    ca: Option<&str>,
    alpn: &[Vec<u8>],
    min_version: Option<&str>,
    max_version: Option<&str>,
    enable_sni: bool,
) -> Result<Arc<rustls::ClientConfig>> {
    let context_roots = match context_id {
        Some(id) => STATE.with(|state| {
            state
                .borrow()
                .contexts
                .get(&id)
                .and_then(|entry| entry.roots.clone())
        }),
        None => None,
    };
    let roots = match (context_roots, ca) {
        (Some(roots), _) => (*roots).clone(),
        (None, Some(pem)) => parse_roots(ctx, pem)?,
        (None, None) => default_roots(),
    };
    let versions = protocol_versions(ctx, min_version, max_version)?;
    let mut config = rustls::ClientConfig::builder_with_protocol_versions(&versions)
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.enable_sni = enable_sni;
    config.alpn_protocols = alpn.to_vec();
    Ok(Arc::new(config))
}

fn build_server_config(
    ctx: &Ctx<'_>,
    context_id: u64,
    alpn: &[Vec<u8>],
    min_version: Option<&str>,
    max_version: Option<&str>,
) -> Result<Arc<rustls::ServerConfig>> {
    let (certificates, key) = STATE.with(|state| {
        state
            .borrow()
            .contexts
            .get(&context_id)
            .map(|entry| {
                (
                    entry.certificates.clone(),
                    entry.key.as_ref().map(|key| key.clone_key()),
                )
            })
            .unwrap_or((None, None))
    });
    let certificates = certificates.ok_or_else(|| {
        Exception::throw_type(ctx, "TLS server requires a `cert` PEM certificate chain")
    })?;
    let key = key
        .ok_or_else(|| Exception::throw_type(ctx, "TLS server requires a `key` PEM private key"))?;
    let versions = protocol_versions(ctx, min_version, max_version)?;
    let mut config = rustls::ServerConfig::builder_with_protocol_versions(&versions)
        .with_no_client_auth()
        .with_single_cert(certificates, key)
        .map_err(|error| {
            Exception::throw_type(ctx, &format!("invalid TLS certificate or key: {error}"))
        })?;
    config.alpn_protocols = alpn.to_vec();
    Ok(Arc::new(config))
}

#[derive(Clone)]
struct TlsDetails {
    protocol: String,
    alpn: Option<String>,
    cipher_name: String,
    cipher_standard: String,
    cipher_version: String,
    authorized: bool,
    authorization_error: Option<String>,
    peer_certificate: Option<Vec<u8>>,
}

fn protocol_name(version: Option<rustls::ProtocolVersion>) -> String {
    match version {
        Some(rustls::ProtocolVersion::TLSv1_2) => "TLSv1.2".to_string(),
        Some(rustls::ProtocolVersion::TLSv1_3) => "TLSv1.3".to_string(),
        Some(other) => format!("{other:?}"),
        None => "unknown".to_string(),
    }
}

fn cipher_details(suite: Option<rustls::SupportedCipherSuite>) -> (String, String) {
    let standard = suite
        .map(|suite| format!("{:?}", suite.suite()))
        .unwrap_or_else(|| "unknown".to_string());
    match standard.strip_prefix("TLS13_") {
        Some(suffix) => {
            let name = format!("TLS_{suffix}");
            (name.clone(), name)
        }
        None => (standard.clone(), standard),
    }
}

fn common_details(
    protocol: String,
    alpn: Option<Vec<u8>>,
    cipher: Option<rustls::SupportedCipherSuite>,
    authorized: bool,
    authorization_error: Option<String>,
    peer_certificate: Option<Vec<u8>>,
) -> TlsDetails {
    let (cipher_name, cipher_standard) = cipher_details(cipher);
    TlsDetails {
        protocol: protocol.clone(),
        alpn: alpn.map(|value| String::from_utf8_lossy(&value).into_owned()),
        cipher_name,
        cipher_standard,
        cipher_version: protocol,
        authorized,
        authorization_error,
        peer_certificate,
    }
}

fn client_details(connection: &rustls::ClientConnection) -> TlsDetails {
    common_details(
        protocol_name(connection.protocol_version()),
        connection.alpn_protocol().map(|value| value.to_vec()),
        connection.negotiated_cipher_suite(),
        true,
        None,
        connection
            .peer_certificates()
            .and_then(|certificates| certificates.first())
            .map(|certificate| certificate.as_ref().to_vec()),
    )
}

fn server_details(connection: &rustls::ServerConnection) -> TlsDetails {
    common_details(
        protocol_name(connection.protocol_version()),
        connection.alpn_protocol().map(|value| value.to_vec()),
        connection.negotiated_cipher_suite(),
        false,
        None,
        connection
            .peer_certificates()
            .and_then(|certificates| certificates.first())
            .map(|certificate| certificate.as_ref().to_vec()),
    )
}

fn copy_alpn<'js>(ctx: &Ctx<'js>, values: &Array<'js>) -> Result<Vec<Vec<u8>>> {
    let mut protocols = Vec::with_capacity(values.len());
    for value in values.iter::<TypedArray<'js, u8>>() {
        let value = value?;
        protocols.push(super::copy_typed_bytes(&value));
    }
    if protocols.iter().any(|protocol| protocol.len() > 255) {
        return Err(Exception::throw_type(
            ctx,
            "each ALPN protocol must be at most 255 bytes",
        ));
    }
    Ok(protocols)
}

fn normalize_handshake_timeout(value: f64) -> Duration {
    let millis = if value.is_finite() && value > 0.0 {
        value
    } else {
        DEFAULT_HANDSHAKE_TIMEOUT_MS
    };
    Duration::from_millis(millis.min(600_000.0) as u64)
}

fn parse_context_id(ctx: &Ctx<'_>, value: f64) -> Result<u64> {
    let id = numeric_id(value)
        .ok_or_else(|| Exception::throw_type(ctx, "invalid secure context handle"))?;
    let exists = STATE.with(|state| state.borrow().contexts.contains_key(&id));
    if !exists {
        return Err(Exception::throw_type(
            ctx,
            "secure context handle is not registered",
        ));
    }
    Ok(id)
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
            entry.cancel.close();
        }
    });
}

fn remove_server(id: u64) {
    STATE.with(|state| {
        if let Some(entry) = state.borrow_mut().servers.remove(&id) {
            entry.cancel.close();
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

fn socket_info_delivery(info: SocketInfo, details: TlsDetails) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let object = socket_info_value(ctx, &info)?;
        apply_tls_details(ctx, &object, &details)?;
        Ok(object.into_value())
    })
}

fn raw_accepted_delivery(server_id: u64, tcp: TcpStream, info: SocketInfo) -> TaskDelivery {
    let stored = STATE.with(|state| {
        let mut state = state.borrow_mut();
        if !state.servers.contains_key(&server_id) {
            return None;
        }
        let raw_id = state.allocate_socket_id();
        let entry = state.servers.get_mut(&server_id)?;
        entry.raw.insert(
            raw_id,
            RawEntry {
                tcp,
                info: info.clone(),
            },
        );
        Some(raw_id)
    });
    match stored {
        Some(raw_id) => raw_delivery(raw_id, info),
        None => server_closed_delivery("accept", info.local, None),
    }
}

fn raw_delivery(raw_id: u64, info: SocketInfo) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let object = socket_info_value(ctx, &info)?;
        object.set("rawId", raw_id as f64)?;
        Ok(object.into_value())
    })
}

fn accepted_delivery(id: u64, info: SocketInfo, details: TlsDetails) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let object = socket_info_value(ctx, &info)?;
        object.set("id", id as f64)?;
        apply_tls_details(ctx, &object, &details)?;
        Ok(object.into_value())
    })
}

fn handshake_error_delivery(code: String, message: String, info: SocketInfo) -> TaskDelivery {
    TaskDelivery::resolve(move |ctx| {
        let object = socket_info_value(ctx, &info)?;
        object.set("handshakeError", true)?;
        let error = Object::new(ctx.clone())?;
        error.set("code", code)?;
        error.set("message", message)?;
        object.set("error", error)?;
        Ok(object.into_value())
    })
}

fn apply_tls_details<'js>(
    ctx: &Ctx<'js>,
    object: &Object<'js>,
    details: &TlsDetails,
) -> rquickjs::Result<()> {
    object.set("protocol", details.protocol.as_str())?;
    match details.alpn.as_deref() {
        Some(protocol) => object.set("alpnProtocol", protocol)?,
        None => object.set("alpnProtocol", false)?,
    }
    let cipher = Object::new(ctx.clone())?;
    cipher.set("name", details.cipher_name.as_str())?;
    cipher.set("standardName", details.cipher_standard.as_str())?;
    cipher.set("version", details.cipher_version.as_str())?;
    object.set("cipher", cipher)?;
    object.set("authorized", details.authorized)?;
    if let Some(error) = details.authorization_error.as_deref() {
        object.set("authorizationError", error)?;
    }
    if let Some(certificate) = details.peer_certificate.as_ref() {
        object.set(
            "peerCertificate",
            TypedArray::new(ctx.clone(), certificate.clone())?,
        )?;
    }
    Ok(())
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

fn tls_io_error(error: &io::Error) -> (String, String) {
    if let Some(inner) = error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
    {
        return (
            super::node_http::tls_error_code(inner).to_string(),
            format!("TLS error: {inner}"),
        );
    }
    (error_code(error).to_string(), error.to_string())
}

fn tls_io_error_delivery(
    error: io::Error,
    syscall: &'static str,
    info: SocketInfo,
) -> TaskDelivery {
    let (code, message) = tls_io_error(&error);
    error_delivery(
        code,
        message,
        syscall,
        address_of(info.remote),
        port_of(info.remote),
        error.raw_os_error(),
    )
}

fn io_error_delivery(
    error: io::Error,
    syscall: &'static str,
    address: Option<String>,
    port: Option<u16>,
) -> TaskDelivery {
    let (code, message) = tls_io_error(&error);
    error_delivery(code, message, syscall, address, port, error.raw_os_error())
}

fn error_delivery(
    code: impl Into<String>,
    message: String,
    syscall: &'static str,
    address: Option<String>,
    port: Option<u16>,
    errno: Option<i32>,
) -> TaskDelivery {
    let code = code.into();
    TaskDelivery::reject(move |ctx| {
        let object = Object::new(ctx.clone())?;
        object.set("code", code.as_str())?;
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
