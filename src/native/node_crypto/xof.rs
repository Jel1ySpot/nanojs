use super::{allocate_key, crypto_error};
use rquickjs::{Ctx, Object, Result, TypedArray};
fn turbo(
    mut hash: impl sha3::digest::ExtendableOutput + sha3::digest::Update,
    input: &[u8],
    out: &mut [u8],
) {
    use sha3::digest::XofReader;
    hash.update(input);
    hash.finalize_xof().read(out);
}
fn kangaroo(mut hash: impl k12::ExtendableOutput + k12::Update, input: &[u8], out: &mut [u8]) {
    use k12::XofReader;
    hash.update(input);
    hash.finalize_xof().read(out);
}
#[rquickjs::function]
fn digest<'js>(
    ctx: Ctx<'js>,
    name: String,
    data: TypedArray<'js, u8>,
    length: u32,
    domain: u8,
    custom: TypedArray<'js, u8>,
) -> Result<TypedArray<'js, u8>> {
    let mut output = allocate_key(length).map_err(|e| crypto_error(&ctx, e.code, &e.message))?;
    if !(1..=127).contains(&domain) {
        return Err(crypto_error(
            &ctx,
            "ERR_OUT_OF_RANGE",
            "Invalid domain separation",
        ));
    }
    // No engine calls until both borrowed views have been consumed.
    let input = unsafe { data.as_bytes() }.unwrap_or_default();
    let custom = unsafe { custom.as_bytes() }.unwrap_or_default();
    match name.as_str() {
        "TURBOSHAKE128" => turbo(
            sha3::TurboShake128::from_core(sha3::TurboShake128Core::new(domain)),
            input,
            &mut output,
        ),
        "TURBOSHAKE256" => turbo(
            sha3::TurboShake256::from_core(sha3::TurboShake256Core::new(domain)),
            input,
            &mut output,
        ),
        "KT128" => kangaroo(
            k12::CustomRefKt128::new_customized(custom),
            input,
            &mut output,
        ),
        "KT256" => kangaroo(
            k12::CustomRefKt256::new_customized(custom),
            input,
            &mut output,
        ),
        _ => {
            return Err(crypto_error(
                &ctx,
                "ERR_CRYPTO_INVALID_DIGEST",
                "Invalid digest",
            ))
        }
    }
    TypedArray::new(ctx, output)
}
pub(super) fn install(bridge: &Object) -> Result<()> {
    bridge.set("xof", js_digest)
}
