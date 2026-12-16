//! Private WebCrypto bindings shared with Node.
mod key_io;
mod keys;
mod provider;
mod rsa_primes;
mod signatures;
use super::crypto::crypto_error;
use rquickjs::{Ctx, Object, Result, TypedArray};

#[rquickjs::function]
fn wc_digest<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    data: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let bytes = super::copy_typed_bytes(&data);
    let output = super::crypto::digest_bytes(&algorithm, &bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn wc_hmac_sign<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    data: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let key = super::copy_typed_bytes(&key);
    let data = super::copy_typed_bytes(&data);
    let output = super::crypto::hmac_sign_bytes(&algorithm, &key, &data)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn wc_hmac_verify<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    data: TypedArray<'js, u8>,
    signature: TypedArray<'js, u8>,
) -> Result<bool> {
    let key = super::copy_typed_bytes(&key);
    let data = super::copy_typed_bytes(&data);
    let signature = super::copy_typed_bytes(&signature);
    super::crypto::hmac_verify_bytes(&algorithm, &key, &data, &signature)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))
}

#[rquickjs::function]
fn wc_aes_gcm_seal<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    aad: TypedArray<'js, u8>,
    plaintext: TypedArray<'js, u8>,
) -> Result<Object<'js>> {
    let key = super::copy_typed_bytes(&key);
    let nonce = super::copy_typed_bytes(&nonce);
    let aad = super::copy_typed_bytes(&aad);
    let plaintext = super::copy_typed_bytes(&plaintext);
    let (ciphertext, tag) =
        super::crypto::aes_gcm_seal_bytes(&algorithm, &key, &nonce, &aad, &plaintext)
            .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    let output = Object::new(ctx.clone())?;
    output.set("ciphertext", TypedArray::new(ctx.clone(), ciphertext)?)?;
    output.set("tag", TypedArray::new(ctx, tag)?)?;
    Ok(output)
}

#[rquickjs::function]
fn wc_aes_gcm_open<'js>(
    ctx: Ctx<'js>,
    algorithm: String,
    key: TypedArray<'js, u8>,
    nonce: TypedArray<'js, u8>,
    aad: TypedArray<'js, u8>,
    ciphertext: TypedArray<'js, u8>,
    tag: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let key = super::copy_typed_bytes(&key);
    let nonce = super::copy_typed_bytes(&nonce);
    let aad = super::copy_typed_bytes(&aad);
    let ciphertext = super::copy_typed_bytes(&ciphertext);
    let tag = super::copy_typed_bytes(&tag);
    let plaintext =
        super::crypto::aes_gcm_open_bytes(&algorithm, &key, &nonce, &aad, &ciphertext, &tag)
            .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, plaintext)
}

#[rquickjs::function]
fn wc_random_bytes<'js>(ctx: Ctx<'js>, size: u32) -> Result<TypedArray<'js, u8>> {
    let output = super::crypto::random_bytes_vec(size as usize)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    TypedArray::new(ctx, output)
}

#[rquickjs::function]
fn wc_random_fill<'js>(ctx: Ctx<'js>, target: TypedArray<'js, u8>) -> Result<u32> {
    let length = target.len();
    let Some(raw) = target.as_raw() else {
        return Err(crypto_error(
            &ctx,
            "ERR_INVALID_ARG_TYPE",
            "The buffer was detached",
        ));
    };
    // SAFETY: see `node_crypto::random_fill`; no JavaScript runs while the
    // slice is borrowed.
    let bytes = unsafe { std::slice::from_raw_parts_mut(raw.as_ptr() as *mut u8, length) };
    super::crypto::random_fill_bytes(bytes)
        .map_err(|failure| crypto_error(&ctx, failure.code, &failure.message))?;
    Ok(length as u32)
}

#[cfg(feature = "node")]
pub(crate) fn install_node_keys(crypto: &Object) -> Result<()> {
    key_io::install(crypto)
}
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = Object::new(ctx.clone())?;
    key_io::install(&bridge)?;
    #[cfg(feature = "node")]
    super::node_crypto::install_shared(&bridge)?;
    bridge.set("digest", js_wc_digest)?;
    bridge.set("hmacSign", js_wc_hmac_sign)?;
    bridge.set("hmacVerify", js_wc_hmac_verify)?;
    bridge.set("aesGcmSeal", js_wc_aes_gcm_seal)?;
    bridge.set("aesGcmOpen", js_wc_aes_gcm_open)?;
    bridge.set("randomBytes", js_wc_random_bytes)?;
    bridge.set("randomFill", js_wc_random_fill)?;
    Ok(bridge)
}
