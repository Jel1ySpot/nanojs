//! Node-compatible `node:http` and `node:https` with HTTP/1.1 keep-alive.
//!
//! The native layer owns framed HTTP/1.1 connections. Requests and response
//! bodies are still fully buffered and bounded; that keeps the JS surface
//! simple while allowing a connection to serve multiple exchanges. Client
//! connections are pooled by transport identity (scheme, TCP address, TLS
//! trust/SNI), and server connections keep their read buffer across requests
//! so pipelined or upgrade bytes are not lost.
//!
//! `Connection: upgrade` requests are transferred to `node:net` as real
//! sockets. Both the server and client hand the JS side any bytes that were
//! already buffered after the HTTP head. TLS upgrader transfer is not exposed
//! because the installed rustls session cannot be moved into `node:net`
//! without losing its state.
//!
//! All bookkeeping stays on the JS thread. Futures move only owned Rust data
//! (URLs, byte buffers, sockets) and never hold a `Ctx` or a JS value across
//! an await.

use super::handle::{CancelToken, HandleTable};
use std::cell::{Cell, RefCell};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::io::{self, Write as _};
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::node_cluster::ServerListener;
use async_channel::{Receiver, Sender};
use async_dup::{Arc as SharedStream, Mutex as SharedStreamLock};
use async_net::TcpStream;
use futures_lite::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use futures_lite::StreamExt;
use futures_rustls::{TlsAcceptor, TlsConnector};
use futures_util::future::{select, Either};
use futures_util::stream::FuturesUnordered;
use rquickjs::{Array, Ctx, Exception, IntoJs, Object, Promise, Result, TypedArray, Value};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use url::Url;

use crate::engine::event_loop::TaskDelivery;

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_CHUNK_LINE_BYTES: usize = 8 * 1024;
const MAX_POOLED_PER_KEY: usize = 8;
const SERVER_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const CLIENT_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_SERVER_REQUEST_TIMEOUT_MS: u64 = 300_000;

#[derive(Default)]
struct HttpHandles {
    servers: RefCell<HandleTable<Rc<ServerShared>>>,
    pool: RefCell<HashMap<String, Vec<PooledConnection>>>,
    responses: RefCell<HandleTable<ResponseSlot>>,
    clients: RefCell<HandleTable<CancelToken>>,
}

fn http_handles(ctx: &Ctx) -> Rc<HttpHandles> {
    super::state(ctx)
}

struct ServerShared {
    id: u64,
    listener: RefCell<Option<HttpListener>>,
    pipe_path: RefCell<Option<String>>,
    tls: Option<Arc<rustls::ServerConfig>>,
    closed: Cell<bool>,
    driver_started: Cell<bool>,
    tasks: super::promise::HandlePromises,
    connections: Cell<usize>,
    headers_timeout: Cell<u64>,
    max_headers: Cell<usize>,
    idle_timeout: Cell<u64>,
    no_delay: Cell<bool>,
    timeout_ms: Cell<u64>,
    close: CancelToken,
    ready_sender: Sender<ServerEvent>,
    ready_receiver: Receiver<ServerEvent>,
}

struct PooledConnection {
    agent_id: u64,
    conn: HttpConn,
}

struct ResponseSlot {
    server_id: u64,
    sender: Sender<ServerCommand>,
}

enum ServerCommand {
    Write(Vec<u8>),
    Respond(ServerResponseJob),
    Abort,
}

struct ServerResponseJob {
    status: u16,
    status_message: String,
    headers: Vec<(String, String)>,
    trailers: Vec<(String, String)>,
    body: Vec<u8>,
    flushed: bool,
    send_date: bool,
    remove_connection: bool,
    ack: Sender<std::result::Result<(), HttpError>>,
}

enum ServerEvent {
    Request(ServerRequestPayload),
    Disconnected(u64),
    Upgrade(ServerUpgradePayload),
    Error(HttpError),
}

#[derive(Clone)]
enum HttpListener {
    Tcp(ServerListener),
    #[cfg(unix)]
    Pipe(super::node_cluster::PipeListener),
}

impl HttpListener {
    async fn accept(&self) -> io::Result<HttpIo> {
        match self {
            Self::Tcp(listener) => listener
                .accept()
                .await
                .map(|(stream, _)| HttpIo::Plain(stream)),
            #[cfg(unix)]
            Self::Pipe(listener) => listener.accept().await.map(HttpIo::Pipe),
        }
    }
}

#[derive(Clone)]
enum HttpIo {
    #[cfg(unix)]
    Pipe(async_net::unix::UnixStream),
    Plain(TcpStream),
    ClientTls(SharedStream<SharedStreamLock<futures_rustls::client::TlsStream<TcpStream>>>),
    ServerTls(SharedStream<SharedStreamLock<futures_rustls::server::TlsStream<TcpStream>>>),
}

impl AsyncRead for HttpIo {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            #[cfg(unix)]
            HttpIo::Pipe(stream) => Pin::new(stream).poll_read(cx, buf),
            HttpIo::Plain(stream) => Pin::new(stream).poll_read(cx, buf),
            HttpIo::ClientTls(stream) => Pin::new(stream).poll_read(cx, buf),
            HttpIo::ServerTls(stream) => Pin::new(stream).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for HttpIo {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            #[cfg(unix)]
            HttpIo::Pipe(stream) => Pin::new(stream).poll_write(cx, buf),
            HttpIo::Plain(stream) => Pin::new(stream).poll_write(cx, buf),
            HttpIo::ClientTls(stream) => Pin::new(stream).poll_write(cx, buf),
            HttpIo::ServerTls(stream) => Pin::new(stream).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            #[cfg(unix)]
            HttpIo::Pipe(stream) => Pin::new(stream).poll_flush(cx),
            HttpIo::Plain(stream) => Pin::new(stream).poll_flush(cx),
            HttpIo::ClientTls(stream) => Pin::new(stream).poll_flush(cx),
            HttpIo::ServerTls(stream) => Pin::new(stream).poll_flush(cx),
        }
    }

    fn poll_close(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            #[cfg(unix)]
            HttpIo::Pipe(stream) => Pin::new(stream).poll_close(cx),
            HttpIo::Plain(stream) => Pin::new(stream).poll_close(cx),
            HttpIo::ClientTls(stream) => Pin::new(stream).poll_close(cx),
            HttpIo::ServerTls(stream) => Pin::new(stream).poll_close(cx),
        }
    }
}

impl HttpIo {
    fn is_plain(&self) -> bool {
        matches!(self, HttpIo::Plain(_))
    }

    fn addresses(&self) -> (Option<std::net::SocketAddr>, Option<std::net::SocketAddr>) {
        match self {
            HttpIo::Plain(stream) => (stream.local_addr().ok(), stream.peer_addr().ok()),
            _ => (None, None),
        }
    }
}

struct HttpConn {
    io: HttpIo,
    buffer: Vec<u8>,
}

impl HttpConn {
    fn new(io: HttpIo) -> Self {
        Self {
            io,
            buffer: Vec::new(),
        }
    }

    async fn fill(&mut self) -> io::Result<usize> {
        let mut temp = [0u8; 8192];
        let read = self.io.read(&mut temp).await?;
        self.buffer.extend_from_slice(&temp[..read]);
        Ok(read)
    }
}

pub(crate) struct ClientTls {
    pub(crate) config: Arc<rustls::ClientConfig>,
    pub(crate) server_name: ServerName<'static>,
}

enum ClientMode {
    Http(Option<String>),
    Https {
        servername: Option<String>,
        ca: Option<String>,
        reject_unauthorized: bool,
    },
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let http = Object::new(ctx.clone())?;
    http.set("clientRequest", js_client_request)?;
    http.set("httpsClientRequest", js_https_client_request)?;
    http.set("clientAbort", js_client_abort)?;
    http.set("agentDestroy", js_agent_destroy)?;
    http.set("serverListen", js_server_listen)?;
    http.set("httpsServerListen", js_https_server_listen)?;
    http.set("serverAccept", js_server_accept)?;
    http.set("serverRef", js_server_ref)?;
    http.set("serverConnections", js_server_connections)?;
    http.set("serverWrite", js_server_write)?;
    http.set("serverRespond", js_server_respond)?;
    http.set("serverAbort", js_server_abort)?;
    http.set("serverClose", js_server_close)?;
    http.set("parseUrl", js_parse_url)?;
    Ok(http)
}

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub fn client_request<'js>(
    ctx: Ctx<'js>,
    method: String,
    url: String,
    target: String,
    headers: Array<'js>,
    body: TypedArray<'js, u8>,
    agent_id: f64,
    keep_alive: bool,
    trailers: Array<'js>,
    socket_path: Option<String>,
) -> Result<Promise<'js>> {
    start_client_request(
        ctx,
        method,
        url,
        target,
        headers,
        body,
        ClientMode::Http(socket_path),
        agent_id,
        keep_alive,
        trailers,
    )
}

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub fn https_client_request<'js>(
    ctx: Ctx<'js>,
    method: String,
    url: String,
    target: String,
    headers: Array<'js>,
    body: TypedArray<'js, u8>,
    servername: Option<String>,
    ca: Option<String>,
    reject_unauthorized: bool,
    agent_id: f64,
    keep_alive: bool,
    trailers: Array<'js>,
) -> Result<Promise<'js>> {
    start_client_request(
        ctx,
        method,
        url,
        target,
        headers,
        body,
        ClientMode::Https {
            servername,
            ca,
            reject_unauthorized,
        },
        agent_id,
        keep_alive,
        trailers,
    )
}

