//! Extended native primitives for `node:crypto`.
//!
//! This module owns the operations that are not expressible with `ring` alone:
//! scrypt/Argon2 password hashing, big-integer prime generation and checking,
//! and ECDH scalar multiplication. As in `node_crypto.rs`, argument
//! validation, encodings, and error codes presented to callers live in
//! `src/js/node/crypto.js`; the functions here accept already normalized
//! values and return byte arrays.

use argon2::{
    Algorithm as Argon2Algorithm, Argon2, Params as Argon2Params, Version as Argon2Version,
};
use num_bigint::BigUint;
use num_traits::{One, Zero};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use rquickjs::{Ctx, Object, Result, TypedArray};
use scrypt::Params as ScryptParams;

use super::node_crypto::{crypto_error, CryptoFailure};

#[cfg(feature = "async-io")]
use rquickjs::{Function, IntoJs, Value};

#[cfg(feature = "async-io")]
use crate::engine::event_loop::TaskDelivery;

fn invalid_scrypt(message: impl Into<String>) -> CryptoFailure {
    CryptoFailure::new("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", message)
}

fn invalid_argon2(message: impl Into<String>) -> CryptoFailure {
    CryptoFailure::new("ERR_CRYPTO_INVALID_ARG_VALUE", message)
}

// ---------------------------------------------------------------------------
// scrypt
// ---------------------------------------------------------------------------

fn scrypt_bytes(
    password: &[u8],
    salt: &[u8],
    keylen: usize,
    cost: u32,
    block_size: u32,
    parallelization: u32,
    maxmem: u32,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    if cost < 2 || !cost.is_power_of_two() {
        return Err(invalid_scrypt(format!(
            "Invalid scrypt params: cost must be a power of two greater than 1, received {cost}"
        )));
    }
    if block_size == 0 || parallelization == 0 {
        return Err(invalid_scrypt(
            "Invalid scrypt params: blockSize and parallelization must be positive",
        ));
    }
    let cost64 = u64::from(cost);
    let block64 = u64::from(block_size);
    let parallel64 = u64::from(parallelization);
    let required = 128u64
        .saturating_mul(block64)
        .saturating_mul(cost64.saturating_add(parallel64).saturating_add(2));
    if required > u64::from(maxmem) {
        return Err(invalid_scrypt(
            "Invalid scrypt params: memory limit exceeded",
        ));
    }
    let log_n = cost.trailing_zeros() as u8;
    let params = ScryptParams::new(log_n, block_size, parallelization, keylen)
        .map_err(|error| invalid_scrypt(format!("Invalid scrypt params: {error}")))?;
    let mut output = vec![0u8; keylen];
    scrypt::scrypt(password, salt, &params, &mut output)
        .map_err(|error| invalid_scrypt(format!("Invalid scrypt params: {error}")))?;
    Ok(output)
}

#[rquickjs::function]
fn scrypt_sync<'js>(
    ctx: Ctx<'js>,
    password: TypedArray<'js, u8>,
    salt: TypedArray<'js, u8>,
    keylen: u32,
    cost: u32,
    block_size: u32,
    parallelization: u32,
    maxmem: u32,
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
    let algorithm = match algorithm {
        "argon2d" => Argon2Algorithm::Argon2d,
        "argon2i" => Argon2Algorithm::Argon2i,
        "argon2id" => Argon2Algorithm::Argon2id,
        other => {
            return Err(invalid_argon2(format!(
                "The argument 'algorithm' must be one of: 'argon2d', 'argon2i', 'argon2id'. Received '{other}'"
            )))
        }
    };
    if nonce.len() < 8 {
        return Err(invalid_argon2("nonce must contain at least 8 bytes"));
    }
    if tag_length == 0 {
        return Err(invalid_argon2("tagLength must be greater than 0"));
    }
    if !associated_data.is_empty() {
        return Err(invalid_argon2(
            "associatedData is not supported by this build",
        ));
    }
    let params = Argon2Params::new(memory, passes, parallelism, Some(tag_length as usize))
        .map_err(|error| invalid_argon2(format!("Invalid Argon2 parameters: {error}")))?;
    let argon2 = if secret.is_empty() {
        Argon2::new(algorithm, Argon2Version::V0x13, params)
    } else {
        Argon2::new_with_secret(secret, algorithm, Argon2Version::V0x13, params)
            .map_err(|error| invalid_argon2(format!("Invalid Argon2 secret: {error}")))?
    };
    let mut output = vec![0u8; tag_length as usize];
    argon2
        .hash_password_into(message, nonce, &mut output)
        .map_err(|error| invalid_argon2(format!("Argon2 hashing failed: {error}")))?;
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

