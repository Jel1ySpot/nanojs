//! Minimal fetch HTTP/1.1 client driven by the async-io reactor.
//!
//! Responses resolve as soon as the response headers are parsed. The body is
//! owned by a per-context handle table and pulled in bounded chunks by
//! `__njs_fetch_read`, so callers see data as it arrives instead of waiting
//! for a fully buffered response. HTTP framing (content-length, chunked) is
//! handled by `async-h1`; TLS and certificate verification use rustls with
//! the Mozilla root store from `webpki-roots`.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_channel::{Receiver, Sender};
use futures_lite::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use futures_util::future::{select, Either};
use http_types::headers::HeaderName;
use http_types::{Body, Response};
use rquickjs::{Array, Ctx, Exception, Function, Object, Result, TypedArray, Value};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use url::Url;

use crate::engine::event_loop::TaskDelivery;
use crate::engine::Shared;

const MAX_REDIRECTS: usize = 10;
const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const READ_CHUNK_BYTES: usize = 64 * 1024;

struct FetchBodyState {
    body: Option<Body>,
    total: usize,
    reading: bool,
    cancelled: bool,
    failed: bool,
    eof: bool,
}

struct FetchBody {
    state: RefCell<FetchBodyState>,
    cancel_sender: Sender<()>,
    cancel_receiver: Receiver<()>,
}

impl FetchBody {
    fn new(body: Body) -> Self {
        let (cancel_sender, cancel_receiver) = async_channel::bounded(1);
        Self {
            state: RefCell::new(FetchBodyState {
                body: Some(body),
                total: 0,
                reading: false,
                cancelled: false,
                failed: false,
                eof: false,
            }),
            cancel_sender,
            cancel_receiver,
        }
    }

    fn cancel(&self) {
        let mut state = self.state.borrow_mut();
        if state.cancelled {
            return;
        }
        state.cancelled = true;
        state.body = None;
        drop(state);
        let _ = self.cancel_sender.try_send(());
    }
}

#[derive(Default)]
struct FetchHandles {
    next_id: Cell<u64>,
    tokens: RefCell<HashMap<u64, Arc<AbortToken>>>,
    bodies: RefCell<HashMap<u64, Rc<FetchBody>>>,
}

impl FetchHandles {
    fn next_id(&self) -> u64 {
        let id = self.next_id.get().max(1);
        self.next_id.set(id.wrapping_add(1).max(1));
        id
    }

    fn insert_body(&self, id: u64, body: Body) {
        self.bodies
            .borrow_mut()
            .insert(id, Rc::new(FetchBody::new(body)));
    }

    fn remove_body(&self, id: u64) {
        self.bodies.borrow_mut().remove(&id);
        self.tokens.borrow_mut().remove(&id);
    }

    // Take the body out before cancelling: `body.cancel()` borrows the
    // body's own state and a pending `read_body_chunk` waits on its
    // cancellation channel. Signalling that channel is what drops the
    // connection; only clearing the map would leave the read parked on the
    // socket until the server responds.
    fn cancel_body(&self, id: u64) {
        let body = self.bodies.borrow_mut().remove(&id);
        if let Some(body) = body {
            body.cancel();
        }
        self.tokens.borrow_mut().remove(&id);
    }
}

struct FetchData {
    handles: Rc<FetchHandles>,
    config: Rc<RefCell<Option<Arc<rustls::ClientConfig>>>>,
}

// FetchData contains no JavaScript values and is safe to keep as static
// userdata for the lifetime of the context.
unsafe impl<'js> rquickjs::JsLifetime<'js> for FetchData {
    type Changed<'to> = FetchData;
}

fn fetch_data(
    ctx: &Ctx,
) -> Result<(
    Rc<FetchHandles>,
    Rc<RefCell<Option<Arc<rustls::ClientConfig>>>>,
)> {
    let data = ctx
        .userdata::<FetchData>()
        .ok_or_else(|| Exception::throw_internal(ctx, "fetch state is missing"))?;
    Ok((data.handles.clone(), data.config.clone()))
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, _shared: &Rc<Shared>) -> Result<()> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    ctx.store_userdata(FetchData {
        handles: Rc::new(FetchHandles::default()),
        config: Rc::new(RefCell::new(None::<Arc<rustls::ClientConfig>>)),
    })
    .map_err(|_| Exception::throw_internal(ctx, "fetch state already installed"))?;
    let globals = ctx.globals();
    globals.set("__njs_fetch", js_fetch_start)?;
    globals.set("__njs_abort_fetch", js_fetch_abort)?;
    globals.set("__njs_fetch_read", js_fetch_read)?;
    globals.set("__njs_fetch_cancel", js_fetch_cancel)?;
    Ok(())
}