#[allow(clippy::too_many_arguments)]
fn start_client_request<'js>(
    ctx: Ctx<'js>,
    method: String,
    url: String,
    target: String,
    headers: Array<'js>,
    body: TypedArray<'js, u8>,
    mode: ClientMode,
    agent_id: f64,
    keep_alive: bool,
    trailers: Array<'js>,
) -> Result<Promise<'js>> {
    if target.is_empty() || target.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(Exception::throw_type(&ctx, "Invalid HTTP request target"));
    }
    if !valid_method(&method) {
        return Err(Exception::throw_type(
            &ctx,
            &format!("invalid HTTP method: {method:?}"),
        ));
    }
    let url = Url::parse(&url)
        .map_err(|error| Exception::throw_type(&ctx, &format!("Invalid URL: {error}")))?;
    match &mode {
        ClientMode::Http(_) => {
            if url.scheme() != "http" {
                return Err(Exception::throw_type(
                    &ctx,
                    "node:http only supports http: URLs; use node:https for https:",
                ));
            }
        }
        ClientMode::Https { .. } => {
            if url.scheme() != "https" {
                return Err(Exception::throw_type(
                    &ctx,
                    &format!(
                        "node:https only supports https: URLs, got \"{}:\"",
                        url.scheme()
                    ),
                ));
            }
        }
    }
    let connect_host = url
        .host_str()
        .ok_or_else(|| Exception::throw_type(&ctx, "HTTP URL must have a host"))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| Exception::throw_type(&ctx, "HTTP URL has no port"))?;
    let headers = copy_header_pairs(&ctx, &headers)?;
    let body = super::copy_typed_bytes(&body);
    let agent_id = if agent_id.is_finite() && agent_id > 0.0 {
        agent_id as u64
    } else {
        0
    };
    let request_keep_alive = keep_alive && !header_has_connection_token(&headers, "close");
    let pool_key = client_pool_key(&ctx, agent_id, &connect_host, port, &mode);

    let (connected, connection) = async_channel::bounded(1);
    let prepared = PreparedRequest {
        socket_path: match &mode {
            ClientMode::Http(path) => path.clone(),
            _ => None,
        },
        method: method.clone(),
        target,
        connected: Some(connected),
        trailers: copy_header_pairs(&ctx, &trailers)?,
        headers,
        body,
        request_keep_alive,
    };

    let tls = match mode {
        ClientMode::Http(_) => None,
        ClientMode::Https {
            servername,
            ca,
            reject_unauthorized,
        } => Some(build_client_tls(
            &ctx,
            &connect_host,
            servername.as_deref(),
            ca.as_deref(),
            reject_unauthorized,
        )?),
    };

    let handles = http_handles(&ctx);
    let abort = CancelToken::new();
    let receiver = abort.rx.clone();
    let id = handles.clients.borrow_mut().add(abort);

    let completion_handles = handles.clone();
    let future = async move {
        let outcome = client_exchange(
            connect_host,
            port,
            pool_key,
            agent_id,
            prepared,
            receiver,
            tls,
            completion_handles.clone(),
        )
        .await;
        match outcome {
            Ok(response) => TaskDelivery::resolve(move |ctx| {
                completion_handles.clients.borrow_mut().remove(&id);
                response.to_js(ctx)
            }),
            Err(error) => TaskDelivery::reject(move |ctx| {
                completion_handles.clients.borrow_mut().remove(&id);
                error.to_js(ctx)
            }),
        }
    };
    let promise = super::promise::spawn_promise(&ctx, true, future).inspect_err(|_| {
        handles.clients.borrow_mut().remove(&id);
    })?;
    promise.set("id", id as f64)?;
    let connected = super::promise::spawn_promise(&ctx, false, async move {
        match connection.recv().await {
            Ok((local, remote, reused)) => TaskDelivery::resolve(move |ctx| {
                let info = Object::new(ctx.clone())?;
                set_socket_addresses(ctx, &info, local, remote)?;
                info.set("reused", reused)?;
                Ok(info.into_value())
            }),
            Err(_) => TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone()))),
        }
    })?;
    promise.set("connected", connected)?;
    Ok(promise)
}

#[rquickjs::function]
pub fn client_abort(ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    let handles = http_handles(&ctx);
    if let Some(token) = handles.clients.borrow().get(&(id as u64)) {
        token.close();
    };
}

/// Close every idle pooled socket created by one JS Agent.
#[rquickjs::function]
pub fn agent_destroy(ctx: Ctx<'_>, agent_id: f64) {
    if !agent_id.is_finite() || agent_id <= 0.0 {
        return;
    }
    let agent_id = agent_id as u64;
    let handles = http_handles(&ctx);
    let mut pool = handles.pool.borrow_mut();
    pool.retain(|_, connections| {
        connections.retain(|item| item.agent_id != agent_id);
        !connections.is_empty()
    });
}

#[rquickjs::function]
pub fn server_listen<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    port: f64,
    host: String,
    request: u64,
    path: Option<String>,
    backlog: i32,
    ipv6_only: bool,
    reuse_port: bool,
) -> Result<Promise<'js>> {
    start_server(
        ctx, server_id, port, host, None, request, path, backlog, ipv6_only, reuse_port,
    )
}

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub fn https_server_listen<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    port: f64,
    host: String,
    cert: String,
    key: String,
    request: u64,
) -> Result<Promise<'js>> {
    let tls = build_server_tls(&ctx, &cert, &key)?;
    start_server(
        ctx,
        server_id,
        port,
        host,
        Some(tls),
        request,
        None,
        511,
        false,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn start_server<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    port: f64,
    host: String,
    tls: Option<Arc<rustls::ServerConfig>>,
    request: u64,
    path: Option<String>,
    backlog: i32,
    ipv6_only: bool,
    reuse_port: bool,
) -> Result<Promise<'js>> {
    if !server_id.is_finite() || server_id <= 0.0 || server_id > u64::MAX as f64 {
        return Err(Exception::throw_type(&ctx, "invalid server id"));
    }
    if !port.is_finite() || !(0.0..=65535.0).contains(&port) {
        return Err(Exception::throw_type(
            &ctx,
            "port must be an integer between 0 and 65535",
        ));
    }
    let id = server_id as u64;
    let port = port as u16;
    let handles = http_handles(&ctx);
    if handles.servers.borrow().contains_key(&id) {
        return Err(Exception::throw_type(&ctx, "server is already listening"));
    }
    let (ready_sender, ready_receiver) = async_channel::unbounded();
    let server = Rc::new(ServerShared {
        id,
        listener: RefCell::new(None),
        pipe_path: RefCell::new(None),
        tls,
        closed: Cell::new(false),
        driver_started: Cell::new(false),
        tasks: Default::default(),
        connections: Cell::new(0),
        headers_timeout: Cell::new(0),
        max_headers: Cell::new(0),
        idle_timeout: Cell::new(0),
        no_delay: Cell::new(true),
        timeout_ms: Cell::new(DEFAULT_SERVER_REQUEST_TIMEOUT_MS),
        close: CancelToken::new(),
        ready_sender,
        ready_receiver,
    });
    handles.servers.borrow_mut().insert(id, server.clone());

    let completion_handles = handles.clone();
    let future_server = server.clone();
    let binding: Pin<Box<dyn Future<Output = io::Result<HttpListener>>>> = match &path {
        #[cfg(unix)]
        Some(path) => {
            let bind = super::node_cluster::bind_pipe(&ctx, path.clone(), request, backlog);
            Box::pin(async move { bind.await.map(HttpListener::Pipe) })
        }
        #[cfg(not(unix))]
        Some(_) => return Err(Exception::throw_type(&ctx, "HTTP pipes require Unix")),
        None => {
            let bind = super::node_cluster::bind_tcp(
                &ctx, host, port, request, backlog, ipv6_only, reuse_port,
            );
            Box::pin(async move { bind.await.map(HttpListener::Tcp) })
        }
    };
    let future = async move {
        match binding.await {
            Ok(listener) => {
                let address = match &listener {
                    HttpListener::Tcp(tcp) => tcp.local_addr().ok(),
                    #[cfg(unix)]
                    HttpListener::Pipe(_) => None,
                };
                if future_server.closed.get() {
                    if request == 0 {
                        if let Some(path) = path {
                            let _ = std::fs::remove_file(path);
                        }
                    }
                    drop(listener);
                    TaskDelivery::resolve(|ctx| closed_object(ctx))
                } else {
                    *future_server.listener.borrow_mut() = Some(listener);
                    if request == 0 {
                        *future_server.pipe_path.borrow_mut() = path.clone();
                    }
                    TaskDelivery::resolve(move |ctx| match path {
                        Some(path) => path.into_js(ctx),
                        None => address_object(ctx, address),
                    })
                }
            }
            // Closing a cluster worker cancels an outstanding bind request.
            Err(error)
                if future_server.closed.get() && error.kind() == io::ErrorKind::Interrupted =>
            {
                TaskDelivery::resolve(|ctx| closed_object(ctx))
            }
            Err(error) => {
                future_server.closed.set(true);
                future_server.close.close();
                completion_handles.servers.borrow_mut().remove(&id);
                TaskDelivery::reject(move |ctx| HttpError::from_io(error).to_js(ctx))
            }
        }
    };
    super::promise::spawn_promise(&ctx, true, future).inspect_err(|_| {
        handles.servers.borrow_mut().remove(&id);
    })
}

#[rquickjs::function]
pub fn server_ref(ctx: Ctx<'_>, id: u64, refed: bool) -> Result<()> {
    if let Some(server) = http_handles(&ctx).servers.borrow().get(&id) {
        server.tasks.set_ref(&ctx, refed)?;
    }
    Ok(())
}

#[rquickjs::function]
pub fn server_connections(ctx: Ctx<'_>, id: u64) -> usize {
    http_handles(&ctx)
        .servers
        .borrow()
        .get(&id)
        .map_or(0, |server| server.connections.get())
}