const SMALL_PRIMES: [u32; 54] = [
    2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97,
    101, 103, 107, 109, 113, 127, 131, 137, 139, 149, 151, 157, 163, 167, 173, 179, 181, 191, 193,
    197, 199, 211, 223, 227, 229, 233, 239, 241, 251,
];

fn random_biguint(bits: usize) -> std::result::Result<BigUint, CryptoFailure> {
    let bytes = super::node_crypto::random_bytes_vec((bits + 7) / 8)?;
    let mut value = BigUint::from_bytes_be(&bytes);
    let excess = (bits % 8) as u32;
    if excess != 0 {
        value >>= 8 - excess;
    }
    value.set_bit((bits - 1) as u64, true);
    Ok(value)
}

fn miller_rabin_rounds(value: &BigUint, rounds: u32) -> std::result::Result<bool, CryptoFailure> {
    if value < &BigUint::from(2u32) {
        return Ok(false);
    }
    for prime in SMALL_PRIMES {
        let prime = BigUint::from(prime);
        if value == &prime {
            return Ok(true);
        }
        if (value % &prime).is_zero() {
            return Ok(false);
        }
    }
    let one = BigUint::one();
    let two = BigUint::from(2u32);
    let value_minus_one = value - &one;
    let mut d = value_minus_one.clone();
    let mut s = 0u32;
    while (&d & &one).is_zero() {
        d >>= 1;
        s += 1;
    }
    let bit_length = value.bits() as usize;
    let rounds = rounds.max(1);
    for round in 0..rounds {
        let base = if round == 0 {
            two.clone()
        } else {
            let mut candidate = random_biguint(bit_length)? % (value - &BigUint::from(3u32));
            candidate += &BigUint::from(2u32);
            candidate
        };
        let mut x = base.modpow(&d, value);
        if x == one || x == value_minus_one {
            continue;
        }
        let mut witnessed = true;
        for _ in 1..s {
            x = x.modpow(&two, value);
            if x == value_minus_one {
                witnessed = false;
                break;
            }
        }
        if witnessed {
            return Ok(false);
        }
    }
    Ok(true)
}

fn check_prime_bytes(candidate: &[u8], checks: u32) -> std::result::Result<bool, CryptoFailure> {
    let value = BigUint::from_bytes_be(candidate);
    miller_rabin_rounds(&value, checks)
}