#[rquickjs::function]
pub fn fetch_start<'js>(
    ctx: Ctx<'js>,
    method: String,
    url: String,
    options: Object<'js>,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<u64> {
    let url = Url::parse(&url)
        .map_err(|error| Exception::throw_type(&ctx, &format!("Invalid URL: {error}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(Exception::throw_type(
            &ctx,
            "fetch only supports http: and https: URLs",
        ));
    }
    if url.host_str().is_none() {
        return Err(Exception::throw_type(&ctx, "fetch URL must have a host"));
    }
    let headers: Array = options.get("headers")?;
    let headers = copy_headers(&ctx, &headers)?;
    let body: Value = options.get("body")?;
    let body = if body.is_undefined() || body.is_null() {
        None
    } else {
        let typed = TypedArray::<u8>::from_value(body)?;
        Some(crate::native::copy_typed_bytes(&typed))
    };
    let ca: Option<String> = options.get("ca")?;
    let cert: Option<String> = options.get("cert")?;
    let key: Option<String> = options.get("key")?;
    let redirect: String = options.get("redirect")?;
    let redirect = match redirect.as_str() {
        "follow" => RedirectMode::Follow,
        "manual" => RedirectMode::Manual,
        "error" => RedirectMode::Error,
        _ => return Err(Exception::throw_type(&ctx, "invalid redirect mode")),
    };

    let (handles, config) = fetch_data(&ctx)?;
    let client = if ca.is_some() || cert.is_some() || key.is_some() {
        build_client_config(ca.as_deref(), cert.as_deref(), key.as_deref())
            .map_err(|error| Exception::throw_type(&ctx, &error))?
    } else {
        get_client_config(&config).map_err(|error| Exception::throw_type(&ctx, &error))?
    };
    let (abort, receiver) = AbortToken::new();
    let id = handles.next_id();
    handles.tokens.borrow_mut().insert(id, abort);

    let shared = super::shared(&ctx)?;
    let completion_handles = handles.clone();
    let future = async move {
        let request = fetch_impl(url, method, headers, body, redirect, client, receiver).await;
        match request {
            Ok(mut response) => {
                let body_handle = if let Some(body) = response.body.take() {
                    completion_handles.insert_body(id, body);
                    Some(id)
                } else {
                    completion_handles.tokens.borrow_mut().remove(&id);
                    None
                };
                TaskDelivery::resolve(move |ctx| {
                    let result = response.to_js(ctx, body_handle);
                    if result.is_err() {
                        completion_handles.remove_body(id);
                    }
                    result
                })
            }
            Err(error) => TaskDelivery::reject(move |ctx| {
                completion_handles.remove_body(id);
                error.to_js(ctx)
            }),
        }
    };
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(id)
}

#[rquickjs::function]
pub fn fetch_abort(ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    if let Ok((handles, _)) = fetch_data(&ctx) {
        let id = id as u64;
        let token = handles.tokens.borrow().get(&id).cloned();
        if let Some(token) = token {
            token.abort();
        }
        handles.cancel_body(id);
    }
}

#[rquickjs::function]
pub fn fetch_cancel(ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    if let Ok((handles, _)) = fetch_data(&ctx) {
        handles.cancel_body(id as u64);
    }
}

#[rquickjs::function]
pub fn fetch_read<'js>(
    ctx: Ctx<'js>,
    id: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    if !id.is_finite() || id <= 0.0 {
        return Err(Exception::throw_type(&ctx, "invalid fetch body handle"));
    }
    let id = id as u64;
    let (handles, _) = fetch_data(&ctx)?;
    let body = handles
        .bodies
        .borrow()
        .get(&id)
        .cloned()
        .ok_or_else(|| Exception::throw_type(&ctx, "fetch body is no longer readable"))?;
    let shared = super::shared(&ctx)?;
    let completion_handles = handles.clone();
    let future = async move {
        match read_body_chunk(body).await {
            Ok(Some(bytes)) => TaskDelivery::resolve(move |ctx| {
                let bytes = TypedArray::new(ctx.clone(), bytes)?;
                Ok(bytes.into_value())
            }),
            Ok(None) => TaskDelivery::resolve(move |ctx| {
                completion_handles.remove_body(id);
                Ok(Value::new_null(ctx.clone()))
            }),
            Err(error) => TaskDelivery::reject(move |ctx| {
                completion_handles.remove_body(id);
                error.to_js(ctx)
            }),
        }
    };
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(())
}

async fn read_body_chunk(body: Rc<FetchBody>) -> std::result::Result<Option<Vec<u8>>, FetchError> {
    let mut io_body = {
        let mut state = body.state.borrow_mut();
        if state.cancelled {
            return Err(FetchError::aborted());
        }
        if state.eof || state.failed {
            return Err(FetchError::new(
                FetchErrorKind::Protocol,
                "fetch body is no longer readable",
            ));
        }
        if state.reading {
            return Err(FetchError::new(
                FetchErrorKind::Protocol,
                "concurrent fetch body reads are not supported",
            ));
        }
        let io_body = state.body.take().ok_or_else(|| {
            FetchError::new(FetchErrorKind::Protocol, "fetch body is no longer readable")
        })?;
        state.reading = true;
        io_body
    };

    let mut buffer = vec![0u8; READ_CHUNK_BYTES];
    let read = std::pin::pin!(io_body.read(&mut buffer));
    let cancel_receiver = body.cancel_receiver.clone();
    let cancelled = std::pin::pin!(cancel_receiver.recv());
    let result = match select(read, cancelled).await {
        Either::Left((result, _)) => result,
        Either::Right((_, _)) => Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "fetch body was cancelled",
        )),
    };

    let mut state = body.state.borrow_mut();
    state.reading = false;
    if state.cancelled {
        return Err(FetchError::aborted());
    }
    match result {
        Ok(0) => {
            state.body = None;
            state.eof = true;
            Ok(None)
        }
        Ok(count) => {
            state.total = state.total.saturating_add(count);
            if state.total > MAX_BODY_BYTES {
                state.body = None;
                state.failed = true;
                Err(FetchError::new(
                    FetchErrorKind::Protocol,
                    format!("response body exceeds {MAX_BODY_BYTES} bytes"),
                ))
            } else {
                state.body = Some(io_body);
                buffer.truncate(count);
                Ok(Some(buffer))
            }
        }
        Err(error) => {
            state.body = None;
            state.failed = true;
            Err(FetchError::new(
                FetchErrorKind::Network,
                format!("response body error: {error}"),
            ))
        }
    }
}

