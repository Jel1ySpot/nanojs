//! Native primitives for `node:crypto`.
//!
//! Cryptographic work is delegated to `ring`; this module only adapts QuickJS
//! values and owns the incremental digest/HMAC state. Node-compatible argument
//! validation, encodings, and the public module shape live in
//! `src/js/node/crypto.js`. That split keeps every public error code and
//! encoding decision in one place and lets the native surface stay small.

use ring::{
    digest, hkdf, hmac, pbkdf2,
    rand::{SecureRandom, SystemRandom},
};
use rquickjs::{
    class::{Trace, Tracer},
    Array, Class, Ctx, JsLifetime, Object, Result, TypedArray,
};
use subtle::ConstantTimeEq;

#[cfg(feature = "async-io")]
use rquickjs::{Exception, Value};

#[cfg(feature = "async-io")]
use crate::engine::event_loop::TaskDelivery;

use super::crypto::{
    aes_gcm_open_bytes, aes_gcm_seal_bytes, crypto_error, random_bytes_vec, random_fill_bytes,
    Algorithm, CryptoFailure,
};
impl Algorithm {
    const ALL: [Self; 4] = [Self::Sha1, Self::Sha256, Self::Sha384, Self::Sha512];

    fn name(self) -> &'static str {
        match self {
            Self::Sha1 => "sha1",
            Self::Sha256 => "sha256",
            Self::Sha384 => "sha384",
            Self::Sha512 => "sha512",
        }
    }

    fn pbkdf2(self) -> pbkdf2::Algorithm {
        match self {
            Self::Sha1 => pbkdf2::PBKDF2_HMAC_SHA1,
            Self::Sha256 => pbkdf2::PBKDF2_HMAC_SHA256,
            Self::Sha384 => pbkdf2::PBKDF2_HMAC_SHA384,
            Self::Sha512 => pbkdf2::PBKDF2_HMAC_SHA512,
        }
    }

    fn hkdf(self) -> hkdf::Algorithm {
        match self {
            Self::Sha1 => hkdf::HKDF_SHA1_FOR_LEGACY_USE_ONLY,
            Self::Sha256 => hkdf::HKDF_SHA256,
            Self::Sha384 => hkdf::HKDF_SHA384,
            Self::Sha512 => hkdf::HKDF_SHA512,
        }
    }

    fn output_len(self) -> usize {
        self.digest().output_len()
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

fn missing_finalized<'js>(ctx: &Ctx<'js>) -> rquickjs::Error {
    crypto_error(ctx, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called")
}

#[rquickjs::class]
struct Hasher {
    // `None` after the digest is produced. Holding the ring context here keeps
    // incremental state alive across `update` calls and releases it as soon as
    // the digest is finalized.
    inner: Option<digest::Context>,
}

impl<'js> Trace<'js> for Hasher {
    fn trace<'a>(&self, _tracer: Tracer<'a, 'js>) {}
}

// The struct contains no JavaScript values, so it is safe for any `'js`.
unsafe impl<'js> JsLifetime<'js> for Hasher {
    type Changed<'to> = Hasher;
}

#[rquickjs::methods]
impl Hasher {
    #[qjs(rename = "update")]
    fn update<'js>(&mut self, ctx: Ctx<'js>, data: TypedArray<'js, u8>) -> Result<()> {
        let inner = self.inner.as_mut().ok_or_else(|| missing_finalized(&ctx))?;
        let bytes = super::copy_typed_bytes(&data);
        inner.update(&bytes);
        Ok(())
    }

    #[qjs(rename = "digest")]
    fn digest<'js>(&mut self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        let inner = self.inner.take().ok_or_else(|| missing_finalized(&ctx))?;
        TypedArray::new(ctx, inner.finish().as_ref().to_vec())
    }

    #[qjs(rename = "copy")]
    fn copy<'js>(&self, ctx: Ctx<'js>) -> Result<Class<'js, Self>> {
        let inner = self.inner.as_ref().ok_or_else(|| missing_finalized(&ctx))?;
        Class::instance(
            ctx,
            Self {
                inner: Some(inner.clone()),
            },
        )
    }
}

