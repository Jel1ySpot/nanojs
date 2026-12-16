use super::*;
#[derive(Default)]
pub(super) struct Outgoing {
    pub(super) data: VecDeque<u8>,
    pub(super) ended: bool,
    pub(super) trailers: Option<HeaderPairs>,
}

#[derive(Default)]
pub(super) struct Sink {
    pub(super) events: VecDeque<Event>,
    pub(super) header_pairs: HashMap<i32, Vec<(String, String, bool)>>,
    pub(super) response_limits: HashMap<i32, usize>,
    pub(super) header_bytes: HashMap<i32, usize>,
    pub(super) frames_received: u64,
    pub(super) frames_sent: u64,
    pub(super) padding: u32,
    pub(super) max_pairs: usize,
    pub(super) max_bytes: usize,
    pub(super) outgoing: HashMap<i32, Outgoing>,
}

pub(super) enum Event {
    Ready(i32),
    WriteComplete(i32),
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
        headers: Vec<(String, String, bool)>,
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
    Origins(Vec<String>),
    EmptyData,
    Termination(u32),
}

pub(super) struct Core {
    pub(super) session: *mut ng::nghttp2_session,
    pub(super) sink: *mut Sink,
    pub(super) client: bool,
}

impl Core {
    pub(super) fn new(
        client: bool,
        strict_whitespace: bool,
        max_pairs: usize,
        max_send: usize,
        max_settings: usize,
        max_reserved: u32,
        padding: u32,
    ) -> std::result::Result<Self, String> {
        unsafe {
            let mut callbacks: *mut ng::nghttp2_session_callbacks = std::ptr::null_mut();
            let rc = ng::nghttp2_session_callbacks_new(&mut callbacks);
            if rc != 0 {
                return Err(ng_error(rc));
            }

            if padding != 0 {
                ng::nghttp2_session_callbacks_set_select_padding_callback2(
                    callbacks,
                    Some(select_padding),
                );
            }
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
            ng::nghttp2_option_set_no_auto_window_update(options, 1);
            ng::nghttp2_option_set_max_settings(options, max_settings);
            ng::nghttp2_option_set_max_reserved_remote_streams(options, max_reserved);
            if client {
                ng::nghttp2_option_set_builtin_recv_extension_type(
                    options,
                    ng::NGHTTP2_ORIGIN as u8,
                );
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
                padding,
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
            };

            Ok(core)
        }
    }

    pub(super) fn sink_mut(&mut self) -> &mut Sink {
        // `session` is the only owner of this allocation. The nghttp2
        // callbacks borrow it only while this value is not borrowed for the
        // same operation.
        unsafe { &mut *self.sink }
    }

    pub(super) fn pump(&mut self) -> std::result::Result<Vec<u8>, String> {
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

    pub(super) fn feed(&mut self, input: &[u8]) -> std::result::Result<(), String> {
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
}

impl Drop for Core {
    fn drop(&mut self) {
        unsafe {
            ng::nghttp2_session_del(self.session);
            drop(Box::from_raw(self.sink));
        }
    }
}
