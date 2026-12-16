//! Node streams drive TLS records. OpenSSL retains only native connection state.
use rquickjs::{Ctx, Exception, Object, Result};
use std::cell::RefCell;
macro_rules! native_state {
    ($ty:ty) => {
        impl<'js> rquickjs::class::Trace<'js> for $ty {
            fn trace<'a>(&self, _: rquickjs::class::Tracer<'a, 'js>) {}
        }
        unsafe impl<'js> rquickjs::JsLifetime<'js> for $ty {
            type Changed<'to> = Self;
        }
    };
}

pub(crate) mod ca;
mod context;
mod handshake;
mod psk;
mod tickets;
mod wire;
#[derive(Default)]
struct State {
    ca: ca::Authorities,
}
pub(crate) fn initialize(ctx: &Ctx) {
    let _ = rustls::crypto::ring::default_provider().install_default();
    super::state::<RefCell<State>>(ctx).borrow_mut().ca = ca::Authorities::new(ctx);
}
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let tls = Object::new(ctx.clone())?;
    ca::install(&tls)?;
    context::install(&tls)?;
    wire::install(&tls)?;
    tls.set("_canonicalIp", js_canonical_ip)?;
    tls.set("_certificateCompression", js_certificate_compression)?;
    Ok(tls)
}

#[rquickjs::function]
pub fn canonical_ip(name: String) -> Option<String> {
    name.parse::<std::net::IpAddr>()
        .ok()
        .map(|ip| ip.to_string())
}

fn ssl_error(ctx: &Ctx, errors: &openssl::error::ErrorStack) -> rquickjs::Error {
    let Some(e) = errors
        .errors()
        .iter()
        .find(|e| e.library() == Some("SSL routines"))
        .or_else(|| errors.errors().first())
    else {
        return Exception::throw_message(ctx, "TLS operation failed");
    };
    let reason = e.reason().unwrap_or("unknown");
    let library = e.library().unwrap_or("SSL routines");
    let prefix = match library {
        "SSL routines" => "ERR_SSL_",
        "PEM routines" => "ERR_OSSL_PEM_",
        "x509 certificate routines" => "ERR_OSSL_X509_",
        _ => "ERR_OSSL_",
    };
    let code = format!("{prefix}{}", reason.replace(' ', "_").to_uppercase());
    let Ok(error) = Exception::from_message(
        ctx.clone(),
        &format!("error:{:08X}:{library}::{reason}", e.code()),
    ) else {
        return rquickjs::Error::Exception;
    };
    let obj = error.as_object();
    if let Err(e) = obj
        .set("code", code)
        .and_then(|_| obj.set("library", library))
        .and_then(|_| obj.set("reason", reason))
    {
        return e;
    }
    error.throw()
}
#[rquickjs::function]
pub fn certificate_compression() -> Vec<String> {
    rustls::compress::default_cert_compressors()
        .iter()
        .map(|c| format!("{:?}", c.algorithm()).to_lowercase())
        .collect()
}
