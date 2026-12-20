use super::{
    context::Context,
    handshake::{self, Events, Queue, EVENTS},
    ssl_error,
};
use foreign_types::ForeignTypeRef;
use openssl_sys as ffi;
unsafe extern "C" {
    fn SSL_SESSION_get0_ticket(
        session: *const ffi::SSL_SESSION,
        ticket: *mut *const u8,
        len: *mut usize,
    );
    fn SSL_renegotiate(ssl: *mut ffi::SSL) -> i32;
    fn SSL_get0_group_name(ssl: *mut ffi::SSL) -> *const std::ffi::c_char;
    pub(super) fn SSL_set_options(ssl: *mut ffi::SSL, options: u64) -> u64;
    fn SSL_get_shared_sigalgs(
        ssl: *mut ffi::SSL,
        index: i32,
        sign: *mut i32,
        hash: *mut i32,
        both: *mut i32,
        rsig: *mut u8,
        rhash: *mut u8,
    ) -> i32;
}
use openssl::ssl::{ErrorCode, NameType, Ssl, SslSession, SslStream, SslVerifyMode};
use rquickjs::{Array, Class, Ctx, Exception, Object, Result, TypedArray};
use std::{
    collections::VecDeque,
    io::{self, Read, Write},
    sync::{Arc, Mutex},
};
#[derive(Default)]
struct Transport {
    incoming: VecDeque<u8>,
    outgoing: Vec<u8>,
}
impl Read for Transport {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.incoming.is_empty() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        self.incoming.read(buf)
    }
}
impl Write for Transport {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.outgoing.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
#[rquickjs::class]
struct Wire {
    stream: SslStream<Transport>,
    queue: Queue,
    established: bool,
    renegotiations: u32,
    finished: [u8; 12],
}
native_state!(Wire);
fn session_ticket<'js>(
    ctx: Ctx<'js>,
    session: &openssl::ssl::SslSessionRef,
) -> Result<Option<TypedArray<'js, u8>>> {
    let mut data = std::ptr::null();
    let mut len = 0;
    // The session owns the ticket; copy it before returning to JS.
    unsafe {
        SSL_SESSION_get0_ticket(session.as_ptr(), &mut data, &mut len);
        if data.is_null() || len == 0 {
            return Ok(None);
        }
        TypedArray::new_copy(ctx, std::slice::from_raw_parts(data, len)).map(Some)
    }
}
pub(super) fn bytes<'a>(ctx: &Ctx, value: &'a TypedArray<u8>) -> Result<&'a [u8]> {
    unsafe { value.as_bytes() }.ok_or_else(|| Exception::throw_type(ctx, "Detached TLS buffer"))
}
#[rquickjs::function]
fn open<'js>(
    ctx: Ctx<'js>,
    context: Class<'js, Context>,
    options: Object<'js>,
) -> Result<Class<'js, Wire>> {
    let fail = |e| ssl_error(&ctx, &e);
    let mut ssl = Ssl::new(&context.try_borrow()?.inner).map_err(fail)?;
    if let Some(min) = options.get::<_, Option<String>>("minVersion")? {
        ssl.set_min_proto_version(Some(super::context::version(&min)))
            .map_err(fail)?;
    }
    if let Some(max) = options.get::<_, Option<String>>("maxVersion")? {
        ssl.set_max_proto_version(Some(super::context::version(&max)))
            .map_err(fail)?;
    }
    let server: bool = options.get("server")?;
    let request: bool = options.get("request")?;
    let reject: bool = options.get("reject")?;
    let mut events = Events {
        pause: server && options.get("hello")?,
        ..Events::default()
    };
    if options.get("keylog")? {
        events.logs = Some(Vec::new());
    }
    let protocols: Vec<String> = options.get("protocols")?;
    if server {
        ssl.set_accept_state();
        let label = options.get::<_, String>("sessionScope")?;
        events.scope = openssl::sha::sha256(label.as_bytes()).to_vec();
        events.new_session = options.get("newSession")?;
        events.reneg_limit = options.get("renegLimit")?;
        events.reneg_window = std::time::Duration::from_secs(options.get("renegWindow")?);
        unsafe {
            SSL_set_options(ssl.as_ptr(), 1 << 8);
        }
        events.alpn = protocols.into_iter().map(String::into_bytes).collect();
    } else {
        ssl.set_connect_state();
        if options.get("requestOCSP")? {
            ssl.set_status_type(openssl::ssl::StatusType::OCSP)
                .map_err(fail)?;
        }
        if let Some(name) = options.get::<_, Option<String>>("servername")? {
            if !name.is_empty() {
                if name.contains('\0') {
                    return Err(Exception::throw_type(&ctx, "Invalid servername"));
                }
                ssl.set_hostname(&name).map_err(fail)?;
            }
        }
        if !protocols.is_empty() {
            let mut encoded = Vec::new();
            for p in protocols {
                encoded.push(p.len() as u8);
                encoded.extend_from_slice(p.as_bytes());
            }
            ssl.set_alpn_protos(&encoded).map_err(fail)?;
        }
        if let Some(data) = options.get::<_, Option<TypedArray<u8>>>("session")? {
            if let Ok(session) = SslSession::from_der(bytes(&ctx, &data)?) {
                // A freshly decoded session has no cache links or originating SSL_CTX.
                unsafe {
                    ssl.set_session(&session).map_err(fail)?;
                }
            }
        }
    }
    if options.get("psk")? {
        super::psk::enable(&ctx, &ssl, options.get("hint")?)?;
    }
    let mode = if server && !request {
        SslVerifyMode::NONE
    } else if server && reject {
        SslVerifyMode::PEER | SslVerifyMode::FAIL_IF_NO_PEER_CERT
    } else {
        SslVerifyMode::PEER
    };
    // Node reports chain errors after negotiation, before exposing any plaintext.
    ssl.set_verify_callback(mode, |_, _| true);
    let queue = Arc::new(Mutex::new(events));
    ssl.set_ex_data(*EVENTS, queue.clone());
    let stream = SslStream::new(ssl, Transport::default()).map_err(fail)?;
    Class::instance(
        ctx,
        Wire {
            stream,
            queue,
            established: false,
            renegotiations: 0,
            finished: [0; 12],
        },
    )
}
#[rquickjs::methods]
impl Wire {
    fn select<'js>(
        &self,
        context: Option<Class<'js, Context>>,
        protocols: Vec<String>,
        response: rquickjs::function::Opt<TypedArray<'js, u8>>,
        ctx: Ctx<'js>,
    ) -> Result<()> {
        let mut queue = self.queue.lock().unwrap();
        if let Some(c) = context {
            queue.context = Some(c.try_borrow()?.clone());
        }
        if let Some(data) = response.0 {
            queue.ocsp = Some(bytes(&ctx, &data)?.to_vec());
        }
        queue.alpn = protocols.into_iter().map(String::into_bytes).collect();
        Ok(())
    }
    fn pump<'js>(
        &mut self,
        ctx: Ctx<'js>,
        data: Option<TypedArray<'js, u8>>,
        psk: Option<rquickjs::Function<'js>>,
        ticket: Option<rquickjs::Function<'js>>,
    ) -> Result<Object<'js>> {
        if let Some(input) = data {
            self.stream.get_mut().incoming.extend(bytes(&ctx, &input)?);
        }
        let out = Object::new(ctx.clone())?;
        if !self.established {
            self.queue.lock().unwrap().custom_ticket = ticket.is_some();
            match super::psk::during(&ctx, self.stream.ssl().as_ptr(), psk, ticket, || {
                self.stream.do_handshake()
            })? {
                Ok(()) => {
                    self.established = true;
                    self.stream.ssl().finished(&mut self.finished);
                    if let Some(ocsp) = self.stream.ssl().ocsp_status() {
                        out.set("ocsp", TypedArray::new_copy(ctx.clone(), ocsp)?)?;
                    }
                    out.set("secure", true)?;
                }
                Err(error) if error.code() == ErrorCode::WANT_READ => {}
                Err(error) if error.code() == ErrorCode::WANT_CLIENT_HELLO_CB => {
                    let queue = self.queue.lock().unwrap();
                    out.set("hello", true)?;
                    out.set("requestOCSP", queue.ocsp_requested)?;
                    out.set(
                        "sessionId",
                        TypedArray::new(ctx.clone(), queue.session_id.clone())?,
                    )?;
                    out.set("servername", queue.name.as_deref())?;
                    out.set("protocols", queue.offered.clone())?;
                }
                Err(error) => return Err(tls_error(&ctx, error)),
            }
        }
        if self.established {
            let data = Array::new(ctx.clone())?;
            let mut buf = [0u8; 16384];
            loop {
                match self.stream.ssl_read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        data.set(data.len(), TypedArray::new_copy(ctx.clone(), &buf[..n])?)?;
                        // A TLS 1.2 peer can follow application data with a
                        // renegotiation in the same TCP delivery. Let the data
                        // handler respond or disable renegotiation first.
                        let ssl = self.stream.ssl();
                        if ssl.is_server()
                            && ssl.version2() == Some(openssl::ssl::SslVersion::TLS1_2)
                            && (!self.stream.get_ref().incoming.is_empty() || ssl.pending() > 0)
                        {
                            out.set("moreInput", true)?;
                            break;
                        }
                    }
                    Err(e) if e.code() == ErrorCode::WANT_READ => break,
                    Err(e) if e.code() == ErrorCode::ZERO_RETURN => {
                        out.set("end", true)?;
                        break;
                    }
                    Err(e) => {
                        if self.queue.lock().unwrap().rejected {
                            out.set("renegotiationRejected", true)?;
                            out.set("limitExceeded", self.queue.lock().unwrap().limit_exceeded)?;
                            break;
                        }
                        return Err(tls_error(&ctx, e));
                    }
                }
            }
            if data.len() > 0 {
                out.set("data", data)?;
            }
            let ssl = self.stream.ssl();
            if ssl.is_init_finished() && ssl.version2() != Some(openssl::ssl::SslVersion::TLS1_3) {
                let mut finished = [0; 12];
                ssl.finished(&mut finished);
                if finished != self.finished {
                    self.finished = finished;
                    self.renegotiations += 1;
                    out.set("secure", true)?;
                    out.set("renegotiations", self.renegotiations)?;
                }
            }
        }
        let mut events = self.queue.lock().unwrap();
        if !events.sessions.is_empty() {
            let sessions = Array::new(ctx.clone())?;
            for (i, s) in events.sessions.drain(..).enumerate() {
                let item = Object::new(ctx.clone())?;
                item.set("id", TypedArray::new_copy(ctx.clone(), s.id())?)?;
                if !self.stream.ssl().is_server() {
                    item.set("ticket", session_ticket(ctx.clone(), &s)?)?;
                }
                item.set(
                    "data",
                    TypedArray::new(ctx.clone(), s.to_der().map_err(|e| ssl_error(&ctx, &e))?)?,
                )?;
                sessions.set(i, item)?;
            }
            out.set(
                if self.stream.ssl().is_server() {
                    "newSessions"
                } else {
                    "sessions"
                },
                sessions,
            )?;
        }
        if let Some(lines) = &mut events.logs {
            if !lines.is_empty() {
                out.set("logs", std::mem::take(lines))?;
            }
        }
        Ok(out)
    }
    fn output<'js>(&mut self, ctx: Ctx<'js>) -> Result<Option<TypedArray<'js, u8>>> {
        let bytes = std::mem::take(&mut self.stream.get_mut().outgoing);
        if bytes.is_empty() {
            Ok(None)
        } else {
            TypedArray::new(ctx, bytes).map(Some)
        }
    }
    fn write<'js>(&mut self, ctx: Ctx<'js>, data: TypedArray<'js, u8>) -> Result<()> {
        let mut input = bytes(&ctx, &data)?;
        while !input.is_empty() {
            let n = self
                .stream
                .ssl_write(input)
                .map_err(|e| tls_error(&ctx, e))?;
            if n == 0 {
                return Err(Exception::throw_message(&ctx, "TLS write made no progress"));
            }
            input = &input[n..];
        }
        Ok(())
    }
    fn shutdown(&mut self, ctx: Ctx<'_>) -> Result<()> {
        if self.established && self.stream.ssl().is_init_finished() {
            if let Err(error) = self.stream.shutdown() {
                if error.code() != ErrorCode::WANT_READ {
                    return Err(tls_error(&ctx, error));
                }
            }
        }
        Ok(())
    }
    fn details<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        let ssl = self.stream.ssl();
        let out = Object::new(ctx.clone())?;
        let fail = |e| ssl_error(&ctx, &e);
        out.set("protocol", ssl.version_str())?;
        let queue = self.queue.lock().unwrap();
        out.set(
            "servername",
            queue
                .name
                .as_deref()
                .or_else(|| ssl.servername(NameType::HOST_NAME)),
        )?;
        drop(queue);
        out.set("reused", ssl.session_reused())?;
        if let Some(p) = ssl.selected_alpn_protocol() {
            out.set("alpn", String::from_utf8_lossy(p).into_owned())?;
        }
        if let Some(c) = ssl.current_cipher() {
            let cipher = Object::new(ctx.clone())?;
            cipher.set("name", c.name())?;
            cipher.set("standardName", c.standard_name())?;
            cipher.set("version", c.version())?;
            out.set("cipher", cipher)?;
        }
        let result = ssl.verify_result();
        if result.as_raw() != 0 {
            out.set("error", handshake::verification(result.as_raw()))?;
            out.set("message", result.error_string())?;
        }
        if let Some(c) = ssl.certificate() {
            out.set(
                "local",
                TypedArray::new(ctx.clone(), c.to_der().map_err(fail)?)?,
            )?;
        }
        let chain = Array::new(ctx.clone())?;
        if let Some(leaf) = ssl.peer_certificate() {
            let der = leaf.to_der().map_err(fail)?;
            chain.set(0, TypedArray::new(ctx.clone(), der)?)?;
            if let Some(certs) = ssl.peer_cert_chain() {
                for c in certs {
                    if c == leaf.as_ref() {
                        continue;
                    }
                    chain.set(
                        chain.len(),
                        TypedArray::new(ctx.clone(), c.to_der().map_err(fail)?)?,
                    )?;
                }
            }
        }
        out.set("chain", chain)?;
        if let Some(verified) = ssl.verified_chain() {
            let full = Array::new(ctx.clone())?;
            for (i, cert) in verified.iter().enumerate() {
                full.set(
                    i,
                    TypedArray::new(ctx.clone(), cert.to_der().map_err(fail)?)?,
                )?;
            }
            if full.len() > 0 {
                out.set("verified", full)?;
            }
        }
        Ok(out)
    }
    fn session<'js>(&self, ctx: Ctx<'js>) -> Result<Option<TypedArray<'js, u8>>> {
        self.stream
            .ssl()
            .session()
            .map(|s| TypedArray::new(ctx.clone(), s.to_der().map_err(|e| ssl_error(&ctx, &e))?))
            .transpose()
    }
    fn finished<'js>(&self, ctx: Ctx<'js>, peer: bool) -> Result<TypedArray<'js, u8>> {
        let ssl = self.stream.ssl();
        let mut buf = vec![0; 64];
        let n = if peer {
            ssl.peer_finished(&mut buf)
        } else {
            ssl.finished(&mut buf)
        };
        buf.truncate(n);
        TypedArray::new(ctx, buf)
    }
    fn material<'js>(
        &self,
        ctx: Ctx<'js>,
        length: u32,
        label: String,
        context: Option<TypedArray<'js, u8>>,
    ) -> Result<TypedArray<'js, u8>> {
        let mut out = vec![0; length as usize];
        let extra = context.as_ref().map(|v| bytes(&ctx, v)).transpose()?;
        self.stream
            .ssl()
            .export_keying_material(&mut out, &label, extra)
            .map_err(|e| ssl_error(&ctx, &e))?;
        TypedArray::new(ctx, out)
    }
    fn resume<'js>(&self, ctx: Ctx<'js>, data: Option<TypedArray<'js, u8>>) -> Result<()> {
        if let Some(data) = data {
            let s = SslSession::from_der(bytes(&ctx, &data)?).map_err(|e| ssl_error(&ctx, &e))?;
            self.queue.lock().unwrap().resume = Some(s);
        }
        Ok(())
    }
    fn has_certificate(&self) -> bool {
        self.stream.ssl().certificate().is_some()
    }
    fn ticket<'js>(&self, ctx: Ctx<'js>) -> Result<Option<TypedArray<'js, u8>>> {
        match self.stream.ssl().session() {
            Some(s) => session_ticket(ctx, s),
            None => Ok(None),
        }
    }
    fn sigalgs(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut index = 0;
        loop {
            let mut sign = 0;
            let mut hash = 0;
            let n = unsafe {
                SSL_get_shared_sigalgs(
                    self.stream.ssl().as_ptr(),
                    index,
                    &mut sign,
                    &mut hash,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if n <= 0 {
                break;
            }
            use openssl::nid::Nid;
            let signature = match Nid::from_raw(sign) {
                Nid::RSAENCRYPTION => "RSA",
                Nid::RSASSAPSS => "RSA-PSS",
                Nid::X9_62_ID_ECPUBLICKEY => "ECDSA",
                other => other.short_name().unwrap_or("UNDEF"),
            };
            let digest = Nid::from_raw(hash).short_name().unwrap_or("UNDEF");
            out.push(format!("{signature}+{digest}"));
            index += 1;
            if index >= n {
                break;
            }
        }
        out
    }
    fn ephemeral<'js>(&self, ctx: Ctx<'js>) -> Result<Object<'js>> {
        use openssl::pkey::Id;
        let out = Object::new(ctx.clone())?;
        let group = unsafe { SSL_get0_group_name(self.stream.ssl().as_ptr()) };
        if !group.is_null() {
            let name = unsafe { std::ffi::CStr::from_ptr(group) }.to_string_lossy();
            if name.contains("MLKEM") {
                out.set("type", "TLSGroup")?;
                out.set("name", name.as_ref())?;
                return Ok(out);
            }
        }
        if let Ok(key) = self.stream.ssl().peer_tmp_key() {
            let kind = key.id();
            out.set("size", key.bits())?;
            out.set("type", if kind == Id::DH { "DH" } else { "ECDH" })?;
            if kind == Id::EC {
                if let Some(curve) = key.ec_key().ok().and_then(|k| k.group().curve_name()) {
                    out.set("name", curve.short_name().map_err(|e| ssl_error(&ctx, &e))?)?;
                }
            } else if matches!(kind, Id::X25519 | Id::X448) {
                out.set("name", if kind == Id::X25519 { "X25519" } else { "X448" })?;
            }
        }
        Ok(out)
    }
    fn disable_renegotiation(&self) {
        self.queue.lock().unwrap().disabled = true;
    }
    fn renegotiate(&mut self, ctx: Ctx<'_>, request: bool, reject: bool) -> Result<()> {
        let ssl = self.stream.ssl();
        if request {
            let mode = if reject {
                SslVerifyMode::PEER | SslVerifyMode::FAIL_IF_NO_PEER_CERT
            } else {
                SslVerifyMode::PEER
            };
            unsafe {
                ffi::SSL_set_verify(ssl.as_ptr(), mode.bits(), None);
            }
        }
        if unsafe { SSL_renegotiate(ssl.as_ptr()) } != 1 {
            return Err(ssl_error(&ctx, &openssl::error::ErrorStack::get()));
        }
        if let Err(e) = self.stream.do_handshake() {
            if e.code() != ErrorCode::WANT_READ {
                return Err(tls_error(&ctx, e));
            }
        }
        Ok(())
    }
    fn fragment(&self, size: i32) -> bool {
        const SSL_CTRL_SET_MAX_SEND_FRAGMENT: i32 = 52;
        unsafe {
            openssl_sys::SSL_ctrl(
                self.stream.ssl().as_ptr(),
                SSL_CTRL_SET_MAX_SEND_FRAGMENT,
                size.into(),
                std::ptr::null_mut(),
            ) == 1
        }
    }
}
fn tls_error(ctx: &Ctx, error: openssl::ssl::Error) -> rquickjs::Error {
    match error.ssl_error() {
        Some(stack) => ssl_error(ctx, stack),
        None => Exception::throw_message(ctx, &error.to_string()),
    }
}
pub(super) fn install(tls: &Object) -> Result<()> {
    tls.set("_open", js_open)
}