fn copy_headers(ctx: &Ctx, headers: &Array) -> Result<Vec<(String, String)>> {
    let mut result = Vec::with_capacity(headers.len());
    for index in 0..headers.len() {
        let pair: Value = headers.get(index)?;
        let pair = pair
            .as_array()
            .ok_or_else(|| Exception::throw_type(ctx, "fetch headers must be name/value pairs"))?;
        let name: String = pair
            .get(0)
            .map_err(|_| Exception::throw_type(ctx, "invalid fetch header name"))?;
        let value: String = pair
            .get(1)
            .map_err(|_| Exception::throw_type(ctx, "invalid fetch header value"))?;
        if !name.is_ascii() || !value.is_ascii() {
            return Err(Exception::throw_type(
                ctx,
                "fetch header names and values must be ASCII",
            ));
        }
        result.push((name, value));
    }
    Ok(result)
}

#[cfg(feature = "node")]
pub(crate) fn clear_client_config(ctx: &Ctx) {
    if let Some(data) = ctx.userdata::<FetchData>() {
        data.config.borrow_mut().take();
    }
}

fn get_client_config(
    cache: &Rc<RefCell<Option<Arc<rustls::ClientConfig>>>>,
) -> std::result::Result<Arc<rustls::ClientConfig>, String> {
    if let Some(config) = cache.borrow().as_ref() {
        return Ok(config.clone());
    }
    let config = build_client_config(None, None, None)?;
    *cache.borrow_mut() = Some(config.clone());
    Ok(config)
}

fn build_client_config(
    ca: Option<&str>,
    cert: Option<&str>,
    key: Option<&str>,
) -> std::result::Result<Arc<rustls::ClientConfig>, String> {
    let mut roots = rustls::RootCertStore::empty();
    if let Some(ca) = ca {
        for item in CertificateDer::pem_slice_iter(ca.as_bytes()) {
            let item = item.map_err(|error| format!("invalid CA certificate: {error}"))?;
            roots
                .add(item)
                .map_err(|error| format!("unusable CA certificate: {error}"))?;
        }
    } else {
        #[cfg(feature = "node")]
        {
            roots = super::node_tls::ca::default_roots();
        }
        #[cfg(not(feature = "node"))]
        {
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            if let Ok(path) = std::env::var("NODE_EXTRA_CA_CERTS") {
                if let Ok(contents) = std::fs::read(&path) {
                    for item in CertificateDer::pem_slice_iter(&contents) {
                        if let Ok(item) = item {
                            let _ = roots.add(item);
                        }
                    }
                }
            }
        }
    }
    let builder = rustls::ClientConfig::builder().with_root_certificates(roots);
    let config = match (cert, key) {
        (Some(cert), Some(key)) => {
            let certs = CertificateDer::pem_slice_iter(cert.as_bytes())
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|error| format!("invalid client certificate: {error}"))?;
            if certs.is_empty() {
                return Err("client certificate PEM contains no certificates".to_string());
            }
            let key = PrivateKeyDer::from_pem_slice(key.as_bytes())
                .map_err(|error| format!("invalid client private key: {error}"))?;
            builder
                .with_client_auth_cert(certs, key)
                .map_err(|error| format!("invalid client credentials: {error}"))?
        }
        (Some(_), None) => return Err("fetch client certificate requires a private key".into()),
        (None, Some(_)) => return Err("fetch client private key requires a certificate".into()),
        (None, None) => builder.with_no_client_auth(),
    };
    Ok(Arc::new(config))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RedirectMode {
    Follow,
    Manual,
    Error,
}

struct FetchResponse {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    url: String,
    redirected: bool,
    body: Option<Body>,
}

impl FetchResponse {
    fn to_js<'js>(self, ctx: &Ctx<'js>, body_handle: Option<u64>) -> Result<Value<'js>> {
        let object = Object::new(ctx.clone())?;
        object.set("status", self.status)?;
        object.set("statusText", self.status_text)?;
        let headers = Array::new(ctx.clone())?;
        for (index, (name, value)) in self.headers.iter().enumerate() {
            let pair = Array::new(ctx.clone())?;
            pair.set(0, name.as_str())?;
            pair.set(1, value.as_str())?;
            headers.set(index, pair)?;
        }
        object.set("headers", headers)?;
        object.set("url", self.url)?;
        object.set("redirected", self.redirected)?;
        object.set("body", Value::new_null(ctx.clone()))?;
        if let Some(handle) = body_handle {
            object.set("bodyHandle", handle as f64)?;
        }
        Ok(object.into_value())
    }
}

#[derive(Debug)]
struct FetchError {
    kind: FetchErrorKind,
    message: String,
}

#[derive(Debug, Clone, Copy)]
enum FetchErrorKind {
    Aborted,
    Network,
    Protocol,
    Redirect,
}

