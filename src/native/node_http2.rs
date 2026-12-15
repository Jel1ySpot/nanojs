//! Native HTTP/2 support for `node:http2` (h2c, prior knowledge).
//!
//! Framing, HPACK, frame validation, and flow control are delegated to the
//! vendored nghttp2 library exposed by `libnghttp2-sys`. `async-net` owns the
//! TCP socket. nghttp2 never touches a `Ctx`, a JS value, or the event loop:
//! its callbacks only copy owned bytes and enqueue owned events through a
//! `Sink` pointer. JavaScript drains those events with `_readEvents`, so no
//! callback re-enters QuickJS and no unwind can cross the FFI boundary.
//!
//! One session is one TCP connection. The JS layer settles a promise per
//! stream operation and keeps the Node-facing `Duplex` semantics; this module
//! only exposes integer handles and owned event records.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::CStr;
use std::io;
use std::os::raw::{c_char, c_int, c_void};
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context as TaskContext, Poll};

use super::node_cluster::ServerListener;
use async_channel::{Receiver, Sender};
use async_net::TcpStream;
use futures_lite::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use futures_rustls::{TlsAcceptor, TlsConnector};
use futures_util::future::{select, Either};
use libnghttp2_sys as ng;
use rquickjs::{Array, Ctx, Exception, Object, Promise, Result, TypedArray, Value};

use crate::engine::event_loop::TaskDelivery;

const READ_BUFFER: usize = 64 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_HEADER_PAIRS: usize = 256;
const MAX_EVENT_BATCH: usize = 64;
const MAX_DEBUG_BYTES: usize = 1024;

// ---------------------------------------------------------------------------
// Handles
// ---------------------------------------------------------------------------

use super::handle::{CancelToken as Cancel, HandleTable};

#[derive(Default)]
struct Http2Handles {
    sessions: HandleTable<SessionEntry>,
    servers: HandleTable<ServerEntry>,
}

/// The driver only needs `AsyncRead`/`AsyncWrite`; the variant preserves the
/// concrete TLS session so ALPN and shutdown can be inspected.
enum Transport {
    Plain(TcpStream),
    ClientTls(futures_rustls::client::TlsStream<TcpStream>),
    ServerTls(futures_rustls::server::TlsStream<TcpStream>),
}

impl AsyncRead for Transport {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Transport::Plain(stream) => Pin::new(stream).poll_read(cx, buf),
            Transport::ClientTls(stream) => Pin::new(stream).poll_read(cx, buf),
            Transport::ServerTls(stream) => Pin::new(stream).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Transport {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Transport::Plain(stream) => Pin::new(stream).poll_write(cx, buf),
            Transport::ClientTls(stream) => Pin::new(stream).poll_write(cx, buf),
            Transport::ServerTls(stream) => Pin::new(stream).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Transport::Plain(stream) => Pin::new(stream).poll_flush(cx),
            Transport::ClientTls(stream) => Pin::new(stream).poll_flush(cx),
            Transport::ServerTls(stream) => Pin::new(stream).poll_flush(cx),
        }
    }

    fn poll_close(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Transport::Plain(stream) => Pin::new(stream).poll_close(cx),
            Transport::ClientTls(stream) => Pin::new(stream).poll_close(cx),
            Transport::ServerTls(stream) => Pin::new(stream).poll_close(cx),
        }
    }
}

#[derive(Clone)]
struct SessionEntry {
    core: Rc<RefCell<Core>>,
    socket: Rc<RefCell<Option<Transport>>>,
    /// TCP handle owned by the session, not the TLS stream, so an abrupt
    /// destroy can shut the socket down and unblock any pending read/write.
    shutdown: Rc<RefCell<Option<TcpStream>>>,
    wake: Sender<()>,
    wake_rx: Receiver<()>,
    events: Sender<()>,
    events_rx: Receiver<()>,
    closed: Rc<std::cell::Cell<bool>>,
    driver: Rc<std::cell::Cell<bool>>,
    tasks: Rc<super::promise::HandlePromises>,
    cancel: Cancel,
}

#[derive(Clone)]
struct ServerEntry {
    listener: Rc<RefCell<Option<ServerListener>>>,
    tls: Option<std::sync::Arc<rustls::ServerConfig>>,
    closed: Rc<std::cell::Cell<bool>>,
    tasks: Rc<super::promise::HandlePromises>,
    cancel: Cancel,
}

fn http2_handles(ctx: &Ctx<'_>) -> Rc<RefCell<Http2Handles>> {
    super::state(ctx)
}

fn find_session(ctx: &Ctx, value: f64) -> Option<SessionEntry> {
    http2_handles(ctx)
        .borrow()
        .sessions
        .get(&numeric_id(value)?)
        .cloned()
}

fn session_entry(ctx: &Ctx, value: f64) -> Result<SessionEntry> {
    find_session(ctx, value)
        .ok_or_else(|| Exception::throw_type(ctx, "HTTP/2 session is not registered"))
}

fn find_server(ctx: &Ctx, value: f64) -> Option<ServerEntry> {
    http2_handles(ctx)
        .borrow()
        .servers
        .get(&numeric_id(value)?)
        .cloned()
}

