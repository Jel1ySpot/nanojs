//! Password derivation and prime operations for Node.
#[cfg(feature = "node")]
use openssl::bn::{BigNum, BigNumContext};
use openssl::kdf;
use rquickjs::{Ctx, Object, Result, TypedArray};

use super::crypto::{crypto_error, CryptoFailure};

#[cfg(feature = "async-io")]
use rquickjs::{IntoJs, Value};

#[cfg(feature = "async-io")]
use crate::engine::event_loop::TaskDelivery;

#[cfg(feature = "node")]
fn invalid_scrypt(message: impl Into<String>) -> CryptoFailure {
    CryptoFailure::new("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", message)
}

fn invalid_argon2(message: impl Into<String>) -> CryptoFailure {
    CryptoFailure::new("ERR_CRYPTO_INVALID_ARG_VALUE", message)
}

// ---------------------------------------------------------------------------
// scrypt
// ---------------------------------------------------------------------------

#[cfg(feature = "node")]
fn scrypt_bytes(
    password: &[u8],
    salt: &[u8],
    keylen: usize,
    cost: u32,
    block_size: u32,
    parallelization: u32,
    maxmem: u64,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let mut output = vec![0u8; keylen];
    openssl::pkcs5::scrypt(
        password,
        salt,
        cost.into(),
        block_size.into(),
        parallelization.into(),
        maxmem,
        &mut output,
    )
    .map_err(|error| invalid_scrypt(format!("Invalid scrypt params: {error}")))?;
    Ok(output)
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn scrypt_sync<'js>(
    ctx: Ctx<'js>,
    password: TypedArray<'js, u8>,
    salt: TypedArray<'js, u8>,
    keylen: u32,
    cost: u32,
    block_size: u32,
    parallelization: u32,
    maxmem: u64,
) -> Result<TypedArray<'js, u8>> {
    let password = super::copy_typed_bytes(&password);
    let salt = super::copy_typed_bytes(&salt);
    let output = scrypt_bytes(
        &password,
        &salt,
        keylen as usize,
        cost,
        block_size,
        parallelization,
        maxmem,
    )
    .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

// ---------------------------------------------------------------------------
// Argon2
// ---------------------------------------------------------------------------

fn argon2_bytes(
    algorithm: &str,
    message: &[u8],
    nonce: &[u8],
    parallelism: u32,
    tag_length: u32,
    memory: u32,
    passes: u32,
    secret: &[u8],
    associated_data: &[u8],
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let derive = match algorithm {
        "argon2d" => kdf::argon2d,
        "argon2i" => kdf::argon2i,
        "argon2id" => kdf::argon2id,
        _ => return Err(invalid_argon2("Invalid Argon2 algorithm")),
    };
    let mut output = super::node_crypto::allocate_key(tag_length)?;
    derive(
        None,
        message,
        nonce,
        Some(associated_data),
        Some(secret),
        passes,
        parallelism,
        memory,
        &mut output,
    )
    .map_err(|err| invalid_argon2(format!("Invalid Argon2 parameters: {err}")))?;
    Ok(output)
}

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn argon2_sync<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    message: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    parallelism: u32,
    tag_length: u32,
    memory: u32,
    passes: u32,
    secret: TypedArray<'js, u8>,
    associated_data: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let message = super::copy_typed_bytes(&message);
    let nonce = super::copy_typed_bytes(&nonce);
    let secret = super::copy_typed_bytes(&secret);
    let associated_data = super::copy_typed_bytes(&associated_data);
    let output = argon2_bytes(
        &algorithm,
        &message,
        &nonce,
        parallelism,
        tag_length,
        memory,
        passes,
        &secret,
        &associated_data,
    )
    .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

// ---------------------------------------------------------------------------
// Prime checking and generation
// ---------------------------------------------------------------------------

#[cfg(feature = "node")]
fn prime_failure(error: openssl::error::ErrorStack) -> CryptoFailure {
    CryptoFailure::new("ERR_CRYPTO_OPERATION_FAILED", error.to_string())
}
#[cfg(feature = "node")]
fn check_prime_bytes(candidate: &[u8], checks: u32) -> std::result::Result<bool, CryptoFailure> {
    let value = BigNum::from_slice(candidate).map_err(prime_failure)?;
    let mut ctx = BigNumContext::new().map_err(prime_failure)?;
    value
        .is_prime_fasttest(checks as i32, &mut ctx, true)
        .map_err(prime_failure)
}
#[cfg(feature = "node")]
fn generate_prime_bytes(
    size_bits: u32,
    safe: bool,
    add: Option<&[u8]>,
    rem: Option<&[u8]>,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let add = add
        .map(BigNum::from_slice)
        .transpose()
        .map_err(prime_failure)?;
    let rem = rem
        .map(BigNum::from_slice)
        .transpose()
        .map_err(prime_failure)?;
    let mut prime = BigNum::new().map_err(prime_failure)?;
    prime
        .generate_prime(size_bits as i32, safe, add.as_deref(), rem.as_deref())
        .map_err(prime_failure)?;
    Ok(prime.to_vec())
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn check_prime_sync<'js>(
    ctx: Ctx<'js>,
    candidate: TypedArray<'js, u8>,
    checks: u32,
) -> Result<bool> {
    let candidate = super::copy_typed_bytes(&candidate);
    check_prime_bytes(&candidate, checks)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))
}

