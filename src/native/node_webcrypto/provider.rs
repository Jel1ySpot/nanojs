use super::crypto_error;
use foreign_types::{ForeignType, ForeignTypeRef};
use openssl::{
    error::ErrorStack,
    hash::MessageDigest,
    pkey::{HasPublic, Id, KeyType, PKey, PKeyRef, Private, Public},
    pkey_ctx::PkeyCtx,
};
use openssl_sys as ffi;
use rquickjs::{Ctx, Object, TypedArray};
use std::{
    ffi::{c_char, c_int, CStr, CString},
    ptr,
};

type Ssl<T> = std::result::Result<T, ErrorStack>;
unsafe extern "C" {
    fn OSSL_PARAM_construct_utf8_string(
        key: *const c_char,
        buf: *mut c_char,
        len: usize,
    ) -> ffi::OSSL_PARAM;
    fn EVP_PKEY_get0_type_name(key: *const ffi::EVP_PKEY) -> *const c_char;
    fn EVP_PKEY_CTX_set_kem_op(ctx: *mut ffi::EVP_PKEY_CTX, operation: *const c_char) -> c_int;
    fn EVP_PKEY_CTX_set_rsa_pss_keygen_md(
        ctx: *mut ffi::EVP_PKEY_CTX,
        digest: *const ffi::EVP_MD,
    ) -> c_int;
    fn EVP_PKEY_CTX_set_rsa_pss_keygen_mgf1_md(
        ctx: *mut ffi::EVP_PKEY_CTX,
        digest: *const ffi::EVP_MD,
    ) -> c_int;
    fn EVP_PKEY_CTX_set_rsa_pss_keygen_saltlen(ctx: *mut ffi::EVP_PKEY_CTX, length: c_int)
        -> c_int;
}
fn check(status: c_int) -> Ssl<()> {
    if status > 0 {
        Ok(())
    } else {
        Err(ErrorStack::get())
    }
}
pub(super) fn name<T: HasPublic>(key: &PKeyRef<T>) -> String {
    unsafe {
        let name = EVP_PKEY_get0_type_name(key.as_ptr());
        if name.is_null() {
            return String::new();
        }
        CStr::from_ptr(name).to_string_lossy().to_ascii_lowercase()
    }
}
pub(super) fn seeded(name: &str) -> Option<KeyType> {
    match name {
        "ml-dsa-44" => Some(KeyType::ML_DSA_44),
        "ml-dsa-65" => Some(KeyType::ML_DSA_65),
        "ml-dsa-87" => Some(KeyType::ML_DSA_87),
        "ml-kem-512" => Some(KeyType::ML_KEM_512),
        "ml-kem-768" => Some(KeyType::ML_KEM_768),
        "ml-kem-1024" => Some(KeyType::ML_KEM_1024),
        _ => None,
    }
}
pub(super) fn is_pq(name: &str) -> bool {
    seeded(name).is_some() || name.starts_with("slh-dsa-")
}
pub(super) fn seed(key: &PKeyRef<Private>) -> Ssl<Vec<u8>> {
    let mut out = vec![0; 64];
    let len = key.seed_into(&mut out)?;
    out.truncate(len);
    Ok(out)
}
fn algorithm(kind: &str) -> Ssl<CString> {
    CString::new(kind).map_err(|_| ErrorStack::get())
}
pub(super) fn generate(kind: &str) -> Ssl<PKey<Private>> {
    let name = algorithm(kind)?;
    openssl::init();
    unsafe {
        let raw = ffi::EVP_PKEY_CTX_new_from_name(ptr::null_mut(), name.as_ptr(), ptr::null());
        if raw.is_null() {
            return Err(ErrorStack::get());
        }
        let ctx = PkeyCtx::<Private>::from_ptr(raw);
        check(ffi::EVP_PKEY_keygen_init(ctx.as_ptr()))?;
        let mut key = ptr::null_mut();
        check(ffi::EVP_PKEY_generate(ctx.as_ptr(), &mut key))?;
        Ok(PKey::from_ptr(key))
    }
}
pub(super) fn raw_public(kind: &str, data: &[u8]) -> Ssl<PKey<Public>> {
    let name = algorithm(kind)?;
    unsafe {
        let key = ffi::EVP_PKEY_new_raw_public_key_ex(
            ptr::null_mut(),
            name.as_ptr(),
            ptr::null(),
            data.as_ptr(),
            data.len(),
        );
        if key.is_null() {
            return Err(ErrorStack::get());
        }
        Ok(PKey::from_ptr(key))
    }
}
pub(super) fn raw_private(kind: &str, data: &[u8]) -> Ssl<PKey<Private>> {
    if let Some(key_type) = seeded(kind) {
        return PKey::private_key_from_seed(None, key_type, None, data);
    }
    let name = algorithm(kind)?;
    unsafe {
        let key = ffi::EVP_PKEY_new_raw_private_key_ex(
            ptr::null_mut(),
            name.as_ptr(),
            ptr::null(),
            data.as_ptr(),
            data.len(),
        );
        if key.is_null() {
            return Err(ErrorStack::get());
        }
        Ok(PKey::from_ptr(key))
    }
}
pub(super) fn configure_pss(
    ctx: &PkeyCtx<()>,
    hash: Option<&str>,
    mgf: Option<&str>,
    salt: Option<i32>,
) -> Ssl<()> {
    let md = |name: &str| MessageDigest::from_name(name).ok_or_else(ErrorStack::get);
    let digest = hash.map(md).transpose()?;
    unsafe {
        if let Some(digest) = digest {
            check(EVP_PKEY_CTX_set_rsa_pss_keygen_md(
                ctx.as_ptr(),
                digest.as_ptr(),
            ))?;
        }
        if let Some(mgf) = mgf.or(hash) {
            check(EVP_PKEY_CTX_set_rsa_pss_keygen_mgf1_md(
                ctx.as_ptr(),
                md(mgf)?.as_ptr(),
            ))?;
        }
        if let Some(length) = salt.or_else(|| digest.map(|d| d.size() as i32)) {
            check(EVP_PKEY_CTX_set_rsa_pss_keygen_saltlen(
                ctx.as_ptr(),
                length,
            ))?;
        }
    }
    Ok(())
}
pub(super) fn pss_details<T: HasPublic>(key: &PKeyRef<T>, out: &Object) -> rquickjs::Result<()> {
    let mut salt = 0;
    if unsafe { ffi::EVP_PKEY_get_int_param(key.as_ptr(), c"saltlen".as_ptr(), &mut salt) } != 1
        || salt < 0
    {
        return Ok(());
    }
    out.set("saltLength", salt)?;
    for (param, field) in [
        (c"digest", "hashAlgorithm"),
        (c"mgf1-digest", "mgf1HashAlgorithm"),
    ] {
        let mut buffer = [0i8; 80];
        let mut len = 0;
        let status = unsafe {
            ffi::EVP_PKEY_get_utf8_string_param(
                key.as_ptr(),
                param.as_ptr(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                &mut len,
            )
        };
        let value = if status == 1 {
            unsafe { CStr::from_ptr(buffer.as_ptr().cast()) }
                .to_string_lossy()
                .to_ascii_lowercase()
                .replace("sha2-", "sha")
        } else {
            "sha1".to_string()
        };
        out.set(field, value)?;
    }
    Ok(())
}
pub(super) fn signature_context<T>(
    ctx: &openssl::pkey_ctx::PkeyCtxRef<T>,
    id: Id,
    context: &[u8],
) -> Ssl<()> {
    if context.is_empty() {
        return Ok(());
    }
    unsafe {
        let mut params = [
            ffi::OSSL_PARAM_construct_octet_string(
                c"context-string".as_ptr(),
                context.as_ptr().cast_mut().cast(),
                context.len(),
            ),
            ffi::OSSL_PARAM_construct_end(),
            ffi::OSSL_PARAM_construct_end(),
        ];
        if id == Id::ED25519 {
            params[1] = OSSL_PARAM_construct_utf8_string(
                c"instance".as_ptr(),
                c"Ed25519ctx".as_ptr().cast_mut(),
                0,
            );
        }
        check(ffi::EVP_PKEY_CTX_set_params(ctx.as_ptr(), params.as_ptr()))
    }
}
fn kem<T: HasPublic>(key: &PKeyRef<T>, enc: bool) -> Ssl<PkeyCtx<T>> {
    let ctx = PkeyCtx::new(key)?;
    unsafe {
        check(if enc {
            ffi::EVP_PKEY_encapsulate_init(ctx.as_ptr(), ptr::null())
        } else {
            ffi::EVP_PKEY_decapsulate_init(ctx.as_ptr(), ptr::null())
        })?;
        if key.id() == Id::RSA {
            check(EVP_PKEY_CTX_set_kem_op(ctx.as_ptr(), c"RSASVE".as_ptr()))?;
        }
    }
    Ok(ctx)
}
pub(super) fn encapsulate<'js>(
    ctx: Ctx<'js>,
    key: &PKeyRef<Public>,
) -> rquickjs::Result<Object<'js>> {
    let op = kem(key, true).map_err(|_| {
        crypto_error(
            &ctx,
            "ERR_CRYPTO_OPERATION_FAILED",
            "Failed to initialize encapsulation",
        )
    })?;
    let mut clen = 0;
    let mut slen = 0;
    let fail = |_| {
        crypto_error(
            &ctx,
            "ERR_CRYPTO_OPERATION_FAILED",
            "Failed to perform encapsulation",
        )
    };
    // EVP reports the exact two output capacities before writing either buffer.
    unsafe {
        check(ffi::EVP_PKEY_encapsulate(
            op.as_ptr(),
            ptr::null_mut(),
            &mut clen,
            ptr::null_mut(),
            &mut slen,
        ))
        .map_err(fail)?;
    }
    let mut ciphertext = vec![0; clen];
    let mut shared = vec![0; slen];
    unsafe {
        check(ffi::EVP_PKEY_encapsulate(
            op.as_ptr(),
            ciphertext.as_mut_ptr(),
            &mut clen,
            shared.as_mut_ptr(),
            &mut slen,
        ))
        .map_err(fail)?;
    }
    ciphertext.truncate(clen);
    shared.truncate(slen);
    let out = Object::new(ctx.clone())?;
    out.set("ciphertext", TypedArray::new(ctx.clone(), ciphertext)?)?;
    out.set("sharedKey", TypedArray::new(ctx, shared)?)?;
    Ok(out)
}
pub(super) fn decapsulate<'js>(
    ctx: Ctx<'js>,
    key: &PKeyRef<Private>,
    ciphertext: &[u8],
) -> rquickjs::Result<TypedArray<'js, u8>> {
    let op = kem(key, false).map_err(|_| {
        crypto_error(
            &ctx,
            "ERR_CRYPTO_OPERATION_FAILED",
            "Failed to initialize decapsulation",
        )
    })?;
    let mut len = 0;
    let fail = |_| {
        crypto_error(
            &ctx,
            "ERR_CRYPTO_OPERATION_FAILED",
            "Failed to perform decapsulation",
        )
    };
    let run = |out, len| unsafe {
        check(ffi::EVP_PKEY_decapsulate(
            op.as_ptr(),
            out,
            len,
            ciphertext.as_ptr(),
            ciphertext.len(),
        ))
        .map_err(fail)
    };
    run(ptr::null_mut(), &mut len)?;
    let mut shared = vec![0; len];
    run(shared.as_mut_ptr(), &mut len)?;
    shared.truncate(len);
    TypedArray::new(ctx, shared)
}
