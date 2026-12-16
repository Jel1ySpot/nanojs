use super::*;
use openssl::hash::{Hasher, MessageDigest};
use rquickjs::{
    class::{Trace, Tracer},
    Class, JsLifetime,
};

pub(super) fn digest(name: &str) -> Option<MessageDigest> {
    let name = Algorithm::parse(name).map(Algorithm::name).unwrap_or(name);
    MessageDigest::from_name(name)
}
fn failure(ctx: &Ctx, error: openssl::error::ErrorStack) -> rquickjs::Error {
    crypto_error(ctx, "ERR_CRYPTO_OPERATION_FAILED", &error.to_string())
}
#[rquickjs::class]
struct HashState {
    inner: Option<Hasher>,
    output: Option<usize>,
}
impl<'js> Trace<'js> for HashState {
    fn trace<'a>(&self, _: Tracer<'a, 'js>) {}
}
unsafe impl<'js> JsLifetime<'js> for HashState {
    type Changed<'to> = Self;
}
#[rquickjs::methods]
impl HashState {
    fn update(&mut self, ctx: Ctx<'_>, input: TypedArray<'_, u8>) -> Result<()> {
        // No JS can run while OpenSSL borrows this view.
        let bytes = unsafe { input.as_bytes() }
            .ok_or_else(|| crypto_error(&ctx, "ERR_INVALID_ARG_TYPE", "The buffer was detached"))?;

        let state = self.inner.as_mut().ok_or_else(|| {
            crypto_error(&ctx, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called")
        })?;
        state.update(bytes).map_err(|e| failure(&ctx, e))
    }
    fn digest<'js>(&mut self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        let mut hash = self.inner.take().ok_or_else(|| {
            crypto_error(&ctx, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called")
        })?;
        let bytes = if let Some(length) = self.output {
            let mut output =
                allocate_key(length as u32).map_err(|e| crypto_error(&ctx, e.code, &e.message))?;
            if length != 0 {
                hash.finish_xof(&mut output).map_err(|e| failure(&ctx, e))?;
            }
            output
        } else {
            hash.finish().map_err(|e| failure(&ctx, e))?.to_vec()
        };
        TypedArray::new(ctx, bytes)
    }
    fn copy<'js>(&self, ctx: Ctx<'js>, length: Option<u32>) -> Result<Class<'js, Self>> {
        Class::instance(
            ctx,
            Self {
                inner: self.inner.clone(),
                output: self.output.map(|size| length.map_or(size, |n| n as usize)),
            },
        )
    }
}
#[rquickjs::function]
fn digest_size(name: String) -> Option<usize> {
    digest(&name).map(|md| md.size())
}
#[rquickjs::function]
fn hash_create<'js>(
    ctx: Ctx<'js>,
    name: String,
    length: Option<u32>,
) -> Result<Class<'js, HashState>> {
    let md = digest(&name)
        .ok_or_else(|| crypto_error(&ctx, "ERR_CRYPTO_INVALID_DIGEST", "Invalid digest"))?;
    let inner = Some(Hasher::new(md).map_err(|e| failure(&ctx, e))?);
    Class::instance(
        ctx,
        HashState {
            inner,
            output: length.map(|n| n as usize),
        },
    )
}
pub(super) fn install(crypto: &Object) -> Result<()> {
    crypto.set("hashCreate", js_hash_create)?;
    crypto.set("digestSize", js_digest_size)?;
    Ok(())
}