#[cfg(feature = "node")]
#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn generate_prime_sync<'js>(
    ctx: Ctx<'js>,
    size_bits: u32,
    safe: bool,
    add: Option<TypedArray<'js, u8>>,
    rem: Option<TypedArray<'js, u8>>,
) -> Result<TypedArray<'js, u8>> {
    let add = add.map(|value| super::copy_typed_bytes(&value));
    let rem = rem.map(|value| super::copy_typed_bytes(&value));
    let output = generate_prime_bytes(size_bits, safe, add.as_deref(), rem.as_deref())
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[cfg(feature = "async-io")]
fn reject_failure<'js>(ctx: &Ctx<'js>, failure: CryptoFailure) -> Result<Value<'js>> {
    let exception = rquickjs::Exception::from_message(ctx.clone(), &failure.message)?;
    let object = exception.into_object();
    object.set("code", failure.code)?;
    Ok(object.into_value())
}

#[cfg(feature = "async-io")]
#[cfg(feature = "node")]
#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn scrypt_async<'js>(
    ctx: Ctx<'js>,
    password: TypedArray<'js, u8>,
    salt: TypedArray<'js, u8>,
    keylen: u32,
    cost: u32,
    block_size: u32,
    parallelization: u32,
    maxmem: u64,
) -> Result<rquickjs::Promise<'js>> {
    let password = super::copy_typed_bytes(&password);
    let salt = super::copy_typed_bytes(&salt);
    let future = async move {
        match blocking::unblock(move || {
            scrypt_bytes(
                &password,
                &salt,
                keylen as usize,
                cost,
                block_size,
                parallelization,
                maxmem,
            )
        })
        .await
        {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| reject_failure(ctx, failure)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[cfg(feature = "async-io")]
#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn argon2_async<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    message: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    parallelism: u32,
    tag_length: u32,
    memory: u32,
    passes: u32,
    secret: TypedArray<'js, u8>,
    associated_data: TypedArray<'js, u8>,
) -> Result<rquickjs::Promise<'js>> {
    let message = super::copy_typed_bytes(&message);
    let nonce = super::copy_typed_bytes(&nonce);
    let secret = super::copy_typed_bytes(&secret);
    let associated_data = super::copy_typed_bytes(&associated_data);
    let future = async move {
        match blocking::unblock(move || {
            argon2_bytes(
                &algorithm,
                &message,
                &nonce,
                parallelism,
                tag_length,
                memory,
                passes,
                &secret,
                &associated_data,
            )
        })
        .await
        {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| reject_failure(ctx, failure)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[cfg(feature = "async-io")]
#[cfg(feature = "node")]
#[rquickjs::function]
fn check_prime_async<'js>(
    ctx: Ctx<'js>,
    candidate: TypedArray<'js, u8>,
    checks: u32,
) -> Result<rquickjs::Promise<'js>> {
    let candidate = super::copy_typed_bytes(&candidate);
    let future = async move {
        match blocking::unblock(move || check_prime_bytes(&candidate, checks)).await {
            Ok(output) => TaskDelivery::resolve(move |ctx| output.into_js(ctx)),
            Err(failure) => TaskDelivery::reject(move |ctx| reject_failure(ctx, failure)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

#[cfg(feature = "async-io")]
#[cfg(feature = "node")]
#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn generate_prime_async<'js>(
    ctx: Ctx<'js>,
    size_bits: u32,
    safe: bool,
    add: Option<TypedArray<'js, u8>>,
    rem: Option<TypedArray<'js, u8>>,
) -> Result<rquickjs::Promise<'js>> {
    let add = add.map(|value| super::copy_typed_bytes(&value));
    let rem = rem.map(|value| super::copy_typed_bytes(&value));
    let future = async move {
        match blocking::unblock(move || {
            generate_prime_bytes(size_bits, safe, add.as_deref(), rem.as_deref())
        })
        .await
        {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| reject_failure(ctx, failure)),
        }
    };
    super::promise::spawn_promise(&ctx, true, future)
}

pub(super) fn install_shared(crypto: &Object) -> Result<()> {
    crypto.set("argon2", js_argon2_sync)?;
    #[cfg(feature = "async-io")]
    crypto.set("argon2Async", js_argon2_async)?;
    Ok(())
}
/// Add extended primitives to the private crypto bindings.
#[cfg(feature = "node")]
pub fn install<'js>(crypto: &Object<'js>) -> Result<()> {
    crypto.set("scrypt", js_scrypt_sync)?;
    crypto.set("checkPrime", js_check_prime_sync)?;
    crypto.set("generatePrime", js_generate_prime_sync)?;
    #[cfg(feature = "async-io")]
    {
        crypto.set("scryptAsync", js_scrypt_async)?;
        crypto.set("checkPrimeAsync", js_check_prime_async)?;
        crypto.set("generatePrimeAsync", js_generate_prime_async)?;
    }
    Ok(())
}