#[rquickjs::function]
pub fn server_accept<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    timeout_ms: f64,
    headers_timeout: u64,
    idle_timeout: u64,
    no_delay: bool,
    max_headers: usize,
) -> Result<Option<Promise<'js>>> {
    if !server_id.is_finite() || server_id <= 0.0 {
        return Ok(None);
    }
    let id = server_id as u64;
    let handles = http_handles(&ctx);
    let server = match handles.servers.borrow().get(&id) {
        Some(server) => server.clone(),
        None => return Ok(None),
    };
    if server.closed.get() {
        return Ok(None);
    }
    if server.listener.borrow().is_none() {
        return Ok(None);
    }
    let timeout = if timeout_ms.is_finite() && timeout_ms > 0.0 {
        timeout_ms.min(86_400_000.0) as u64
    } else {
        0
    };
    server.timeout_ms.set(timeout);
    server.headers_timeout.set(headers_timeout);
    server.idle_timeout.set(idle_timeout);
    server.no_delay.set(no_delay);
    server.max_headers.set(max_headers);

    if !server.driver_started.get() {
        let driver_server = server.clone();
        let driver_handles = handles.clone();
        let driver = async move {
            run_server(driver_server, driver_handles).await;
            TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone())))
        };
        server.tasks.spawn(&ctx, driver)?;
        server.driver_started.set(true);
    }

    let ready = server.ready_receiver.clone();
    let close = server.close.rx.clone();
    let future = async move {
        let closed = close.recv();
        let closed = std::pin::pin!(closed);
        let incoming = ready.recv();
        let incoming = std::pin::pin!(incoming);
        // Close wins when both are ready so a shutting-down server does not
        // dispatch a request whose connection is about to be dropped.
        match select(closed, incoming).await {
            Either::Left((_, _)) => TaskDelivery::resolve(|ctx| closed_object(ctx)),
            Either::Right((Err(_), _)) => TaskDelivery::resolve(|ctx| closed_object(ctx)),
            Either::Right((Ok(ServerEvent::Request(payload)), _)) => {
                TaskDelivery::resolve(move |ctx| payload.to_js(ctx))
            }
            Either::Right((Ok(ServerEvent::Disconnected(id)), _)) => {
                TaskDelivery::resolve(move |ctx| {
                    let object = Object::new(ctx.clone())?;
                    object.set("kind", "disconnect")?;
                    object.set("connectionId", id)?;
                    Ok(object.into_value())
                })
            }
            Either::Right((Ok(ServerEvent::Upgrade(payload)), _)) => {
                TaskDelivery::resolve(move |ctx| payload.to_js(ctx))
            }
            Either::Right((Ok(ServerEvent::Error(error)), _)) => {
                TaskDelivery::reject(move |ctx| error.to_js(ctx))
            }
        }
    };
    server.tasks.spawn(&ctx, future).map(Some)
}

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub fn server_write(ctx: Ctx<'_>, id: u64, bytes: TypedArray<'_, u8>) -> bool {
    http_handles(&ctx)
        .responses
        .borrow()
        .get(&id)
        .is_some_and(|slot| {
            slot.sender
                .try_send(ServerCommand::Write(super::copy_typed_bytes(&bytes)))
                .is_ok()
        })
}

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub fn server_respond<'js>(
    ctx: Ctx<'js>,
    request_id: f64,
    status_code: f64,
    status_message: String,
    headers: Array<'js>,
    body: TypedArray<'js, u8>,
    trailers: Array<'js>,
    flushed: bool,
    send_date: bool,
    remove_connection: bool,
) -> Result<Option<Promise<'js>>> {
    if !request_id.is_finite() || request_id <= 0.0 {
        return Ok(None);
    }
    let id = request_id as u64;
    let headers = copy_header_pairs(&ctx, &headers)?;
    let body = super::copy_typed_bytes(&body);
    let status = if status_code.is_finite() && status_code >= 100.0 && status_code <= 999.0 {
        status_code as u16
    } else {
        500
    };
    let handles = http_handles(&ctx);
    let slot = handles.responses.borrow_mut().remove(&id);
    let Some(slot) = slot else {
        return Ok(None);
    };

    let (ack_sender, ack_receiver) = async_channel::bounded(1);
    let job = ServerResponseJob {
        status,
        status_message,
        headers,
        body,
        trailers: copy_header_pairs(&ctx, &trailers)?,
        flushed,
        send_date,
        remove_connection,
        ack: ack_sender,
    };
    if slot.sender.try_send(ServerCommand::Respond(job)).is_err() {
        return Ok(None);
    }

    let future = async move {
        match ack_receiver.recv().await {
            Ok(Ok(())) => TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone()))),
            Ok(Err(error)) => TaskDelivery::reject(move |ctx| error.to_js(ctx)),
            Err(_) => TaskDelivery::reject(|ctx| {
                HttpError::new("ECONNRESET", "HTTP connection closed").to_js(ctx)
            }),
        }
    };
    super::promise::spawn_promise(&ctx, true, future).map(Some)
}

/// Cancels a pending server response, closing the connection before any
/// response bytes are written. Returns false when the response already left
/// JS ownership.
#[rquickjs::function]
pub fn server_abort(ctx: Ctx<'_>, request_id: f64) -> bool {
    if !request_id.is_finite() || request_id <= 0.0 {
        return false;
    }
    match http_handles(&ctx)
        .responses
        .borrow_mut()
        .remove(&(request_id as u64))
    {
        Some(slot) => {
            let _ = slot.sender.try_send(ServerCommand::Abort);
            true
        }
        None => false,
    }
}

#[rquickjs::function]
pub fn server_close(ctx: Ctx<'_>, server_id: f64) {
    if !server_id.is_finite() || server_id <= 0.0 {
        return;
    }
    let id = server_id as u64;
    let handles = http_handles(&ctx);
    if let Some(server) = handles.servers.borrow_mut().remove(&id) {
        server.closed.set(true);
        server.listener.borrow_mut().take();
        if let Some(path) = server.pipe_path.borrow_mut().take() {
            let _ = std::fs::remove_file(path);
        }
        handles
            .responses
            .borrow_mut()
            .retain(|_, slot| slot.server_id != id);
        server.close.close();
    };
}

#[rquickjs::function]
pub fn parse_url<'js>(ctx: Ctx<'js>, value: String) -> Result<Object<'js>> {
    let url = Url::parse(&value)
        .map_err(|error| Exception::throw_type(&ctx, &format!("Invalid URL: {error}")))?;
    let object = Object::new(ctx.clone())?;
    let protocol = format!("{}:", url.scheme());
    let hostname = url.host_str().unwrap_or("").to_string();
    let port = url.port_or_known_default().unwrap_or(0);
    let mut path = url.path().to_string();
    if path.is_empty() {
        path.push('/');
    }
    if let Some(query) = url.query() {
        path.push('?');
        path.push_str(query);
    }
    object.set("protocol", protocol)?;
    object.set("hostname", hostname)?;
    object.set("port", port as f64)?;
    object.set("path", path)?;
    if !url.username().is_empty() {
        let mut auth = url.username().to_string();
        if let Some(password) = url.password() {
            auth.push(':');
            auth.push_str(password);
        }
        object.set("auth", auth)?;
    }
    Ok(object)
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

type ConnectionInfo = (
    Option<std::net::SocketAddr>,
    Option<std::net::SocketAddr>,
    bool,
);
struct PreparedRequest {
    socket_path: Option<String>,
    method: String,
    target: String,
    connected: Option<Sender<ConnectionInfo>>,
    headers: Vec<(String, String)>,
    trailers: Vec<(String, String)>,
    body: Vec<u8>,
    request_keep_alive: bool,
}

struct ClientUpgrade {
    stream: TcpStream,
    head: Vec<u8>,
    local: Option<std::net::SocketAddr>,
    remote: Option<std::net::SocketAddr>,
}

struct ClientResponsePayload {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    trailers: Vec<(String, String)>,
    body: Vec<u8>,
    reusable: bool,
    information: Vec<ResponseHead>,
    reused: bool,
    upgrade: Option<ClientUpgrade>,
}

impl ClientResponsePayload {
    fn to_js<'js>(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let object = Object::new(ctx.clone())?;
        object.set("statusCode", self.status)?;
        object.set("statusMessage", self.status_text)?;
        object.set("httpVersion", "1.1")?;
        object.set("headers", headers_array(ctx, &self.headers)?)?;
        object.set("trailers", headers_array(ctx, &self.trailers)?)?;
        object.set("body", TypedArray::new(ctx.clone(), self.body)?)?;
        object.set("reusedSocket", self.reused)?;
        object.set("reusable", self.reusable)?;
        let information = Array::new(ctx.clone())?;
        for (i, head) in self.information.into_iter().enumerate() {
            let item = Object::new(ctx.clone())?;
            item.set("statusCode", head.status)?;
            item.set("statusMessage", head.reason)?;
            item.set("headers", headers_array(ctx, &head.headers)?)?;
            information.set(i, item)?;
        }
        object.set("information", information)?;
        if let Some(upgrade) = self.upgrade {
            object.set("upgrade", true)?;
            object.set(
                "socketId",
                super::node_net::adopt_tcp_stream(ctx, upgrade.stream) as f64,
            )?;
            object.set("head", TypedArray::new(ctx.clone(), upgrade.head)?)?;
            set_socket_addresses(ctx, &object, upgrade.local, upgrade.remote)?;
        }
        Ok(object.into_value())
    }
}

fn client_pool_key(
    ctx: &Ctx,
    agent_id: u64,
    connect_host: &str,
    port: u16,
    mode: &ClientMode,
) -> String {
    let host = connect_host.to_ascii_lowercase();
    match mode {
        ClientMode::Http(Some(path)) => format!("{agent_id}|unix|{path}"),
        ClientMode::Http(None) => format!("{agent_id}|http|{host}|{port}"),
        ClientMode::Https {
            servername,
            ca,
            reject_unauthorized,
        } => {
            let mut hasher = DefaultHasher::new();
            ca.hash(&mut hasher);
            if ca.is_none() {
                super::node_tls::ca::generation(ctx).hash(&mut hasher);
            }
            let ca_hash = hasher.finish();
            format!(
                "{agent_id}|https|{host}|{port}|{}|{}|{ca_hash}|http/1.1",
                servername.as_deref().unwrap_or(connect_host),
                reject_unauthorized
            )
        }
    }
}