impl FetchError {
    fn new(kind: FetchErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    fn aborted() -> Self {
        Self::new(FetchErrorKind::Aborted, "The operation was aborted.")
    }

    fn to_js<'js>(&self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let name = match self.kind {
            FetchErrorKind::Aborted => "AbortError",
            _ => "TypeError",
        };
        let exception = Exception::from_message(ctx.clone(), &self.message)?;
        let object = exception.as_object();
        object.set("name", name)?;
        Ok(object.clone().into_value())
    }
}

#[derive(Clone)]
struct AbortToken {
    aborted: Arc<AtomicBool>,
    sender: Sender<()>,
}

impl AbortToken {
    fn new() -> (Arc<Self>, async_channel::Receiver<()>) {
        let (sender, receiver) = async_channel::bounded(1);
        (
            Arc::new(Self {
                aborted: Arc::new(AtomicBool::new(false)),
                sender,
            }),
            receiver,
        )
    }

    fn abort(&self) {
        if !self.aborted.swap(true, Ordering::SeqCst) {
            let _ = self.sender.try_send(());
        }
    }
}

async fn fetch_impl(
    initial_url: Url,
    initial_method: String,
    initial_headers: Vec<(String, String)>,
    initial_body: Option<Vec<u8>>,
    redirect: RedirectMode,
    client: Arc<rustls::ClientConfig>,
    receiver: async_channel::Receiver<()>,
) -> std::result::Result<FetchResponse, FetchError> {
    let request = fetch_inner(
        initial_url,
        initial_method,
        initial_headers,
        initial_body,
        redirect,
        client,
    );
    let request = std::pin::pin!(request);
    let cancelled = std::pin::pin!(async move {
        let _ = receiver.recv().await;
        Err(FetchError::aborted())
    });
    match select(request, cancelled).await {
        Either::Left((result, _)) => result,
        Either::Right((result, _)) => result,
    }
}

async fn fetch_inner(
    mut url: Url,
    mut method: String,
    mut headers: Vec<(String, String)>,
    mut body: Option<Vec<u8>>,
    redirect: RedirectMode,
    client: Arc<rustls::ClientConfig>,
) -> std::result::Result<FetchResponse, FetchError> {
    let mut redirected = false;
    for attempt in 0..=MAX_REDIRECTS {
        let response = send_request(&url, &method, &headers, body.as_deref(), &client).await?;
        let status = u16::from(response.status());

        if is_redirect(status) {
            let location = response
                .header("location")
                .and_then(|values| values.get(0))
                .map(|value| value.as_str().to_string());
            match redirect {
                RedirectMode::Manual => {
                    return read_response(response, url, redirected, method == "HEAD");
                }
                RedirectMode::Error => {
                    return Err(FetchError::new(
                        FetchErrorKind::Redirect,
                        format!("fetch redirect blocked for status {status}"),
                    ));
                }
                RedirectMode::Follow => {
                    let Some(location) = location else {
                        return read_response(response, url, redirected, method == "HEAD");
                    };
                    if attempt == MAX_REDIRECTS {
                        return Err(FetchError::new(
                            FetchErrorKind::Redirect,
                            "fetch exceeded the maximum redirect count",
                        ));
                    }
                    let next = url.join(&location).map_err(|error| {
                        FetchError::new(
                            FetchErrorKind::Redirect,
                            format!("invalid redirect location: {error}"),
                        )
                    })?;
                    if next.origin() != url.origin() {
                        headers.retain(|(name, _)| {
                            !matches!(
                                name.to_ascii_lowercase().as_str(),
                                "authorization" | "cookie" | "proxy-authorization"
                            )
                        });
                    }
                    if status == 303 || ((status == 301 || status == 302) && method == "POST") {
                        method = "GET".to_string();
                        body = None;
                        headers.retain(|(name, _)| {
                            !matches!(
                                name.to_ascii_lowercase().as_str(),
                                "content-length"
                                    | "content-type"
                                    | "content-encoding"
                                    | "content-language"
                                    | "content-location"
                            )
                        });
                    }
                    url = next;
                    redirected = true;
                    continue;
                }
            }
        }

        return read_response(response, url, redirected, method == "HEAD");
    }
    Err(FetchError::new(
        FetchErrorKind::Redirect,
        "fetch exceeded the maximum redirect count",
    ))
}

fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

/// One HTTP(S) connection. The transport is boxed behind a small enum so the
/// response body can own the stream while the request side is written first.
enum Conn {
    Tcp(async_net::TcpStream),
    Tls(Box<futures_rustls::client::TlsStream<async_net::TcpStream>>),
}

impl futures_lite::io::AsyncRead for Conn {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut [u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Conn::Tcp(stream) => std::pin::Pin::new(stream).poll_read(cx, buf),
            Conn::Tls(stream) => std::pin::Pin::new(stream).poll_read(cx, buf),
        }
    }
}

