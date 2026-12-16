use super::crypto_error;
use openssl::pkcs12::Pkcs12;
use rquickjs::{Array, Ctx, Object, Result, TypedArray};
#[rquickjs::function]
fn parse<'js>(ctx: Ctx<'js>, input: TypedArray<'js, u8>, pass: String) -> Result<Object<'js>> {
    if pass.as_bytes().contains(&0) {
        return Err(crypto_error(
            &ctx,
            "ERR_INVALID_ARG_VALUE",
            "options.passphrase must not contain null bytes",
        ));
    }
    let invalid = || {
        crypto_error(
            &ctx,
            "ERR_CRYPTO_OPERATION_FAILED",
            "Input is not a valid PKCS#12 bundle",
        )
    };
    let der = unsafe { input.as_bytes() }.ok_or_else(invalid)?;
    let bundle = Pkcs12::from_der(der).map_err(|_| invalid())?;
    let parsed = bundle.parse2(&pass).map_err(|stack| {
        let code = if stack
            .errors()
            .iter()
            .any(|e| e.reason() == Some("mac verify failure"))
        {
            "ERR_OSSL_PKCS12_MAC_VERIFY_FAILURE"
        } else if stack
            .errors()
            .iter()
            .any(|e| e.reason() == Some("unsupported"))
        {
            "ERR_CRYPTO_UNSUPPORTED_OPERATION"
        } else {
            "ERR_CRYPTO_OPERATION_FAILED"
        };
        crypto_error(&ctx, code, &stack.to_string())
    })?;
    let encode = |der: std::result::Result<Vec<u8>, openssl::error::ErrorStack>| {
        TypedArray::new(ctx.clone(), der.map_err(|_| invalid())?)
    };
    let out = Object::new(ctx.clone())?;
    if let Some(key) = parsed.pkey {
        out.set("key", encode(key.private_key_to_pkcs8())?)?;
    }
    if let Some(cert) = parsed.cert {
        out.set("cert", encode(cert.to_der())?)?;
    }
    let ca = Array::new(ctx.clone())?;
    if let Some(chain) = parsed.ca {
        for (i, cert) in chain.iter().enumerate() {
            ca.set(i, encode(cert.to_der())?)?;
        }
    }
    out.set("ca", ca)?;
    Ok(out)
}
pub(super) fn install(crypto: &Object) -> Result<()> {
    crypto.set("parsePKCS12", js_parse)
}
