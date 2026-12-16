//! nghttp2 owns framing, HPACK, and flow control. JavaScript owns the duplex transport.
use super::handle::HandleTable;
use libnghttp2_sys as ng;
use rquickjs::{Array, Ctx, Exception, Object, Result, TypedArray, Value};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::CStr;
use std::os::raw::{c_char, c_int, c_void};
use std::rc::Rc;
mod frame;
mod headers;
mod session;
use frame::*;
use headers::*;
use session::*;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_HEADER_PAIRS: usize = 256;
const MAX_DEBUG_BYTES: usize = 16384;
#[derive(Default)]
struct Http2Handles {
    sessions: HandleTable<SessionEntry>,
}
#[derive(Clone)]
struct SessionEntry {
    core: Rc<RefCell<Core>>,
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

fn numeric_id(value: f64) -> Option<u64> {
    if value.is_finite() && value >= 1.0 && value.fract() == 0.0 && value <= u64::MAX as f64 {
        Some(value as u64)
    } else {
        None
    }
}

fn numeric_stream(value: f64) -> Option<i32> {
    if value.is_finite() && value >= 1.0 && value <= i32::MAX as f64 && value.fract() == 0.0 {
        Some(value as i32)
    } else {
        None
    }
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

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let http2 = Object::new(ctx.clone())?;
    http2.set("_settings", js_settings)?;
    http2.set("_altsvc", js_altsvc)?;
    http2.set("_ping", js_ping)?;
    http2.set("_state", js_state)?;
    http2.set("_frameCounts", js_frame_counts)?;
    http2.set("_setLocalWindowSize", js_set_local_window_size)?;
    http2.set("_setNextStreamID", js_set_next_stream_id)?;
    http2.set("_additionalHeaders", js_additional_headers)?;
    http2.set("_trailers", js_trailers)?;
    http2.set("_request", js_request)?;
    http2.set("_push", js_push)?;
    http2.set("_respond", js_respond)?;
    http2.set("_write", js_write)?;
    http2.set("_closeStream", js_close_stream)?;
    http2.set("_disposeSession", js_dispose_session)?;
    http2.set("_create", js_create)?;
    http2.set("_exchange", js_exchange)?;
    http2.set("_goaway", js_goaway)?;
    http2.set("_origin", js_origin)?;
    http2.set("_consume", js_consume)?;
    Ok(http2)
}

#[rquickjs::function]
fn create(
    ctx: Ctx<'_>,
    client: bool,
    strict: bool,
    max_pairs: usize,
    max_send: usize,
    max_settings: usize,
    max_reserved: u32,
    padding: u32,
) -> Result<u64> {
    let core = Core::new(
        client,
        strict,
        max_pairs,
        max_send,
        max_settings,
        max_reserved,
        padding,
    )
    .map_err(|s| http2_exception(&ctx, "ERR_HTTP2_SESSION_ERROR", &s))?;
    let id = http2_handles(&ctx).borrow_mut().sessions.add(SessionEntry {
        core: Rc::new(RefCell::new(core)),
    });
    Ok(id)
}
#[rquickjs::function]
fn exchange<'js>(
    ctx: Ctx<'js>,
    id: f64,
    input: Option<TypedArray<'js, u8>>,
    write: bool,
) -> Result<Object<'js>> {
    let entry = session_entry(&ctx, id)?;
    let (events, output, closed) = {
        let mut core = entry.core.borrow_mut();
        if let Some(data) = input {
            let bytes = unsafe { data.as_bytes() }
                .ok_or_else(|| Exception::throw_type(&ctx, "Detached HTTP/2 data"))?;
            core.feed(bytes)
                .map_err(|s| http2_exception(&ctx, "ERR_HTTP2_ERROR", &s))?;
        }
        let output = if write {
            core.pump()
                .map_err(|s| http2_exception(&ctx, "ERR_HTTP2_SESSION_ERROR", &s))?
        } else {
            Vec::new()
        };
        let closed = unsafe {
            ng::nghttp2_session_want_read(core.session) == 0
                && ng::nghttp2_session_want_write(core.session) == 0
        };
        (std::mem::take(&mut core.sink_mut().events), output, closed)
    };
    let result = Object::new(ctx.clone())?;
    if !events.is_empty() {
        result.set("events", events_value(&ctx, events)?)?;
    }
    if !output.is_empty() {
        result.set("output", TypedArray::new(ctx.clone(), output)?)?;
    }
    if closed {
        result.set("closed", true)?;
    }
    Ok(result)
}
#[rquickjs::function]
fn dispose_session(ctx: Ctx<'_>, id: u64) {
    http2_handles(&ctx).borrow_mut().sessions.remove(&id);
}
#[rquickjs::function]
fn consume(ctx: Ctx<'_>, id: f64, stream: i32, size: usize) -> Result<()> {
    let Some(entry) = find_session(&ctx, id) else {
        return Ok(());
    };
    let core = entry.core.borrow();
    submit(&ctx, unsafe {
        if stream == 0 {
            ng::nghttp2_session_consume_connection(core.session, size)
        } else {
            ng::nghttp2_session_consume_stream(core.session, stream, size)
        }
    })
}
#[rquickjs::function]
fn goaway(
    ctx: Ctx<'_>,
    id: f64,
    code: u32,
    last: i32,
    data: Option<TypedArray<'_, u8>>,
) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    let bytes = data
        .as_ref()
        .and_then(|b| unsafe { b.as_bytes() })
        .unwrap_or_default();
    let last = if last <= 0 {
        unsafe { ng::nghttp2_session_get_last_proc_stream_id(core.session) }
    } else {
        last
    };
    submit(&ctx, unsafe {
        ng::nghttp2_submit_goaway(core.session, 0, last, code, bytes.as_ptr(), bytes.len())
    })
}
#[rquickjs::function]
fn origin(ctx: Ctx<'_>, id: f64, mut origins: Vec<String>) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    let fields: Vec<_> = origins
        .iter_mut()
        .map(|s| ng::nghttp2_origin_entry {
            origin: s.as_mut_ptr(),
            origin_len: s.len(),
        })
        .collect();
    submit(&ctx, unsafe {
        ng::nghttp2_submit_origin(core.session, 0, fields.as_ptr(), fields.len())
    })
}
fn submit(ctx: &Ctx, result: c_int) -> Result<()> {
    if result < 0 {
        return Err(http2_exception(
            ctx,
            "ERR_HTTP2_SESSION_ERROR",
            &ng_error(result),
        ));
    }
    Ok(())
}

