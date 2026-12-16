use super::{allocate_key, Algorithm, CryptoFailure};
use ring::{hkdf, pbkdf2};

impl Algorithm {
    fn pbkdf2(self) -> pbkdf2::Algorithm {
        match self {
            Self::Sha1 => pbkdf2::PBKDF2_HMAC_SHA1,
            Self::Sha256 => pbkdf2::PBKDF2_HMAC_SHA256,
            Self::Sha384 => pbkdf2::PBKDF2_HMAC_SHA384,
            Self::Sha512 => pbkdf2::PBKDF2_HMAC_SHA512,
        }
    }

    fn hkdf(self) -> hkdf::Algorithm {
        match self {
            Self::Sha1 => hkdf::HKDF_SHA1_FOR_LEGACY_USE_ONLY,
            Self::Sha256 => hkdf::HKDF_SHA256,
            Self::Sha384 => hkdf::HKDF_SHA384,
            Self::Sha512 => hkdf::HKDF_SHA512,
        }
    }

    fn output_len(self) -> usize {
        self.digest().output_len()
    }
}
struct HkdfLength(usize);

impl hkdf::KeyType for HkdfLength {
    fn len(&self) -> usize {
        self.0
    }
}

pub(super) fn pbkdf2_bytes(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    keylen: u32,
    digest: &str,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let algorithm =
        Algorithm::parse(digest).ok_or_else(|| CryptoFailure::invalid_digest(digest))?;
    let iterations = std::num::NonZeroU32::new(iterations)
        .ok_or_else(|| CryptoFailure::out_of_range("iterations", ">= 1", iterations))?;
    let mut output = allocate_key(keylen)?;
    pbkdf2::derive(algorithm.pbkdf2(), iterations, salt, password, &mut output);
    Ok(output)
}

pub(super) fn hkdf_bytes(
    digest: &str,
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    keylen: u32,
) -> std::result::Result<Vec<u8>, CryptoFailure> {
    let algorithm =
        Algorithm::parse(digest).ok_or_else(|| CryptoFailure::invalid_digest(digest))?;
    let maximum = 255 * algorithm.output_len();
    if keylen as usize > maximum {
        return Err(CryptoFailure::new(
            "ERR_CRYPTO_INVALID_KEYLEN",
            "Invalid key length",
        ));
    }
    let mut output = allocate_key(keylen)?;
    let salt = hkdf::Salt::new(algorithm.hkdf(), salt);
    let prk = salt.extract(ikm);
    prk.expand(&[info], HkdfLength(output.len()))
        .map_err(|_| {
            CryptoFailure::new(
                "ERR_CRYPTO_INVALID_ARG_VALUE",
                "The requested key length is too long for HKDF",
            )
        })?
        .fill(&mut output)
        .map_err(|_| {
            CryptoFailure::new(
                "ERR_CRYPTO_INVALID_ARG_VALUE",
                "The requested key length is too long for HKDF",
            )
        })?;
    Ok(output)
}

#[rquickjs::function]
pub(super) fn digest_size(name: String) -> Option<usize> {
    Algorithm::parse(&name).map(Algorithm::output_len)
}