fn server_entry(ctx: &Ctx, value: f64) -> Result<ServerEntry> {
    find_server(ctx, value)
        .ok_or_else(|| Exception::throw_type(ctx, "HTTP/2 server is not registered"))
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

// ---------------------------------------------------------------------------
// nghttp2 core
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Outgoing {
    data: VecDeque<u8>,
    ended: bool,
    trailers: Option<HeaderPairs>,
}

#[derive(Default)]
struct Sink {
    events: VecDeque<Event>,
    header_pairs: HashMap<i32, Vec<(String, String)>>,
    response_limits: HashMap<i32, usize>,
    header_bytes: HashMap<i32, usize>,
    max_pairs: usize,
    max_bytes: usize,
    outgoing: HashMap<i32, Outgoing>,
    locally_closed: HashSet<i32>,
}

enum Event {
    Ready(i32),
    FrameError(i32, u8, u32),
    AltSvc {
        stream_id: i32,
        origin: String,
        alt: String,
    },
    Settings {
        ack: bool,
        data: Vec<u8>,
    },
    Ping {
        ack: bool,
        data: [u8; 8],
    },
    Headers {
        stream_id: i32,
        flags: u8,
        push: bool,
        headers: Vec<(String, String)>,
    },
    Data {
        stream_id: i32,
        data: Vec<u8>,
    },
    EndStream {
        stream_id: i32,
    },
    StreamClose {
        stream_id: i32,
        error_code: u32,
    },
    GoAway {
        last_stream_id: i32,
        error_code: u32,
        debug: Vec<u8>,
    },
    SessionError {
        code: String,
        message: String,
    },
    Closed,
}

struct Core {
    session: *mut ng::nghttp2_session,
    sink: *mut Sink,
    client: bool,
    closed: bool,
}

impl Core {
    fn new(
        client: bool,
        strict_whitespace: bool,
        max_pairs: usize,
        max_send: usize,
    ) -> std::result::Result<Self, String> {
        unsafe {
            let mut callbacks: *mut ng::nghttp2_session_callbacks = std::ptr::null_mut();
            let rc = ng::nghttp2_session_callbacks_new(&mut callbacks);
            if rc != 0 {
                return Err(ng_error(rc));
            }

            ng::nghttp2_session_callbacks_set_send_callback2(callbacks, Some(send_noop));
            ng::nghttp2_session_callbacks_set_on_frame_recv_callback(
                callbacks,
                Some(on_frame_recv),
            );
            ng::nghttp2_session_callbacks_set_on_data_chunk_recv_callback(
                callbacks,
                Some(on_data_chunk_recv),
            );
            ng::nghttp2_session_callbacks_set_on_stream_close_callback(
                callbacks,
                Some(on_stream_close),
            );
            ng::nghttp2_session_callbacks_set_on_begin_headers_callback(
                callbacks,
                Some(on_begin_headers),
            );
            ng::nghttp2_session_callbacks_set_on_header_callback(callbacks, Some(on_header));
            ng::nghttp2_session_callbacks_set_on_invalid_frame_recv_callback(
                callbacks,
                Some(on_invalid_frame_recv),
            );
            ng::nghttp2_session_callbacks_set_on_frame_not_send_callback(
                callbacks,
                Some(on_frame_not_send),
            );

            let mut options = std::ptr::null_mut();
            let rc = ng::nghttp2_option_new(&mut options);
            if rc != 0 {
                ng::nghttp2_session_callbacks_del(callbacks);
                return Err(ng_error(rc));
            }
            ng::nghttp2_option_set_no_rfc9113_leading_and_trailing_ws_validation(
                options,
                i32::from(!strict_whitespace),
            );
            if client {
                ng::nghttp2_option_set_builtin_recv_extension_type(
                    options,
                    ng::NGHTTP2_ALTSVC as u8,
                );
            }
            ng::nghttp2_session_callbacks_set_on_frame_send_callback(
                callbacks,
                Some(on_frame_send),
            );
            ng::nghttp2_option_set_max_send_header_block_length(options, max_send);
            let sink = Box::into_raw(Box::new(Sink {
                max_pairs,
                max_bytes: MAX_HEADER_BYTES,
                ..Default::default()
            }));
            let user_data = sink as *mut c_void;
            let mut session: *mut ng::nghttp2_session = std::ptr::null_mut();
            let rc = if client {
                ng::nghttp2_session_client_new2(&mut session, callbacks, user_data, options)
            } else {
                ng::nghttp2_session_server_new2(&mut session, callbacks, user_data, options)
            };
            ng::nghttp2_option_del(options);
            ng::nghttp2_session_callbacks_del(callbacks);
            if rc != 0 {
                drop(Box::from_raw(sink));
                return Err(ng_error(rc));
            }

            let core = Core {
                session,
                sink,
                client,
                closed: false,
            };

            Ok(core)
        }
    }

    fn sink_mut(&mut self) -> &mut Sink {
        // `session` is the only owner of this allocation. The nghttp2
        // callbacks borrow it only while this value is not borrowed for the
        // same operation.
        unsafe { &mut *self.sink }
    }

    fn pump(&mut self) -> std::result::Result<Vec<u8>, String> {
        let mut output = Vec::new();
        loop {
            let mut data: *const u8 = std::ptr::null();
            let length = unsafe { ng::nghttp2_session_mem_send2(self.session, &mut data) };
            if length < 0 {
                return Err(ng_error(length as c_int));
            }
            if length == 0 {
                return Ok(output);
            }
            if data.is_null() {
                return Err("nghttp2 returned a null output buffer".into());
            }
            let bytes = unsafe { std::slice::from_raw_parts(data, length as usize) };
            output.extend_from_slice(bytes);
        }
    }

    fn feed(&mut self, input: &[u8]) -> std::result::Result<(), String> {
        let mut offset = 0;
        while offset < input.len() {
            let consumed = unsafe {
                ng::nghttp2_session_mem_recv2(
                    self.session,
                    input[offset..].as_ptr(),
                    input.len() - offset,
                )
            };
            if consumed < 0 {
                return Err(ng_error(consumed as c_int));
            }
            if consumed == 0 {
                return Err("nghttp2 made no progress while parsing input".into());
            }
            offset += consumed as usize;
        }
        Ok(())
    }

    fn terminate(&mut self, error_code: u32) {
        unsafe {
            ng::nghttp2_session_terminate_session(self.session, error_code);
        }
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        unsafe {
            ng::nghttp2_session_del(self.session);
            drop(Box::from_raw(self.sink));
        }
    }
}

fn register_session(
    handles: &Rc<RefCell<Http2Handles>>,
    core: Core,
    socket: Option<Transport>,
    shutdown: Option<TcpStream>,
) -> (u64, SessionEntry) {
    let (wake, wake_rx) = async_channel::bounded(1);
    let (events, events_rx) = async_channel::unbounded();
    let entry = SessionEntry {
        core: Rc::new(RefCell::new(core)),
        socket: Rc::new(RefCell::new(socket)),
        shutdown: Rc::new(RefCell::new(shutdown)),
        wake,
        wake_rx,
        events,
        events_rx,
        closed: Rc::new(std::cell::Cell::new(false)),
        driver: Rc::new(std::cell::Cell::new(false)),
        tasks: Default::default(),
        cancel: Cancel::new(),
    };
    let id = {
        let mut handles = handles.borrow_mut();
        handles.sessions.add(entry.clone())
    };
    (id, entry)
}

fn register_server(
    ctx: &Ctx<'_>,
    tls: Option<std::sync::Arc<rustls::ServerConfig>>,
) -> Result<u64> {
    let handles = http2_handles(ctx);
    let entry = ServerEntry {
        listener: Rc::new(RefCell::new(None)),
        tls,
        closed: Rc::new(std::cell::Cell::new(false)),
        tasks: Default::default(),
        cancel: Cancel::new(),
    };
    let id = {
        let mut handles = handles.borrow_mut();
        handles.servers.add(entry)
    };
    Ok(id)
}

// ---------------------------------------------------------------------------
// nghttp2 callbacks
// ---------------------------------------------------------------------------

unsafe extern "C" fn send_noop(
    _session: *mut ng::nghttp2_session,
    _data: *const u8,
    length: usize,
    _flags: c_int,
    _user_data: *mut c_void,
) -> ng::nghttp2_ssize {
    // All writes go through `nghttp2_session_mem_send2`.
    if length == 0 {
        0
    } else {
        ng::NGHTTP2_ERR_WOULDBLOCK as ng::nghttp2_ssize
    }
}

unsafe extern "C" fn on_begin_headers(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let header = (*frame).hd;
    if header.type_ == ng::NGHTTP2_HEADERS as u8 || header.type_ == ng::NGHTTP2_PUSH_PROMISE as u8 {
        sink.header_pairs.insert(header.stream_id, Vec::new());

        sink.header_bytes.insert(header.stream_id, 0);
    }
    0
}

unsafe extern "C" fn on_header(
    session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    name: *const u8,
    name_length: usize,
    value: *const u8,
    value_length: usize,
    _flags: u8,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let stream_id = (*frame).hd.stream_id;
    let total = sink.header_bytes.entry(stream_id).or_insert(0);
    *total = total
        .saturating_add(name_length)
        .saturating_add(value_length);
    let Some(pairs) = sink.header_pairs.get_mut(&stream_id) else {
        return 0;
    };
    // SETTINGS_MAX_HEADER_LIST_SIZE counts 32 bytes per field in addition to its data.
    let limit = sink
        .response_limits
        .get(&stream_id)
        .copied()
        .unwrap_or(sink.max_bytes);
    if *total > MAX_HEADER_BYTES
        || total.saturating_add((pairs.len() + 1) * 32) > limit
        || pairs.len() >= sink.max_pairs.min(MAX_HEADER_PAIRS)
    {
        sink.header_pairs.remove(&stream_id);
        ng::nghttp2_submit_rst_stream(session, 0, stream_id, ng::NGHTTP2_ENHANCE_YOUR_CALM);
        return ng::NGHTTP2_ERR_TEMPORAL_CALLBACK_FAILURE;
    }
    let name = String::from_utf8_lossy(std::slice::from_raw_parts(name, name_length)).into_owned();
    let value =
        String::from_utf8_lossy(std::slice::from_raw_parts(value, value_length)).into_owned();
    pairs.push((name, value));
    0
}

unsafe extern "C" fn on_frame_send(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    user_data: *mut c_void,
) -> c_int {
    if (*frame).hd.type_ == ng::NGHTTP2_HEADERS as u8
        && (*frame).headers.cat == ng::NGHTTP2_HCAT_REQUEST
    {
        let sink = &mut *(user_data as *mut Sink);
        // A settings update must not invalidate a response already in flight.
        let id = (*frame).hd.stream_id;
        sink.response_limits.insert(id, sink.max_bytes);
        sink.events.push_back(Event::Ready(id));
    }
    0
}

unsafe extern "C" fn on_frame_recv(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let header = (*frame).hd;
    match header.type_ {
        value if value == ng::NGHTTP2_HEADERS as u8 || value == ng::NGHTTP2_PUSH_PROMISE as u8 => {
            let push = value == ng::NGHTTP2_PUSH_PROMISE as u8;
            let headers = sink
                .header_pairs
                .remove(&header.stream_id)
                .unwrap_or_default();
            sink.header_bytes.remove(&header.stream_id);
            sink.events.push_back(Event::Headers {
                stream_id: if push {
                    (*frame).push_promise.promised_stream_id
                } else {
                    header.stream_id
                },
                push,
                flags: header.flags,
                headers,
            });
        }
        value if value == ng::NGHTTP2_DATA as u8 => {
            if (header.flags & ng::NGHTTP2_FLAG_END_STREAM as u8) != 0 {
                sink.events.push_back(Event::EndStream {
                    stream_id: header.stream_id,
                });
            }
        }
        value if value == ng::NGHTTP2_ALTSVC as u8 => {
            if let Some(frame) = ((*frame).ext.payload as *const ng::nghttp2_ext_altsvc).as_ref() {
                let copy = |ptr: *const u8, len: usize| {
                    if ptr.is_null() || len == 0 {
                        String::new()
                    } else {
                        String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len)).into_owned()
                    }
                };
                sink.events.push_back(Event::AltSvc {
                    stream_id: header.stream_id,
                    origin: copy(frame.origin, frame.origin_len),
                    alt: copy(frame.field_value, frame.field_value_len),
                });
            }
        }
        value if value == ng::NGHTTP2_SETTINGS as u8 => {
            let settings = (*frame).settings;
            let mut data = Vec::with_capacity(settings.niv * 6);
            for i in 0..settings.niv {
                let field = *settings.iv.add(i);
                data.extend_from_slice(&(field.settings_id as u16).to_be_bytes());
                data.extend_from_slice(&field.value.to_be_bytes());
            }
            sink.events.push_back(Event::Settings {
                ack: header.flags & ng::NGHTTP2_FLAG_ACK as u8 != 0,
                data,
            });
        }
        value if value == ng::NGHTTP2_PING as u8 => {
            sink.events.push_back(Event::Ping {
                ack: header.flags & ng::NGHTTP2_FLAG_ACK as u8 != 0,
                data: (*frame).ping.opaque_data,
            });
        }
        value if value == ng::NGHTTP2_GOAWAY as u8 => {
            let goaway = (*frame).goaway;
            let length = goaway.opaque_data_len.min(MAX_DEBUG_BYTES);
            let debug = if goaway.opaque_data.is_null() || length == 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts(goaway.opaque_data, length).to_vec()
            };
            sink.events.push_back(Event::GoAway {
                last_stream_id: goaway.last_stream_id,
                error_code: goaway.error_code,
                debug,
            });
        }
        _ => {}
    }
    0
}