#[rquickjs::class]
struct HmacHasher {
    inner: Option<hmac::Context>,
}

impl HmacHasher {
    fn new(algorithm: Algorithm, key: &[u8]) -> Self {
        let key = hmac::Key::new(algorithm.hmac(), key);
        // ring 0.17's hmac::Context owns its derived state and does not borrow
        // the key, so dropping the key here is safe.
        Self {
            inner: Some(hmac::Context::with_key(&key)),
        }
    }
}

impl<'js> Trace<'js> for HmacHasher {
    fn trace<'a>(&self, _tracer: Tracer<'a, 'js>) {}
}

// The struct contains no JavaScript values, so it is safe for any `'js`.
unsafe impl<'js> JsLifetime<'js> for HmacHasher {
    type Changed<'to> = HmacHasher;
}

#[rquickjs::methods]
impl HmacHasher {
    #[qjs(rename = "update")]
    fn update<'js>(&mut self, ctx: Ctx<'js>, data: TypedArray<'js, u8>) -> Result<()> {
        let inner = self.inner.as_mut().ok_or_else(|| missing_finalized(&ctx))?;
        let bytes = super::copy_typed_bytes(&data);
        inner.update(&bytes);
        Ok(())
    }

    #[qjs(rename = "digest")]
    fn digest<'js>(&mut self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        let inner = self.inner.take().ok_or_else(|| missing_finalized(&ctx))?;
        TypedArray::new(ctx, inner.sign().as_ref().to_vec())
    }
}

#[rquickjs::function]
fn canonical_algorithm(algorithm: String) -> Option<String> {
    Algorithm::parse(&algorithm).map(|value| value.name().to_string())
}

#[rquickjs::function]
fn get_hashes<'js>(ctx: Ctx<'js>) -> Result<Array<'js>> {
    let output = Array::new(ctx)?;
    for (index, algorithm) in Algorithm::ALL.into_iter().enumerate() {
        output.set(index, algorithm.name())?;
    }
    Ok(output)
}

#[rquickjs::function]
fn hash_create<'js>(ctx: Ctx<'js>, algorithm: String) -> Result<Class<'js, Hasher>> {
    let parsed = Algorithm::parse(&algorithm).ok_or_else(|| {
        crypto_error(
            &ctx,
            "ERR_CRYPTO_INVALID_DIGEST",
            &format!("Digest method not supported: {algorithm}"),
        )
    })?;
    Class::instance(
        ctx,
        Hasher {
            inner: Some(digest::Context::new(parsed.digest())),
        },
    )
}

#[rquickjs::function]
fn hmac_create<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
) -> Result<Class<'js, HmacHasher>> {
    let parsed = Algorithm::parse(&algorithm).ok_or_else(|| {
        crypto_error(
            &ctx,
            "ERR_CRYPTO_INVALID_DIGEST",
            &format!("Invalid digest: {algorithm}"),
        )
    })?;
    let key = super::copy_typed_bytes(&key);
    Class::instance(ctx, HmacHasher::new(parsed, &key))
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

struct HkdfLength(usize);

impl hkdf::KeyType for HkdfLength {
    fn len(&self) -> usize {
        self.0
    }
}