async fn client_exchange(
    host: String,
    port: u16,
    pool_key: String,
    agent_id: u64,
    request: PreparedRequest,
    receiver: Receiver<()>,
    tls: Option<ClientTls>,
    handles: Rc<HttpHandles>,
) -> std::result::Result<ClientResponsePayload, HttpError> {
    let exchange = async {
        let mut reused = false;
        let pooled = if request.request_keep_alive {
            take_pooled(&handles, &pool_key)
        } else {
            None
        };
        let mut conn = match pooled {
            Some(conn) => {
                reused = true;
                conn
            }
            None => match &request.socket_path {
                #[cfg(unix)]
                Some(path) => HttpConn::new(HttpIo::Pipe(
                    async_net::unix::UnixStream::connect(path)
                        .await
                        .map_err(HttpError::from_io)?,
                )),
                #[cfg(not(unix))]
                Some(_) => {
                    return Err(HttpError::new(
                        "ERR_NANOJS_UNSUPPORTED",
                        "HTTP pipes require Unix",
                    ))
                }
                None => open_client(&host, port, tls).await?,
            },
        };

        if let Some(sender) = &request.connected {
            let (local, remote) = conn.io.addresses();
            let _ = sender.try_send((local, remote, reused));
        }
        write_client_request(&mut conn, &request).await?;
        let mut information = Vec::new();
        let head = read_response_head(&mut conn, &mut information).await?;
        if head.status == 101 || request.method == "CONNECT" {
            if !conn.io.is_plain() {
                return Err(HttpError::new(
                    "ERR_NOT_SUPPORTED",
                    "nanojs node:https cannot transfer a TLS connection on upgrade",
                ));
            }
            let (local, remote) = conn.io.addresses();
            let HttpConn { io, buffer } = conn;
            let stream = match io {
                HttpIo::Plain(stream) => stream,
                _ => unreachable!(),
            };
            return Ok(ClientResponsePayload {
                status: head.status,
                status_text: head.reason,
                headers: head.headers,
                body: Vec::new(),
                reusable: false,
                information,
                trailers: Vec::new(),
                reused,
                upgrade: Some(ClientUpgrade {
                    stream,
                    head: buffer,
                    local,
                    remote,
                }),
            });
        }

        let framing = response_framing(&head.headers, head.status, &request.method)?;
        let mut trailers = Vec::new();
        let body = read_body(&mut conn, framing, "response", &mut trailers).await?;
        let reusable = request.request_keep_alive
            && response_keep_alive(&head.headers, head.status, head.http_10)
            && !matches!(framing, BodyFraming::Eof)
            && conn.buffer.is_empty();
        let payload = ClientResponsePayload {
            status: head.status,
            status_text: head.reason,
            headers: head.headers,
            body,
            reusable,
            information,
            trailers,
            reused,
            upgrade: None,
        };
        if reusable {
            return_pooled(&handles, pool_key, agent_id, conn);
        }
        Ok(payload)
    };
    let exchange = std::pin::pin!(exchange);
    let aborted = std::pin::pin!(async {
        let _ = receiver.recv().await;
        Err::<ClientResponsePayload, HttpError>(HttpError::aborted())
    });
    let operation = async {
        match select(exchange, aborted).await {
            Either::Left((result, _)) => result,
            Either::Right((error, _)) => error,
        }
    };
    let operation = std::pin::pin!(operation);
    let timeout = std::pin::pin!(async {
        async_io::Timer::after(CLIENT_TIMEOUT).await;
        Err::<ClientResponsePayload, HttpError>(HttpError::timeout(
            "timed out waiting for the HTTP response",
        ))
    });
    match select(operation, timeout).await {
        Either::Left((result, _)) => result,
        Either::Right((error, _)) => error,
    }
}

async fn open_client(
    host: &str,
    port: u16,
    tls: Option<ClientTls>,
) -> std::result::Result<HttpConn, HttpError> {
    let stream = TcpStream::connect((host, port))
        .await
        .map_err(HttpError::from_io)?;
    match tls {
        Some(tls) => {
            let stream = TlsConnector::from(tls.config)
                .connect(tls.server_name, stream)
                .await
                .map_err(HttpError::from_io)?;
            Ok(HttpConn::new(HttpIo::ClientTls(SharedStream::new(
                SharedStreamLock::new(stream),
            ))))
        }
        None => Ok(HttpConn::new(HttpIo::Plain(stream))),
    }
}

async fn write_client_request(
    conn: &mut HttpConn,
    request: &PreparedRequest,
) -> std::result::Result<(), HttpError> {
    let mut head = Vec::with_capacity(256);
    write!(
        &mut head,
        "{} {} HTTP/1.1\r\n",
        request.method, request.target
    )
    .map_err(io_error_to_http)?;

    let mut has_length = false;
    let mut has_transfer_encoding = false;
    for (name, value) in &request.headers {
        if name.eq_ignore_ascii_case("content-length") {
            has_length = true;
        }
        if name.eq_ignore_ascii_case("transfer-encoding") {
            has_transfer_encoding = true;
        }
        write!(&mut head, "{name}: {value}\r\n").map_err(io_error_to_http)?;
    }
    if request.method != "CONNECT"
        && !request.body.is_empty()
        && !has_length
        && !has_transfer_encoding
    {
        write!(&mut head, "Content-Length: {}\r\n", request.body.len())
            .map_err(io_error_to_http)?;
    }
    head.extend_from_slice(b"\r\n");
    conn.io.write_all(&head).await.map_err(HttpError::from_io)?;
    if has_transfer_encoding {
        write_chunked(conn, &request.body, &request.trailers).await?;
    } else if !request.body.is_empty() {
        conn.io
            .write_all(&request.body)
            .await
            .map_err(HttpError::from_io)?;
    }
    conn.io.flush().await.map_err(HttpError::from_io)?;
    Ok(())
}

struct ResponseHead {
    status: u16,
    reason: String,
    headers: Vec<(String, String)>,
    http_10: bool,
}

async fn read_response_head(
    conn: &mut HttpConn,
    information: &mut Vec<ResponseHead>,
) -> std::result::Result<ResponseHead, HttpError> {
    loop {
        let bytes = read_head(conn).await?;
        let head = parse_response_head(&bytes)?;
        if (100..200).contains(&head.status) && head.status != 101 {
            if information.len() >= 32 {
                return Err(HttpError::protocol("too many informational responses"));
            }
            information.push(head);
            continue;
        }
        return Ok(head);
    }
}

fn response_framing(
    headers: &[(String, String)],
    status: u16,
    method: &str,
) -> std::result::Result<BodyFraming, HttpError> {
    if method.eq_ignore_ascii_case("HEAD")
        || (100..200).contains(&status)
        || status == 204
        || status == 205
        || status == 304
    {
        return Ok(BodyFraming::None);
    }
    if let Some(encoding) = last_header_value(headers, "transfer-encoding") {
        let last = encoding
            .split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .last()
            .unwrap_or("");
        if last.eq_ignore_ascii_case("chunked") {
            return Ok(BodyFraming::Chunked);
        }
        return Ok(BodyFraming::Eof);
    }
    match content_length(headers)? {
        Some(length) => Ok(BodyFraming::Length(length)),
        None => Ok(BodyFraming::Eof),
    }
}

