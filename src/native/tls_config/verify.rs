use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::{verify_server_cert_signed_by_trust_anchor, verify_server_name};
use rustls::crypto::{self, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme,
};

use super::legacy;

#[derive(Debug)]
struct FetchVerifier {
    roots: RootCertStore,
    algorithms: WebPkiSupportedAlgorithms,
}

pub fn make_client(roots: RootCertStore) -> ClientConfig {
    let builder = ClientConfig::builder();
    let verifier = FetchVerifier {
        roots,
        algorithms: builder.crypto_provider().signature_verification_algorithms,
    };
    builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth()
}

impl FetchVerifier {
    fn verify(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        now: UnixTime,
    ) -> Result<(), Error> {
        let cert = match ParsedCertificate::try_from(leaf) {
            Ok(cert) => cert,
            Err(_) => return legacy::verify(leaf, &self.roots, now, name, &self.algorithms),
        };
        verify_server_cert_signed_by_trust_anchor(
            &cert,
            &self.roots,
            chain,
            now,
            self.algorithms.all,
        )?;
        if let Err(error) = verify_server_name(&cert, name) {
            if !legacy::common_name_matches(leaf, name) {
                return Err(error);
            }
        }
        Ok(())
    }
}

impl ServerCertVerifier for FetchVerifier {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        _ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if let Err(error) = self.verify(leaf, chain, name, now) {
            if matches!(
                error,
                Error::InvalidCertificate(CertificateError::UnknownIssuer)
            ) && legacy::is_self_issued(leaf)
            {
                return Err(Error::General("self-signed certificate".to_owned()));
            }
            return Err(error);
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        if ParsedCertificate::try_from(cert).is_ok() {
            return crypto::verify_tls12_signature(message, cert, dss, &self.algorithms);
        }
        let spki = legacy::public_key(cert)?;
        let key = webpki::RawPublicKeyEntity::try_from(&spki)
            .map_err(|_| CertificateError::BadEncoding)?;
        for (scheme, algs) in self.algorithms.mapping {
            if *scheme == dss.scheme
                && algs
                    .iter()
                    .any(|a| key.verify_signature(*a, message, dss.signature()).is_ok())
            {
                return Ok(HandshakeSignatureValid::assertion());
            }
        }
        Err(CertificateError::BadSignature.into())
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        if ParsedCertificate::try_from(cert).is_ok() {
            return crypto::verify_tls13_signature(message, cert, dss, &self.algorithms);
        }
        crypto::verify_tls13_signature_with_raw_key(
            message,
            &legacy::public_key(cert)?,
            dss,
            &self.algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

pub fn tls_error_code(error: &Error) -> &'static str {
    match error {
        Error::InvalidCertificate(
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
        ) => "ERR_TLS_CERT_ALTNAME_INVALID",
        Error::InvalidCertificate(
            CertificateError::Expired | CertificateError::ExpiredContext { .. },
        ) => "CERT_HAS_EXPIRED",
        Error::InvalidCertificate(
            CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. },
        ) => "CERT_NOT_YET_VALID",
        Error::InvalidCertificate(CertificateError::UnknownIssuer) => {
            "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
        }
        Error::InvalidCertificate(_) => "ERR_TLS_CERT_INVALID",
        Error::General(message) if message == "self-signed certificate" => {
            "DEPTH_ZERO_SELF_SIGNED_CERT"
        }
        Error::InvalidMessage(rustls::InvalidMessage::InvalidContentType) => {
            "ERR_SSL_WRONG_VERSION_NUMBER"
        }
        Error::AlertReceived(_) => "ERR_TLS_ALERT",
        _ => "ERR_TLS_HANDSHAKE",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::pki_types::pem::PemObject;
    use std::time::Duration;

    #[test]
    fn fetch_requires_a_trusted_chain_valid_time_and_matching_identity() {
        let leaf = CertificateDer::from_pem_slice(include_bytes!(
            "../../../tests/fixtures/tls/localhost.pem"
        ))
        .unwrap();
        let roots =
            super::super::parse_roots(include_str!("../../../tests/fixtures/tls/ca.pem")).unwrap();
        let mut verifier = FetchVerifier {
            roots,
            algorithms: rustls::crypto::ring::default_provider().signature_verification_algorithms,
        };
        let now = UnixTime::since_unix_epoch(Duration::from_secs(1_900_000_000));
        let name = ServerName::try_from("localhost").unwrap();
        let other = ServerName::try_from("wrong.example").unwrap();
        let check = |v: &FetchVerifier, host: &ServerName, time| {
            v.verify_server_cert(&leaf, &[], host, &[], time)
        };
        check(&verifier, &name, now).unwrap();
        assert_eq!(
            tls_error_code(&check(&verifier, &other, now).unwrap_err()),
            "ERR_TLS_CERT_ALTNAME_INVALID"
        );
        let before = UnixTime::since_unix_epoch(Duration::ZERO);
        assert_eq!(
            tls_error_code(&check(&verifier, &name, before).unwrap_err()),
            "CERT_NOT_YET_VALID"
        );
        let after = UnixTime::since_unix_epoch(Duration::from_secs(5_000_000_000));
        assert_eq!(
            tls_error_code(&check(&verifier, &name, after).unwrap_err()),
            "CERT_HAS_EXPIRED"
        );
        verifier.roots = RootCertStore::empty();
        assert_eq!(
            tls_error_code(&check(&verifier, &name, now).unwrap_err()),
            "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
        );
    }
}
