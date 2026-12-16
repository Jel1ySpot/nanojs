use super::{crypto_error, keys::failure, provider};
use foreign_types::ForeignType;
use openssl::{
    bn::BigNum,
    ecdsa::EcdsaSig,
    encrypt::{Decrypter, Encrypter},
    error::ErrorStack,
    hash::MessageDigest,
    pkey::{Id, PKeyRef, Private, Public},
    rsa::Padding,
    sign::{RsaPssSaltlen, Signer, Verifier},
};
use openssl::{hash::hash, md::Md, md_ctx::MdCtx, pkey_ctx::PkeyCtx};
use rquickjs::{Ctx, Result};
fn digest(name: &str) -> Option<MessageDigest> {
    match name.to_ascii_lowercase().as_str() {
        "sha-1" => Some(MessageDigest::sha1()),
        "sha-256" => Some(MessageDigest::sha256()),
        "sha-384" => Some(MessageDigest::sha384()),
        "sha-512" => Some(MessageDigest::sha512()),
        _ => MessageDigest::from_name(name),
    }
}
fn algorithm<T: openssl::pkey::HasPublic>(
    ctx: &Ctx,
    key: &PKeyRef<T>,
    name: Option<&str>,
    stream: bool,
) -> Result<Option<MessageDigest>> {
    let id = key.id();
    if matches!(id, Id::ED25519 | Id::ED448) || (id.as_raw() == -1 && provider::name(key) != "sm2")
    {
        if stream {
            return Err(crypto_error(
                ctx,
                "ERR_CRYPTO_UNSUPPORTED_OPERATION",
                "Unsupported crypto operation",
            ));
        }
        if name.is_some() {
            return Err(crypto_error(
                ctx,
                "ERR_OSSL_INVALID_DIGEST",
                "invalid digest",
            ));
        }
        return Ok(None);
    }
    digest(name.unwrap_or("sha256"))
        .map(Some)
        .ok_or_else(|| crypto_error(ctx, "ERR_CRYPTO_INVALID_DIGEST", "Invalid digest"))
}
fn signature_width<T: openssl::pkey::HasPublic>(key: &PKeyRef<T>, encoding: &str) -> usize {
    if encoding != "ieee-p1363" {
        return 0;
    }
    match key.id() {
        Id::EC => key.bits().div_ceil(8) as usize,
        Id::DSA => key.dsa().map_or(0, |k| k.q().num_bytes() as usize),
        _ => 0,
    }
}
macro_rules! pss {
    ($op:ident,$padding:ident,$salt:ident,$fail:ident) => {
        if let Some(pad) = $padding {
            $op.set_rsa_padding(Padding::from_raw(pad)).map_err($fail)?;
        }
        if let Some(length) = $salt {
            $op.set_rsa_pss_saltlen(RsaPssSaltlen::custom(length))
                .map_err($fail)?;
        }
    };
}
pub(super) fn sign(
    ctx: &Ctx,
    key: &PKeyRef<Private>,
    name: Option<&str>,
    input: &[u8],
    encoding: &str,
    padding: Option<i32>,
    salt: Option<i32>,
    context: Option<&[u8]>,
    stream: bool,
) -> Result<Vec<u8>> {
    let fail = |e| failure(ctx, e);
    let algorithm = algorithm(ctx, key, name, stream)?;
    if let Some(context) = context.filter(|_| algorithm.is_none()) {
        let mut md = MdCtx::new().map_err(fail)?;
        let op = md.digest_sign_init(None, key).map_err(fail)?;
        provider::signature_context(op, key.id(), context).map_err(fail)?;
        let mut output = Vec::new();
        md.digest_sign_to_vec(input, &mut output).map_err(fail)?;
        return Ok(output);
    }
    let salt = salt.or_else(|| {
        (padding == Some(Padding::PKCS1_PSS.as_raw()) && key.id() == Id::RSA).then_some(-2)
    });
    let result = if stream {
        let md = algorithm.unwrap();
        let digest = hash(md, input).map_err(fail)?;
        let mut op = PkeyCtx::new(key).map_err(fail)?;
        op.sign_init().map_err(fail)?;
        pss!(op, padding, salt, fail);
        op.set_signature_md(
            Md::from_nid(md.type_())
                .ok_or_else(|| crypto_error(ctx, "ERR_CRYPTO_INVALID_DIGEST", "Invalid digest"))?,
        )
        .map_err(fail)?;
        let mut output = Vec::new();
        op.sign_to_vec(&digest, &mut output).map_err(fail)?;
        output
    } else {
        let mut op = match algorithm {
            Some(md) => Signer::new(md, key),
            None => Signer::new_without_digest(key),
        }
        .map_err(fail)?;
        pss!(op, padding, salt, fail);
        op.sign_oneshot_to_vec(input).map_err(fail)?
    };
    let width = signature_width(key, encoding);
    if width == 0 {
        return Ok(result);
    }
    let sig = EcdsaSig::from_der(&result).map_err(fail)?;
    let mut raw = sig.r().to_vec_padded(width as i32).map_err(fail)?;
    raw.extend(sig.s().to_vec_padded(width as i32).map_err(fail)?);
    Ok(raw)
}
pub(super) fn verify(
    ctx: &Ctx,
    key: &PKeyRef<Public>,
    name: Option<&str>,
    input: &[u8],
    signature: &[u8],
    encoding: &str,
    padding: Option<i32>,
    salt: Option<i32>,
    context: Option<&[u8]>,
    stream: bool,
) -> Result<bool> {
    let fail = |e| failure(ctx, e);
    let algorithm = algorithm(ctx, key, name, stream)?;
    if key.id() == Id::ED25519 {
        let raw = key.raw_public_key().map_err(fail)?;
        let Ok(point) = curve25519_dalek::edwards::CompressedEdwardsY::from_slice(&raw) else {
            return Ok(false);
        };
        if point.decompress().is_none_or(|p| p.is_small_order()) {
            return Ok(false);
        }
    }
    if key.id() == Id::ED448 {
        let raw = key.raw_public_key().map_err(fail)?;
        // Ed448's cofactor-four subgroup has y = 0 or ±1 modulo 2^448 - 2^224 - 1.
        let mut minus_one = [0xff; 56];
        minus_one[0] = 0xfe;
        minus_one[28] = 0xfe;
        if raw.len() != 57
            || raw[0] <= 1 && raw[1..56].iter().all(|&b| b == 0)
            || raw[..56] == minus_one
        {
            return Ok(false);
        }
    }
    if let Some(context) = context.filter(|_| algorithm.is_none()) {
        let mut md = MdCtx::new().map_err(fail)?;
        let op = md.digest_verify_init(None, key).map_err(fail)?;
        provider::signature_context(op, key.id(), context).map_err(fail)?;
        let status = unsafe {
            openssl_sys::EVP_DigestVerify(
                md.as_ptr(),
                signature.as_ptr(),
                signature.len(),
                input.as_ptr(),
                input.len(),
            )
        };
        if status < 0 {
            return Err(fail(ErrorStack::get()));
        }
        if status == 0 {
            let _ = ErrorStack::get();
        }
        return Ok(status == 1);
    }

    let width = signature_width(key, encoding);
    let der;
    let sig = if width > 0 {
        if signature.len() != 2 * width {
            return Ok(false);
        }
        let r = BigNum::from_slice(&signature[..width]).map_err(fail)?;
        let s = BigNum::from_slice(&signature[width..]).map_err(fail)?;
        der = EcdsaSig::from_private_components(r, s)
            .and_then(|s| s.to_der())
            .map_err(fail)?;
        &der[..]
    } else {
        if matches!(key.id(), Id::EC | Id::DSA) && EcdsaSig::from_der(signature).is_err() {
            return Ok(false);
        }
        signature
    };
    if stream {
        let md = algorithm.unwrap();
        let digest = hash(md, input).map_err(fail)?;
        let mut op = PkeyCtx::new(key).map_err(fail)?;
        op.verify_init().map_err(fail)?;
        pss!(op, padding, salt, fail);
        op.set_signature_md(
            Md::from_nid(md.type_())
                .ok_or_else(|| crypto_error(ctx, "ERR_CRYPTO_INVALID_DIGEST", "Invalid digest"))?,
        )
        .map_err(fail)?;
        let status = unsafe {
            openssl_sys::EVP_PKEY_verify(
                op.as_ptr(),
                sig.as_ptr(),
                sig.len(),
                digest.as_ptr(),
                digest.len(),
            )
        };
        if status < 0 {
            return Err(fail(ErrorStack::get()));
        }
        if status == 0 {
            let _ = ErrorStack::get();
        }
        return Ok(status == 1);
    }
    let mut op = match algorithm {
        Some(md) => Verifier::new(md, key),
        None => Verifier::new_without_digest(key),
    }
    .map_err(fail)?;
    pss!(op, padding, salt, fail);
    op.verify_oneshot(sig, input).map_err(fail)
}
macro_rules! rsa_operation {
    ($name:ident,$mode:ident,$kind:ty,$reverse:ident) => {
        pub(super) fn $name(
            key: &PKeyRef<$kind>,
            data: &[u8],
            padding: i32,
            hash: &str,
            mgf: &str,
            label: &[u8],
        ) -> std::result::Result<Vec<u8>, ErrorStack> {
            let reverse = padding < 0;
            let pad = Padding::from_raw(padding.checked_abs().ok_or_else(ErrorStack::get)?);
            let mut output = vec![0; key.size()];
            let n = if reverse {
                key.rsa()?.$reverse(data, &mut output, pad)?
            } else {
                let mut op = $mode::new(key)?;
                op.set_rsa_padding(pad)?;
                if pad == Padding::PKCS1_OAEP {
                    op.set_rsa_oaep_md(digest(hash).ok_or_else(ErrorStack::get)?)?;
                    op.set_rsa_mgf1_md(digest(mgf).ok_or_else(ErrorStack::get)?)?;
                    if !label.is_empty() {
                        op.set_rsa_oaep_label(label)?;
                    }
                }
                op.$name(data, &mut output)?
            };
            output.truncate(n);
            Ok(output)
        }
    };
}
rsa_operation!(encrypt, Encrypter, Public, public_decrypt);
rsa_operation!(decrypt, Decrypter, Private, private_encrypt);