unsafe extern "C" fn on_data_chunk_recv(
    _session: *mut ng::nghttp2_session,
    _flags: u8,
    stream_id: i32,
    data: *const u8,
    length: usize,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    if length == 0 {
        return 0;
    }
    let bytes = std::slice::from_raw_parts(data, length).to_vec();
    sink.events.push_back(Event::Data {
        stream_id,
        data: bytes,
    });
    0
}

unsafe extern "C" fn on_stream_close(
    _session: *mut ng::nghttp2_session,
    stream_id: i32,
    error_code: u32,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let local = sink.locally_closed.remove(&stream_id);
    sink.outgoing.remove(&stream_id);
    sink.header_pairs.remove(&stream_id);
    sink.response_limits.remove(&stream_id);
    sink.header_bytes.remove(&stream_id);
    sink.events.push_back(Event::StreamClose {
        stream_id,
        error_code: if local { 0 } else { error_code },
    });
    0
}

unsafe extern "C" fn on_invalid_frame_recv(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    lib_error_code: c_int,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let stream_id = (*frame).hd.stream_id;
    sink.events.push_back(Event::SessionError {
        code: "ERR_HTTP2_SESSION_ERROR".into(),
        message: format!(
            "invalid HTTP/2 frame on stream {stream_id}: {}",
            ng_error(lib_error_code)
        ),
    });
    0
}

unsafe extern "C" fn on_frame_not_send(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    lib_error_code: c_int,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let stream_id = (*frame).hd.stream_id;
    if lib_error_code == ng::NGHTTP2_ERR_FRAME_SIZE_ERROR {
        sink.events.push_back(Event::FrameError(
            stream_id,
            (*frame).hd.type_,
            ng::NGHTTP2_FRAME_SIZE_ERROR,
        ));
        return 0;
    }
    sink.events.push_back(Event::SessionError {
        code: "ERR_HTTP2_SESSION_ERROR".into(),
        message: format!(
            "HTTP/2 frame for stream {stream_id} was not sent: {}",
            ng_error(lib_error_code)
        ),
    });
    0
}

unsafe extern "C" fn data_read(
    session: *mut ng::nghttp2_session,
    stream_id: i32,
    buffer: *mut u8,
    length: usize,
    data_flags: *mut u32,
    _source: *mut ng::nghttp2_data_source,
    user_data: *mut c_void,
) -> ng::nghttp2_ssize {
    let sink = &mut *(user_data as *mut Sink);
    let Some(outgoing) = sink.outgoing.get_mut(&stream_id) else {
        // The stream was closed or reset before the data provider ran.
        *data_flags |= ng::NGHTTP2_DATA_FLAG_EOF as u32;
        return 0;
    };
    if outgoing.data.is_empty() && !outgoing.ended {
        return ng::NGHTTP2_ERR_DEFERRED as ng::nghttp2_ssize;
    }
    let count = length.min(outgoing.data.len());
    if count > 0 {
        let (first, second) = outgoing.data.as_slices();
        let first_len = first.len().min(count);
        std::ptr::copy_nonoverlapping(first.as_ptr(), buffer, first_len);
        if first_len < count {
            std::ptr::copy_nonoverlapping(
                second.as_ptr(),
                buffer.add(first_len),
                count - first_len,
            );
        }
        outgoing.data.drain(..count);
    }
    if outgoing.data.is_empty() && outgoing.ended {
        *data_flags |= ng::NGHTTP2_DATA_FLAG_EOF as u32;
        // The DATA provider may be called many times under flow control.
        // Only the last read can enqueue trailers without overtaking DATA.
        if let Some(mut pairs) = outgoing.trailers.take() {
            *data_flags |= ng::NGHTTP2_DATA_FLAG_NO_END_STREAM as u32;
            let fields = header_fields(&mut pairs);
            if ng::nghttp2_submit_trailer(session, stream_id, fields.as_ptr(), fields.len()) != 0 {
                return ng::NGHTTP2_ERR_TEMPORAL_CALLBACK_FAILURE as ng::nghttp2_ssize;
            }
        }
    }
    count as ng::nghttp2_ssize
}

fn ng_error(code: c_int) -> String {
    unsafe {
        let message = ng::nghttp2_strerror(code);
        if message.is_null() {
            format!("nghttp2 error {code}")
        } else {
            CStr::from_ptr(message as *const c_char)
                .to_string_lossy()
                .into_owned()
        }
    }
}

// ---------------------------------------------------------------------------
// Install and session lifecycle
// ---------------------------------------------------------------------------

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let http2 = Object::new(ctx.clone())?;
    http2.set("_createClient", js_create_client)?;
    http2.set("_settings", js_settings)?;
    http2.set("_altsvc", js_altsvc)?;
    http2.set("_ping", js_ping)?;
    http2.set("_setRef", js_set_ref)?;
    http2.set("_state", js_state)?;
    http2.set("_setLocalWindowSize", js_set_local_window_size)?;
    http2.set("_setNextStreamID", js_set_next_stream_id)?;
    http2.set("_additionalHeaders", js_additional_headers)?;
    http2.set("_trailers", js_trailers)?;
    http2.set("_connect", js_connect)?;
    http2.set("_startSession", js_start_session)?;
    http2.set("_readEvents", js_read_events)?;
    http2.set("_request", js_request)?;
    http2.set("_push", js_push)?;
    http2.set("_respond", js_respond)?;
    http2.set("_write", js_write)?;
    http2.set("_closeStream", js_close_stream)?;
    http2.set("_closeSession", js_close_session)?;
    http2.set("_destroySession", js_destroy_session)?;
    http2.set("_disposeSession", js_dispose_session)?;
    http2.set("_createServer", js_create_server)?;
    http2.set("_createSecureServer", js_create_secure_server)?;
    http2.set("_listen", js_listen)?;
    http2.set("_accept", js_accept)?;
    http2.set("_closeServer", js_close_server)?;
    http2.set("_disposeServer", js_dispose_server)?;
    Ok(http2)
}

