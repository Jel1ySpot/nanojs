use foreign_types::ForeignTypeRef;
use openssl::{
    ex_data::Index,
    ssl::{AlpnError, ClientHelloResponse, Ssl, SslContextBuilder, SslRef, SslSession},
};
use openssl_sys as ffi;
use std::sync::{Arc, LazyLock, Mutex};
unsafe extern "C" {
    fn SSL_SESSION_set1_hostname(
        session: *mut ffi::SSL_SESSION,
        name: *const std::ffi::c_char,
    ) -> i32;
    fn SSL_SESSION_get0_id_context(session: *const ffi::SSL_SESSION, len: *mut u32) -> *const u8;
    fn SSL_CTX_set_session_ticket_cb(
        ctx: *mut ffi::SSL_CTX,
        generate: Option<unsafe extern "C" fn(*mut ffi::SSL, *mut std::ffi::c_void) -> i32>,
        decrypt: unsafe extern "C" fn(
            *mut ffi::SSL,
            *mut ffi::SSL_SESSION,
            *const u8,
            usize,
            i32,
            *mut std::ffi::c_void,
        ) -> i32,
        arg: *mut std::ffi::c_void,
    ) -> i32;
    fn SSL_set_session_id_context(ssl: *mut ffi::SSL, context: *const u8, len: u32) -> i32;
}
#[derive(Default)]
pub(super) struct Events {
    pub pause: bool,
    pub scope: Vec<u8>,
    pub hello_seen: bool,
    pub disabled: bool,
    pub reneg_limit: u32,
    pub reneg_window: std::time::Duration,
    pub last_handshake: Option<std::time::Instant>,
    pub reneg_count: u32,
    pub limit_exceeded: bool,
    pub rejected: bool,
    pub session_id: Vec<u8>,
    pub new_session: bool,
    pub custom_ticket: bool,
    pub resume: Option<SslSession>,
    pub context: Option<super::context::Context>,
    pub alpn: Vec<Vec<u8>>,
    pub sessions: Vec<SslSession>,
    pub logs: Option<Vec<String>>,
    pub name: Option<String>,
    pub offered: Vec<String>,
    pub ocsp_requested: bool,
    pub ocsp: Option<Vec<u8>>,
}
pub(super) type Queue = Arc<Mutex<Events>>;
pub(super) static EVENTS: LazyLock<Index<Ssl, Queue>> =
    LazyLock::new(|| Ssl::new_ex_index().expect("TLS connection state"));