fn generate_prime_bytes(
    size_bits: u32,
    safe: bool,
    add: Option<&[u8]>,
    rem: Option<&[u8]>,
    checks: u32,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    if size_bits < 2 {
        return Err(CryptoFailure::new(
            "ERR_OUT_OF_RANGE",
            "The value of \"size\" is out of range. It must be >= 2 && <= 2147483647",
        ));
    }
    let bits = size_bits as usize;
    let add = add.map(BigUint::from_bytes_be);
    let rem = rem.map(BigUint::from_bytes_be);
    if let (Some(add), Some(rem)) = (&add, &rem) {
        if add.is_zero() || rem >= add {
            return Err(CryptoFailure::new(
                "ERR_INVALID_ARG_VALUE",
                "The arguments 'add' and 'rem' must be valid",
            ));
        }
    }
    let one = BigUint::one();
    loop {
        let mut candidate = if safe {
            let mut q = random_biguint(bits - 1)?;
            q |= &one;
            let p = (&q << 1u32) + &one;
            if !miller_rabin_rounds(&q, checks)? || !miller_rabin_rounds(&p, checks)? {
                continue;
            }
            p
        } else {
            let mut p = random_biguint(bits)?;
            p |= &one;
            if !miller_rabin_rounds(&p, checks)? {
                continue;
            }
            p
        };
        if let (Some(add), Some(rem)) = (&add, &rem) {
            let current = &candidate % add;
            let delta = (rem + add - &current) % add;
            if !delta.is_zero() {
                candidate += &delta;
                if (&candidate & &one).is_zero() {
                    candidate += add;
                }
                if !miller_rabin_rounds(&candidate, checks)?
                    || (safe && !miller_rabin_rounds(&((&candidate - &one) >> 1u32), checks)?)
                {
                    continue;
                }
                if candidate.bits() as u32 != size_bits {
                    continue;
                }
            }
        }
        let mut bytes = candidate.to_bytes_be();
        let expected = (bits + 7) / 8;
        if bytes.len() < expected {
            let mut padded = vec![0u8; expected - bytes.len()];
            padded.extend_from_slice(&bytes);
            bytes = padded;
        }
        return Ok(bytes);
    }
}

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

#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn generate_prime_sync<'js>(
    ctx: Ctx<'js>,
    size_bits: u32,
    safe: bool,
    add: Option<TypedArray<'js, u8>>,
    rem: Option<TypedArray<'js, u8>>,
    checks: u32,
) -> Result<TypedArray<'js, u8>> {
    let add = add.map(|value| super::copy_typed_bytes(&value));
    let rem = rem.map(|value| super::copy_typed_bytes(&value));
    let output = generate_prime_bytes(size_bits, safe, add.as_deref(), rem.as_deref(), checks)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

// ---------------------------------------------------------------------------
// Diffie-Hellman modular arithmetic
// ---------------------------------------------------------------------------

#[rquickjs::function]
fn mod_pow<'js>(
    ctx: Ctx<'js>,
    base: TypedArray<'js, u8>,
    exponent: TypedArray<'js, u8>,
    modulus: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let base = BigUint::from_bytes_be(&super::copy_typed_bytes(&base));
    let exponent = BigUint::from_bytes_be(&super::copy_typed_bytes(&exponent));
    let modulus = BigUint::from_bytes_be(&super::copy_typed_bytes(&modulus));
    if modulus.is_zero() {
        return Err(crypto_error(
            &ctx,
            "ERR_INVALID_ARG_VALUE",
            "The modulus must not be zero",
        ));
    }
    let output = base.modpow(&exponent, &modulus).to_bytes_be();
    TypedArray::new(ctx, output)
}

// ---------------------------------------------------------------------------
// ECDH (P-256 and P-384)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Curve {
    P256,
    P384,
}

impl Curve {
    fn parse(name: &str) -> Option<Self> {
        match name.to_ascii_lowercase().as_str() {
            "prime256v1" | "secp256r1" | "p-256" | "p256" => Some(Self::P256),
            "secp384r1" | "p-384" | "p384" => Some(Self::P384),
            _ => None,
        }
    }

    fn scalar_len(self) -> usize {
        match self {
            Self::P256 => 32,
            Self::P384 => 48,
        }
    }
}

fn ecdh_public_for(curve: Curve, scalar: &[u8]) -> std::result::Result<Vec<u8>, CryptoFailure> {
    match curve {
        Curve::P256 => {
            let secret = p256::SecretKey::from_slice(scalar).map_err(|_| {
                CryptoFailure::new("ERR_CRYPTO_INVALID_KEYTYPE", "Invalid EC private key")
            })?;
            Ok(secret
                .public_key()
                .to_encoded_point(false)
                .as_bytes()
                .to_vec())
        }
        Curve::P384 => {
            let secret = p384::SecretKey::from_slice(scalar).map_err(|_| {
                CryptoFailure::new("ERR_CRYPTO_INVALID_KEYTYPE", "Invalid EC private key")
            })?;
            Ok(secret
                .public_key()
                .to_encoded_point(false)
                .as_bytes()
                .to_vec())
        }
    }
}