#[rquickjs::function]
pub fn set_ref(ctx: Ctx<'_>, id: f64, server: bool, refed: bool) -> Result<()> {
    if server {
        if let Some(entry) = find_server(&ctx, id) {
            entry.tasks.set_ref(&ctx, refed)?;
        }
    } else if let Some(entry) = find_session(&ctx, id) {
        entry.tasks.set_ref(&ctx, refed)?;
    }
    Ok(())
}

fn submit(ctx: &Ctx, entry: &SessionEntry, result: c_int) -> Result<()> {
    if result < 0 {
        return Err(http2_exception(
            ctx,
            "ERR_HTTP2_SESSION_ERROR",
            &ng_error(result),
        ));
    }
    entry.wake.try_send(()).ok();
    Ok(())
}

#[rquickjs::function]
pub fn altsvc(ctx: Ctx<'_>, id: f64, stream_id: i32, origin: String, alt: String) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    submit(&ctx, &entry, unsafe {
        ng::nghttp2_submit_altsvc(
            core.session,
            0,
            stream_id,
            origin.as_ptr(),
            origin.len(),
            alt.as_ptr(),
            alt.len(),
        )
    })
}

#[rquickjs::function]
pub fn settings(ctx: Ctx<'_>, id: f64, packed: TypedArray<'_, u8>) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let data = super::copy_typed_bytes(&packed);
    let fields: Vec<_> = data
        .chunks_exact(6)
        .map(|field| ng::nghttp2_settings_entry {
            settings_id: u16::from_be_bytes([field[0], field[1]]) as i32,
            value: u32::from_be_bytes([field[2], field[3], field[4], field[5]]),
        })
        .collect();
    let mut core = entry.core.borrow_mut();
    submit(&ctx, &entry, unsafe {
        ng::nghttp2_submit_settings(core.session, 0, fields.as_ptr(), fields.len())
    })?;
    for field in fields {
        if field.settings_id == ng::NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE as i32 {
            core.sink_mut().max_bytes = field.value as usize;
        }
    }
    Ok(())
}

#[rquickjs::function]
pub fn ping(ctx: Ctx<'_>, id: f64, payload: TypedArray<'_, u8>) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let data = super::copy_typed_bytes(&payload);
    if data.len() != 8 {
        return Err(Exception::throw_type(&ctx, "Invalid ping size"));
    }
    let core = entry.core.borrow();
    submit(&ctx, &entry, unsafe {
        ng::nghttp2_submit_ping(core.session, 0, data.as_ptr())
    })
}

#[rquickjs::function]
pub fn additional_headers<'js>(
    ctx: Ctx<'js>,
    id: f64,
    stream_id: i32,
    headers: Array<'js>,
) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let mut pairs = copy_header_pairs(&ctx, &headers)?;
    let fields = header_fields(&mut pairs);
    let core = entry.core.borrow();
    submit(&ctx, &entry, unsafe {
        ng::nghttp2_submit_headers(
            core.session,
            0,
            stream_id,
            std::ptr::null(),
            fields.as_ptr(),
            fields.len(),
            std::ptr::null_mut(),
        )
    })
}

#[rquickjs::function]
pub fn trailers<'js>(ctx: Ctx<'js>, id: f64, stream_id: i32, headers: Array<'js>) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let pairs = copy_header_pairs(&ctx, &headers)?;
    let mut core = entry.core.borrow_mut();
    let outgoing = core
        .sink_mut()
        .outgoing
        .get_mut(&stream_id)
        .filter(|out| !out.ended)
        .ok_or_else(|| http2_exception(&ctx, "ERR_HTTP2_INVALID_STREAM", "The stream is closed"))?;
    if !pairs.is_empty() {
        outgoing.trailers = Some(pairs);
    }
    outgoing.ended = true;
    unsafe {
        ng::nghttp2_session_resume_data(core.session, stream_id);
    }
    entry.wake.try_send(()).ok();
    Ok(())
}

#[rquickjs::function]
pub fn set_local_window_size(ctx: Ctx<'_>, id: f64, size: i32) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    submit(&ctx, &entry, unsafe {
        ng::nghttp2_session_set_local_window_size(core.session, 0, 0, size)
    })
}

#[rquickjs::function]
pub fn set_next_stream_id(ctx: Ctx<'_>, id: f64, stream_id: i32) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    submit(&ctx, &entry, unsafe {
        ng::nghttp2_session_set_next_stream_id(core.session, stream_id)
    })
}

#[rquickjs::function]
pub fn state<'js>(ctx: Ctx<'js>, id: f64, stream_id: i32) -> Result<Object<'js>> {
    let state = Object::new(ctx.clone())?;
    let Some(entry) = find_session(&ctx, id) else {
        return Ok(state);
    };
    let core = entry.core.borrow();
    let session = core.session;
    unsafe {
        if stream_id == 0 {
            state.set(
                "effectiveLocalWindowSize",
                ng::nghttp2_session_get_effective_local_window_size(session),
            )?;
            state.set(
                "effectiveRecvDataLength",
                ng::nghttp2_session_get_effective_recv_data_length(session),
            )?;
            state.set(
                "nextStreamID",
                ng::nghttp2_session_get_next_stream_id(session),
            )?;
            state.set(
                "localWindowSize",
                ng::nghttp2_session_get_local_window_size(session),
            )?;
            state.set(
                "remoteWindowSize",
                ng::nghttp2_session_get_remote_window_size(session),
            )?;
            state.set(
                "lastProcStreamID",
                ng::nghttp2_session_get_last_proc_stream_id(session),
            )?;
            state.set(
                "outboundQueueSize",
                ng::nghttp2_session_get_outbound_queue_size(session),
            )?;
            state.set(
                "deflateDynamicTableSize",
                ng::nghttp2_session_get_hd_deflate_dynamic_table_size(session),
            )?;
            state.set(
                "inflateDynamicTableSize",
                ng::nghttp2_session_get_hd_inflate_dynamic_table_size(session),
            )?;
        } else {
            let stream = ng::nghttp2_session_find_stream(session, stream_id);
            if !stream.is_null() {
                state.set("state", ng::nghttp2_stream_get_state(stream))?;
                state.set("weight", ng::nghttp2_stream_get_weight(stream))?;
                state.set(
                    "sumDependencyWeight",
                    ng::nghttp2_stream_get_sum_dependency_weight(stream),
                )?;
                state.set(
                    "localClose",
                    ng::nghttp2_session_get_stream_local_close(session, stream_id),
                )?;
                state.set(
                    "remoteClose",
                    ng::nghttp2_session_get_stream_remote_close(session, stream_id),
                )?;
                state.set(
                    "localWindowSize",
                    ng::nghttp2_session_get_stream_local_window_size(session, stream_id),
                )?;
            }
            state.set(
                "bufferSize",
                (*core.sink)
                    .outgoing
                    .get(&stream_id)
                    .map_or(0, |out| out.data.len()),
            )?;
        }
    }
    Ok(state)
}