fn response_keep_alive(headers: &[(String, String)], status: u16, http_10: bool) -> bool {
    if status == 101 || header_has_connection_token(headers, "close") {
        return false;
    }
    !http_10 || header_has_connection_token(headers, "keep-alive")
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

async fn run_server(server: Rc<ServerShared>, handles: Rc<HttpHandles>) {
    let Some(listener) = server.listener.borrow().as_ref().cloned() else {
        return;
    };
    let mut next_connection_id = 0;
    let mut workers: FuturesUnordered<Pin<Box<dyn Future<Output = ()>>>> = FuturesUnordered::new();
    loop {
        if server.closed.get() {
            break;
        }
        let accept = listener.accept();
        let accept = std::pin::pin!(accept);
        let close = server.close.rx.recv();
        let close = std::pin::pin!(close);

        enum Event {
            Accept(io::Result<HttpIo>),
            Close,
            Worker,
        }
        let event = if workers.is_empty() {
            match select(accept, close).await {
                Either::Left((result, _)) => Event::Accept(result),
                Either::Right((_, _)) => Event::Close,
            }
        } else {
            let waiting = async {
                match select(accept, close).await {
                    Either::Left((result, _)) => Event::Accept(result),
                    Either::Right((_, _)) => Event::Close,
                }
            };
            let waiting = std::pin::pin!(waiting);
            let next = workers.next();
            let next = std::pin::pin!(next);
            match select(waiting, next).await {
                Either::Left((event, _)) => event,
                Either::Right((_, _)) => Event::Worker,
            }
        };
        match event {
            Event::Close => break,
            Event::Worker => {}
            Event::Accept(Ok(stream)) => {
                if let HttpIo::Plain(tcp) = &stream {
                    let _ = tcp.set_nodelay(server.no_delay.get());
                }
                let owner = server.clone();
                let handles = handles.clone();
                owner.connections.set(owner.connections.get() + 1);
                next_connection_id += 1;
                let connection_id = next_connection_id;
                let worker = async move {
                    serve_connection(stream, owner.clone(), handles, connection_id).await;
                    let _ = owner
                        .ready_sender
                        .send(ServerEvent::Disconnected(connection_id))
                        .await;
                    owner.connections.set(owner.connections.get() - 1);
                };
                workers.push(Box::pin(worker));
            }
            Event::Accept(Err(error)) => {
                let _ = server
                    .ready_sender
                    .try_send(ServerEvent::Error(HttpError::from_io(error)));
            }
        }
    }
}

async fn serve_connection(
    stream: HttpIo,
    server: Rc<ServerShared>,
    handles: Rc<HttpHandles>,
    connection_id: u64,
) {
    let (local, peer) = stream.addresses();
    let tls = server.tls.clone();
    let io = match (tls, stream) {
        (Some(config), HttpIo::Plain(stream)) => {
            match TlsAcceptor::from(config).accept(stream).await {
                Ok(stream) => HttpIo::ServerTls(SharedStream::new(SharedStreamLock::new(stream))),
                Err(error) => {
                    let _ = server
                        .ready_sender
                        .try_send(ServerEvent::Error(HttpError::from_io(error)));
                    return;
                }
            }
        }
        (_, io) => io,
    };
    let peer_text = peer.map(|address| address.to_string()).unwrap_or_default();
    let mut conn = HttpConn::new(io);
    let mut idle = false;
    loop {
        if idle && conn.buffer.is_empty() && server.idle_timeout.get() > 0 {
            let read = std::pin::pin!(conn.fill());
            let deadline = std::pin::pin!(async_io::Timer::after(Duration::from_millis(
                server.idle_timeout.get()
            )));
            if !matches!(select(read,deadline).await, Either::Left((Ok(n),_)) if n>0) {
                return;
            }
        }
        idle = true;
        let timeout = server.timeout_ms.get();
        let read =
            read_server_request_timed(&mut conn, timeout, server.headers_timeout.get()).await;
        match read {
            Ok(None) => return,
            Err(error) => {
                let _ = server.ready_sender.try_send(ServerEvent::Error(error));
                return;
            }
            Ok(Some(request)) => {
                let limit = server.max_headers.get();
                let overflow = limit != 0 && request.headers.len() > limit;
                if overflow && !conn.io.is_plain() {
                    let _ = conn.io.write_all(b"HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n").await;
                    let _ = conn.io.flush().await;
                    return;
                }
                if request.upgrade_requested || overflow {
                    if !conn.io.is_plain() {
                        let _ = server
                            .ready_sender
                            .try_send(ServerEvent::Error(HttpError::new(
                                "ERR_NOT_SUPPORTED",
                                "nanojs HTTP server cannot transfer a TLS connection on upgrade",
                            )));
                        return;
                    }
                    let (local, remote) = conn.io.addresses();
                    let HttpConn { io, buffer } = conn;
                    let stream = match io {
                        HttpIo::Plain(stream) => stream,
                        _ => unreachable!(),
                    };
                    let payload = ServerUpgradePayload {
                        overflow,
                        request,
                        stream,
                        head: buffer,
                        local,
                        remote,
                        peer: peer_text.clone(),
                    };
                    let _ = server
                        .ready_sender
                        .send(ServerEvent::Upgrade(payload))
                        .await;
                    return;
                }

                let request_id = handles.responses.borrow_mut().allocate();
                let keep_alive = request.keep_alive;
                let method = request.method.clone();
                let (command_sender, command_receiver) = async_channel::unbounded();
                handles.responses.borrow_mut().insert(
                    request_id,
                    ResponseSlot {
                        server_id: server.id,
                        sender: command_sender,
                    },
                );
                let payload = request.into_payload(request_id, connection_id, local, peer);
                if server
                    .ready_sender
                    .send(ServerEvent::Request(payload))
                    .await
                    .is_err()
                {
                    handles.responses.borrow_mut().remove(&request_id);
                    return;
                }
                while let Ok(command) = command_receiver.recv().await {
                    match command {
                        ServerCommand::Write(bytes) => {
                            if conn.io.write_all(&bytes).await.is_err()
                                || conn.io.flush().await.is_err()
                            {
                                handles.responses.borrow_mut().remove(&request_id);
                                return;
                            }
                        }
                        ServerCommand::Abort => return,
                        ServerCommand::Respond(job) => {
                            let response_close = header_has_connection_token(&job.headers, "close");
                            let effective_keep_alive = keep_alive && !response_close;
                            let result = write_server_response_timed(
                                &mut conn,
                                &method,
                                effective_keep_alive,
                                &job,
                            )
                            .await;
                            let keep = result.is_ok() && effective_keep_alive;
                            let graceful = result.is_ok() && !keep;
                            let _ = job.ack.send(result).await;
                            if graceful {
                                // Signal EOF before dropping a socket with pipelined input.
                                // Unread bytes on close can turn a successful reply into a TCP reset.
                                if let HttpIo::Plain(stream) = &mut conn.io {
                                    let _ = stream.shutdown(std::net::Shutdown::Write);
                                    let mut buf = [0; 4096];
                                    let drain = std::pin::pin!(async {
                                        for _ in 0..(MAX_HEAD_BYTES / buf.len()) {
                                            if !matches!(stream.read(&mut buf).await, Ok(n) if n > 0)
                                            {
                                                break;
                                            }
                                        }
                                    });
                                    let timeout = std::pin::pin!(async_io::Timer::after(
                                        Duration::from_millis(100)
                                    ));
                                    let _ = select(drain, timeout).await;
                                }
                            }
                            if !keep {
                                return;
                            }
                            break;
                        }
                    }
                }
            }
        }
    }
}

async fn write_server_response_timed(
    conn: &mut HttpConn,
    method: &str,
    keep_alive: bool,
    job: &ServerResponseJob,
) -> std::result::Result<(), HttpError> {
    let operation = write_server_response(conn, method, keep_alive, job);
    let operation = std::pin::pin!(operation);
    let timeout = async_io::Timer::after(SERVER_WRITE_TIMEOUT);
    let timeout = std::pin::pin!(timeout);
    match select(operation, timeout).await {
        Either::Left((result, _)) => result,
        Either::Right((_, _)) => Err(HttpError::timeout("timed out writing HTTP response")),
    }
}

async fn write_server_response(
    conn: &mut HttpConn,
    method: &str,
    keep_alive: bool,
    job: &ServerResponseJob,
) -> std::result::Result<(), HttpError> {
    let no_body_status = (100..200).contains(&job.status)
        || job.status == 204
        || job.status == 205
        || job.status == 304;
    let send_body = !method.eq_ignore_ascii_case("HEAD") && !no_body_status;
    let reason = sanitize_reason(&job.status_message);
    let mut head = Vec::with_capacity(256);
    write!(&mut head, "HTTP/1.1 {} {}\r\n", job.status, reason).map_err(io_error_to_http)?;
    let mut has_date = false;
    for (name, value) in &job.headers {
        if name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("transfer-encoding")
        {
            continue;
        }
        if name.eq_ignore_ascii_case("date") {
            has_date = true;
        }
        write!(&mut head, "{name}: {value}\r\n").map_err(io_error_to_http)?;
    }
    if !has_date && job.send_date {
        write!(
            &mut head,
            "Date: {}\r\n",
            format_http_date(SystemTime::now())
        )
        .map_err(io_error_to_http)?;
    }
    let chunked = send_body
        && (!job.trailers.is_empty()
            || last_header_value(&job.headers, "transfer-encoding").is_some());
    if !job.remove_connection {
        write!(
            &mut head,
            "Connection: {}\r\n",
            if keep_alive { "keep-alive" } else { "close" }
        )
        .map_err(io_error_to_http)?;
    }
    if chunked {
        head.extend_from_slice(b"Transfer-Encoding: chunked\r\n");
    } else if !no_body_status || (job.status == 304 && content_length(&job.headers)?.is_some()) {
        // HEAD carries the representation length even when end() has no body.
        let length = if send_body {
            job.body.len()
        } else {
            content_length(&job.headers)?.unwrap_or(job.body.len())
        };
        write!(&mut head, "Content-Length: {length}\r\n").map_err(io_error_to_http)?;
    }
    head.extend_from_slice(b"\r\n");
    if !job.flushed {
        conn.io.write_all(&head).await.map_err(HttpError::from_io)?;
    }
    if chunked {
        write_chunked(conn, &job.body, &job.trailers).await?;
    } else if send_body && !job.body.is_empty() {
        conn.io
            .write_all(&job.body)
            .await
            .map_err(HttpError::from_io)?;
    }
    conn.io.flush().await.map_err(HttpError::from_io)?;
    Ok(())
}

async fn write_chunked(
    conn: &mut HttpConn,
    body: &[u8],
    trailers: &[(String, String)],
) -> std::result::Result<(), HttpError> {
    if !body.is_empty() {
        conn.io
            .write_all(format!("{:x}\r\n", body.len()).as_bytes())
            .await
            .map_err(HttpError::from_io)?;
        conn.io.write_all(body).await.map_err(HttpError::from_io)?;
        conn.io
            .write_all(b"\r\n")
            .await
            .map_err(HttpError::from_io)?;
    }
    let mut tail = b"0\r\n".to_vec();
    for (name, value) in trailers {
        write!(&mut tail, "{name}: {value}\r\n").map_err(io_error_to_http)?;
    }
    tail.extend_from_slice(b"\r\n");
    conn.io.write_all(&tail).await.map_err(HttpError::from_io)
}

struct ServerRequestHead {
    http_10: bool,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    framing: BodyFraming,
    keep_alive: bool,
    upgrade_requested: bool,
}

struct ServerRequest {
    http_10: bool,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    trailers: Vec<(String, String)>,
    body: Vec<u8>,
    keep_alive: bool,
    upgrade_requested: bool,
}

impl ServerRequest {
    fn into_payload(
        self,
        id: u64,
        connection_id: u64,
        local: Option<std::net::SocketAddr>,
        peer: Option<std::net::SocketAddr>,
    ) -> ServerRequestPayload {
        ServerRequestPayload {
            id,
            connection_id,
            method: self.method,
            url: self.url,
            http_10: self.http_10,
            headers: self.headers,
            trailers: self.trailers,
            body: self.body,
            local,
            peer,
        }
    }
}

struct ServerRequestPayload {
    connection_id: u64,
    http_10: bool,
    id: u64,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    trailers: Vec<(String, String)>,
    body: Vec<u8>,
    local: Option<std::net::SocketAddr>,
    peer: Option<std::net::SocketAddr>,
}

impl ServerRequestPayload {
    fn to_js<'js>(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let object = Object::new(ctx.clone())?;
        object.set("kind", "request")?;
        object.set("connectionId", self.connection_id)?;
        object.set("id", self.id)?;
        object.set("method", self.method)?;
        object.set("url", self.url)?;
        object.set("httpVersion", if self.http_10 { "1.0" } else { "1.1" })?;
        object.set("headers", headers_array(ctx, &self.headers)?)?;
        object.set("trailers", headers_array(ctx, &self.trailers)?)?;
        object.set("body", TypedArray::new(ctx.clone(), self.body)?)?;
        set_socket_addresses(ctx, &object, self.local, self.peer)?;
        Ok(object.into_value())
    }
}