fn extension(ssl: &SslRef, kind: u32) -> Option<&[u8]> {
    let mut data = std::ptr::null();
    let mut len = 0;
    // The extension is owned by OpenSSL only during the ClientHello callback.
    unsafe {
        if ffi::SSL_client_hello_get0_ext(ssl.as_ptr(), kind, &mut data, &mut len) != 1
            || data.is_null()
        {
            return None;
        }
        Some(std::slice::from_raw_parts(data, len))
    }
}
fn protocols(mut offered: &[u8]) -> impl Iterator<Item = &[u8]> {
    std::iter::from_fn(move || {
        let (&len, rest) = offered.split_first()?;
        let (protocol, tail) = rest.split_at_checked(len as usize)?;
        offered = tail;
        Some(protocol)
    })
}
unsafe extern "C" fn generate_ticket(ssl: *mut ffi::SSL, _: *mut std::ffi::c_void) -> i32 {
    let connection = unsafe { SslRef::from_ptr(ssl) };
    let Some(name) = connection.servername(openssl::ssl::NameType::HOST_NAME) else {
        return 1;
    };
    let Ok(name) = std::ffi::CString::new(name) else {
        return 0;
    };
    let session = unsafe { ffi::SSL_get_session(ssl) };
    if session.is_null() {
        return 0;
    }
    unsafe { SSL_SESSION_set1_hostname(session, name.as_ptr()) }
}
// Reuse accepted tickets without issuing a replacement on every resumption.
unsafe extern "C" fn decrypt_ticket(
    ssl: *mut ffi::SSL,
    session: *mut ffi::SSL_SESSION,
    _: *const u8,
    _: usize,
    status: i32,
    _: *mut std::ffi::c_void,
) -> i32 {
    const SUCCESS: i32 = 5;
    const SUCCESS_RENEW: i32 = 6;
    const USE: i32 = 3;
    const IGNORE_RENEW: i32 = 2;
    if !matches!(status, SUCCESS | SUCCESS_RENEW) || session.is_null() {
        return IGNORE_RENEW;
    }
    // Reject a mismatched ticket before OpenSSL selects it over an external PSK.
    let Some(queue) = unsafe { SslRef::from_ptr(ssl) }.ex_data(*EVENTS) else {
        return IGNORE_RENEW;
    };
    let Ok(events) = queue.lock() else {
        return IGNORE_RENEW;
    };
    let mut len = 0;
    let id = unsafe { SSL_SESSION_get0_id_context(session, &mut len) };
    if id.is_null()
        || len != 32
        || unsafe { std::slice::from_raw_parts(id, len as usize) }
            != openssl::sha::sha256(&events.scope)
    {
        return IGNORE_RENEW;
    }
    const USE_RENEW: i32 = 4;
    if events.custom_ticket && status == SUCCESS_RENEW {
        USE_RENEW
    } else {
        USE
    }
}
pub(super) fn configure(builder: &mut SslContextBuilder) -> Result<(), openssl::error::ErrorStack> {
    if unsafe {
        SSL_CTX_set_session_ticket_cb(
            builder.as_ptr(),
            Some(generate_ticket),
            decrypt_ticket,
            std::ptr::null_mut(),
        )
    } != 1
    {
        return Err(openssl::error::ErrorStack::get());
    }
    builder.set_status_callback(|ssl| {
        if !ssl.is_server() {
            return Ok(true);
        }
        let response = ssl.ex_data(*EVENTS).unwrap().lock().unwrap().ocsp.take();
        if let Some(response) = response {
            ssl.set_ocsp_status(&response)?;
            Ok(true)
        } else {
            Ok(false)
        }
    })?;
    builder.set_client_hello_callback(|ssl, _| {
        let queue = ssl.ex_data(*EVENTS).unwrap().clone();
        let mut events = queue.lock().unwrap();
        if !events.hello_seen {
            events.hello_seen = true;
            let sni = extension(ssl, 0)
                .filter(|s| s.len() >= 5 && s[2] == 0)
                .and_then(|s| s.get(5..5 + u16::from_be_bytes([s[3], s[4]]) as usize))
                .unwrap_or_default();
            events.name = std::str::from_utf8(sni)
                .ok()
                .filter(|name| !name.is_empty())
                .map(str::to_owned);
            events.scope.extend_from_slice(sni);
        } else if events.last_handshake.is_some()
            && ssl.version2() == Some(openssl::ssl::SslVersion::TLS1_2)
        {
            if events
                .last_handshake
                .is_some_and(|at| at.elapsed() > events.reneg_window)
            {
                events.reneg_count = 0;
            }
            events.reneg_count = events.reneg_count.saturating_add(1);
            events.limit_exceeded = events.reneg_count > events.reneg_limit;
            if events.disabled || events.limit_exceeded {
                events.rejected = true;
                return Err(openssl::error::ErrorStack::get());
            }
        }
        if events.pause {
            events.pause = false;
            events.ocsp_requested = extension(ssl, 5).is_some_and(|v| v.first() == Some(&1));
            events.session_id = ssl.client_hello_session_id().unwrap_or_default().to_vec();
            if let Some(list) = extension(ssl, 16).and_then(|e| e.get(2..)) {
                events.offered = protocols(list)
                    .map(|p| String::from_utf8_lossy(p).into_owned())
                    .collect();
            }
            return Ok(ClientHelloResponse::RETRY);
        }
        events.last_handshake = Some(std::time::Instant::now());
        if let Some(selected) = events.context.take() {
            let context = selected.inner;
            if context.certificate().is_some() {
                ssl.set_ssl_context(&context)?;
                #[cfg(nanojs_cert_comp)]
                super::context::select_compression(ssl, &mut { selected.compression })?;
            }
            // SSL_set1_verify_cert_store retains its own reference to the selected store.
            if unsafe {
                ffi::SSL_ctrl(
                    ssl.as_ptr(),
                    ffi::SSL_CTRL_SET_VERIFY_CERT_STORE,
                    1,
                    context.cert_store().as_ptr().cast(),
                )
            } != 1
            {
                return Err(openssl::error::ErrorStack::get());
            }
        }
        // Bind even raw tickets to the SNI received before session lookup.
        let scope = openssl::sha::sha256(&events.scope);
        if unsafe { SSL_set_session_id_context(ssl.as_ptr(), scope.as_ptr(), scope.len() as u32) }
            != 1
        {
            return Err(openssl::error::ErrorStack::get());
        }
        Ok(ClientHelloResponse::SUCCESS)
    });
    builder.set_alpn_select_callback(|ssl, offered| {
        let events = ssl.ex_data(*EVENTS).unwrap().lock().unwrap();
        if events.alpn.is_empty() {
            return Err(AlpnError::NOACK);
        }
        for selected in &events.alpn {
            if let Some(value) = protocols(offered).find(|v| *v == selected.as_slice()) {
                return Ok(value);
            }
        }
        Err(AlpnError::ALERT_FATAL)
    });
    // Deserialized sessions are detached from the cache that issued them.
    unsafe {
        builder.set_get_session_callback(|ssl, id| {
            ssl.ex_data(*EVENTS)?
                .lock()
                .ok()?
                .resume
                .take()
                .filter(|s| s.id() == id)
        });
    }
    builder.set_new_session_callback(|ssl, session| {
        if !ssl.is_server() || ssl.ex_data(*EVENTS).unwrap().lock().unwrap().new_session {
            ssl.ex_data(*EVENTS)
                .unwrap()
                .lock()
                .unwrap()
                .sessions
                .push(session);
        }
    });
    builder.set_keylog_callback(|ssl, line| {
        if let Some(lines) = &mut ssl.ex_data(*EVENTS).unwrap().lock().unwrap().logs {
            lines.push(format!("{line}\n"));
        }
    });
    Ok(())
}
pub(super) fn verification(code: i32) -> &'static str {
    match code {
        ffi::X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT => "UNABLE_TO_GET_ISSUER_CERT",
        ffi::X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT => "DEPTH_ZERO_SELF_SIGNED_CERT",
        ffi::X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN => "SELF_SIGNED_CERT_IN_CHAIN",
        ffi::X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY => "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
        ffi::X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE => "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        ffi::X509_V_ERR_CERT_HAS_EXPIRED => "CERT_HAS_EXPIRED",
        ffi::X509_V_ERR_CERT_NOT_YET_VALID => "CERT_NOT_YET_VALID",
        ffi::X509_V_ERR_CERT_REVOKED => "CERT_REVOKED",
        ffi::X509_V_ERR_INVALID_PURPOSE => "INVALID_PURPOSE",
        ffi::X509_V_ERR_UNABLE_TO_GET_CRL => "UNABLE_TO_GET_CRL",
        ffi::X509_V_ERR_CERT_SIGNATURE_FAILURE => "CERT_SIGNATURE_FAILURE",
        _ => "ERR_TLS_CERT_INVALID",
    }
}