#[rquickjs::function]
pub fn create_client(
    ctx: Ctx<'_>,
    strict_whitespace: bool,
    max_pairs: usize,
    max_send: usize,
) -> Result<f64> {
    let core = Core::new(true, strict_whitespace, max_pairs, max_send).map_err(|message| {
        Exception::throw_internal(&ctx, &format!("failed to create HTTP/2 client: {message}"))
    })?;
    let handles = http2_handles(&ctx);
    let (id, _) = register_session(&handles, core, None, None);
    Ok(id as f64)
}

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
pub fn connect<'js>(
    ctx: Ctx<'js>,
    session_id: f64,
    host: String,
    port: f64,
    secure: bool,
    servername: Option<String>,
    ca: Option<String>,
) -> Result<Option<Promise<'js>>> {
    let entry = session_entry(&ctx, session_id)?;
    if entry.socket.borrow().is_some() || entry.closed.get() {
        return Ok(None);
    }
    let id = numeric_id(session_id).expect("validated id");
    let port = port_number(&ctx, port)?;
    let tls = if secure {
        Some(super::node_http::build_client_tls_with_alpn(
            &ctx,
            &host,
            servername.as_deref(),
            ca.as_deref(),
            true,
            &[b"h2"],
        )?)
    } else {
        None
    };
    let handles = http2_handles(&ctx);
    let socket = entry.socket.clone();
    let shutdown_slot = entry.shutdown.clone();
    let cancel = entry.cancel.clone();
    let completion = entry.clone();
    let future = async move {
        let connecting = std::pin::pin!(TcpStream::connect((host.as_str(), port)));
        let closed = std::pin::pin!(cancel.rx.recv());
        match select(connecting, closed).await {
            Either::Left((Ok(stream), _)) => {
                let local = stream.local_addr().ok();
                let remote = stream.peer_addr().ok();
                let shutdown = stream.clone();
                let outcome = match tls {
                    None => Ok(Transport::Plain(stream)),
                    Some(tls) => {
                        let handshake = std::pin::pin!(
                            TlsConnector::from(tls.config).connect(tls.server_name, stream)
                        );
                        let closed = std::pin::pin!(cancel.rx.recv());
                        match select(handshake, closed).await {
                            Either::Left((Ok(stream), _)) => {
                                if matches!(
                                    stream.get_ref().1.alpn_protocol(),
                                    Some(protocol) if protocol == b"h2"
                                ) {
                                    Ok(Transport::ClientTls(stream))
                                } else {
                                    Err((
                                        "ERR_HTTP2_NO_ALPN".to_string(),
                                        "TLS server did not negotiate the h2 ALPN protocol"
                                            .to_string(),
                                    ))
                                }
                            }
                            Either::Left((Err(error), _)) => Err(tls_io_failure(&error)),
                            Either::Right((_, _)) => Err((
                                "ERR_HTTP2_SESSION_CLOSED".to_string(),
                                "session was destroyed before the TLS handshake completed"
                                    .to_string(),
                            )),
                        }
                    }
                };
                match outcome {
                    Ok(transport) => {
                        *socket.borrow_mut() = Some(transport);
                        *shutdown_slot.borrow_mut() = Some(shutdown);
                        TaskDelivery::resolve(move |ctx| connection_value(ctx, id, local, remote))
                    }
                    Err((code, message)) => {
                        let _ = shutdown.shutdown(std::net::Shutdown::Both);
                        finalize_session(&completion);
                        handles.borrow_mut().sessions.remove(&id);
                        TaskDelivery::reject(move |ctx| simple_error_value(ctx, &code, &message))
                    }
                }
            }
            Either::Left((Err(error), _)) => {
                finalize_session(&completion);
                handles.borrow_mut().sessions.remove(&id);
                TaskDelivery::reject(move |ctx| io_error_value(ctx, &error))
            }
            Either::Right((_, _)) => {
                finalize_session(&completion);
                handles.borrow_mut().sessions.remove(&id);
                TaskDelivery::reject(move |ctx| {
                    simple_error_value(
                        ctx,
                        "ERR_HTTP2_SESSION_CLOSED",
                        "session was destroyed before the connection completed",
                    )
                })
            }
        }
    };
    entry.tasks.spawn(&ctx, future).map(Some)
}

#[rquickjs::function]
pub fn start_session<'js>(ctx: Ctx<'js>, session_id: f64) -> Result<Option<Promise<'js>>> {
    let entry = session_entry(&ctx, session_id)?;
    if entry.closed.get() {
        return Ok(None);
    }
    let Some(transport) = entry.socket.borrow_mut().take() else {
        return Ok(None);
    };
    entry.driver.set(true);
    let future = drive_session(transport, entry.clone());
    entry.tasks.spawn(&ctx, future).map(Some)
}

async fn drive_session(mut stream: Transport, entry: SessionEntry) -> TaskDelivery {
    let mut buffer = vec![0u8; READ_BUFFER];
    loop {
        let (output, closed, pump_error) = {
            let mut core = entry.core.borrow_mut();
            let result = core.pump();
            (
                result.as_ref().ok().cloned().unwrap_or_default(),
                core.closed,
                result.err(),
            )
        };
        if let Some(message) = pump_error {
            push_session_error(&entry, "ERR_HTTP2_SESSION_ERROR", message);
            let tail = {
                let mut core = entry.core.borrow_mut();
                core.terminate(ng::NGHTTP2_INTERNAL_ERROR);
                core.closed = true;
                core.pump().unwrap_or_default()
            };
            if !tail.is_empty() {
                let _ = stream.write_all(&tail).await;
                let _ = stream.flush().await;
            }
            break;
        }
        let mut write_failed = None;
        if !output.is_empty() {
            if let Err(error) = stream.write_all(&output).await {
                write_failed = Some(error);
            } else if let Err(error) = stream.flush().await {
                write_failed = Some(error);
            }
        }
        if let Some(error) = write_failed {
            push_io_error(&entry, "write", &error);
            break;
        }
        entry.events.try_send(()).ok();
        if closed {
            break;
        }

        let read_result = {
            let read = std::pin::pin!(stream.read(&mut buffer));
            let wake = std::pin::pin!(entry.wake_rx.recv());
            let closed = std::pin::pin!(entry.cancel.rx.recv());
            match select(select(read, wake), closed).await {
                Either::Left((Either::Left((result, _)), _)) => Ok(Some(result)),
                Either::Left((Either::Right((_, _)), _)) => Ok(None),
                Either::Right((_, _)) => Err(()),
            }
        };
        match read_result {
            Err(()) => break,
            Ok(None) => continue,
            Ok(Some(Ok(0))) => break,
            Ok(Some(Ok(count))) => {
                let fed = {
                    let mut core = entry.core.borrow_mut();
                    core.feed(&buffer[..count])
                };
                if let Err(message) = fed {
                    push_session_error(&entry, "ERR_HTTP2_SESSION_ERROR", message);
                    let tail = {
                        let mut core = entry.core.borrow_mut();
                        core.terminate(ng::NGHTTP2_PROTOCOL_ERROR);
                        core.closed = true;
                        core.pump().unwrap_or_default()
                    };
                    if !tail.is_empty() {
                        let _ = stream.write_all(&tail).await;
                        let _ = stream.flush().await;
                    }
                    break;
                }
            }
            Ok(Some(Err(error))) => {
                push_io_error(&entry, "read", &error);
                break;
            }
        }
    }

    finalize_session(&entry);
    TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())))
}

fn finalize_session(entry: &SessionEntry) {
    let mut core = entry.core.borrow_mut();
    core.closed = true;
    core.sink_mut().events.push_back(Event::Closed);
    entry.closed.set(true);
    entry.events.try_send(()).ok();
}

fn push_session_error(entry: &SessionEntry, code: &str, message: String) {
    {
        let mut core = entry.core.borrow_mut();
        core.sink_mut().events.push_back(Event::SessionError {
            code: code.to_string(),
            message,
        });
    }
    entry.events.try_send(()).ok();
}

fn push_io_error(entry: &SessionEntry, syscall: &str, error: &io::Error) {
    let mut message = error.to_string();
    if !syscall.is_empty() {
        message = format!("{syscall}: {message}");
    }
    push_session_error(entry, io_error_code(error), message);
}