struct ServerUpgradePayload {
    overflow: bool,
    request: ServerRequest,
    stream: TcpStream,
    head: Vec<u8>,
    local: Option<std::net::SocketAddr>,
    remote: Option<std::net::SocketAddr>,
    peer: String,
}

impl ServerUpgradePayload {
    fn to_js<'js>(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let object = Object::new(ctx.clone())?;
        object.set("kind", "upgrade")?;
        object.set("overflow", self.overflow)?;
        object.set("method", self.request.method)?;
        object.set("url", self.request.url)?;
        object.set("httpVersion", "1.1")?;
        object.set("headers", headers_array(ctx, &self.request.headers)?)?;
        object.set("body", TypedArray::new(ctx.clone(), self.request.body)?)?;
        object.set("peer", self.peer)?;
        object.set(
            "socketId",
            super::node_net::adopt_tcp_stream(ctx, self.stream) as f64,
        )?;
        object.set("head", TypedArray::new(ctx.clone(), self.head)?)?;
        set_socket_addresses(ctx, &object, self.local, self.remote)?;
        Ok(object.into_value())
    }
}

async fn read_server_request_timed(
    conn: &mut HttpConn,
    timeout_ms: u64,
    headers_timeout: u64,
) -> std::result::Result<Option<ServerRequest>, HttpError> {
    let operation = read_server_request(conn, headers_timeout);
    let operation = std::pin::pin!(operation);
    if timeout_ms == 0 {
        return operation.await;
    }
    let timeout = async_io::Timer::after(Duration::from_millis(timeout_ms));
    let timeout = std::pin::pin!(timeout);
    match select(operation, timeout).await {
        Either::Left((result, _)) => result,
        Either::Right((_, _)) => Err(HttpError::timeout("timed out reading HTTP request")),
    }
}

async fn read_request_head(
    conn: &mut HttpConn,
) -> std::result::Result<Option<ServerRequestHead>, HttpError> {
    let head_bytes = loop {
        if let Some(end) = find_head_end(&conn.buffer) {
            if end > MAX_HEAD_BYTES {
                return Err(HttpError::protocol("HTTP request head is too large"));
            }
            break conn.buffer.drain(..end).collect::<Vec<u8>>();
        }
        if conn.buffer.len() >= MAX_HEAD_BYTES {
            return Err(HttpError::protocol("HTTP request head is too large"));
        }
        let read = conn.fill().await.map_err(HttpError::from_io)?;
        if read == 0 {
            if conn.buffer.is_empty() {
                return Ok(None);
            }
            return Err(HttpError::protocol(
                "connection closed before the HTTP request head was complete",
            ));
        }
    };
    parse_request_head(&head_bytes).map(Some)
}

async fn read_server_request(
    conn: &mut HttpConn,
    headers_timeout: u64,
) -> std::result::Result<Option<ServerRequest>, HttpError> {
    let head = if headers_timeout == 0 {
        read_request_head(conn).await?
    } else {
        let read = std::pin::pin!(read_request_head(conn));
        let deadline = std::pin::pin!(async_io::Timer::after(Duration::from_millis(
            headers_timeout
        )));
        match select(read, deadline).await {
            Either::Left((result, _)) => result?,
            Either::Right(_) => return Err(HttpError::timeout("timed out reading HTTP headers")),
        }
    };
    let Some(head) = head else { return Ok(None) };
    if !matches!(head.framing, BodyFraming::None)
        && last_header_value(&head.headers, "expect")
            .map(|value| value.eq_ignore_ascii_case("100-continue"))
            .unwrap_or(false)
    {
        conn.io
            .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
            .await
            .map_err(HttpError::from_io)?;
        conn.io.flush().await.map_err(HttpError::from_io)?;
    }
    let mut trailers = Vec::new();
    let body = read_body(conn, head.framing, "request", &mut trailers).await?;
    Ok(Some(ServerRequest {
        method: head.method,
        url: head.url,
        headers: head.headers,
        http_10: head.http_10,
        trailers,
        body,
        keep_alive: head.keep_alive,
        upgrade_requested: head.upgrade_requested,
    }))
}

// ---------------------------------------------------------------------------
// HTTP/1.1 parsing and framing
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum BodyFraming {
    None,
    Length(usize),
    Chunked,
    Eof,
}

fn find_head_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|index| index + 4)
}

async fn read_head(conn: &mut HttpConn) -> std::result::Result<Vec<u8>, HttpError> {
    loop {
        if let Some(end) = find_head_end(&conn.buffer) {
            if end > MAX_HEAD_BYTES {
                return Err(HttpError::protocol("HTTP head is too large"));
            }
            return Ok(conn.buffer.drain(..end).collect());
        }
        if conn.buffer.len() >= MAX_HEAD_BYTES {
            return Err(HttpError::protocol("HTTP head is too large"));
        }
        let read = conn.fill().await.map_err(HttpError::from_io)?;
        if read == 0 {
            if conn.buffer.is_empty() {
                return Err(HttpError::aborted());
            }
            return Err(HttpError::protocol(
                "connection closed before the HTTP head was complete",
            ));
        }
    }
}

fn parse_request_head(bytes: &[u8]) -> std::result::Result<ServerRequestHead, HttpError> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| HttpError::protocol("HTTP request head is not valid UTF-8"))?;
    let mut lines = text.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| HttpError::protocol("missing HTTP request line"))?;
    let mut parts = request_line.split(' ');
    let method = parts
        .next()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| HttpError::protocol("missing HTTP method"))?;
    let target = parts
        .next()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| HttpError::protocol("missing HTTP request target"))?;
    let version = parts
        .next()
        .ok_or_else(|| HttpError::protocol("missing HTTP version"))?;
    if parts.next().is_some() {
        return Err(HttpError::protocol("malformed HTTP request line"));
    }
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(HttpError::protocol(format!(
            "unsupported HTTP version {version}"
        )));
    }
    if !valid_method(method) {
        return Err(HttpError::protocol("invalid HTTP method"));
    }
    if method != "CONNECT" && !target.starts_with('/') {
        return Err(HttpError::protocol("unsupported HTTP request target"));
    }
    if target.bytes().any(|byte| byte <= 0x20 || byte == 0x7f) {
        return Err(HttpError::protocol("invalid HTTP request target"));
    }
    let headers = parse_headers(lines)?;
    let framing = request_framing(&headers)?;
    let connection_close = header_has_connection_token(&headers, "close");
    let connection_upgrade = header_has_connection_token(&headers, "upgrade");
    let has_upgrade = headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("upgrade"));
    Ok(ServerRequestHead {
        http_10: version == "HTTP/1.0",
        method: method.to_string(),
        url: target.to_string(),
        framing,
        keep_alive: !connection_close
            && (version == "HTTP/1.1" || header_has_connection_token(&headers, "keep-alive")),
        headers,
        upgrade_requested: method == "CONNECT" || (connection_upgrade && has_upgrade),
    })
}

fn parse_response_head(bytes: &[u8]) -> std::result::Result<ResponseHead, HttpError> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| HttpError::protocol("HTTP response head is not valid UTF-8"))?;
    let mut lines = text.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| HttpError::protocol("missing HTTP status line"))?;
    let mut parts = status_line.splitn(3, ' ');
    let version = parts.next().unwrap_or("");
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(HttpError::protocol(format!(
            "unsupported HTTP version {version}"
        )));
    }
    let http_10 = version == "HTTP/1.0";
    let code = parts
        .next()
        .ok_or_else(|| HttpError::protocol("missing HTTP status code"))?;
    if code.len() != 3 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(HttpError::protocol("invalid HTTP status code"));
    }
    let status = code
        .parse::<u16>()
        .map_err(|_| HttpError::protocol("invalid HTTP status code"))?;
    if !(100..=999).contains(&status) {
        return Err(HttpError::protocol("invalid HTTP status code"));
    }
    let reason = parts.next().unwrap_or("").trim().to_string();
    let headers = parse_headers(lines)?;
    Ok(ResponseHead {
        status,
        reason,
        headers,
        http_10,
    })
}

fn parse_headers<'a>(
    lines: impl Iterator<Item = &'a str>,
) -> std::result::Result<Vec<(String, String)>, HttpError> {
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (name, value) = parse_header_line(line)?;
        headers.push((name, value));
    }
    Ok(headers)
}

fn parse_header_line(line: &str) -> std::result::Result<(String, String), HttpError> {
    if line.starts_with(' ') || line.starts_with('\t') {
        return Err(HttpError::protocol(
            "obsolete folded HTTP header is not supported",
        ));
    }
    let Some(index) = line.find(':') else {
        return Err(HttpError::protocol("malformed HTTP header line"));
    };
    let name = &line[..index];
    if !valid_header_name(name) {
        return Err(HttpError::protocol("invalid HTTP header name"));
    }
    let value = line[index + 1..].trim_matches(|ch| ch == ' ' || ch == '\t');
    if !valid_header_value(value) {
        return Err(HttpError::protocol("invalid HTTP header value"));
    }
    Ok((name.to_string(), value.to_string()))
}

fn request_framing(headers: &[(String, String)]) -> std::result::Result<BodyFraming, HttpError> {
    let transfer_encoding = last_header_value(headers, "transfer-encoding");
    let content_length = content_length(headers)?;
    if transfer_encoding.is_some() && content_length.is_some() {
        return Err(HttpError::protocol(
            "request has both Transfer-Encoding and Content-Length",
        ));
    }
    if let Some(encoding) = transfer_encoding {
        let last = encoding
            .split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .last()
            .unwrap_or("");
        if !last.eq_ignore_ascii_case("chunked") {
            return Err(HttpError::protocol(
                "request Transfer-Encoding must end with chunked",
            ));
        }
        return Ok(BodyFraming::Chunked);
    }
    match content_length {
        Some(length) => Ok(BodyFraming::Length(length)),
        None => Ok(BodyFraming::None),
    }
}

