//! Digest, HMAC, secure randomness and AES-GCM shared by WebCrypto and Node.
use ring::{
    aead::{self, Aad, LessSafeKey, Nonce, UnboundKey, AES_128_GCM, AES_256_GCM},
    digest, hmac,
    rand::{SecureRandom, SystemRandom},
};
use rquickjs::{Ctx, Exception};
/// Digest algorithms for which `ring` provides a vetted implementation.
///
/// SHA-1 is retained as a legacy compatibility algorithm; callers that need a
/// collision-resistant hash should choose SHA-256 or stronger.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Algorithm {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl Algorithm {
    pub(super) fn digest(self) -> &'static digest::Algorithm {
        match self {
            Self::Sha1 => &digest::SHA1_FOR_LEGACY_USE_ONLY,
            Self::Sha256 => &digest::SHA256,
            Self::Sha384 => &digest::SHA384,
            Self::Sha512 => &digest::SHA512,
        }
    }

    pub(super) fn hmac(self) -> hmac::Algorithm {
        match self {
            Self::Sha1 => hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
            Self::Sha256 => hmac::HMAC_SHA256,
            Self::Sha384 => hmac::HMAC_SHA384,
            Self::Sha512 => hmac::HMAC_SHA512,
        }
    }

    /// Accept the OpenSSL spellings Node accepts for this subset.
    pub(crate) fn parse(input: &str) -> Option<Self> {
        match input.to_ascii_lowercase().as_str() {
            "sha1" | "sha-1" | "rsa-sha1" => Some(Self::Sha1),
            "sha256" | "sha-256" | "sha2-256" | "rsa-sha256" => Some(Self::Sha256),
            "sha384" | "sha-384" | "sha2-384" | "rsa-sha384" => Some(Self::Sha384),
            "sha512" | "sha-512" | "sha2-512" | "rsa-sha512" => Some(Self::Sha512),
            _ => None,
        }
    }
}

pub(crate) fn crypto_error<'js>(ctx: &Ctx<'js>, code: &str, message: &str) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), message) {
        Ok(exception) => {
            let object = exception.as_object();
            if let Err(err) = object
                .remove("message")
                .and_then(|_| {
                    object.prop(
                        "message",
                        rquickjs::object::Property::from(message)
                            .writable()
                            .configurable(),
                    )
                })
                .and_then(|_| object.set("code", code))
            {
                return err;
            }
            exception.throw()
        }
        Err(error) => error,
    }
}

pub(crate) struct CryptoFailure {
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

impl CryptoFailure {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub(crate) fn invalid_digest(algorithm: &str) -> Self {
        Self::new(
            "ERR_CRYPTO_INVALID_DIGEST",
            format!("Invalid digest: {algorithm}"),
        )
    }
}

pub(crate) fn digest_bytes(
    algorithm: &str,
    data: &[u8],
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let algorithm =
        Algorithm::parse(algorithm).ok_or_else(|| CryptoFailure::invalid_digest(algorithm))?;
    Ok(digest::digest(algorithm.digest(), data).as_ref().to_vec())
}

pub(crate) fn hmac_sign_bytes(
    algorithm: &str,
    key: &[u8],
    data: &[u8],
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let algorithm =
        Algorithm::parse(algorithm).ok_or_else(|| CryptoFailure::invalid_digest(algorithm))?;
    let key = hmac::Key::new(algorithm.hmac(), key);
    Ok(hmac::sign(&key, data).as_ref().to_vec())
}

pub(crate) fn hmac_verify_bytes(
    algorithm: &str,
    key: &[u8],
    data: &[u8],
    signature: &[u8],
) -> std::result::Result<bool, CryptoFailure> {
    let algorithm =
        Algorithm::parse(algorithm).ok_or_else(|| CryptoFailure::invalid_digest(algorithm))?;
    let key = hmac::Key::new(algorithm.hmac(), key);
    Ok(hmac::verify(&key, data, signature).is_ok())
}

pub(crate) fn random_bytes_vec(size: usize) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(size).map_err(|_| {
        CryptoFailure::new(
            "ERR_CRYPTO_RANDOM_BYTES",
            "Failed to allocate the requested random buffer",
        )
    })?;
    bytes.resize(size, 0);
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| CryptoFailure::new("ERR_CRYPTO_RANDOM", "Failed to generate random bytes"))?;
    Ok(bytes)
}