#[rquickjs::function]
pub fn read_events<'js>(ctx: Ctx<'js>, session_id: f64) -> Result<Promise<'js>> {
    let entry = session_entry(&ctx, session_id)?;
    let core = entry.core.clone();
    let events = entry.events_rx.clone();
    let closed = entry.closed.clone();
    let future = async move {
        loop {
            let batch = {
                let mut core = core.borrow_mut();
                if core.sink_mut().events.is_empty() {
                    if core.closed || closed.get() {
                        Some(vec![Event::Closed])
                    } else {
                        None
                    }
                } else {
                    let sink = core.sink_mut();
                    let mut batch = Vec::new();
                    while batch.len() < MAX_EVENT_BATCH {
                        match sink.events.pop_front() {
                            Some(event) => batch.push(event),
                            None => break,
                        }
                    }
                    Some(batch)
                }
            };
            if let Some(batch) = batch {
                return TaskDelivery::resolve(move |ctx| events_value(ctx, batch));
            }
            let _ = events.recv().await;
        }
    };
    entry.tasks.spawn(&ctx, future)
}

// ---------------------------------------------------------------------------
// Client and stream operations
// ---------------------------------------------------------------------------

#[rquickjs::function]
pub fn request<'js>(
    ctx: Ctx<'js>,
    session_id: f64,
    headers: Array<'js>,
    end_stream: bool,
) -> Result<f64> {
    let entry = session_entry(&ctx, session_id)?;
    let owned = copy_header_pairs(&ctx, &headers)?;
    let mut core = entry.core.borrow_mut();
    if !core.client {
        return Err(Exception::throw_type(
            &ctx,
            "cannot create a client request on a server HTTP/2 session",
        ));
    }
    if core.closed {
        return Err(Exception::throw_type(&ctx, "HTTP/2 session is closed"));
    }
    let stream_id = unsafe {
        let mut owned = owned;
        let nva = header_fields(&mut owned);
        let provider = ng::nghttp2_data_provider2 {
            source: ng::nghttp2_data_source {
                ptr: std::ptr::null_mut(),
            },
            read_callback: Some(data_read),
        };
        ng::nghttp2_submit_request2(
            core.session,
            std::ptr::null(),
            nva.as_ptr(),
            nva.len(),
            if end_stream {
                std::ptr::null()
            } else {
                &provider
            },
            std::ptr::null_mut(),
        )
    };
    if stream_id <= 0 {
        return Err(http2_exception(
            &ctx,
            "ERR_HTTP2_SESSION_ERROR",
            &ng_error(stream_id),
        ));
    }
    if !end_stream {
        core.sink_mut()
            .outgoing
            .insert(stream_id, Outgoing::default());
    }
    entry.wake.try_send(()).ok();
    Ok(stream_id as f64)
}

#[rquickjs::function]
pub fn push<'js>(
    ctx: Ctx<'js>,
    session_id: f64,
    stream_id: i32,
    headers: Array<'js>,
) -> Result<i32> {
    let entry = session_entry(&ctx, session_id)?;
    let mut pairs = copy_header_pairs(&ctx, &headers)?;
    let fields = header_fields(&mut pairs);
    let core = entry.core.borrow();
    let id = unsafe {
        ng::nghttp2_submit_push_promise(
            core.session,
            0,
            stream_id,
            fields.as_ptr(),
            fields.len(),
            std::ptr::null_mut(),
        )
    };
    submit(&ctx, &entry, id)?;
    Ok(id)
}

#[rquickjs::function]
pub fn respond<'js>(
    ctx: Ctx<'js>,
    session_id: f64,
    stream_id: f64,
    headers: Array<'js>,
    end_stream: bool,
) -> Result<bool> {
    let entry = session_entry(&ctx, session_id)?;
    let stream_id = stream_id as i32;
    if stream_id <= 0 {
        return Err(Exception::throw_type(&ctx, "invalid HTTP/2 stream id"));
    }
    let owned = copy_header_pairs(&ctx, &headers)?;
    let mut core = entry.core.borrow_mut();
    if core.client {
        return Err(Exception::throw_type(
            &ctx,
            "cannot respond on a client HTTP/2 stream",
        ));
    }
    if core.closed {
        return Ok(false);
    }
    if !end_stream {
        core.sink_mut().outgoing.entry(stream_id).or_default();
    }
    let result = unsafe {
        let mut owned = owned;
        let nva = header_fields(&mut owned);
        let provider = ng::nghttp2_data_provider2 {
            source: ng::nghttp2_data_source {
                ptr: std::ptr::null_mut(),
            },
            read_callback: Some(data_read),
        };
        ng::nghttp2_submit_response2(
            core.session,
            stream_id,
            nva.as_ptr(),
            nva.len(),
            if end_stream {
                std::ptr::null()
            } else {
                &provider
            },
        )
    };
    if result != 0 {
        core.sink_mut().outgoing.remove(&stream_id);
        return Err(http2_exception(
            &ctx,
            "ERR_HTTP2_SESSION_ERROR",
            &ng_error(result),
        ));
    }
    entry.wake.try_send(()).ok();
    Ok(true)
}

#[rquickjs::function]
pub fn write<'js>(
    ctx: Ctx<'js>,
    session_id: f64,
    stream_id: f64,
    data: TypedArray<'js, u8>,
    end: bool,
) -> Result<bool> {
    let entry = session_entry(&ctx, session_id)?;
    let stream_id = stream_id as i32;
    if stream_id <= 0 {
        return Err(Exception::throw_type(&ctx, "invalid HTTP/2 stream id"));
    }
    let bytes = super::copy_typed_bytes(&data);
    let mut core = entry.core.borrow_mut();
    if core.closed {
        return Ok(false);
    }
    let session = core.session;
    let accepted = {
        let sink = core.sink_mut();
        match sink.outgoing.get_mut(&stream_id) {
            Some(outgoing) => {
                if outgoing.ended {
                    false
                } else {
                    outgoing.data.extend(bytes);
                    if end {
                        outgoing.ended = true;
                    }
                    true
                }
            }
            None => false,
        }
    };
    if accepted {
        unsafe {
            // A no-op when the data provider has not been deferred yet.
            ng::nghttp2_session_resume_data(session, stream_id);
        }
        entry.wake.try_send(()).ok();
    }
    Ok(accepted)
}

#[rquickjs::function]
pub fn close_stream(
    ctx: Ctx<'_>,
    session_id: f64,
    stream_id: f64,
    error_code: f64,
) -> Result<bool> {
    let entry = session_entry(&ctx, session_id)?;
    let Some(stream_id) = numeric_stream(stream_id) else {
        return Err(Exception::throw_type(&ctx, "invalid HTTP/2 stream id"));
    };
    let code = if error_code.is_finite() && error_code >= 0.0 && error_code <= u32::MAX as f64 {
        error_code as u32
    } else {
        ng::NGHTTP2_CANCEL
    };
    let mut core = entry.core.borrow_mut();
    if core.closed {
        return Ok(false);
    }
    core.sink_mut().locally_closed.insert(stream_id);
    let result = unsafe {
        ng::nghttp2_submit_rst_stream(core.session, ng::NGHTTP2_FLAG_NONE as u8, stream_id, code)
    };
    if result != 0 {
        core.sink_mut().locally_closed.remove(&stream_id);
        core.sink_mut().outgoing.remove(&stream_id);
        return Ok(false);
    }
    if let Some(outgoing) = core.sink_mut().outgoing.get_mut(&stream_id) {
        outgoing.data.clear();
        outgoing.ended = true;
    }
    entry.wake.try_send(()).ok();
    Ok(true)
}

#[rquickjs::function]
pub fn close_session(ctx: Ctx<'_>, session_id: f64, error_code: f64) {
    let Some(entry) = find_session(&ctx, session_id) else {
        return;
    };
    let code = if error_code.is_finite() && error_code >= 0.0 && error_code <= u32::MAX as f64 {
        error_code as u32
    } else {
        ng::NGHTTP2_NO_ERROR
    };
    {
        let mut core = entry.core.borrow_mut();
        if core.closed {
            return;
        }
        core.closed = true;
        core.terminate(code);
    }
    if entry.driver.get() {
        entry.wake.try_send(()).ok();
    } else {
        finalize_session(&entry);
    }
}