impl futures_lite::io::AsyncWrite for Conn {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Conn::Tcp(stream) => std::pin::Pin::new(stream).poll_write(cx, buf),
            Conn::Tls(stream) => std::pin::Pin::new(stream).poll_write(cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Conn::Tcp(stream) => std::pin::Pin::new(stream).poll_flush(cx),
            Conn::Tls(stream) => std::pin::Pin::new(stream).poll_flush(cx),
        }
    }

    fn poll_close(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Conn::Tcp(stream) => std::pin::Pin::new(stream).poll_close(cx),
            Conn::Tls(stream) => std::pin::Pin::new(stream).poll_close(cx),
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Encoding {
    Gzip,
    Deflate,
    Brotli,
    Zstd,
}

enum Framing {
    Length(u64),
    Eof,
    Chunked(ChunkState),
    Done,
}

enum ChunkState {
    Size(Vec<u8>),
    Data(u64),
    DataCrlf(u8),
    TrailerLine(Vec<u8>),
    Done,
}

/// Streaming response body reader: handles content-length, chunked and
/// close-delimited framing, and decodes a supported content-encoding lazily
/// (the compressed payload is collected before decoding).
struct BodyReader {
    reader: futures_lite::io::BufReader<Conn>,
    framing: Framing,
    pending: Vec<u8>,
    pending_pos: usize,
    encoding: Option<Encoding>,
    collected: Vec<u8>,
    decoded: Vec<u8>,
    decoded_pos: usize,
    decoded_ready: bool,
}

impl BodyReader {
    fn new(
        reader: futures_lite::io::BufReader<Conn>,
        framing: Framing,
        encoding: Option<Encoding>,
    ) -> Self {
        Self {
            reader,
            framing,
            pending: Vec::new(),
            pending_pos: 0,
            encoding,
            collected: Vec::new(),
            decoded: Vec::new(),
            decoded_pos: 0,
            decoded_ready: false,
        }
    }

    fn current(&self) -> &[u8] {
        if self.decoded_ready {
            &self.decoded[self.decoded_pos..]
        } else if self.encoding.is_none() {
            &self.pending[self.pending_pos..]
        } else {
            &[]
        }
    }

    fn ensure_buffered(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.encoding.is_some() && !self.decoded_ready {
            loop {
                let mut chunk = vec![0u8; READ_CHUNK_BYTES];
                match self.poll_framed(cx, &mut chunk) {
                    std::task::Poll::Pending => return std::task::Poll::Pending,
                    std::task::Poll::Ready(Err(error)) => {
                        return std::task::Poll::Ready(Err(error))
                    }
                    std::task::Poll::Ready(Ok(0)) => break,
                    std::task::Poll::Ready(Ok(count)) => {
                        self.collected.extend_from_slice(&chunk[..count]);
                        if self.collected.len() > MAX_BODY_BYTES {
                            return std::task::Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                format!("response body exceeds {MAX_BODY_BYTES} bytes"),
                            )));
                        }
                    }
                }
            }
            let encoding = self.encoding.take().unwrap();
            match decode_body(encoding, &self.collected) {
                Ok(bytes) => self.decoded = bytes,
                Err(error) => {
                    self.encoding = Some(encoding);
                    return std::task::Poll::Ready(Err(error));
                }
            }
            self.decoded_ready = true;
            self.collected.clear();
            return std::task::Poll::Ready(Ok(()));
        }
        if self.decoded_ready {
            if self.decoded_pos < self.decoded.len() {
                return std::task::Poll::Ready(Ok(()));
            }
            return std::task::Poll::Ready(Ok(()));
        }
        if self.pending_pos < self.pending.len() {
            return std::task::Poll::Ready(Ok(()));
        }
        self.pending.clear();
        self.pending_pos = 0;
        loop {
            let mut chunk = vec![0u8; READ_CHUNK_BYTES];
            match self.poll_framed(cx, &mut chunk) {
                std::task::Poll::Pending => return std::task::Poll::Pending,
                std::task::Poll::Ready(Err(error)) => return std::task::Poll::Ready(Err(error)),
                std::task::Poll::Ready(Ok(0)) => return std::task::Poll::Ready(Ok(())),
                std::task::Poll::Ready(Ok(count)) => {
                    self.pending.extend_from_slice(&chunk[..count]);
                    return std::task::Poll::Ready(Ok(()));
                }
            }
        }
    }

    fn poll_framed(
        &mut self,
        cx: &mut std::task::Context<'_>,
        out: &mut [u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        use std::task::Poll;
        let Self {
            reader, framing, ..
        } = self;
        loop {
            match framing {
                Framing::Done => return Poll::Ready(Ok(0)),
                Framing::Length(remaining) => {
                    if *remaining == 0 {
                        *framing = Framing::Done;
                        return Poll::Ready(Ok(0));
                    }
                    let available = match std::pin::Pin::new(&mut *reader).poll_fill_buf(cx) {
                        Poll::Pending => return Poll::Pending,
                        Poll::Ready(Ok(value)) => value,
                        Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                    };
                    if available.is_empty() {
                        return Poll::Ready(Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "response ended before Content-Length bytes were received",
                        )));
                    }
                    let count = available.len().min(*remaining as usize).min(out.len());
                    out[..count].copy_from_slice(&available[..count]);
                    reader.consume(count);
                    *remaining -= count as u64;
                    return Poll::Ready(Ok(count));
                }
                Framing::Eof => {
                    let available = match std::pin::Pin::new(&mut *reader).poll_fill_buf(cx) {
                        Poll::Pending => return Poll::Pending,
                        Poll::Ready(Ok(value)) => value,
                        Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                    };
                    if available.is_empty() {
                        *framing = Framing::Done;
                        return Poll::Ready(Ok(0));
                    }
                    let count = available.len().min(out.len());
                    out[..count].copy_from_slice(&available[..count]);
                    reader.consume(count);
                    return Poll::Ready(Ok(count));
                }
                Framing::Chunked(state) => match state {
                    ChunkState::Done => {
                        *framing = Framing::Done;
                        return Poll::Ready(Ok(0));
                    }
                    ChunkState::Size(line) => {
                        let available = match std::pin::Pin::new(&mut *reader).poll_fill_buf(cx) {
                            Poll::Pending => return Poll::Pending,
                            Poll::Ready(Ok(value)) => value,
                            Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                        };
                        if available.is_empty() {
                            return Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::UnexpectedEof,
                                "response ended in a chunk size line",
                            )));
                        }
                        if let Some(position) = find_bytes(available, b"\r\n") {
                            line.extend_from_slice(&available[..position]);
                            let consume = position + 2;
                            let size = parse_chunk_size(line);
                            line.clear();
                            reader.consume(consume);
                            match size {
                                Ok(0) => *state = ChunkState::TrailerLine(Vec::new()),
                                Ok(size) if size as usize > MAX_BODY_BYTES => {
                                    return Poll::Ready(Err(std::io::Error::new(
                                        std::io::ErrorKind::InvalidData,
                                        format!("response body exceeds {MAX_BODY_BYTES} bytes"),
                                    )))
                                }
                                Ok(size) => *state = ChunkState::Data(size),
                                Err(error) => return Poll::Ready(Err(error)),
                            }
                        } else {
                            line.extend_from_slice(available);
                            let count = available.len();
                            reader.consume(count);
                            if line.len() > 8192 {
                                return Poll::Ready(Err(std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "chunk size line is too long",
                                )));
                            }
                        }
                        continue;
                    }
                    ChunkState::Data(remaining) => {
                        if *remaining == 0 {
                            *state = ChunkState::DataCrlf(0);
                            continue;
                        }
                        let available = match std::pin::Pin::new(&mut *reader).poll_fill_buf(cx) {
                            Poll::Pending => return Poll::Pending,
                            Poll::Ready(Ok(value)) => value,
                            Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                        };
                        if available.is_empty() {
                            return Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::UnexpectedEof,
                                "response ended inside a chunk",
                            )));
                        }
                        let count = available.len().min(*remaining as usize).min(out.len());
                        out[..count].copy_from_slice(&available[..count]);
                        reader.consume(count);
                        *remaining -= count as u64;
                        return Poll::Ready(Ok(count));
                    }
                    ChunkState::DataCrlf(stage) => {
                        let available = match std::pin::Pin::new(&mut *reader).poll_fill_buf(cx) {
                            Poll::Pending => return Poll::Pending,
                            Poll::Ready(Ok(value)) => value,
                            Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                        };
                        if available.is_empty() {
                            return Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::UnexpectedEof,
                                "response ended before a chunk delimiter",
                            )));
                        }
                        let byte = available[0];
                        reader.consume(1);
                        if *stage == 0 {
                            if byte != b'\r' {
                                return Poll::Ready(Err(std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "missing chunk delimiter",
                                )));
                            }
                            *stage = 1;
                        } else {
                            if byte != b'\n' {
                                return Poll::Ready(Err(std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "missing chunk delimiter",
                                )));
                            }
                            *state = ChunkState::Size(Vec::new());
                        }
                        continue;
                    }
                    ChunkState::TrailerLine(line) => {
                        let available = match std::pin::Pin::new(&mut *reader).poll_fill_buf(cx) {
                            Poll::Pending => return Poll::Pending,
                            Poll::Ready(Ok(value)) => value,
                            Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                        };
                        if available.is_empty() {
                            return Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::UnexpectedEof,
                                "response ended in chunk trailers",
                            )));
                        }
                        if let Some(position) = find_bytes(available, b"\r\n") {
                            line.extend_from_slice(&available[..position]);
                            reader.consume(position + 2);
                            let empty = line.is_empty();
                            line.clear();
                            if empty {
                                *state = ChunkState::Done;
                            }
                        } else {
                            line.extend_from_slice(available);
                            let count = available.len();
                            reader.consume(count);
                            if line.len() > 8192 {
                                return Poll::Ready(Err(std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "chunk trailer line is too long",
                                )));
                            }
                        }
                        continue;
                    }
                },
            }
        }
    }
}