#[rquickjs::function]
pub fn altsvc(ctx: Ctx<'_>, id: f64, stream_id: i32, origin: String, alt: String) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    submit(&ctx, unsafe {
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
    submit(&ctx, unsafe {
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
    submit(&ctx, unsafe {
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
    submit(&ctx, unsafe {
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
    Ok(())
}

#[rquickjs::function]
pub fn set_local_window_size(ctx: Ctx<'_>, id: f64, size: i32) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    submit(&ctx, unsafe {
        ng::nghttp2_session_set_local_window_size(core.session, 0, 0, size)
    })
}

#[rquickjs::function]
pub fn set_next_stream_id(ctx: Ctx<'_>, id: f64, stream_id: i32) -> Result<()> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    submit(&ctx, unsafe {
        ng::nghttp2_session_set_next_stream_id(core.session, stream_id)
    })
}

#[rquickjs::function]
fn frame_counts(ctx: Ctx<'_>, id: f64) -> Result<Vec<u64>> {
    let entry = session_entry(&ctx, id)?;
    let core = entry.core.borrow();
    let sink = unsafe { &*core.sink };
    Ok(vec![sink.frames_received, sink.frames_sent])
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
    if stream_id == ng::NGHTTP2_ERR_STREAM_ID_NOT_AVAILABLE {
        return Err(http2_exception(
            &ctx,
            "ERR_HTTP2_OUT_OF_STREAMS",
            "No stream ID is available because maximum stream ID has been reached",
        ));
    }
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
    submit(&ctx, id)?;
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
    let result = unsafe {
        ng::nghttp2_submit_rst_stream(core.session, ng::NGHTTP2_FLAG_NONE as u8, stream_id, code)
    };
    if result != 0 {
        core.sink_mut().outgoing.remove(&stream_id);
        return Ok(false);
    }
    if let Some(outgoing) = core.sink_mut().outgoing.get_mut(&stream_id) {
        outgoing.data.clear();
        outgoing.ended = true;
    }
    Ok(true)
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
