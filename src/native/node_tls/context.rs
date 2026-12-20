use super::{handshake, ssl_error, RefCell, State};
use foreign_types::{ForeignType, ForeignTypeRef};
use openssl::{
    dh::Dh,
    pkey::PKey,
    ssl::{SslContext, SslContextBuilder, SslMethod, SslOptions, SslSessionCacheMode, SslVersion},
    x509::{verify::X509VerifyFlags, X509Crl, X509},
};
use openssl_sys as ffi;
use rquickjs::{Class, Ctx, Exception, Object, Result};
use std::ffi::CStr;
unsafe extern "C" {
    fn X509_STORE_add_crl(store: *mut ffi::X509_STORE, crl: *mut ffi::X509_CRL) -> i32;
    fn SSL_CTX_set_timeout(ctx: *mut ffi::SSL_CTX, timeout: std::ffi::c_long) -> std::ffi::c_long;
}
#[rquickjs::class]
#[derive(Clone)]
pub(super) struct Context {
    #[cfg(nanojs_cert_comp)]
    pub compression: Vec<i32>,
    pub inner: SslContext,
}
native_state!(Context);
#[rquickjs::methods]
impl Context {
    fn enable_ticket_callback(&self, ctx: Ctx<'_>) -> Result<()> {
        super::tickets::enable(&ctx, &self.inner)
    }
    fn issuer<'js>(&self, ctx: Ctx<'js>) -> Result<Option<rquickjs::TypedArray<'js, u8>>> {
        let Some(leaf) = self.inner.certificate() else {
            return Ok(None);
        };
        let roots = self.inner.cert_store().all_certificates();
        let issuer = roots
            .iter()
            .find(|cert| cert.issued(leaf) == openssl::x509::X509VerifyResult::OK);
        issuer
            .map(|cert| {
                rquickjs::TypedArray::new(
                    ctx.clone(),
                    cert.to_der().map_err(|e| ssl_error(&ctx, &e))?,
                )
            })
            .transpose()
    }
    fn tickets<'js>(&self, ctx: Ctx<'js>, key: rquickjs::TypedArray<'js, u8>) -> Result<()> {
        const SET_TICKET_KEYS: i32 = 59;
        let input = unsafe { key.as_bytes() }
            .filter(|v| v.len() == 48)
            .ok_or_else(|| Exception::throw_type(&ctx, "Expected 48 ticket key bytes"))?;
        // OpenSSL 3 uses 32-byte HMAC and AES keys; Node supplies 16 bytes of each.
        let mut keys = [0u8; 80];
        keys[..16].copy_from_slice(&input[..16]);
        keys[16..48].copy_from_slice(&openssl::sha::sha256(&input[16..32]));
        keys[48..].copy_from_slice(&openssl::sha::sha256(&input[32..]));
        if unsafe {
            ffi::SSL_CTX_ctrl(
                self.inner.as_ptr(),
                SET_TICKET_KEYS,
                keys.len() as _,
                keys.as_mut_ptr().cast(),
            )
        } != 1
        {
            return Err(ssl_error(&ctx, &openssl::error::ErrorStack::get()));
        }
        Ok(())
    }
}
pub(super) fn version(name: &str) -> SslVersion {
    match name {
        "TLSv1" => SslVersion::TLS1,
        "TLSv1.1" => SslVersion::TLS1_1,
        "TLSv1.2" => SslVersion::TLS1_2,
        _ => SslVersion::TLS1_3,
    }
}
#[rquickjs::function]
fn create<'js>(ctx: Ctx<'js>, options: Object<'js>) -> Result<Class<'js, Context>> {
    let fail = |e| ssl_error(&ctx, &e);
    let mut ssl = SslContextBuilder::new(SslMethod::tls()).map_err(fail)?;
    let compression: Vec<String> = options.get("certificateCompression")?;
    let min: String = options.get("minVersion")?;
    let max: String = options.get("maxVersion")?;
    ssl.set_min_proto_version(Some(version(&min)))
        .map_err(fail)?;
    ssl.set_max_proto_version(Some(version(&max)))
        .map_err(fail)?;
    let bits: f64 = options.get("secureOptions")?;
    ssl.set_options(SslOptions::NO_COMPRESSION | SslOptions::from_bits_truncate(bits as u64 as _));
    let legacy: String = options.get("legacy")?;
    let modern: String = options.get("modern")?;
    if !modern.is_empty() {
        ssl.set_ciphersuites(&modern).map_err(fail)?;
    }
    if !legacy.is_empty() {
        ssl.set_cipher_list(&legacy).map_err(fail)?;
    } else if !modern.is_empty() {
        ssl.set_min_proto_version(Some(SslVersion::TLS1_3))
            .map_err(fail)?;
    }
    if let Some(value) = options.get::<_, Option<String>>("sigalgs")? {
        ssl.set_sigalgs_list(&value).map_err(fail)?;
    }
    if let Some(value) = options.get::<_, Option<String>>("ecdhCurve")? {
        if value != "auto" {
            ssl.set_groups_list(&value).map_err(fail)?;
        }
    }
    if let Some(value) = options.get::<_, Option<String>>("dhparam")? {
        if value == "auto" {
            unsafe {
                ffi::SSL_CTX_set_dh_auto(ssl.as_ptr(), 1);
            }
        } else if value.contains("-----BEGIN DH PARAMETERS-----") {
            let params = Dh::params_from_pem(value.as_bytes()).map_err(fail)?;
            ssl.set_tmp_dh(&params).map_err(fail)?;
        }
    }
    if let Some(value) = options.get::<_, Option<i32>>("sessionTimeout")? {
        unsafe {
            SSL_CTX_set_timeout(ssl.as_ptr(), value.into());
        }
    }
    if let Some(session_id) = options.get::<_, Option<String>>("sessionIdContext")? {
        ssl.set_session_id_context(session_id.as_bytes())
            .map_err(fail)?;
    }
    let ca: Option<String> = options.get("ca")?;
    if let Some(pem) = ca {
        if !pem.is_empty() {
            let certs = X509::stack_from_pem(pem.as_bytes()).map_err(fail)?;
            for cert in certs {
                ssl.add_client_ca(&cert).map_err(fail)?;
                ssl.cert_store_mut().add_cert(cert).map_err(fail)?;
            }
        }
    } else {
        let state = super::super::state::<RefCell<State>>(&ctx);
        for cert in state.borrow().ca.certificates() {
            ssl.cert_store_mut()
                .add_cert(X509::from_der(cert.as_ref()).map_err(fail)?)
                .map_err(fail)?;
        }
    }
    if options.get::<_, bool>("partial")? {
        ssl.cert_store_mut()
            .set_flags(X509VerifyFlags::PARTIAL_CHAIN)
            .map_err(fail)?;
    }
    for value in options.get::<_, Vec<String>>("crls")? {
        let crl = X509Crl::from_pem(value.as_bytes())
            .map_err(|_| Exception::throw_message(&ctx, "Failed to parse CRL"))?;
        if unsafe { X509_STORE_add_crl(ssl.cert_store_mut().as_ptr(), crl.as_ptr()) } != 1 {
            return Err(fail(openssl::error::ErrorStack::get()));
        }
        ssl.cert_store_mut()
            .set_flags(X509VerifyFlags::CRL_CHECK | X509VerifyFlags::CRL_CHECK_ALL)
            .map_err(fail)?;
    }
    let keys: Vec<String> = options.get("keys")?;
    let certs: Vec<String> = options.get("certs")?;
    // OpenSSL selects a credential slot by key type, independent of array order.
    for pem in &certs {
        let mut chain = X509::stack_from_pem(pem.as_bytes())
            .map_err(fail)?
            .into_iter();
        let leaf = chain
            .next()
            .ok_or_else(|| Exception::throw_message(&ctx, "No certificate found"))?;
        ssl.set_certificate(&leaf).map_err(fail)?;
        for ca in chain {
            const SSL_CTRL_CHAIN_CERT: i32 = 89;
            // SSL_CTX_add1_chain_cert retains the issuer for this credential only.
            if unsafe {
                ffi::SSL_CTX_ctrl(ssl.as_ptr(), SSL_CTRL_CHAIN_CERT, 1, ca.as_ptr().cast())
            } != 1
            {
                return Err(fail(openssl::error::ErrorStack::get()));
            }
        }
    }
    for pem in keys {
        let key = PKey::private_key_from_pem_passphrase(pem.as_bytes(), b"").map_err(fail)?;
        ssl.set_private_key(&key).map_err(fail)?;
        if !certs.is_empty() {
            ssl.check_private_key().map_err(fail)?;
        }
    }
    ssl.set_session_cache_mode(SslSessionCacheMode::BOTH | SslSessionCacheMode::NO_INTERNAL_STORE);
    handshake::configure(&mut ssl).map_err(fail)?;
    let _ids = configure_compression(&ctx, &mut ssl, &compression)?;
    #[cfg(nanojs_cert_comp)]
    if !_ids.is_empty() && !certs.is_empty() {
        unsafe extern "C" {
            fn SSL_CTX_compress_certs(ctx: *mut ffi::SSL_CTX, alg: i32) -> i32;
        }
        // Preferences alone only negotiate reception. Cache the finished
        // credential chains for all configured algorithms before SSL_new.
        if unsafe { SSL_CTX_compress_certs(ssl.as_ptr(), 0) } != 1 {
            let errors = openssl::error::ErrorStack::get();
            // OpenSSL also returns zero when compression saves no space.
            if !errors.errors().is_empty() {
                return Err(fail(errors));
            }
        }
    }
    Class::instance(
        ctx,
        Context {
            inner: ssl.build(),
            #[cfg(nanojs_cert_comp)]
            compression: _ids,
        },
    )
}
unsafe extern "C" {
    fn SSL_CTX_get_ciphers(ctx: *const ffi::SSL_CTX) -> *const ffi::OPENSSL_STACK;
}
#[rquickjs::function]
fn cipher_suites(ctx: Ctx<'_>) -> Result<Vec<String>> {
    let fail = |e: openssl::error::ErrorStack| Exception::throw_message(&ctx, &e.to_string());
    let mut builder = SslContextBuilder::new(SslMethod::tls()).map_err(fail)?;
    builder.set_ciphersuites("TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:TLS_AES_128_CCM_SHA256:TLS_AES_128_CCM_8_SHA256").map_err(fail)?;
    let ssl = builder.build();
    // The stack and cipher names are owned by the live SSL_CTX.
    unsafe {
        let stack = SSL_CTX_get_ciphers(ssl.as_ptr());
        Ok((0..ffi::OPENSSL_sk_num(stack))
            .map(|i| {
                let cipher = ffi::OPENSSL_sk_value(stack, i).cast();
                CStr::from_ptr(ffi::SSL_CIPHER_get_name(cipher))
                    .to_string_lossy()
                    .into_owned()
            })
            .collect())
    }
}
// RFC 8879 CertificateCompressionAlgorithm identifiers.
const COMPRESSION: [(&str, i32); 3] = [("zlib", 1), ("brotli", 2), ("zstd", 3)];