impl futures_lite::io::AsyncBufRead for BodyReader {
    fn poll_fill_buf(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<&[u8]>> {
        let this = self.get_mut();
        match this.ensure_buffered(cx) {
            std::task::Poll::Pending => std::task::Poll::Pending,
            std::task::Poll::Ready(Err(error)) => std::task::Poll::Ready(Err(error)),
            std::task::Poll::Ready(Ok(())) => std::task::Poll::Ready(Ok(this.current())),
        }
    }

    fn consume(self: std::pin::Pin<&mut Self>, amount: usize) {
        let this = self.get_mut();
        if this.decoded_ready {
            this.decoded_pos = (this.decoded_pos + amount).min(this.decoded.len());
        } else {
            this.pending_pos = (this.pending_pos + amount).min(this.pending.len());
        }
    }
}

impl futures_lite::io::AsyncRead for BodyReader {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut [u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        match this.ensure_buffered(cx) {
            std::task::Poll::Pending => std::task::Poll::Pending,
            std::task::Poll::Ready(Err(error)) => std::task::Poll::Ready(Err(error)),
            std::task::Poll::Ready(Ok(())) => {
                let available = this.current();
                let count = available.len().min(buf.len());
                buf[..count].copy_from_slice(&available[..count]);
                if this.decoded_ready {
                    this.decoded_pos += count;
                } else {
                    this.pending_pos += count;
                }
                std::task::Poll::Ready(Ok(count))
            }
        }
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn parse_chunk_size(line: &[u8]) -> std::io::Result<u64> {
    let line = line.split(|byte| *byte == b';').next().unwrap_or(line);
    let text = std::str::from_utf8(line)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid chunk size"))?;
    u64::from_str_radix(text.trim(), 16)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid chunk size"))
}

fn decode_body(encoding: Encoding, bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut output = Vec::new();
    let limit = (MAX_BODY_BYTES + 1) as u64;
    match encoding {
        Encoding::Gzip => {
            let mut decoder = flate2::read::GzDecoder::new(bytes);
            decoder.by_ref().take(limit).read_to_end(&mut output)?;
        }
        Encoding::Deflate => {
            let mut decoder = flate2::read::ZlibDecoder::new(bytes);
            if decoder
                .by_ref()
                .take(limit)
                .read_to_end(&mut output)
                .is_err()
            {
                output.clear();
                let mut raw = flate2::read::DeflateDecoder::new(bytes);
                raw.by_ref().take(limit).read_to_end(&mut output)?;
            }
        }
        Encoding::Brotli => {
            let mut decoder = brotli::Decompressor::new(bytes, 4096);
            decoder.by_ref().take(limit).read_to_end(&mut output)?;
        }
        Encoding::Zstd => {
            let mut decoder = zstd::stream::read::Decoder::new(bytes)?;
            decoder.by_ref().take(limit).read_to_end(&mut output)?;
        }
    }
    if output.len() > MAX_BODY_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("response body exceeds {MAX_BODY_BYTES} bytes"),
        ));
    }
    Ok(output)
}