#[rquickjs::function]
pub fn destroy_session(ctx: Ctx<'_>, session_id: f64) {
    let Some(entry) = find_session(&ctx, session_id) else {
        return;
    };
    entry.cancel.close();
    shutdown_socket(&entry);
    entry.wake.try_send(()).ok();
    finalize_session(&entry);
}

fn shutdown_socket(entry: &SessionEntry) {
    if let Some(socket) = entry.shutdown.borrow_mut().take() {
        let _ = socket.shutdown(std::net::Shutdown::Both);
    }
}

#[rquickjs::function]
pub fn dispose_session(ctx: Ctx<'_>, session_id: f64) {
    let handles = http2_handles(&ctx);
    let entry = handles.borrow_mut().sessions.remove(&(session_id as u64));
    if let Some(entry) = entry {
        if !entry.closed.get() {
            entry.cancel.close();
        }
        // Normal disposal follows a graceful driver exit. The owner socket
        // clone is dropped with the entry, which closes TCP only after the
        // final GOAWAY has been flushed; do not shutdown(SHUT_RDWR) here.
    }
}

fn numeric_stream(value: f64) -> Option<i32> {
    if value.is_finite() && value >= 1.0 && value <= i32::MAX as f64 && value.fract() == 0.0 {
        Some(value as i32)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Server operations
// ---------------------------------------------------------------------------

#[rquickjs::function]
pub fn create_server(ctx: Ctx<'_>) -> Result<f64> {
    Ok(register_server(&ctx, None)? as f64)
}

#[rquickjs::function]
pub fn create_secure_server(ctx: Ctx<'_>, cert: String, key: String) -> Result<f64> {
    let tls = super::node_http::build_server_tls_with_alpn(&ctx, &cert, &key, &[b"h2"])?;
    Ok(register_server(&ctx, Some(tls))? as f64)
}

#[rquickjs::function]
pub fn listen<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    port: f64,
    host: String,
    request: u64,
) -> Result<Promise<'js>> {
    let entry = server_entry(&ctx, server_id)?;
    if entry.listener.borrow().is_some() {
        return Err(Exception::throw_type(
            &ctx,
            "HTTP/2 server is already listening",
        ));
    }
    let id = numeric_id(server_id).expect("validated id");
    let port = port_number(&ctx, port)?;
    let handles = http2_handles(&ctx);
    let listener = entry.listener.clone();
    let closed = entry.closed.clone();
    let binding = super::node_cluster::bind(&ctx, host, port, request);
    let future = async move {
        match binding.await {
            Ok(bound) => {
                let address = bound.local_addr().ok();
                if closed.get() {
                    drop(bound);
                    return TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())));
                }
                *listener.borrow_mut() = Some(bound);
                TaskDelivery::resolve(move |ctx| address_value(ctx, id, address))
            }
            Err(error) => {
                handles.borrow_mut().servers.remove(&id);
                TaskDelivery::reject(move |ctx| io_error_value(ctx, &error))
            }
        }
    };
    entry.tasks.spawn(&ctx, future)
}

#[rquickjs::function]
pub fn accept<'js>(
    ctx: Ctx<'js>,
    server_id: f64,
    strict_whitespace: bool,
    max_pairs: usize,
    max_send: usize,
) -> Result<Option<Promise<'js>>> {
    let entry = server_entry(&ctx, server_id)?;
    if entry.closed.get() {
        return Ok(None);
    }
    let Some(listener) = entry.listener.borrow().clone() else {
        return Ok(None);
    };
    let handles = http2_handles(&ctx);
    let cancel = entry.cancel.clone();
    let server_closed = entry.closed.clone();
    let tls = entry.tls.clone();
    let future = async move {
        let accepted = std::pin::pin!(listener.accept());
        let closed = std::pin::pin!(cancel.rx.recv());
        match select(accepted, closed).await {
            Either::Left((Ok((stream, peer)), _)) => {
                if server_closed.get() {
                    drop(stream);
                    return TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone())));
                }
                let shutdown = stream.clone();
                let outcome = match tls {
                    None => Ok(Transport::Plain(stream)),
                    Some(config) => {
                        let handshake = std::pin::pin!(TlsAcceptor::from(config).accept(stream));
                        let closed = std::pin::pin!(cancel.rx.recv());
                        match select(handshake, closed).await {
                            Either::Left((Ok(stream), _)) => {
                                if matches!(
                                    stream.get_ref().1.alpn_protocol(),
                                    Some(protocol) if protocol == b"h2"
                                ) {
                                    Ok(Transport::ServerTls(stream))
                                } else {
                                    Err((
                                        "ERR_HTTP2_NO_ALPN".to_string(),
                                        "TLS client did not negotiate the h2 ALPN protocol"
                                            .to_string(),
                                    ))
                                }
                            }
                            Either::Left((Err(error), _)) => Err(tls_io_failure(&error)),
                            Either::Right((_, _)) => {
                                let _ = shutdown.shutdown(std::net::Shutdown::Both);
                                return TaskDelivery::resolve(|ctx| {
                                    Ok(Value::new_null(ctx.clone()))
                                });
                            }
                        }
                    }
                };
                match outcome {
                    Ok(transport) => {
                        match Core::new(false, strict_whitespace, max_pairs, max_send) {
                            Ok(core) => {
                                let (id, _) = register_session(
                                    &handles,
                                    core,
                                    Some(transport),
                                    Some(shutdown),
                                );
                                TaskDelivery::resolve(move |ctx| {
                                    connection_value(ctx, id, None, Some(peer))
                                })
                            }
                            Err(message) => TaskDelivery::reject(move |ctx| {
                                simple_error_value(ctx, "ERR_HTTP2_SESSION_ERROR", &message)
                            }),
                        }
                    }
                    Err((code, message)) => {
                        let _ = shutdown.shutdown(std::net::Shutdown::Both);
                        TaskDelivery::resolve(move |ctx| accept_error_value(ctx, &code, &message))
                    }
                }
            }
            Either::Left((Err(error), _)) => {
                TaskDelivery::reject(move |ctx| io_error_value(ctx, &error))
            }
            Either::Right((_, _)) => TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone()))),
        }
    };
    entry.tasks.spawn(&ctx, future).map(Some)
}

#[rquickjs::function]
pub fn close_server(ctx: Ctx<'_>, server_id: f64) {
    let Some(entry) = find_server(&ctx, server_id) else {
        return;
    };
    entry.closed.set(true);
    entry.cancel.close();
    entry.listener.borrow_mut().take();
}

#[rquickjs::function]
pub fn dispose_server(ctx: Ctx<'_>, server_id: f64) {
    let handles = http2_handles(&ctx);
    let removed = handles.borrow_mut().servers.remove(&(server_id as u64));
    if let Some(entry) = removed {
        entry.cancel.close();
    }
}

// ---------------------------------------------------------------------------
// Value builders
// ---------------------------------------------------------------------------

type HeaderPairs = Vec<(Vec<u8>, Vec<u8>)>;

// nghttp2 copies the fields during submission. The caller keeps the
// backing pairs alive until the submit call returns.
fn header_fields(pairs: &mut HeaderPairs) -> Vec<ng::nghttp2_nv> {
    pairs
        .iter_mut()
        .map(|(name, value)| ng::nghttp2_nv {
            name: name.as_mut_ptr(),
            value: value.as_mut_ptr(),
            namelen: name.len(),
            valuelen: value.len(),
            flags: ng::NGHTTP2_NV_FLAG_NONE as u8,
        })
        .collect()
}

