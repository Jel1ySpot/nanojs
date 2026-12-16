use super::*;
pub(super) unsafe extern "C" fn select_padding(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    limit: usize,
    user_data: *mut c_void,
) -> ng::nghttp2_ssize {
    let len = (*frame).hd.length;
    let target = if (*(user_data as *const Sink)).padding == 2 {
        limit
    } else {
        (len + 9).next_multiple_of(8) - 9
    };
    target.min(limit) as ng::nghttp2_ssize
}

pub(super) unsafe extern "C" fn on_begin_headers(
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

pub(super) unsafe extern "C" fn on_header(
    session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    name: *const u8,
    name_length: usize,
    value: *const u8,
    value_length: usize,
    flags: u8,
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
    let value = std::slice::from_raw_parts(value, value_length)
        .iter()
        .copied()
        .map(char::from)
        .collect::<String>();
    pairs.push((name, value, flags & ng::NGHTTP2_NV_FLAG_NO_INDEX as u8 != 0));
    0
}

pub(super) unsafe extern "C" fn on_frame_send(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    sink.frames_sent += 1;
    if (*frame).hd.type_ == ng::NGHTTP2_GOAWAY as u8 && (*frame).goaway.error_code != 0 {
        sink.events
            .push_back(Event::Termination((*frame).goaway.error_code));
    }
    if (*frame).hd.type_ == ng::NGHTTP2_HEADERS as u8
        && (*frame).headers.cat == ng::NGHTTP2_HCAT_REQUEST
    {
        // A settings update must not invalidate a response already in flight.
        let id = (*frame).hd.stream_id;
        sink.response_limits.insert(id, sink.max_bytes);
        sink.events.push_back(Event::Ready(id));
    }
    0
}

pub(super) unsafe extern "C" fn on_frame_recv(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let header = (*frame).hd;
    sink.frames_received += 1;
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
            if header.length == 0 && header.flags & ng::NGHTTP2_FLAG_END_STREAM as u8 == 0 {
                sink.events.push_back(Event::EmptyData);
            }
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
        value if value == ng::NGHTTP2_ORIGIN as u8 => {
            if let Some(frame) = ((*frame).ext.payload as *const ng::nghttp2_ext_origin).as_ref() {
                let mut origins = Vec::with_capacity(frame.nov);
                for i in 0..frame.nov {
                    let item = &*frame.ov.add(i);
                    if !item.origin.is_null() {
                        origins.push(
                            String::from_utf8_lossy(std::slice::from_raw_parts(
                                item.origin,
                                item.origin_len,
                            ))
                            .into_owned(),
                        );
                    }
                }
                sink.events.push_back(Event::Origins(origins));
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

pub(super) unsafe extern "C" fn on_data_chunk_recv(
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

pub(super) unsafe extern "C" fn on_stream_close(
    _session: *mut ng::nghttp2_session,
    stream_id: i32,
    error_code: u32,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    sink.outgoing.remove(&stream_id);
    sink.header_pairs.remove(&stream_id);
    sink.response_limits.remove(&stream_id);
    sink.header_bytes.remove(&stream_id);
    sink.events.push_back(Event::StreamClose {
        stream_id,
        error_code,
    });
    0
}

pub(super) unsafe extern "C" fn on_invalid_frame_recv(
    _session: *mut ng::nghttp2_session,
    _frame: *const ng::nghttp2_frame,
    lib_error_code: c_int,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    if matches!(
        lib_error_code,
        ng::NGHTTP2_ERR_HTTP_HEADER
            | ng::NGHTTP2_ERR_HTTP_MESSAGING
            | ng::NGHTTP2_ERR_REFUSED_STREAM
    ) {
        return 0;
    }
    sink.events.push_back(Event::SessionError {
        code: "ERR_HTTP2_ERROR".into(),
        message: ng_error(lib_error_code),
    });
    0
}

pub(super) unsafe extern "C" fn on_frame_not_send(
    _session: *mut ng::nghttp2_session,
    frame: *const ng::nghttp2_frame,
    lib_error_code: c_int,
    user_data: *mut c_void,
) -> c_int {
    let sink = &mut *(user_data as *mut Sink);
    let stream_id = (*frame).hd.stream_id;
    if lib_error_code == ng::NGHTTP2_ERR_SESSION_CLOSING {
        // nghttp2 discards queued control frames after GOAWAY.
        return 0;
    }
    if matches!(
        lib_error_code,
        ng::NGHTTP2_ERR_STREAM_CLOSING | ng::NGHTTP2_ERR_STREAM_CLOSED
    ) {
        sink.events.push_back(Event::FrameError(
            stream_id,
            (*frame).hd.type_,
            lib_error_code as u32,
        ));
        return 0;
    }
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

pub(super) unsafe extern "C" fn data_read(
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
        if outgoing.data.is_empty() {
            sink.events.push_back(Event::WriteComplete(stream_id));
        }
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

pub(super) fn events_value<'js>(ctx: &Ctx<'js>, events: VecDeque<Event>) -> Result<Value<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, event) in events.into_iter().enumerate() {
        array.set(index, event_value(ctx, event)?)?;
    }
    Ok(array.into_value())
}

fn event_value<'js>(ctx: &Ctx<'js>, event: Event) -> Result<Value<'js>> {
    let object = Object::new(ctx.clone())?;
    match event {
        Event::EmptyData => object.set("type", "emptyData")?,
        Event::Termination(code) => {
            object.set("type", "termination")?;
            object.set("errorCode", code)?;
        }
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
        Event::WriteComplete(stream_id) => {
            object.set("type", "writeComplete")?;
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
            for (index, (name, value, sensitive)) in headers.into_iter().enumerate() {
                let pair = Array::new(ctx.clone())?;
                pair.set(0, name)?;
                pair.set(1, value)?;
                if sensitive {
                    pair.set(2, true)?;
                }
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
        Event::Origins(values) => {
            object.set("type", "origin")?;
            object.set("origins", values)?;
        }
    }
    Ok(object.into_value())
}