async fn send_request(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    client: &Arc<rustls::ClientConfig>,
) -> std::result::Result<Response, FetchError> {
    let host = url
        .host_str()
        .ok_or_else(|| FetchError::new(FetchErrorKind::Protocol, "URL has no host"))?;
    let connect_host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let port = url
        .port_or_known_default()
        .ok_or_else(|| FetchError::new(FetchErrorKind::Protocol, "URL has no port"))?;
    let tcp = async_net::TcpStream::connect((connect_host, port))
        .await
        .map_err(|error| {
            FetchError::new(FetchErrorKind::Network, format!("connect failed: {error}"))
        })?;

    let conn = if url.scheme() == "https" {
        let server_name = rustls::pki_types::ServerName::try_from(connect_host.to_string())
            .map_err(|error| {
                FetchError::new(
                    FetchErrorKind::Network,
                    format!("invalid TLS server name: {error}"),
                )
            })?;
        let connector = futures_rustls::TlsConnector::from(client.clone());
        let stream = connector.connect(server_name, tcp).await.map_err(|error| {
            FetchError::new(
                FetchErrorKind::Network,
                format!("TLS handshake failed: {error}"),
            )
        })?;
        Conn::Tls(Box::new(stream))
    } else {
        Conn::Tcp(tcp)
    };

    let mut reader = futures_lite::io::BufReader::new(conn);
    let mut wire = Vec::new();
    let target = match url.query() {
        Some(query) => format!("{}?{}", url.path(), query),
        None => {
            let path = url.path();
            if path.is_empty() {
                "/".to_string()
            } else {
                path.to_string()
            }
        }
    };
    wire.extend_from_slice(format!("{method} {target} HTTP/1.1\r\n").as_bytes());
    let mut has_host = false;
    let mut has_connection = false;
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host" {
            has_host = true;
        } else if lower == "connection" {
            has_connection = true;
        }
        if matches!(lower.as_str(), "content-length" | "transfer-encoding") {
            continue;
        }
        wire.extend_from_slice(name.as_bytes());
        wire.extend_from_slice(b": ");
        wire.extend_from_slice(value.as_bytes());
        wire.extend_from_slice(b"\r\n");
    }
    if !has_host {
        let host_header = if port == 80 || port == 443 {
            host.to_string()
        } else {
            format!("{host}:{port}")
        };
        wire.extend_from_slice(format!("Host: {host_header}\r\n").as_bytes());
    }
    if let Some(body) = body {
        wire.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    }
    if !has_connection {
        wire.extend_from_slice(b"Connection: close\r\n");
    }
    wire.extend_from_slice(b"\r\n");
    if let Some(body) = body {
        wire.extend_from_slice(body);
    }
    reader.get_mut().write_all(&wire).await.map_err(|error| {
        FetchError::new(
            FetchErrorKind::Network,
            format!("request write failed: {error}"),
        )
    })?;
    reader.get_mut().flush().await.map_err(|error| {
        FetchError::new(
            FetchErrorKind::Network,
            format!("request flush failed: {error}"),
        )
    })?;

    let head_bytes = read_response_head(&mut reader).await?;
    let head = String::from_utf8_lossy(&head_bytes);
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let mut status_parts = status_line.splitn(3, ' ');
    let version = status_parts.next().unwrap_or("");
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(FetchError::new(
            FetchErrorKind::Protocol,
            "unsupported HTTP response version",
        ));
    }
    let status = status_parts
        .next()
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| FetchError::new(FetchErrorKind::Protocol, "invalid HTTP status line"))?;
    let _status_text = status_parts.next().unwrap_or("").trim();
    let mut response_headers: Vec<(String, String)> = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        response_headers.push((
            name.trim().to_ascii_lowercase(),
            value.trim().trim_matches('\0').to_string(),
        ));
    }

    let status_code = http_types::StatusCode::try_from(status).map_err(|_| {
        FetchError::new(
            FetchErrorKind::Protocol,
            format!("invalid HTTP status code: {status}"),
        )
    })?;
    let mut response = Response::new(status_code);
    for (name, value) in &response_headers {
        let Ok(name) = HeaderName::from_string(name.clone()) else {
            continue;
        };
        if let Ok(value) = http_types::headers::HeaderValue::from_bytes(value.as_bytes().to_vec()) {
            response.append_header(name, value);
        }
    }

    let is_head = method.eq_ignore_ascii_case("HEAD");
    let no_body = is_head || matches!(status, 204 | 205 | 304) || (100..200).contains(&status);
    if !no_body {
        let transfer_encoding = response_headers
            .iter()
            .filter(|(name, _)| name == "transfer-encoding")
            .map(|(_, value)| value.to_ascii_lowercase())
            .collect::<Vec<_>>()
            .join(",");
        let content_length = response_headers
            .iter()
            .find(|(name, _)| name == "content-length")
            .and_then(|(_, value)| value.parse::<u64>().ok());
        let content_encoding = response_headers
            .iter()
            .filter(|(name, _)| name == "content-encoding")
            .flat_map(|(_, value)| value.split(','))
            .map(|value| value.trim().to_ascii_lowercase())
            .collect::<Vec<_>>();
        let encoding = if content_encoding.len() == 1 {
            match content_encoding[0].as_str() {
                "gzip" | "x-gzip" => Some(Encoding::Gzip),
                "deflate" => Some(Encoding::Deflate),
                "br" => Some(Encoding::Brotli),
                "zstd" => Some(Encoding::Zstd),
                _ => None,
            }
        } else {
            None
        };
        let framing = if transfer_encoding
            .split(',')
            .any(|value| value.trim() == "chunked")
        {
            Framing::Chunked(ChunkState::Size(Vec::new()))
        } else if let Some(length) = content_length {
            if length > MAX_BODY_BYTES as u64 {
                return Err(FetchError::new(
                    FetchErrorKind::Protocol,
                    format!("response body exceeds {MAX_BODY_BYTES} bytes"),
                ));
            }
            Framing::Length(length)
        } else {
            Framing::Eof
        };
        let body_reader = BodyReader::new(reader, framing, encoding);
        response.set_body(Body::from_reader(body_reader, None));
    }

    Ok(response)
}

