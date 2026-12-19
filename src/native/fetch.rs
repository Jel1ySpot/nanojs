//! Minimal fetch HTTP/1.1 client driven by the async-io reactor.
//!
//! Responses resolve as soon as the response headers are parsed. The body is
//! owned by a per-context handle table and pulled in bounded chunks by
//! `fetch.read`, so callers see data as it arrives instead of waiting
//! for a fully buffered response. BodyReader handles HTTP framing.
//! Fetch uses rustls with the context's trusted root certificates.

#[cfg(not(feature = "node"))]
mod upgrade;
use super::handle::{CancelToken, HandleTable};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use futures_lite::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use futures_util::future::{select, Either};
use http_types::headers::HeaderName;
use http_types::{Body, Response};
use rquickjs::{Array, Ctx, Exception, Object, Promise, Result, TypedArray, Value};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use url::Url;

use crate::engine::event_loop::TaskDelivery;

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
    cancel: CancelToken,
}

impl FetchBody {
    fn new(body: Body) -> Self {
        Self {
            state: RefCell::new(FetchBodyState {
                body: Some(body),
                total: 0,
                reading: false,
                cancelled: false,
                failed: false,
                eof: false,
            }),
            cancel: CancelToken::new(),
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
        self.cancel.close();
    }
}

#[derive(Default)]
struct FetchHandles {
    config: RefCell<Option<Arc<rustls::ClientConfig>>>,
    tokens: RefCell<HandleTable<CancelToken>>,
    bodies: RefCell<HandleTable<Rc<FetchBody>>>,
}

impl FetchHandles {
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

#[cfg(not(feature = "node"))]
#[derive(Default)]
struct ExtraRoots(RefCell<Vec<CertificateDer<'static>>>);

#[cfg(not(feature = "node"))]
pub(crate) fn initialize(ctx: &Ctx) {
    if let Some(bytes) =
        std::env::var_os("NODE_EXTRA_CA_CERTS").and_then(|path| std::fs::read(path).ok())
    {
        *super::state::<ExtraRoots>(ctx).0.borrow_mut() =
            CertificateDer::pem_slice_iter(&bytes).flatten().collect();
    }
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let fetch = Object::new(ctx.clone())?;
    fetch.set("start", js_fetch_start)?;
    fetch.set("abort", js_fetch_abort)?;
    fetch.set("read", js_fetch_read)?;
    fetch.set("cancel", js_fetch_cancel)?;
    #[cfg(not(feature = "node"))]
    upgrade::install(&fetch)?;
    Ok(fetch)
}

#[rquickjs::function]
pub fn fetch_start<'js>(
    ctx: Ctx<'js>,
    method: String,
    url: String,
    options: Object<'js>,
) -> Result<Promise<'js>> {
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

    let handles = super::state::<FetchHandles>(&ctx);
    let client = if ca.is_some() || cert.is_some() || key.is_some() {
        build_client_config(&ctx, ca.as_deref(), cert.as_deref(), key.as_deref())
            .map_err(|error| Exception::throw_type(&ctx, &error))?
    } else {
        get_client_config(&ctx, &handles.config)
            .map_err(|error| Exception::throw_type(&ctx, &error))?
    };
    let abort = CancelToken::new();
    let receiver = abort.rx.clone();
    let id = handles.tokens.borrow_mut().add(abort);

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
    let promise = super::promise::spawn_promise(&ctx, true, future).inspect_err(|_| {
        handles.tokens.borrow_mut().remove(&id);
    })?;
    promise.set("id", id as f64)?;
    Ok(promise)
}

#[rquickjs::function]
pub fn fetch_abort(ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    {
        let handles = super::state::<FetchHandles>(&ctx);
        let id = id as u64;
        let token = handles.tokens.borrow().get(&id).cloned();
        if let Some(token) = token {
            token.close();
        }
        handles.cancel_body(id);
    }
}

#[rquickjs::function]
pub fn fetch_cancel(ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    {
        let handles = super::state::<FetchHandles>(&ctx);
        handles.cancel_body(id as u64);
    }
}

#[rquickjs::function]
pub fn fetch_read<'js>(ctx: Ctx<'js>, id: f64) -> Result<Promise<'js>> {
    if !id.is_finite() || id <= 0.0 {
        return Err(Exception::throw_type(&ctx, "invalid fetch body handle"));
    }
    let id = id as u64;
    let handles = super::state::<FetchHandles>(&ctx);
    let body = handles
        .bodies
        .borrow()
        .get(&id)
        .cloned()
        .ok_or_else(|| Exception::throw_type(&ctx, "fetch body is no longer readable"))?;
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
    super::promise::spawn_promise(&ctx, true, future)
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
    let cancel_receiver = body.cancel.rx.clone();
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
                format!("response body error: {}", transport_error(&error)),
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
    super::state::<FetchHandles>(ctx).config.borrow_mut().take();
}

fn get_client_config(
    ctx: &Ctx,
    cache: &RefCell<Option<Arc<rustls::ClientConfig>>>,
) -> std::result::Result<Arc<rustls::ClientConfig>, String> {
    if let Some(config) = cache.borrow().as_ref() {
        return Ok(config.clone());
    }
    let config = build_client_config(ctx, None, None, None)?;
    *cache.borrow_mut() = Some(config.clone());
    Ok(config)
}