fn set_preferences(ssl: &mut SslContextBuilder, ids: &mut [i32]) -> bool {
    #[cfg(nanojs_cert_comp)]
    {
        unsafe extern "C" {
            fn SSL_CTX_set1_cert_comp_preference(
                ctx: *mut ffi::SSL_CTX,
                algs: *mut i32,
                len: usize,
            ) -> i32;
        }
        // SAFETY: OpenSSL copies this array into the live context. The
        // length counts integers. Only RFC 8879 identifiers reach this call.
        unsafe { SSL_CTX_set1_cert_comp_preference(ssl.as_ptr(), ids.as_mut_ptr(), ids.len()) == 1 }
    }
    #[cfg(not(nanojs_cert_comp))]
    {
        let _ = (ssl, ids);
        false
    }
}

#[rquickjs::function]
fn compression_algorithms(ctx: Ctx<'_>) -> Result<Vec<String>> {
    let mut ssl = SslContextBuilder::new(SslMethod::tls()).map_err(|e| ssl_error(&ctx, &e))?;
    // OpenSSL ignores unavailable algorithms in mixed lists. Probe singly.
    Ok(COMPRESSION
        .into_iter()
        .filter_map(|(name, id)| set_preferences(&mut ssl, &mut [id]).then(|| name.to_owned()))
        .collect())
}