async fn read_response_head(
    reader: &mut futures_lite::io::BufReader<Conn>,
) -> std::result::Result<Vec<u8>, FetchError> {
    const MAX_HEAD_BYTES: usize = 1024 * 1024;
    let mut head = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(|error| {
            FetchError::new(
                FetchErrorKind::Network,
                format!("response header read failed: {error}"),
            )
        })?;
        if available.is_empty() {
            return Err(FetchError::new(
                FetchErrorKind::Network,
                "connection closed before response headers",
            ));
        }
        if let Some(position) = find_bytes(available, b"\r\n\r\n") {
            head.extend_from_slice(&available[..position + 4]);
            let consume = position + 4;
            reader.consume(consume);
            return Ok(head);
        }
        let chunk = available.to_vec();
        let count = chunk.len();
        head.extend_from_slice(&chunk);
        reader.consume(count);
        if head.len() > MAX_HEAD_BYTES {
            return Err(FetchError::new(
                FetchErrorKind::Protocol,
                "response headers are too large",
            ));
        }
    }
}

// async-h1 2.3 injects a synthetic Date header as `format!("date: {}\r\n", ...)`,
// which puts the name and CRLF into the header value when the origin omits Date.
// Normalize that malformed upstream representation before exposing it to JS.
fn sanitize_header_value(name: &str, value: &str) -> String {
    let mut value = value.trim_matches(|ch| matches!(ch, '\r' | '\n' | '\0' | ' ' | '\t'));
    if let Some(rest) = value
        .strip_prefix(name)
        .and_then(|rest| rest.strip_prefix(':'))
    {
        value = rest.trim_start_matches(|ch| matches!(ch, ' ' | '\t'));
    }
    value
        .trim_end_matches(|ch| matches!(ch, '\r' | '\n' | '\0' | ' ' | '\t'))
        .replace(['\r', '\n', '\0'], "")
}

fn read_response(
    mut response: Response,
    url: Url,
    redirected: bool,
    head: bool,
) -> std::result::Result<FetchResponse, FetchError> {
    let status = u16::from(response.status());
    let status_text = response.status().canonical_reason().to_string();
    let mut headers = Vec::new();
    for (name, values) in response.iter() {
        for value in values.iter() {
            headers.push((
                name.as_str().to_string(),
                sanitize_header_value(name.as_str(), value.as_str()),
            ));
        }
    }
    let null_body = head || matches!(status, 204 | 205 | 304);
    if !null_body {
        if let Some(length) = response
            .header("content-length")
            .and_then(|values| values.get(0))
            .and_then(|value| value.as_str().parse::<usize>().ok())
        {
            if length > MAX_BODY_BYTES {
                return Err(FetchError::new(
                    FetchErrorKind::Protocol,
                    format!("response body exceeds {MAX_BODY_BYTES} bytes"),
                ));
            }
        }
    }
    let body = if null_body {
        None
    } else {
        Some(response.take_body())
    };
    Ok(FetchResponse {
        status,
        status_text,
        headers,
        url: url.as_str().to_string(),
        redirected,
        body,
    })
}