fn build_client_config(
    ctx: &Ctx,
    ca: Option<&str>,
    cert: Option<&str>,
    key: Option<&str>,
) -> std::result::Result<Arc<rustls::ClientConfig>, String> {
    let roots = if let Some(ca) = ca {
        super::tls_config::parse_roots(ca)?
    } else {
        #[cfg(feature = "node")]
        {
            super::node_tls::ca::default_roots(ctx)
        }
        #[cfg(not(feature = "node"))]
        {
            super::tls_config::roots(super::state::<ExtraRoots>(ctx).0.borrow().iter().cloned())
        }
    };
    let credentials = match (cert, key) {
        (Some(cert), Some(key)) => {
            let certs = CertificateDer::pem_slice_iter(cert.as_bytes())
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|error| format!("invalid client certificate: {error}"))?;
            if certs.is_empty() {
                return Err("client certificate PEM contains no certificates".to_string());
            }
            let key = PrivateKeyDer::from_pem_slice(key.as_bytes())
                .map_err(|error| format!("invalid client private key: {error}"))?;
            Some((certs, key))
        }
        (Some(_), None) => return Err("fetch client certificate requires a private key".into()),
        (None, Some(_)) => return Err("fetch client private key requires a certificate".into()),
        (None, None) => None,
    };
    #[cfg(feature = "node")]
    if credentials.is_none() {
        return Ok(Arc::new(super::tls_config::make_client(roots)));
    }
    let config = super::tls_config::client(roots, rustls::DEFAULT_VERSIONS, credentials)
        .map_err(|error| format!("invalid client credentials: {error}"))?;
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
    #[cfg(feature = "node")]
    Tls(&'static str),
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
        #[cfg(feature = "node")]
        if let FetchErrorKind::Tls(code) = self.kind {
            object.set("code", code)?;
        }
        Ok(object.clone().into_value())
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
        let mut chunk = vec![0u8; READ_CHUNK_BYTES];
        let count = std::task::ready!(self.poll_framed(cx, &mut chunk))?;
        self.pending.extend_from_slice(&chunk[..count]);
        std::task::Poll::Ready(Ok(()))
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
            let mut decoder = brotlic::DecompressorReader::new(bytes);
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

async fn request_head(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    client: &Arc<rustls::ClientConfig>,
) -> std::result::Result<(Vec<u8>, futures_lite::io::BufReader<Conn>), FetchError> {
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
            FetchError::new(
                FetchErrorKind::Network,
                format!("connect failed: {}", transport_error(&error)),
            )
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
            #[cfg(feature = "node")]
            if let Some(tls) = error
                .get_ref()
                .and_then(|e| e.downcast_ref::<rustls::Error>())
            {
                return FetchError::new(
                    FetchErrorKind::Tls(super::tls_config::tls_error_code(tls)),
                    format!("TLS handshake failed: {}", transport_error(&error)),
                );
            }
            FetchError::new(
                FetchErrorKind::Network,
                format!("TLS handshake failed: {}", transport_error(&error)),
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
        let host_header = if url.port().is_none() {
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
            format!("request write failed: {}", transport_error(&error)),
        )
    })?;
    reader.get_mut().flush().await.map_err(|error| {
        FetchError::new(
            FetchErrorKind::Network,
            format!("request flush failed: {}", transport_error(&error)),
        )
    })?;

    let head_bytes = read_response_head(&mut reader).await?;
    Ok((head_bytes, reader))
}

async fn send_request(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    client: &Arc<rustls::ClientConfig>,
) -> std::result::Result<Response, FetchError> {
    let (head_bytes, reader) = request_head(url, method, headers, body, client).await?;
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
        let has_content_type = response.header("content-type").is_some();
        response.set_body(Body::from_reader(body_reader, None));
        // http-types assigns a default MIME type to reader bodies.
        if !has_content_type {
            response.remove_header("content-type");
        }
    }

    Ok(response)
}

// Preserve protocol and TLS diagnostics. Raw Windows socket errors are
// localized by the OS, so use the same stable names as the Node adapters.
fn transport_error(error: &std::io::Error) -> String {
    #[cfg(windows)]
    if error.raw_os_error().is_some() {
        use super::windows::errno;
        let code = errno::code(error).unwrap_or("EIO");
        return format!("{code}: {}", errno::message(code));
    }
    error.to_string()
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
                format!("response header read failed: {}", transport_error(&error)),
            )
        })?;
        if available.is_empty() {
            return Err(FetchError::new(
                FetchErrorKind::Network,
                "connection closed before response headers",
            ));
        }
        let previous = head.len();
        let start = previous.saturating_sub(3);
        let count = available.len().min(MAX_HEAD_BYTES - previous);
        head.extend_from_slice(&available[..count]);
        if let Some(position) = find_bytes(&head[start..], b"\r\n\r\n") {
            let end = start + position + 4;
            reader.consume(end - previous);
            head.truncate(end);
            return Ok(head);
        }
        reader.consume(count);
        if head.len() == MAX_HEAD_BYTES {
            return Err(FetchError::new(
                FetchErrorKind::Protocol,
                "response headers are too large",
            ));
        }
    }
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
            headers.push((name.as_str().to_string(), value.as_str().to_owned()));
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