fn content_length(headers: &[(String, String)]) -> std::result::Result<Option<usize>, HttpError> {
    let mut found: Option<usize> = None;
    for (name, value) in headers {
        if !name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        let parsed = value
            .parse::<usize>()
            .map_err(|_| HttpError::protocol("invalid Content-Length header"))?;
        if let Some(existing) = found {
            if existing != parsed {
                return Err(HttpError::protocol(
                    "conflicting Content-Length header values",
                ));
            }
        } else {
            found = Some(parsed);
        }
    }
    Ok(found)
}

fn last_header_value<'a>(headers: &'a [(String, String)], wanted: &str) -> Option<&'a str> {
    headers
        .iter()
        .rev()
        .find(|(name, _)| name.eq_ignore_ascii_case(wanted))
        .map(|(_, value)| value.as_str())
}

fn header_has_connection_token(headers: &[(String, String)], token: &str) -> bool {
    headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("connection")
            && value
                .split(',')
                .any(|item| item.trim().eq_ignore_ascii_case(token))
    })
}

async fn read_body(
    conn: &mut HttpConn,
    framing: BodyFraming,
    label: &str,
    trailers: &mut Vec<(String, String)>,
) -> std::result::Result<Vec<u8>, HttpError> {
    match framing {
        BodyFraming::None => Ok(Vec::new()),
        BodyFraming::Length(length) => {
            if length > MAX_BODY_BYTES {
                return Err(HttpError::protocol(format!(
                    "{label} body exceeds {MAX_BODY_BYTES} bytes"
                )));
            }
            let mut body = Vec::with_capacity(length.min(64 * 1024));
            while body.len() < length {
                if conn.buffer.is_empty() {
                    let read = conn.fill().await.map_err(HttpError::from_io)?;
                    if read == 0 {
                        return Err(HttpError::protocol(format!(
                            "connection closed before the {label} body was complete"
                        )));
                    }
                }
                let take = (length - body.len()).min(conn.buffer.len());
                body.extend(conn.buffer.drain(..take));
            }
            Ok(body)
        }
        BodyFraming::Chunked => read_chunked_body(conn, label, trailers).await,
        BodyFraming::Eof => {
            let mut body = Vec::new();
            loop {
                if conn.buffer.is_empty() {
                    let read = conn.fill().await.map_err(HttpError::from_io)?;
                    if read == 0 {
                        return Ok(body);
                    }
                }
                if body.len() + conn.buffer.len() > MAX_BODY_BYTES {
                    return Err(HttpError::protocol(format!(
                        "{label} body exceeds {MAX_BODY_BYTES} bytes"
                    )));
                }
                body.append(&mut conn.buffer);
            }
        }
    }
}

async fn read_chunked_body(
    conn: &mut HttpConn,
    label: &str,
    trailers: &mut Vec<(String, String)>,
) -> std::result::Result<Vec<u8>, HttpError> {
    let mut body = Vec::new();
    loop {
        let line = read_line(conn, MAX_CHUNK_LINE_BYTES).await?;
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| HttpError::protocol("invalid chunk size"))?;
        if size == 0 {
            let mut total = 0;
            loop {
                let trailer = read_line(conn, MAX_HEAD_BYTES).await?;
                if trailer.is_empty() {
                    break;
                }
                total += trailer.len() + 2;
                if total > MAX_HEAD_BYTES {
                    return Err(HttpError::protocol("HTTP trailers too large"));
                }
                trailers.push(parse_header_line(&trailer)?);
            }
            return Ok(body);
        }
        if size > MAX_BODY_BYTES - body.len() {
            return Err(HttpError::protocol(format!(
                "{label} body exceeds {MAX_BODY_BYTES} bytes"
            )));
        }
        while conn.buffer.len() < size {
            let read = conn.fill().await.map_err(HttpError::from_io)?;
            if read == 0 {
                return Err(HttpError::protocol(format!(
                    "connection closed inside a chunked {label} body"
                )));
            }
        }
        body.extend(conn.buffer.drain(..size));
        let ending = read_line(conn, 2).await?;
        if !ending.is_empty() {
            return Err(HttpError::protocol("missing CRLF after chunk data"));
        }
    }
}

async fn read_line(conn: &mut HttpConn, limit: usize) -> std::result::Result<String, HttpError> {
    loop {
        if let Some(index) = conn.buffer.windows(2).position(|window| window == b"\r\n") {
            if index > limit {
                return Err(HttpError::protocol("HTTP line is too long"));
            }
            let line = conn.buffer.drain(..index + 2).collect::<Vec<u8>>();
            let text = String::from_utf8_lossy(&line[..index]).into_owned();
            return Ok(text);
        }
        if conn.buffer.len() > limit + 2 {
            return Err(HttpError::protocol("HTTP line is too long"));
        }
        let read = conn.fill().await.map_err(HttpError::from_io)?;
        if read == 0 {
            return Err(HttpError::protocol(
                "connection closed before the HTTP line was complete",
            ));
        }
    }
}

fn take_pooled(handles: &HttpHandles, key: &str) -> Option<HttpConn> {
    handles
        .pool
        .borrow_mut()
        .get_mut(key)
        .and_then(|connections| connections.pop())
        .map(|pooled| pooled.conn)
}

fn return_pooled(handles: &HttpHandles, key: String, agent_id: u64, conn: HttpConn) {
    let mut pool = handles.pool.borrow_mut();
    let connections = pool.entry(key).or_default();
    if connections.len() >= MAX_POOLED_PER_KEY {
        connections.remove(0);
    }
    connections.push(PooledConnection { agent_id, conn });
}

// ---------------------------------------------------------------------------
// TLS
// ---------------------------------------------------------------------------

fn build_client_tls(
    ctx: &Ctx,
    host: &str,
    servername: Option<&str>,
    ca: Option<&str>,
    reject_unauthorized: bool,
) -> Result<ClientTls> {
    build_client_tls_with_alpn(
        ctx,
        host,
        servername,
        ca,
        reject_unauthorized,
        &[b"http/1.1"],
    )
}

/// Shared with `node:http2`, which selects the `h2` ALPN protocol instead.
pub(crate) fn build_client_tls_with_alpn(
    ctx: &Ctx,
    host: &str,
    servername: Option<&str>,
    ca: Option<&str>,
    reject_unauthorized: bool,
    alpn: &[&[u8]],
) -> Result<ClientTls> {
    if !reject_unauthorized {
        return Err(Exception::throw_type(
            ctx,
            "node:https cannot disable certificate verification (rejectUnauthorized: false is unsupported)",
        ));
    }
    let name = servername.unwrap_or(host);
    let server_name = ServerName::try_from(name.to_string()).map_err(|error| {
        Exception::throw_type(ctx, &format!("invalid TLS server name: {error}"))
    })?;

    let roots = match ca {
        Some(pem) => super::node_tls::parse_roots(ctx, pem)?,
        None => super::node_tls::ca::default_roots(ctx),
    };

    let mut config = super::tls_config::client(roots, rustls::DEFAULT_VERSIONS, None)
        .map_err(|e| Exception::throw_type(ctx, &e.to_string()))?;
    config.alpn_protocols = alpn.iter().map(|protocol| protocol.to_vec()).collect();
    Ok(ClientTls {
        config: Arc::new(config),
        server_name,
    })
}

fn build_server_tls(ctx: &Ctx, cert: &str, key: &str) -> Result<Arc<rustls::ServerConfig>> {
    build_server_tls_with_alpn(ctx, cert, key, &[b"http/1.1"])
}

/// Shared with `node:http2`, which selects the `h2` ALPN protocol instead.
pub(crate) fn build_server_tls_with_alpn(
    ctx: &Ctx,
    cert: &str,
    key: &str,
    alpn: &[&[u8]],
) -> Result<Arc<rustls::ServerConfig>> {
    let mut certificates = Vec::new();
    for item in CertificateDer::pem_slice_iter(cert.as_bytes()) {
        certificates.push(item.map_err(|error| {
            Exception::throw_type(ctx, &format!("invalid certificate PEM: {error}"))
        })?);
    }
    if certificates.is_empty() {
        return Err(Exception::throw_type(
            ctx,
            "https certificate chain must contain at least one PEM certificate",
        ));
    }
    let key = PrivateKeyDer::from_pem_slice(key.as_bytes()).map_err(|error| {
        Exception::throw_type(ctx, &format!("invalid private key PEM: {error}"))
    })?;
    let mut config = super::tls_config::server(certificates, key, rustls::DEFAULT_VERSIONS)
        .map_err(|error| {
            Exception::throw_type(ctx, &format!("invalid https certificate or key: {error}"))
        })?;
    config.alpn_protocols = alpn.iter().map(|protocol| protocol.to_vec()).collect();
    Ok(Arc::new(config))
}

// ---------------------------------------------------------------------------
// Shared errors and helpers
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct HttpError {
    code: String,
    message: String,
}

impl HttpError {
    fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn aborted() -> Self {
        Self::new("ECONNRESET", "socket hang up")
    }

    fn timeout(message: impl Into<String>) -> Self {
        Self::new("ETIMEDOUT", message)
    }

    fn protocol(message: impl Into<String>) -> Self {
        Self::new("HPE_INVALID_MESSAGE", message)
    }

    fn from_tls(error: &rustls::Error) -> Self {
        Self::new(tls_error_code(error), format!("TLS error: {error}"))
    }

