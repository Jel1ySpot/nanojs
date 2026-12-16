use super::crypto_error;
use foreign_types::ForeignType;
use openssl::{bn::BigNum, dh::Dh, error::ErrorStack, pkey::Params};
use rquickjs::{Ctx, Object, Result, TypedArray};
fn failure(ctx: &Ctx, stack: ErrorStack) -> rquickjs::Error {
    crypto_error(ctx, "ERR_CRYPTO_OPERATION_FAILED", &stack.to_string())
}
fn number(view: &TypedArray<u8>) -> std::result::Result<BigNum, ErrorStack> {
    // BigNum takes a copy synchronously, before any JS can run.
    BigNum::from_slice(unsafe { view.as_bytes() }.ok_or_else(ErrorStack::get)?)
}
fn params(p: &TypedArray<u8>, g: &TypedArray<u8>) -> std::result::Result<Dh<Params>, ErrorStack> {
    Dh::from_pqg(number(p)?, None, number(g)?)
}
#[rquickjs::function]
fn prime<'js>(ctx: Ctx<'js>, bits: u32, generator: u32) -> Result<TypedArray<'js, u8>> {
    let dh = Dh::generate_params(bits, generator).map_err(|e| failure(&ctx, e))?;
    TypedArray::new(ctx, dh.prime_p().to_vec())
}
#[rquickjs::function]
fn check(ctx: Ctx<'_>, p: TypedArray<'_, u8>, g: TypedArray<'_, u8>) -> Result<i32> {
    let dh = params(&p, &g).map_err(|e| failure(&ctx, e))?;
    let mut code = 0;
    if unsafe { openssl_sys::DH_check(dh.as_ptr(), &mut code) } != 1 {
        return Err(failure(&ctx, ErrorStack::get()));
    }
    Ok(code)
}
#[rquickjs::function]
fn generate<'js>(
    ctx: Ctx<'js>,
    p: TypedArray<'js, u8>,
    g: TypedArray<'js, u8>,
    private: Option<TypedArray<'js, u8>>,
) -> Result<Object<'js>> {
    let keys = params(&p, &g)
        .and_then(|params| match private {
            Some(secret) => params.set_private_key(number(&secret)?),
            None => params.generate_key(),
        })
        .map_err(|e| failure(&ctx, e))?;
    let object = Object::new(ctx.clone())?;
    object.set(
        "privateKey",
        TypedArray::new(ctx.clone(), keys.private_key().to_vec())?,
    )?;
    object.set(
        "publicKey",
        TypedArray::new(ctx, keys.public_key().to_vec())?,
    )?;
    Ok(object)
}
#[rquickjs::function]
fn compute<'js>(
    ctx: Ctx<'js>,
    p: TypedArray<'js, u8>,
    g: TypedArray<'js, u8>,
    private: TypedArray<'js, u8>,
    peer: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let dh = params(&p, &g)
        .and_then(|dh| dh.set_private_key(number(&private)?))
        .map_err(|e| failure(&ctx, e))?;
    let peer = number(&peer).map_err(|e| failure(&ctx, e))?;
    let mut result = vec![0; dh.prime_p().num_bytes() as usize];
    // DH_compute_key omits leading zero octets. Node always returns a padded secret.
    let n = unsafe { openssl_sys::DH_compute_key(result.as_mut_ptr(), peer.as_ptr(), dh.as_ptr()) };
    if n <= 0 {
        return Err(failure(&ctx, ErrorStack::get()));
    }
    let start = result.len() - n as usize;
    result.copy_within(..n as usize, start);
    result[..start].fill(0);
    TypedArray::new(ctx, result)
}
pub(super) fn install(crypto: &Object) -> Result<()> {
    crypto.set("dhPrime", js_prime)?;
    crypto.set("dhCheck", js_check)?;
    crypto.set("dhGenerate", js_generate)?;
    crypto.set("dhCompute", js_compute)
}
