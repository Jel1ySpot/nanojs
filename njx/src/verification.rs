//! Verification-only RustCrypto provider for the Sigstore verifier.
use p256::ecdsa::signature::hazmat::PrehashVerifier;
use rsa::{pkcs1::DecodeRsaPublicKey, Pkcs1v15Sign, Pss, RsaPublicKey};
use sha2::{Digest, Sha256, Sha384, Sha512};
use sigstore_verify::{
    crypto::{install_default_provider, CryptoProvider, Error, HashContext, Result, SigningScheme},
    types::HashAlgorithm,
};

#[derive(Debug)]
struct RustCrypto;
pub fn init() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        install_default_provider(&RustCrypto).expect("Sigstore provider already set")
    });
}

struct Hash<D>(D);
impl<D: Digest + Send> HashContext for Hash<D> {
    fn update(&mut self, data: &[u8]) {
        self.0.update(data)
    }
    fn finalize(self: Box<Self>) -> Vec<u8> {
        self.0.finalize().to_vec()
    }
}

impl CryptoProvider for RustCrypto {
    fn hash(&self, algorithm: HashAlgorithm) -> Result<Box<dyn HashContext>> {
        Ok(match algorithm {
            HashAlgorithm::Sha2256 => Box::new(Hash(Sha256::new())),
            HashAlgorithm::Sha2384 => Box::new(Hash(Sha384::new())),
            HashAlgorithm::Sha2512 => Box::new(Hash(Sha512::new())),
            _ => return Err(Error::UnsupportedAlgorithm(format!("{algorithm:?}"))),
        })
    }
    fn verify_raw(&self, scheme: SigningScheme, key: &[u8], data: &[u8], sig: &[u8]) -> Result<()> {
        if scheme == SigningScheme::Ed25519 {
            let invalid = |_| Error::SignatureInvalid { scheme };
            let key = ed25519_dalek::VerifyingKey::from_bytes(
                key.try_into()
                    .map_err(|_| Error::SignatureInvalid { scheme })?,
            )
            .map_err(invalid)?;
            let sig = ed25519_dalek::Signature::from_slice(sig).map_err(invalid)?;
            return key.verify_strict(data, &sig).map_err(invalid);
        }
        let mut hash = self.hash(
            scheme
                .hash_algorithm()
                .ok_or_else(|| Error::UnsupportedAlgorithm(scheme.name().into()))?,
        )?;
        hash.update(data);
        self.verify_prehashed(scheme, key, &hash.finalize(), sig)
    }
    fn verify_prehashed(
        &self,
        scheme: SigningScheme,
        key: &[u8],
        digest: &[u8],
        sig: &[u8],
    ) -> Result<()> {
        use SigningScheme::*;
        let invalid = || Error::SignatureInvalid { scheme };
        match scheme {
            EcdsaP256Sha256 | EcdsaP256Sha384 => {
                use p256::ecdsa::{Signature, VerifyingKey};
                let key = VerifyingKey::from_sec1_bytes(key).map_err(|_| invalid())?;
                let sig = Signature::from_der(sig).map_err(|_| invalid())?;
                key.verify_prehash(digest, &sig).map_err(|_| invalid())
            }
            EcdsaP384Sha256 | EcdsaP384Sha384 => {
                use p384::ecdsa::{Signature, VerifyingKey};
                let key = VerifyingKey::from_sec1_bytes(key).map_err(|_| invalid())?;
                let sig = Signature::from_der(sig).map_err(|_| invalid())?;
                key.verify_prehash(digest, &sig).map_err(|_| invalid())
            }
            RsaPkcs1Sha256 | RsaPkcs1Sha384 | RsaPkcs1Sha512 | RsaPssSha256 | RsaPssSha384
            | RsaPssSha512 => {
                let key = RsaPublicKey::from_pkcs1_der(key).map_err(|_| invalid())?;
                match scheme {
                    RsaPkcs1Sha256 => key.verify(Pkcs1v15Sign::new::<Sha256>(), digest, sig),
                    RsaPkcs1Sha384 => key.verify(Pkcs1v15Sign::new::<Sha384>(), digest, sig),
                    RsaPkcs1Sha512 => key.verify(Pkcs1v15Sign::new::<Sha512>(), digest, sig),
                    RsaPssSha256 => key.verify(Pss::new::<Sha256>(), digest, sig),
                    RsaPssSha384 => key.verify(Pss::new::<Sha384>(), digest, sig),
                    RsaPssSha512 => key.verify(Pss::new::<Sha512>(), digest, sig),
                    _ => unreachable!(),
                }
                .map_err(|_| invalid())
            }
            _ => Err(Error::UnsupportedAlgorithm(scheme.name().into())),
        }
    }
}