fn ecdh_generate_scalar(curve: Curve) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let length = curve.scalar_len();
    loop {
        let bytes = super::node_crypto::random_bytes_vec(length)?;
        let valid = match curve {
            Curve::P256 => p256::SecretKey::from_slice(&bytes).is_ok(),
            Curve::P384 => p384::SecretKey::from_slice(&bytes).is_ok(),
        };
        if valid {
            return Ok(bytes);
        }
    }
}

fn ecdh_compute_secret(
    curve: Curve,
    scalar: &[u8],
    peer: &[u8],
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let invalid_peer = || {
        CryptoFailure::new(
            "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY",
            "Public key is invalid",
        )
    };
    match curve {
        Curve::P256 => {
            let secret = p256::SecretKey::from_slice(scalar).map_err(|_| {
                CryptoFailure::new("ERR_CRYPTO_INVALID_KEYTYPE", "Invalid EC private key")
            })?;
            let peer = p256::PublicKey::from_sec1_bytes(peer).map_err(|_| invalid_peer())?;
            let shared = p256::ecdh::diffie_hellman(secret.to_nonzero_scalar(), peer.as_affine());
            Ok(shared.raw_secret_bytes().to_vec())
        }
        Curve::P384 => {
            let secret = p384::SecretKey::from_slice(scalar).map_err(|_| {
                CryptoFailure::new("ERR_CRYPTO_INVALID_KEYTYPE", "Invalid EC private key")
            })?;
            let peer = p384::PublicKey::from_sec1_bytes(peer).map_err(|_| invalid_peer())?;
            let shared = p384::ecdh::diffie_hellman(secret.to_nonzero_scalar(), peer.as_affine());
            Ok(shared.raw_secret_bytes().to_vec())
        }
    }
}

fn ecdh_convert(
    curve: Curve,
    peer: &[u8],
    compressed: bool,
    hybrid: bool,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let invalid = || {
        CryptoFailure::new(
            "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY",
            "Public key is invalid",
        )
    };
    match curve {
        Curve::P256 => {
            let point = p256::PublicKey::from_sec1_bytes(peer).map_err(|_| invalid())?;
            let encoded = point.to_encoded_point(compressed);
            let mut bytes = encoded.as_bytes().to_vec();
            if hybrid && !compressed {
                bytes[0] = 0x06 | (bytes[bytes.len() - 1] & 1);
            }
            Ok(bytes)
        }
        Curve::P384 => {
            let point = p384::PublicKey::from_sec1_bytes(peer).map_err(|_| invalid())?;
            let encoded = point.to_encoded_point(compressed);
            let mut bytes = encoded.as_bytes().to_vec();
            if hybrid && !compressed {
                bytes[0] = 0x06 | (bytes[bytes.len() - 1] & 1);
            }
            Ok(bytes)
        }
    }
}

fn parse_curve(ctx: &Ctx<'_>, name: &str) -> Result<Curve> {
    Curve::parse(name).ok_or_else(|| {
        crypto_error(
            ctx,
            "ERR_CRYPTO_INVALID_CURVE",
            &format!("Invalid EC curve name: {name}"),
        )
    })
}

#[rquickjs::function]
fn ecdh_generate<'js>(ctx: Ctx<'js>, curve: String) -> Result<TypedArray<'js, u8>> {
    let curve = parse_curve(&ctx, &curve)?;
    let output = ecdh_generate_scalar(curve)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn ecdh_public<'js>(
    ctx: Ctx<'js>,
    curve: String,
    scalar: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let curve = parse_curve(&ctx, &curve)?;
    let scalar = super::copy_typed_bytes(&scalar);
    let output = ecdh_public_for(curve, &scalar)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn ecdh_compute<'js>(
    ctx: Ctx<'js>,
    curve: String,
    scalar: TypedArray<'js, u8>,
    peer: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let curve = parse_curve(&ctx, &curve)?;
    let scalar = super::copy_typed_bytes(&scalar);
    let peer = super::copy_typed_bytes(&peer);
    let output = ecdh_compute_secret(curve, &scalar, &peer)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn ecdh_convert_key<'js>(
    ctx: Ctx<'js>,
    curve: String,
    peer: TypedArray<'js, u8>,
    compressed: bool,
    hybrid: bool,
) -> Result<TypedArray<'js, u8>> {
    let curve = parse_curve(&ctx, &curve)?;
    let peer = super::copy_typed_bytes(&peer);
    let output = ecdh_convert(curve, &peer, compressed, hybrid)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