    fn from_io(error: io::Error) -> Self {
        if let Some(inner) = error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<rustls::Error>())
        {
            return Self::from_tls(inner);
        }
        Self::from_io_kind(error.kind(), error.to_string())
    }

    fn from_io_kind(kind: io::ErrorKind, message: String) -> Self {
        let code = match kind {
            io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
            io::ErrorKind::ConnectionReset => "ECONNRESET",
            io::ErrorKind::ConnectionAborted => "ECONNABORTED",
            io::ErrorKind::NotConnected => "ENOTCONN",
            io::ErrorKind::TimedOut => "ETIMEDOUT",
            io::ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL",
            io::ErrorKind::AddrInUse => "EADDRINUSE",
            io::ErrorKind::PermissionDenied => "EACCES",
            io::ErrorKind::UnexpectedEof => "ECONNRESET",
            _ => "ECONNFAILED",
        };
        Self::new(code, message)
    }

    fn to_js<'js>(&self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let exception = Exception::from_message(ctx.clone(), &self.message)?;
        let object = exception.as_object();
        object.set("code", self.code.as_str())?;
        Ok(object.clone().into_value())
    }
}

fn io_error_to_http(error: io::Error) -> HttpError {
    HttpError::from_io(error)
}

/// Map a rustls handshake failure onto the Node error code used by
/// `node:https`, `node:http2`, and `node:tls`.
pub(crate) fn tls_error_code(error: &rustls::Error) -> &'static str {
    match error {
        rustls::Error::InvalidCertificate(
            rustls::CertificateError::NotValidForName
            | rustls::CertificateError::NotValidForNameContext { .. },
        ) => "ERR_TLS_CERT_ALTNAME_INVALID",
        rustls::Error::InvalidCertificate(rustls::CertificateError::Expired) => "CERT_HAS_EXPIRED",
        rustls::Error::InvalidCertificate(_) => "ERR_TLS_CERT_INVALID",
        rustls::Error::AlertReceived(_) => "ERR_TLS_ALERT",
        _ => "ERR_TLS_HANDSHAKE",
    }
}

fn copy_header_pairs(ctx: &Ctx, headers: &Array) -> Result<Vec<(String, String)>> {
    let mut result = Vec::with_capacity(headers.len());
    for index in 0..headers.len() {
        let pair: Value = headers.get(index)?;
        let pair = pair
            .as_array()
            .ok_or_else(|| Exception::throw_type(ctx, "headers must be name/value pairs"))?;
        let name: String = pair
            .get(0)
            .map_err(|_| Exception::throw_type(ctx, "invalid header name"))?;
        let value: String = pair
            .get(1)
            .map_err(|_| Exception::throw_type(ctx, "invalid header value"))?;
        if !valid_header_name(&name) {
            return Err(Exception::throw_type(
                ctx,
                &format!("invalid HTTP header name: {name}"),
            ));
        }
        if !valid_header_value(&value) {
            return Err(Exception::throw_type(
                ctx,
                &format!("invalid HTTP header value for {name}"),
            ));
        }
        result.push((name, value));
    }
    Ok(result)
}

fn valid_method(method: &str) -> bool {
    valid_header_name(method)
}

fn valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|byte| {
            matches!(
                byte,
                b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.'
                    | b'^' | b'_' | b'`' | b'|' | b'~' | b'0'..=b'9' | b'A'..=b'Z'
                    | b'a'..=b'z'
            )
        })
}

fn valid_header_value(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte == b'\t' || (0x20..=0x7e).contains(&byte))
}

fn headers_array<'js>(ctx: &Ctx<'js>, headers: &[(String, String)]) -> Result<Array<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, (name, value)) in headers.iter().enumerate() {
        let pair = Array::new(ctx.clone())?;
        pair.set(0, name.as_str())?;
        pair.set(1, value.as_str())?;
        array.set(index, pair)?;
    }
    Ok(array)
}

fn closed_object<'js>(ctx: &Ctx<'js>) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("closed", true)?;
    Ok(object.into_value())
}

fn address_object<'js>(
    ctx: &Ctx<'js>,
    address: Option<std::net::SocketAddr>,
) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    match address {
        Some(address) => {
            object.set("address", address.ip().to_string())?;
            object.set("family", if address.is_ipv4() { "IPv4" } else { "IPv6" })?;
            object.set("port", address.port())?;
        }
        None => {
            object.set("address", Value::new_null(ctx.clone()))?;
            object.set("family", Value::new_null(ctx.clone()))?;
            object.set("port", Value::new_null(ctx.clone()))?;
        }
    }
    Ok(object.into_value())
}

fn set_socket_addresses<'js>(
    ctx: &Ctx<'js>,
    object: &Object<'js>,
    local: Option<std::net::SocketAddr>,
    remote: Option<std::net::SocketAddr>,
) -> Result<()> {
    if let Some(local) = local {
        object.set("localAddress", local.ip().to_string())?;
        object.set("localFamily", if local.is_ipv4() { "IPv4" } else { "IPv6" })?;
        object.set("localPort", local.port())?;
    }
    if let Some(remote) = remote {
        object.set("remoteAddress", remote.ip().to_string())?;
        object.set(
            "remoteFamily",
            if remote.is_ipv4() { "IPv4" } else { "IPv6" },
        )?;
        object.set("remotePort", remote.port())?;
    }
    let _ = ctx;
    Ok(())
}

fn sanitize_reason(message: &str) -> String {
    message
        .chars()
        .map(|ch| {
            if ch == '\r' || ch == '\n' || ch == '\0' {
                ' '
            } else {
                ch
            }
        })
        .collect()
}

fn format_http_date(time: SystemTime) -> String {
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let seconds = time
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (seconds / 86_400) as i64;
    let seconds_of_day = seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    let weekday = WEEKDAYS[((days + 4).rem_euclid(7)) as usize];
    let hour = seconds_of_day / 3_600;
    let minute = (seconds_of_day % 3_600) / 60;
    let second = seconds_of_day % 60;
    format!(
        "{weekday}, {day:02} {} {year:04} {hour:02}:{minute:02}:{second:02} GMT",
        MONTHS[(month - 1) as usize]
    )
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read as _;
    use std::net::TcpStream as StdTcpStream;

    #[test]
    fn parses_chunked_request_with_query() {
        async_io::block_on(async {
            let listener = async_net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let address = listener.local_addr().unwrap();
            let writer = std::thread::spawn(move || {
                let mut stream = StdTcpStream::connect(address).unwrap();
                stream
                    .write_all(
                        b"POST /chunk?x=1 HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
                    )
                    .unwrap();
                stream.flush().unwrap();
            });
            let (stream, _) = listener.accept().await.unwrap();
            let mut conn = HttpConn::new(HttpIo::Plain(stream));
            let request = read_server_request(&mut conn, 0)
                .await
                .unwrap()
                .expect("request");
            assert_eq!(request.method, "POST");
            assert_eq!(request.url, "/chunk?x=1");
            assert_eq!(request.body, b"hello world");
            assert!(request.headers.iter().any(|(name, value)| name
                .eq_ignore_ascii_case("transfer-encoding")
                && value == "chunked"));
            writer.join().unwrap();
        });
    }

    #[test]
    fn decodes_chunked_response_and_preserves_upgrade_bytes() {
        async_io::block_on(async {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buffer = [0u8; 1024];
                let _ = stream.read(&mut buffer);
                stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-Test: yes\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
                    )
                    .unwrap();
                stream.flush().unwrap();
            });

            let handles = Rc::new(HttpHandles::default());
            let request = PreparedRequest {
                socket_path: None,
                method: "GET".to_string(),
                target: "/chunk".to_string(),
                connected: None,
                trailers: Vec::new(),
                headers: Vec::new(),
                body: Vec::new(),
                request_keep_alive: true,
            };
            let (sender, receiver) = async_channel::bounded(1);
            let payload = client_exchange(
                "127.0.0.1".to_string(),
                address.port(),
                "test".to_string(),
                0,
                request,
                receiver,
                None,
                handles,
            )
            .await
            .unwrap();
            drop(sender);
            assert_eq!(payload.status, 200);
            assert_eq!(payload.status_text, "OK");
            assert_eq!(payload.body, b"hello world");
            assert!(payload
                .headers
                .iter()
                .any(|(name, value)| name.eq_ignore_ascii_case("x-test") && value == "yes"));
            server.join().unwrap();
        });
    }

    #[test]
    fn upgrade_parser_keeps_first_bytes_after_head() {
        async_io::block_on(async {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buffer = [0u8; 1024];
                let _ = stream.read(&mut buffer);
                stream
                    .write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nfirst-bytes")
                    .unwrap();
                stream.flush().unwrap();
            });

            let handles = Rc::new(HttpHandles::default());
            let request = PreparedRequest {
                socket_path: None,
                method: "GET".to_string(),
                target: "/ws".to_string(),
                connected: None,
                trailers: Vec::new(),
                headers: vec![
                    ("Connection".to_string(), "Upgrade".to_string()),
                    ("Upgrade".to_string(), "websocket".to_string()),
                ],
                body: Vec::new(),
                request_keep_alive: true,
            };
            let (sender, receiver) = async_channel::bounded(1);
            let payload = client_exchange(
                "127.0.0.1".to_string(),
                address.port(),
                "upgrade".to_string(),
                0,
                request,
                receiver,
                None,
                handles,
            )
            .await
            .unwrap();
            drop(sender);
            let upgrade = payload.upgrade.expect("upgrade");
            assert_eq!(upgrade.head, b"first-bytes");
            server.join().unwrap();
            drop(upgrade.stream);
        });
    }

    #[test]
    fn header_names_follow_http_token_syntax() {
        assert!(valid_header_name("content-type"));
        assert!(valid_header_name("X-Custom_Header"));
        assert!(!valid_header_name(""));
        assert!(!valid_header_name("bad header"));
        assert!(!valid_header_name("bad:header"));
    }

    #[test]
    fn header_values_reject_control_characters() {
        assert!(valid_header_value("text/plain; charset=utf-8"));
        assert!(valid_header_value("tab\tok"));
        assert!(!valid_header_value("bad\r\nInjected: yes"));
        assert!(!valid_header_value("nul\0byte"));
    }

    #[test]
    fn http_date_matches_known_epoch() {
        let time = UNIX_EPOCH + Duration::from_secs(784_111_777);
        assert_eq!(format_http_date(time), "Sun, 06 Nov 1994 08:49:37 GMT");
    }
}