fn allocate_key(keylen: u32) -> std::result::Result<Vec<u8>, CryptoFailure> {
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

fn pbkdf2_bytes(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    keylen: u32,
    digest: &str,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let algorithm =
        Algorithm::parse(digest).ok_or_else(|| CryptoFailure::invalid_digest(digest))?;
    let iterations = std::num::NonZeroU32::new(iterations)
        .ok_or_else(|| CryptoFailure::out_of_range("iterations", ">= 1", iterations))?;
    let mut output = allocate_key(keylen)?;
    pbkdf2::derive(algorithm.pbkdf2(), iterations, salt, password, &mut output);
    Ok(output)
}

fn hkdf_bytes(
    digest: &str,
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    keylen: u32,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let algorithm =
        Algorithm::parse(digest).ok_or_else(|| CryptoFailure::invalid_digest(digest))?;
    let maximum = 255 * algorithm.output_len();
    if keylen as usize > maximum {
        return Err(CryptoFailure::new(
            "ERR_CRYPTO_INVALID_KEYLEN",
            "Invalid key length",
        ));
    }
    let mut output = allocate_key(keylen)?;
    let salt = hkdf::Salt::new(algorithm.hkdf(), salt);
    let prk = salt.extract(ikm);
    prk.expand(&[info], HkdfLength(output.len()))
        .map_err(|_| {
            CryptoFailure::new(
                "ERR_CRYPTO_INVALID_ARG_VALUE",
                "The requested key length is too long for HKDF",
            )
        })?
        .fill(&mut output)
        .map_err(|_| {
            CryptoFailure::new(
                "ERR_CRYPTO_INVALID_ARG_VALUE",
                "The requested key length is too long for HKDF",
            )
        })?;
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

#[rquickjs::function]
fn aes_gcm_seal<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    aad: TypedArray<'js, u8>,
    plaintext: TypedArray<'js, u8>,
) -> Result<Object<'js>> {
    let key_bytes = super::copy_typed_bytes(&key);
    let nonce_bytes = super::copy_typed_bytes(&nonce);
    let aad_bytes = super::copy_typed_bytes(&aad);
    let plaintext_bytes = super::copy_typed_bytes(&plaintext);
    let (ciphertext, tag) = aes_gcm_seal_bytes(
        &algorithm,
        &key_bytes,
        &nonce_bytes,
        &aad_bytes,
        &plaintext_bytes,
    )
    .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    let output = Object::new(ctx.clone())?;
    output.set("ciphertext", TypedArray::new(ctx.clone(), ciphertext)?)?;
    output.set("tag", TypedArray::new(ctx, tag)?)?;
    Ok(output)
}

#[rquickjs::function]
fn aes_gcm_open<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    aad: TypedArray<'js, u8>,
    ciphertext: TypedArray<'js, u8>,
    tag: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let key_bytes = super::copy_typed_bytes(&key);
    let nonce_bytes = super::copy_typed_bytes(&nonce);
    let aad_bytes = super::copy_typed_bytes(&aad);
    let ciphertext_bytes = super::copy_typed_bytes(&ciphertext);
    let tag_bytes = super::copy_typed_bytes(&tag);
    let plaintext = aes_gcm_open_bytes(
        &algorithm,
        &key_bytes,
        &nonce_bytes,
        &aad_bytes,
        &ciphertext_bytes,
        &tag_bytes,
    )
    .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, plaintext)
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
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let crypto = Object::new(ctx.clone())?;
    crypto.set("canonicalAlgorithm", js_canonical_algorithm)?;
    crypto.set("getHashes", js_get_hashes)?;
    crypto.set("hashCreate", js_hash_create)?;
    crypto.set("hmacCreate", js_hmac_create)?;
    crypto.set("randomBytes", js_random_bytes)?;
    crypto.set("randomFill", js_random_fill)?;
    crypto.set("randomInt", js_random_int)?;
    crypto.set("pbkdf2", js_pbkdf2_derive)?;
    crypto.set("hkdf", js_hkdf_derive)?;
    crypto.set("aesGcmSeal", js_aes_gcm_seal)?;
    crypto.set("aesGcmOpen", js_aes_gcm_open)?;
    crypto.set("timingSafeEqual", js_timing_safe_equal)?;
    #[cfg(feature = "async-io")]
    {
        crypto.set("pbkdf2Async", js_pbkdf2_async)?;
        crypto.set("hkdfAsync", js_hkdf_async)?;
    }
    super::node_webcrypto::install_node_keys(&crypto)?;
    super::node_crypto_extra::install(&crypto)?;
    Ok(crypto)
}