// ---------------------------------------------------------------------------
// Asynchronous variants
// ---------------------------------------------------------------------------

#[cfg(feature = "async-io")]
fn reject_failure<'js>(ctx: &Ctx<'js>, failure: CryptoFailure) -> Result<Value<'js>> {
    let exception = rquickjs::Exception::from_message(ctx.clone(), &failure.message)?;
    let object = exception.into_object();
    object.set("code", failure.code)?;
    Ok(object.into_value())
}

#[cfg(feature = "async-io")]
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
    maxmem: u32,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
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
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(())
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
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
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
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(())
}

#[cfg(feature = "async-io")]
#[rquickjs::function]
fn check_prime_async<'js>(
    ctx: Ctx<'js>,
    candidate: TypedArray<'js, u8>,
    checks: u32,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let candidate = super::copy_typed_bytes(&candidate);
    let future = async move {
        match blocking::unblock(move || check_prime_bytes(&candidate, checks)).await {
            Ok(output) => TaskDelivery::resolve(move |ctx| output.into_js(ctx)),
            Err(failure) => TaskDelivery::reject(move |ctx| reject_failure(ctx, failure)),
        }
    };
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(())
}

#[cfg(feature = "async-io")]
#[rquickjs::function]
#[allow(clippy::too_many_arguments)]
fn generate_prime_async<'js>(
    ctx: Ctx<'js>,
    size_bits: u32,
    safe: bool,
    add: Option<TypedArray<'js, u8>>,
    rem: Option<TypedArray<'js, u8>>,
    checks: u32,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let shared = super::shared(&ctx)?;
    let add = add.map(|value| super::copy_typed_bytes(&value));
    let rem = rem.map(|value| super::copy_typed_bytes(&value));
    let future = async move {
        match blocking::unblock(move || {
            generate_prime_bytes(size_bits, safe, add.as_deref(), rem.as_deref(), checks)
        })
        .await
        {
            Ok(output) => TaskDelivery::resolve(move |ctx| {
                Ok(TypedArray::new(ctx.clone(), output)?.into_value())
            }),
            Err(failure) => TaskDelivery::reject(move |ctx| reject_failure(ctx, failure)),
        }
    };
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, future)?;
    Ok(())
}

/// Install the extended private primitives on `njs.crypto`.
pub fn install<'js>(crypto: &Object<'js>) -> Result<()> {
    crypto.set("scrypt", js_scrypt_sync)?;
    crypto.set("argon2", js_argon2_sync)?;
    crypto.set("checkPrime", js_check_prime_sync)?;
    crypto.set("generatePrime", js_generate_prime_sync)?;
    crypto.set("modPow", js_mod_pow)?;
    crypto.set("ecdhGenerate", js_ecdh_generate)?;
    crypto.set("ecdhPublic", js_ecdh_public)?;
    crypto.set("ecdhCompute", js_ecdh_compute)?;
    crypto.set("ecdhConvertKey", js_ecdh_convert_key)?;
    #[cfg(feature = "async-io")]
    {
        crypto.set("scryptAsync", js_scrypt_async)?;
        crypto.set("argon2Async", js_argon2_async)?;
        crypto.set("checkPrimeAsync", js_check_prime_async)?;
        crypto.set("generatePrimeAsync", js_generate_prime_async)?;
    }
    Ok(())
}
