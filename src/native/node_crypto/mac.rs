use super::{crypto_error, Algorithm};
use openssl_sys as ffi;
use rquickjs::{
    class::{Trace, Tracer},
    Class, Ctx, JsLifetime, Object, Result, TypedArray,
};
use std::{
    ffi::{c_char, CString},
    ptr::{self, NonNull},
};

unsafe extern "C" {
    pub(super) fn OSSL_PARAM_construct_utf8_string(
        key: *const c_char,
        buf: *mut c_char,
        size: usize,
    ) -> ffi::OSSL_PARAM;
}

#[rquickjs::class]
struct MacState {
    handle: NonNull<ffi::EVP_MAC_CTX>,
}
impl Drop for MacState {
    fn drop(&mut self) {
        unsafe { ffi::EVP_MAC_CTX_free(self.handle.as_ptr()) }
    }
}
impl<'js> Trace<'js> for MacState {
    fn trace<'a>(&self, _: Tracer<'a, 'js>) {}
}
unsafe impl<'js> JsLifetime<'js> for MacState {
    type Changed<'to> = Self;
}
fn failure(ctx: &Ctx, message: &str) -> rquickjs::Error {
    let stack = openssl::error::ErrorStack::get();
    if let Some(cause) = stack.errors().last() {
        let error = rquickjs::Exception::from_message(ctx.clone(), &cause.to_string());
        let error = match error {
            Ok(e) => e,
            Err(e) => return e,
        };
        let reason = cause.reason().unwrap_or("unknown");
        let code = if reason == "unsupported" {
            "ERR_OSSL_EVP_UNSUPPORTED".to_owned()
        } else {
            format!("ERR_OSSL_{}", reason.replace(' ', "_").to_uppercase())
        };
        let object = error.as_object();
        if let Err(err) = object
            .set("code", code)
            .and_then(|_| object.set("reason", reason))
            .and_then(|_| object.set("library", cause.library()))
        {
            return err;
        }
        return error.throw();
    }
    crypto_error(ctx, "ERR_CRYPTO_OPERATION_FAILED", message)
}
fn bytes<'a>(ctx: &Ctx, view: &'a TypedArray<u8>) -> Result<&'a [u8]> {
    // The provider consumes each borrowed slice without re-entering JavaScript.
    unsafe { view.as_bytes() }
        .ok_or_else(|| crypto_error(ctx, "ERR_INVALID_ARG_TYPE", "The buffer was detached"))
}
#[rquickjs::methods]
impl MacState {
    fn update<'js>(&mut self, ctx: Ctx<'js>, input: TypedArray<'js, u8>) -> Result<()> {
        let data = bytes(&ctx, &input)?;
        if unsafe { ffi::EVP_MAC_update(self.handle.as_ptr(), data.as_ptr(), data.len()) } != 1 {
            return Err(failure(&ctx, "Failed to update MAC"));
        }
        Ok(())
    }
    fn digest<'js>(&mut self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        let size = unsafe { ffi::EVP_MAC_CTX_get_mac_size(self.handle.as_ptr()) };
        let mut output = super::allocate_key(
            u32::try_from(size)
                .map_err(|_| crypto_error(&ctx, "ERR_OUT_OF_RANGE", "MAC is too large"))?,
        )
        .map_err(|e| crypto_error(&ctx, e.code, &e.message))?;
        let mut written = 0;
        if unsafe {
            ffi::EVP_MAC_final(
                self.handle.as_ptr(),
                output.as_mut_ptr(),
                &mut written,
                size,
            )
        } != 1
        {
            return Err(failure(&ctx, "Failed to finalize MAC"));
        }
        output.truncate(written);
        TypedArray::new(ctx, output)
    }
}
#[rquickjs::function]
fn mac_create<'js>(
    ctx: Ctx<'js>,
    name: String,
    key: TypedArray<'js, u8>,
    options: Object<'js>,
) -> Result<Class<'js, MacState>> {
    openssl::init();
    let string = |s: String| {
        CString::new(s)
            .map_err(|_| crypto_error(&ctx, "ERR_INVALID_ARG_VALUE", "Unexpected NUL byte"))
    };
    let algorithm = string(name)?;
    let digest = options
        .get::<_, Option<String>>("digest")?
        .map(|s| {
            Algorithm::parse(&s)
                .map(|a| a.name().to_owned())
                .unwrap_or(s)
        })
        .map(string)
        .transpose()?;
    let cipher = options
        .get::<_, Option<String>>("cipher")?
        .map(string)
        .transpose()?;
    let iv: Option<TypedArray<u8>> = options.get("iv")?;
    let salt: Option<TypedArray<u8>> = options.get("salt")?;
    let custom: Option<TypedArray<u8>> = options.get("customization")?;
    let mut size: Option<u32> = options.get("outputLength")?;
    let key = bytes(&ctx, &key)?;
    let mut params = Vec::with_capacity(7);
    // The input strings, views, and size outlive the terminated parameter list.
    unsafe {
        for (label, value) in [(c"digest", &digest), (c"cipher", &cipher)] {
            if let Some(value) = value {
                params.push(OSSL_PARAM_construct_utf8_string(
                    label.as_ptr(),
                    value.as_ptr().cast_mut(),
                    0,
                ));
            }
        }
        for (label, view) in [(c"iv", &iv), (c"salt", &salt), (c"custom", &custom)] {
            if let Some(view) = view {
                let slice = bytes(&ctx, view)?;
                params.push(ffi::OSSL_PARAM_construct_octet_string(
                    label.as_ptr(),
                    slice.as_ptr().cast_mut().cast(),
                    slice.len(),
                ));
            }
        }
        if let Some(value) = size.as_mut() {
            params.push(ffi::OSSL_PARAM_construct_uint(c"size".as_ptr(), value));
        }
        params.push(ffi::OSSL_PARAM_construct_end());
        let method = ffi::EVP_MAC_fetch(ptr::null_mut(), algorithm.as_ptr(), ptr::null());
        if method.is_null() {
            return Err(failure(&ctx, "Failed to fetch MAC"));
        }
        let raw = ffi::EVP_MAC_CTX_new(method);
        ffi::EVP_MAC_free(method);
        let state = MacState {
            handle: NonNull::new(raw).ok_or_else(|| failure(&ctx, "Failed to allocate MAC"))?,
        };
        if ffi::EVP_MAC_init(raw, key.as_ptr(), key.len(), params.as_ptr()) != 1 {
            return Err(failure(&ctx, "Failed to initialize MAC"));
        }
        Class::instance(ctx, state)
    }
}
pub(super) fn install(crypto: &Object) -> Result<()> {
    crypto.set("macCreate", js_mac_create)
}
