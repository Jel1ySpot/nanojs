use super::{allocate_key, hash, CryptoFailure};
use openssl::{kdf, md::Md};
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
pub(super) fn pbkdf2_bytes(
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

pub(super) fn hkdf_bytes(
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