pub(crate) fn random_fill_bytes(bytes: &mut [u8]) -> std::result::Result<(), CryptoFailure> {
    SystemRandom::new()
        .fill(bytes)
        .map_err(|_| CryptoFailure::new("ERR_CRYPTO_RANDOM", "Failed to generate random bytes"))
}

fn gcm_algorithm_core(
    algorithm: &str,
    key_len: usize,
) -> std::result::Result<&'static aead::Algorithm, CryptoFailure> {
    let (expected, algorithm) = match algorithm.to_ascii_lowercase().as_str() {
        "aes-128-gcm" | "aes128-gcm" | "id-aes128-gcm" => (16, &AES_128_GCM),
        "aes-256-gcm" | "aes256-gcm" | "id-aes256-gcm" => (32, &AES_256_GCM),
        _ => {
            return Err(CryptoFailure::new(
                "ERR_CRYPTO_UNKNOWN_CIPHER",
                "Unknown cipher",
            ))
        }
    };
    if key_len != expected {
        return Err(CryptoFailure::new(
            "ERR_CRYPTO_INVALID_KEYLEN",
            "Invalid key length",
        ));
    }
    Ok(algorithm)
}

fn gcm_nonce_core(bytes: &[u8]) -> std::result::Result<Nonce, CryptoFailure> {
    Nonce::try_assume_unique_for_key(bytes)
        .map_err(|_| CryptoFailure::new("ERR_CRYPTO_INVALID_IV", "Invalid initialization vector"))
}

pub(crate) fn aes_gcm_seal_bytes(
    algorithm: &str,
    key: &[u8],
    nonce: &[u8],
    aad: &[u8],
    plaintext: &[u8],
) -> std::result::Result<(Vec<u8>, Vec<u8>), CryptoFailure> {
    let algorithm = gcm_algorithm_core(algorithm, key.len())?;
    let nonce = gcm_nonce_core(nonce)?;
    let unbound = UnboundKey::new(algorithm, key)
        .map_err(|_| CryptoFailure::new("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length"))?;
    let key = LessSafeKey::new(unbound);
    let mut ciphertext = plaintext.to_vec();
    let tag = key
        .seal_in_place_separate_tag(nonce, Aad::from(aad), &mut ciphertext)
        .map_err(|_| CryptoFailure::new("ERR_CRYPTO_INVALID_STATE", "Failed to encrypt data"))?;
    Ok((ciphertext, tag.as_ref().to_vec()))
}

pub(crate) fn aes_gcm_open_bytes(
    algorithm: &str,
    key: &[u8],
    nonce: &[u8],
    aad: &[u8],
    ciphertext: &[u8],
    tag: &[u8],
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    if tag.len() != 16 {
        return Err(CryptoFailure::new(
            "ERR_CRYPTO_INVALID_AUTH_TAG",
            "Invalid authentication tag length",
        ));
    }
    let algorithm = gcm_algorithm_core(algorithm, key.len())?;
    let nonce = gcm_nonce_core(nonce)?;
    let unbound = UnboundKey::new(algorithm, key)
        .map_err(|_| CryptoFailure::new("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length"))?;
    let key = LessSafeKey::new(unbound);
    let mut buffer = ciphertext.to_vec();
    buffer.extend_from_slice(tag);
    let length = {
        let plaintext = key
            .open_in_place(nonce, Aad::from(aad), &mut buffer)
            .map_err(|_| {
                CryptoFailure::new(
                    "ERR_CRYPTO_INVALID_AUTH_TAG",
                    "Unsupported state or unable to authenticate data",
                )
            })?;
        plaintext.len()
    };
    buffer.truncate(length);
    Ok(buffer)
}