fn copy_header_pairs<'js>(ctx: &Ctx<'js>, headers: &Array<'js>) -> Result<HeaderPairs> {
    let mut output = Vec::with_capacity(headers.len());
    let mut total = 0usize;
    for index in 0..headers.len() {
        let pair: Value<'js> = headers.get(index)?;
        let pair = pair
            .as_array()
            .ok_or_else(|| Exception::throw_type(ctx, "headers must be name/value pairs"))?;
        let name: String = pair
            .get(0)
            .map_err(|_| Exception::throw_type(ctx, "invalid HTTP/2 header name"))?;
        let value: String = pair
            .get(1)
            .map_err(|_| Exception::throw_type(ctx, "invalid HTTP/2 header value"))?;
        if !valid_header_name(&name) {
            return Err(Exception::throw_type(
                ctx,
                &format!("invalid HTTP/2 header name: {name:?}"),
            ));
        }
        if value
            .bytes()
            .any(|byte| byte == 0 || byte == b'\r' || byte == b'\n')
        {
            return Err(Exception::throw_type(
                ctx,
                &format!("invalid HTTP/2 header value for {name:?}"),
            ));
        }
        total = total.saturating_add(name.len()).saturating_add(value.len());
        if total > MAX_HEADER_BYTES || output.len() >= MAX_HEADER_PAIRS {
            return Err(Exception::throw_type(
                ctx,
                "HTTP/2 headers exceed the configured limits",
            ));
        }
        output.push((name.into_bytes(), value.into_bytes()));
    }
    Ok(output)
}

fn valid_header_name(name: &str) -> bool {
    let body = name.strip_prefix(':').unwrap_or(name);
    !body.is_empty()
        && body.bytes().all(|byte| {
            matches!(
                byte,
                b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.'
                    | b'^' | b'_' | b'`' | b'|' | b'~' | b'0'..=b'9' | b'A'..=b'Z'
                    | b'a'..=b'z'
            )
        })
}

fn events_value<'js>(ctx: &Ctx<'js>, events: Vec<Event>) -> Result<Value<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, event) in events.into_iter().enumerate() {
        array.set(index, event_value(ctx, event)?)?;
    }
    Ok(array.into_value())
}

fn event_value<'js>(ctx: &Ctx<'js>, event: Event) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    match event {
        Event::Settings { ack, data } => {
            object.set("type", "settings")?;
            object.set("ack", ack)?;
            object.set("data", TypedArray::new(ctx.clone(), data)?)?;
        }
        Event::FrameError(stream_id, frame_type, code) => {
            object.set("type", "frameError")?;
            object.set("streamId", stream_id)?;
            object.set("frameType", frame_type)?;
            object.set("code", code)?;
        }
        Event::Ready(stream_id) => {
            object.set("type", "ready")?;
            object.set("streamId", stream_id)?;
        }
        Event::AltSvc {
            stream_id,
            origin,
            alt,
        } => {
            object.set("type", "altsvc")?;
            object.set("streamId", stream_id)?;
            object.set("origin", origin)?;
            object.set("alt", alt)?;
        }
        Event::Ping { ack, data } => {
            object.set("type", "ping")?;
            object.set("ack", ack)?;
            object.set("data", TypedArray::new(ctx.clone(), data.to_vec())?)?;
        }
        Event::Headers {
            stream_id,
            flags,
            push,
            headers,
        } => {
            object.set("type", "headers")?;
            object.set("push", push)?;
            object.set("streamId", stream_id as f64)?;
            object.set("flags", flags)?;
            object.set("endStream", flags & ng::NGHTTP2_FLAG_END_STREAM as u8 != 0)?;
            let pairs = Array::new(ctx.clone())?;
            for (index, (name, value)) in headers.into_iter().enumerate() {
                let pair = Array::new(ctx.clone())?;
                pair.set(0, name)?;
                pair.set(1, value)?;
                pairs.set(index, pair)?;
            }
            object.set("headers", pairs)?;
        }
        Event::Data { stream_id, data } => {
            object.set("type", "data")?;
            object.set("streamId", stream_id as f64)?;
            object.set("data", TypedArray::new(ctx.clone(), data)?)?;
        }
        Event::EndStream { stream_id } => {
            object.set("type", "end")?;
            object.set("streamId", stream_id as f64)?;
        }
        Event::StreamClose {
            stream_id,
            error_code,
        } => {
            object.set("type", "streamClose")?;
            object.set("streamId", stream_id as f64)?;
            object.set("errorCode", error_code)?;
        }
        Event::GoAway {
            last_stream_id,
            error_code,
            debug,
        } => {
            object.set("type", "goaway")?;
            object.set("lastStreamId", last_stream_id as f64)?;
            object.set("errorCode", error_code)?;
            if !debug.is_empty() {
                object.set("debugData", TypedArray::new(ctx.clone(), debug)?)?;
            }
        }
        Event::SessionError { code, message } => {
            object.set("type", "error")?;
            object.set("code", code)?;
            object.set("message", message)?;
        }
        Event::Closed => {
            object.set("type", "closed")?;
        }
    }
    Ok(object.into_value())
}

fn connection_value<'js>(
    ctx: &Ctx<'js>,
    id: u64,
    local: Option<std::net::SocketAddr>,
    remote: Option<std::net::SocketAddr>,
) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("id", id as f64)?;
    if let Some(local) = local {
        object.set("localAddress", local.ip().to_string())?;
        object.set("localPort", local.port() as u32)?;
    }
    if let Some(remote) = remote {
        object.set("remoteAddress", remote.ip().to_string())?;
        object.set("remotePort", remote.port() as u32)?;
    }
    Ok(object.into_value())
}

fn accept_error_value<'js>(ctx: &Ctx<'js>, code: &str, message: &str) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    let error = Object::new(ctx.clone())?;
    error.set("code", code)?;
    error.set("message", message)?;
    object.set("error", error)?;
    Ok(object.into_value())
}

fn address_value<'js>(
    ctx: &Ctx<'js>,
    id: u64,
    address: Option<std::net::SocketAddr>,
) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("id", id as f64)?;
    if let Some(address) = address {
        object.set("address", address.ip().to_string())?;
        object.set("family", family(address))?;
        object.set("port", address.port() as u32)?;
    }
    Ok(object.into_value())
}

fn family(address: std::net::SocketAddr) -> &'static str {
    if address.is_ipv4() {
        "IPv4"
    } else {
        "IPv6"
    }
}

fn simple_error_value<'js>(ctx: &Ctx<'js>, code: &str, message: &str) -> Result<Value<'js>> {
    let exception = Exception::from_message(ctx.clone(), message)?;
    let object = exception.as_object();
    object.set("code", code)?;
    Ok(object.clone().into_value())
}

fn http2_exception<'js>(ctx: &Ctx<'js>, code: &str, message: &str) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), message) {
        Ok(exception) => {
            let _ = exception.as_object().set("code", code);
            exception.throw()
        }
        Err(error) => error,
    }
}

fn io_error_value<'js>(ctx: &Ctx<'js>, error: &io::Error) -> Result<Value<'js>> {
    let exception = Exception::from_message(ctx.clone(), &error.to_string())?;
    let object = exception.as_object();
    object.set("code", io_error_code(error))?;
    if let Some(errno) = error.raw_os_error() {
        object.set("errno", errno)?;
    }
    Ok(object.clone().into_value())
}

fn tls_io_failure(error: &io::Error) -> (String, String) {
    if let Some(inner) = error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<rustls::Error>())
    {
        let code = match inner {
            rustls::Error::InvalidCertificate(
                rustls::CertificateError::NotValidForName
                | rustls::CertificateError::NotValidForNameContext { .. },
            ) => "ERR_TLS_CERT_ALTNAME_INVALID",
            rustls::Error::InvalidCertificate(rustls::CertificateError::Expired) => {
                "CERT_HAS_EXPIRED"
            }
            rustls::Error::InvalidCertificate(_) => "ERR_TLS_CERT_INVALID",
            rustls::Error::NoApplicationProtocol
            | rustls::Error::AlertReceived(rustls::AlertDescription::NoApplicationProtocol) => {
                "ERR_HTTP2_NO_ALPN"
            }
            rustls::Error::AlertReceived(_) => "ERR_TLS_ALERT",
            _ => "ERR_TLS_HANDSHAKE",
        };
        return (code.to_string(), format!("TLS error: {inner}"));
    }
    (io_error_code(error).to_string(), error.to_string())
}

fn io_error_code(error: &io::Error) -> &'static str {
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
