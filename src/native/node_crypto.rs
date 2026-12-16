//! Shared Web Crypto primitives and the Node-only bridge.

mod cipher;
#[cfg(feature = "node")]
mod configuration;
#[cfg(feature = "node")]
pub(crate) use configuration::configure_crypto;
#[cfg(feature = "node")]
mod dh;
mod hash;
mod mac;
#[cfg(feature = "node")]
mod pkcs12;
#[cfg(feature = "node")]
mod x509;
mod xof;
use openssl::{kdf, md::Md};
#[cfg(feature = "node")]
use ring::rand::{SecureRandom, SystemRandom};
use rquickjs::{Ctx, Object, Result, TypedArray};
use subtle::ConstantTimeEq;

#[cfg(feature = "async-io")]
use rquickjs::{Exception, Value};

#[cfg(feature = "async-io")]
use crate::engine::event_loop::TaskDelivery;

use super::crypto::{crypto_error, random_bytes_vec, random_fill_bytes, Algorithm, CryptoFailure};
impl Algorithm {
    fn name(self) -> &'static str {
        match self {
            Self::Sha1 => "sha1",
            Self::Sha256 => "sha256",
            Self::Sha384 => "sha384",
            Self::Sha512 => "sha512",
        }
    }
}
impl CryptoFailure {
    fn out_of_range(name: &str, range: &str, value: impl std::fmt::Display) -> Self {
        Self::new(
            "ERR_OUT_OF_RANGE",
            format!(
                "The value of \"{name}\" is out of range. It must be {range}. Received {value}"
            ),
        )
    }
}

#[cfg(feature = "async-io")]
fn crypto_error_value<'js>(ctx: &Ctx<'js>, failure: CryptoFailure) -> Result<Value<'js>> {
    let exception = Exception::from_message(ctx.clone(), &failure.message)?;
    let object = exception.into_object();
    object.set("code", failure.code)?;
    Ok(object.into_value())
}

#[rquickjs::function]
fn random_bytes<'js>(ctx: Ctx<'js>, size: u32) -> Result<TypedArray<'js, u8>> {
    let bytes = random_bytes_vec(size as usize)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, bytes)
}

/// Fill an existing typed array view in place and return the number of bytes.
///
/// The JavaScript facade performs Node's offset/size range checks and passes a
/// subarray view, so this function only has to copy the exact backing range.
#[rquickjs::function]
fn random_fill<'js>(ctx: Ctx<'js>, target: TypedArray<'js, u8>) -> Result<u32> {
    let Some(raw) = target.as_raw() else {
        return Err(crypto_error(
            &ctx,
            "ERR_INVALID_ARG_TYPE",
            "The buffer was detached",
        ));
    };
    let length = target.len();
    // SAFETY: `as_raw` points at `length` initialized bytes owned by the typed
    // array. No JavaScript runs while the slice is borrowed, and QuickJS typed
    // arrays in this engine have fixed, non-resizable backing stores.
    let bytes = unsafe { std::slice::from_raw_parts_mut(raw.as_ptr() as *mut u8, length) };
    random_fill_bytes(bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Ok(length as u32)
}

#[rquickjs::function]
fn timing_safe_equal<'js>(
    ctx: Ctx<'js>,
    left: TypedArray<'js, u8>,
    right: TypedArray<'js, u8>,
) -> Result<bool> {
    if left.len() != right.len() {
        return Err(crypto_error(
            &ctx,
            "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH",
            "Input buffers must have the same byte length",
        ));
    }
    // SAFETY: both slices alias JS-owned memory and no JavaScript executes
    // until the comparison finishes.
    let left = unsafe { left.as_bytes() }
        .ok_or_else(|| crypto_error(&ctx, "ERR_INVALID_ARG_TYPE", "The buffer was detached"))?;
    let right = unsafe { right.as_bytes() }
        .ok_or_else(|| crypto_error(&ctx, "ERR_INVALID_ARG_TYPE", "The buffer was detached"))?;
    Ok(bool::from(left.ct_eq(right)))
}

pub(super) fn allocate_key(keylen: u32) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let length = keylen as usize;
    let mut output = Vec::new();
    output.try_reserve_exact(length).map_err(|_| {
        CryptoFailure::new(
            "ERR_OUT_OF_RANGE",
            "The requested key length is too large for this process",
        )
    })?;
    output.resize(length, 0);
    Ok(output)
}

fn kdf_failure(stack: openssl::error::ErrorStack) -> CryptoFailure {
    let message = if let Some(err) = stack.errors().first() {
        format!(
            "error:{:08X}:{}::{}",
            err.code(),
            err.library().unwrap_or_default(),
            err.reason().unwrap_or_default()
        )
    } else {
        stack.to_string()
    };
    CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", message)
}
fn pbkdf2_bytes(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    keylen: u32,
    digest: &str,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let algorithm = hash::digest(digest).ok_or_else(|| CryptoFailure::invalid_digest(digest))?;
    if iterations == 0 || iterations > i32::MAX as u32 {
        return Err(CryptoFailure::out_of_range(
            "iterations",
            ">= 1 && <= 2147483647",
            iterations,
        ));
    }
    let mut output = allocate_key(keylen)?;
    if !output.is_empty() {
        openssl::pkcs5::pbkdf2_hmac(password, salt, iterations as usize, algorithm, &mut output)
            .map_err(kdf_failure)?;
    }
    Ok(output)
}

