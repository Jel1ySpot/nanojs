use super::crypto_error;
use foreign_types::ForeignType;
use openssl::{error::ErrorStack, x509::X509};
use openssl_sys as ffi;
use rquickjs::{Ctx, Object, Result, TypedArray};
use std::ffi::{CStr, CString};

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn check_name<'js>(
    ctx: Ctx<'js>,
    raw: TypedArray<'js, u8>,
    kind: String,
    name: String,
    subject: String,
    wildcards: bool,
    partial: bool,
    multi: bool,
    single: bool,
) -> Result<Option<String>> {
    let invalid = || crypto_error(&ctx, "ERR_INVALID_ARG_VALUE", "Invalid name");
    let failure = |e: ErrorStack| crypto_error(&ctx, "ERR_CRYPTO_OPERATION_FAILED", &e.to_string());
    // Decode before executing any JS that could detach the view.
    let cert = X509::from_der(unsafe { raw.as_bytes() }.ok_or_else(invalid)?).map_err(failure)?;
    let mut flags = match subject.as_str() {
        "always" => ffi::X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT,
        "never" => ffi::X509_CHECK_FLAG_NEVER_CHECK_SUBJECT,
        _ => 0,
    };
    if !wildcards {
        flags |= ffi::X509_CHECK_FLAG_NO_WILDCARDS;
    }
    if !partial {
        flags |= ffi::X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS;
    }
    if multi {
        flags |= ffi::X509_CHECK_FLAG_MULTI_LABEL_WILDCARDS;
    }
    if single {
        flags |= ffi::X509_CHECK_FLAG_SINGLE_LABEL_SUBDOMAINS;
    }
    let mut peer = std::ptr::null_mut();
    // OpenSSL borrows the input and allocates peer only on a successful host match.
    let result = unsafe {
        match kind.as_str() {
            "name" => ffi::X509_check_host(
                cert.as_ptr(),
                name.as_ptr().cast(),
                name.len(),
                flags,
                &mut peer,
            ),
            "email" => {
                ffi::X509_check_email(cert.as_ptr(), name.as_ptr().cast(), name.len(), flags)
            }
            "ip" => {
                let ip = CString::new(name.as_bytes()).map_err(|_| invalid())?;
                ffi::X509_check_ip_asc(cert.as_ptr(), ip.as_ptr(), flags)
            }
            _ => return Err(invalid()),
        }
    };
    match result {
        1 if !peer.is_null() => {
            // Copy the NUL-terminated match before releasing OpenSSL's allocation.
            let host = unsafe { CStr::from_ptr(peer) }
                .to_string_lossy()
                .into_owned();
            unsafe { ffi::OPENSSL_free(peer.cast()) };
            Ok(Some(host))
        }
        1 => Ok(Some(name)),
        0 => Ok(None),
        -2 => Err(invalid()),
        _ => Err(failure(ErrorStack::get())),
    }
}
pub(super) fn install(crypto: &Object) -> Result<()> {
    crypto.set("checkCertificateName", js_check_name)
}
