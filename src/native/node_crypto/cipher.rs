use super::crypto_error;
use foreign_types::ForeignType;
use openssl::{
    cipher::Cipher,
    cipher_ctx::{CipherCtx, CipherCtxFlags},
    error::ErrorStack,
};
use openssl_sys as ffi;
use rquickjs::{
    class::{Trace, Tracer},
    Class, Ctx, JsLifetime, Object, Result, TypedArray,
};
use std::ffi::{c_int, CStr, CString};

unsafe extern "C" {
    fn EVP_CIPHER_CTX_set_params(
        ctx: *mut ffi::EVP_CIPHER_CTX,
        params: *const ffi::OSSL_PARAM,
    ) -> c_int;
    fn EVP_CIPHER_get0_name(cipher: *const ffi::EVP_CIPHER) -> *const std::ffi::c_char;
}
fn error(ctx: &Ctx, stack: ErrorStack) -> rquickjs::Error {
    let reason = stack
        .errors()
        .last()
        .and_then(|e| e.reason())
        .unwrap_or("Unsupported state or unable to authenticate data");
    let code = match reason {
        "bad decrypt" => "ERR_OSSL_BAD_DECRYPT",
        "wrong final block length" => "ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH",
        _ => "ERR_CRYPTO_OPERATION_FAILED",
    };
    let exception = match rquickjs::Exception::from_message(ctx.clone(), reason) {
        Ok(value) => value,
        Err(e) => return e,
    };
    let obj = exception.as_object();
    if let Err(e) = obj.remove("message") {
        return e;
    }
    if let Err(e) = obj.prop(
        "message",
        rquickjs::object::Property::from(reason)
            .writable()
            .configurable(),
    ) {
        return e;
    }
    if let Err(e) = obj
        .set("code", code)
        .and_then(|_| obj.set("reason", reason))
        .and_then(|_| obj.set("library", stack.errors().last().and_then(|e| e.library())))
    {
        return e;
    }
    exception.throw()
}
fn bytes<'a>(ctx: &Ctx, value: &'a TypedArray<u8>) -> Result<&'a [u8]> {
    // Only synchronous EVP calls may borrow the underlying view.
    unsafe { value.as_bytes() }
        .ok_or_else(|| crypto_error(ctx, "ERR_INVALID_ARG_TYPE", "The buffer was detached"))
}
fn fetch(name: &str) -> Option<Cipher> {
    if name.as_bytes().contains(&0) {
        return None;
    }
    Cipher::fetch(None, name, None).ok()
}
#[rquickjs::function]
fn cipher_info<'js>(ctx: Ctx<'js>, name: String) -> Result<Option<Object<'js>>> {
    let Some(cipher) = fetch(&name) else {
        return Ok(None);
    };
    let info = Object::new(ctx)?;
    let nid = cipher.nid();
    if nid.as_raw() > 0 {
        info.set("nid", nid.as_raw())?;
    }
    let label = unsafe { CStr::from_ptr(EVP_CIPHER_get0_name(cipher.as_ptr())) }.to_string_lossy();
    info.set(
        "name",
        if nid.as_raw() > 0 {
            nid.short_name().unwrap_or(&label)
        } else {
            &label
        }
        .to_ascii_lowercase(),
    )?;
    info.set("keyLength", cipher.key_length())?;
    info.set("blockSize", cipher.block_size())?;
    if cipher.iv_length() != 0 {
        info.set("ivLength", cipher.iv_length())?;
    }
    Ok(Some(info))
}
#[rquickjs::class]
struct CipherState {
    inner: CipherCtx,
}
impl<'js> Trace<'js> for CipherState {
    fn trace<'a>(&self, _: Tracer<'a, 'js>) {}
}
unsafe impl<'js> JsLifetime<'js> for CipherState {
    type Changed<'to> = Self;
}
#[rquickjs::methods]
impl CipherState {
    fn update<'js>(
        &mut self,
        ctx: Ctx<'js>,
        input: TypedArray<'js, u8>,
    ) -> Result<TypedArray<'js, u8>> {
        let data = bytes(&ctx, &input)?;
        let mut output = Vec::new();
        self.inner
            .cipher_update_vec(data, &mut output)
            .map_err(|e| error(&ctx, e))?;
        TypedArray::new(ctx, output)
    }
    fn finish<'js>(&mut self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        let mut output = Vec::new();
        self.inner
            .cipher_final_vec(&mut output)
            .map_err(|e| error(&ctx, e))?;
        TypedArray::new(ctx, output)
    }
    fn padding(&mut self, enabled: bool) {
        self.inner.set_padding(enabled);
    }
    fn aad(&mut self, ctx: Ctx<'_>, input: TypedArray<'_, u8>, length: Option<u32>) -> Result<()> {
        if let Some(length) = length {
            if length > i32::MAX as u32 {
                return Err(crypto_error(
                    &ctx,
                    "ERR_OUT_OF_RANGE",
                    "Message is too long",
                ));
            }
            self.inner
                .set_data_len(length as usize)
                .map_err(|e| error(&ctx, e))?;
        }
        self.inner
            .cipher_update(bytes(&ctx, &input)?, None)
            .map_err(|e| error(&ctx, e))?;
        Ok(())
    }
    fn set_tag(&mut self, ctx: Ctx<'_>, input: TypedArray<'_, u8>) -> Result<()> {
        self.inner
            .set_tag(bytes(&ctx, &input)?)
            .map_err(|e| error(&ctx, e))
    }
    fn tag<'js>(&self, ctx: Ctx<'js>, length: u8) -> Result<TypedArray<'js, u8>> {
        let mut tag = vec![0; length as usize];
        self.inner.tag(&mut tag).map_err(|e| error(&ctx, e))?;
        TypedArray::new(ctx, tag)
    }
}
#[rquickjs::function]
fn cipher_create<'js>(
    ctx: Ctx<'js>,
    name: String,
    encrypt: bool,
    key: TypedArray<'js, u8>,
    iv: TypedArray<'js, u8>,
    tag_length: Option<u8>,
    option: Option<String>,
) -> Result<Class<'js, CipherState>> {
    let cipher = fetch(&name)
        .ok_or_else(|| crypto_error(&ctx, "ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher"))?;
    let key = bytes(&ctx, &key)?;
    let iv = bytes(&ctx, &iv)?;
    if key.len() != cipher.key_length() {
        return Err(crypto_error(
            &ctx,
            "ERR_CRYPTO_INVALID_KEYLEN",
            "Invalid key length",
        ));
    }
    let init = |inner: &mut CipherCtx, kind, key, iv| {
        if encrypt {
            inner.encrypt_init(kind, key, iv)
        } else {
            inner.decrypt_init(kind, key, iv)
        }
    };
    let mut inner = CipherCtx::new().map_err(|e| error(&ctx, e))?;
    if name.contains("wrap") {
        inner.set_flags(CipherCtxFlags::FLAG_WRAP_ALLOW);
    }
    init(&mut inner, Some(&cipher), None, None).map_err(|e| error(&ctx, e))?;
    if iv.len() != inner.iv_length() {
        inner.set_iv_length(iv.len()).map_err(|_| {
            crypto_error(
                &ctx,
                "ERR_CRYPTO_INVALID_IV",
                "Invalid initialization vector",
            )
        })?;
    }
    if let Some(length) = tag_length {
        inner
            .set_tag_length(length as usize)
            .map_err(|e| error(&ctx, e))?;
    }
    if let Some(option) = option {
        let param = if name.ends_with("-cts") {
            c"cts_mode"
        } else {
            c"xts_standard"
        };
        let value = CString::new(option)
            .map_err(|_| crypto_error(&ctx, "ERR_INVALID_ARG_VALUE", "Invalid cipher option"))?;
        unsafe {
            let params = [
                super::mac::OSSL_PARAM_construct_utf8_string(
                    param.as_ptr(),
                    value.as_ptr().cast_mut(),
                    0,
                ),
                ffi::OSSL_PARAM_construct_end(),
            ];
            if EVP_CIPHER_CTX_set_params(inner.as_ptr(), params.as_ptr()) != 1 {
                return Err(error(&ctx, ErrorStack::get()));
            }
        }
    }
    if iv.len() != inner.iv_length() {
        return Err(crypto_error(
            &ctx,
            "ERR_CRYPTO_INVALID_IV",
            "Invalid initialization vector",
        ));
    }
    init(&mut inner, None, Some(key), (!iv.is_empty()).then_some(iv))
        .map_err(|e| error(&ctx, e))?;
    Class::instance(ctx, CipherState { inner })
}
pub(super) fn install(crypto: &Object) -> Result<()> {
    crypto.set("cipherInfo", js_cipher_info)?;
    crypto.set("cipherCreate", js_cipher_create)
}