fn hkdf_bytes(
    digest: &str,
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    keylen: u32,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let md = hash::digest(digest)
        .and_then(|md| Md::from_nid(md.type_()))
        .ok_or_else(|| CryptoFailure::invalid_digest(digest))?;
    if keylen as usize > 255 * md.size() {
        return Err(CryptoFailure::new(
            "ERR_CRYPTO_INVALID_KEYLEN",
            "Invalid key length",
        ));
    }
    let mut output = allocate_key(keylen)?;
    if !output.is_empty() {
        kdf::hkdf(
            md,
            ikm,
            Some(salt),
            Some(info),
            kdf::HkdfMode::ExtractAndExpand,
            None,
            &mut output,
        )
        .map_err(kdf_failure)?;
    }
    Ok(output)
}

#[rquickjs::function]
fn pbkdf2_derive<'js>(
    ctx: Ctx<'js>,
    password: TypedArray<'js, u8>,
    salt: TypedArray<'js, u8>,
    iterations: u32,
    keylen: u32,
    digest: String,
) -> Result<TypedArray<'js, u8>> {
    let password = super::copy_typed_bytes(&password);
    let salt = super::copy_typed_bytes(&salt);
    let output = pbkdf2_bytes(&password, &salt, iterations, keylen, &digest)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn hkdf_derive<'js>(
    ctx: Ctx<'js>,
    digest: String,
    ikm: TypedArray<'js, u8>,
    salt: TypedArray<'js, u8>,
    info: TypedArray<'js, u8>,
    keylen: u32,
) -> Result<TypedArray<'js, u8>> {
    let ikm = super::copy_typed_bytes(&ikm);
    let salt = super::copy_typed_bytes(&salt);
    let info = super::copy_typed_bytes(&info);
    let output = hkdf_bytes(&digest, &ikm, &salt, &info, keylen)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

/// Uniform integer in `[min, max)` using rejection sampling over 48 random
/// bits. The JavaScript facade enforces Node's safe-integer and range limits.
#[cfg(feature = "node")]
#[rquickjs::function]
fn random_int(ctx: Ctx<'_>, min: f64, max: f64) -> Result<f64> {
    let range = max - min;
    if !range.is_finite() || range <= 0.0 || range > (1u64 << 48) as f64 {
        return Err(crypto_error(
            &ctx,
            "ERR_OUT_OF_RANGE",
            "The range must be a positive integer smaller than 2^48",
        ));
    }
    let range = range as u64;
    let span = 1u64 << 48;
    let limit = span - (span % range);
    let random = SystemRandom::new();
    let mut bytes = [0_u8; 6];
    loop {
        random.fill(&mut bytes).map_err(|_| {
            crypto_error(
                &ctx,
                "ERR_CRYPTO_RANDOM",
                "Failed to generate a random integer",
            )
        })?;
        let value = u64::from_be_bytes([
            0, 0, bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5],
        ]);
        if value < limit {
            return Ok(min + (value % range) as f64);
        }
    }
}

#[cfg(feature = "async-io")]
#[rquickjs::function]
fn pbkdf2_async<'js>(
    ctx: Ctx<'js>,
    password: TypedArray<'js, u8>,
    salt: TypedArray<'js, u8>,
    iterations: u32,
    keylen: u32,
    digest: String,
) -> Result<rquickjs::Promise<'js>> {
    let password = super::copy_typed_bytes(&password);
    let salt = super::copy_typed_bytes(&salt);
    let future = async move {
        match blocking::unblock(move || pbkdf2_bytes(&password, &salt, iterations, keylen, &digest))
            .await
        {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| crypto_error_value(ctx, failure)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[cfg(feature = "async-io")]
#[rquickjs::function]
fn hkdf_async<'js>(
    ctx: Ctx<'js>,
    digest: String,
    ikm: TypedArray<'js, u8>,
    salt: TypedArray<'js, u8>,
    info: TypedArray<'js, u8>,
    keylen: u32,
) -> Result<rquickjs::Promise<'js>> {
    let ikm = super::copy_typed_bytes(&ikm);
    let salt = super::copy_typed_bytes(&salt);
    let info = super::copy_typed_bytes(&info);
    let future = async move {
        match blocking::unblock(move || hkdf_bytes(&digest, &ikm, &salt, &info, keylen)).await {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| crypto_error_value(ctx, failure)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

/// Create the private crypto bindings used by the JavaScript facade.
#[cfg(feature = "node")]
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let crypto = Object::new(ctx.clone())?;
    install_shared(&crypto)?;
    configuration::install(&crypto)?;
    dh::install(&crypto)?;
    pkcs12::install(&crypto)?;
    x509::install(&crypto)?;
    crypto.set("randomInt", js_random_int)?;
    super::node_webcrypto::install_node_keys(&crypto)?;
    super::node_crypto_extra::install(&crypto)?;
    Ok(crypto)
}

pub(super) fn install_shared(crypto: &Object) -> Result<()> {
    crypto.set("randomBytes", js_random_bytes)?;
    crypto.set("randomFill", js_random_fill)?;
    cipher::install(crypto)?;
    hash::install(crypto)?;
    xof::install(crypto)?;
    mac::install(crypto)?;
    crypto.set("pbkdf2", js_pbkdf2_derive)?;
    crypto.set("hkdf", js_hkdf_derive)?;
    crypto.set("timingSafeEqual", js_timing_safe_equal)?;
    #[cfg(feature = "async-io")]
    {
        crypto.set("pbkdf2Async", js_pbkdf2_async)?;
        crypto.set("hkdfAsync", js_hkdf_async)?;
    }
    super::node_crypto_extra::install_shared(crypto)
}