#[cfg(nanojs_cert_comp)]
const NO_CERT_COMPRESSION: u64 = (1u64 << 32) | (1u64 << 33);

#[cfg(nanojs_cert_comp)]
pub(super) fn select_compression(
    ssl: &mut openssl::ssl::SslRef,
    ids: &mut [i32],
) -> std::result::Result<(), openssl::error::ErrorStack> {
    unsafe extern "C" {
        fn SSL_clear_options(ssl: *mut ffi::SSL, options: u64) -> u64;
        fn SSL_set1_cert_comp_preference(ssl: *mut ffi::SSL, algs: *mut i32, len: usize) -> i32;
    }
    // SSL_set_SSL_CTX changes credentials but leaves per-connection
    // options and the list copied at SSL_new in place.
    unsafe {
        if ids.is_empty() {
            super::wire::SSL_set_options(ssl.as_ptr(), NO_CERT_COMPRESSION);
        } else {
            SSL_clear_options(ssl.as_ptr(), NO_CERT_COMPRESSION);
            if SSL_set1_cert_comp_preference(ssl.as_ptr(), ids.as_mut_ptr(), ids.len()) != 1 {
                return Err(openssl::error::ErrorStack::get());
            }
        }
    }
    Ok(())
}

fn configure_compression(
    ctx: &Ctx,
    ssl: &mut SslContextBuilder,
    names: &[String],
) -> Result<Vec<i32>> {
    #[cfg(nanojs_cert_comp)]
    {
        // These SSL options control certificate compression independently
        // of the TLS record compression option.
        let disabled = SslOptions::from_bits_retain(NO_CERT_COMPRESSION);
        if names.is_empty() {
            ssl.set_options(disabled);
        } else {
            ssl.clear_options(disabled);
        }
    }
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let mut ids = Vec::new();
    for name in names {
        let Some((_, id)) = COMPRESSION.iter().find(|(n, _)| *n == name) else {
            return Err(Exception::throw_type(
                ctx,
                "Invalid certificate compression algorithm",
            ));
        };
        if !set_preferences(ssl, &mut [*id]) {
            return Err(Exception::throw_message(
                ctx,
                "Certificate compression algorithm unavailable",
            ));
        }
        ids.push(*id);
    }
    if !set_preferences(ssl, &mut ids) {
        return Err(Exception::throw_message(
            ctx,
            "Cannot configure certificate compression",
        ));
    }
    Ok(ids)
}

pub(super) fn install(tls: &Object) -> Result<()> {
    tls.set("_compressionAlgorithms", js_compression_algorithms)?;
    tls.set("_createContext", js_create)?;
    tls.set("_cipherSuites", js_cipher_suites)
}
