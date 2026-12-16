use std::sync::{Arc, OnceLock};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::{verify_server_cert_signed_by_trust_anchor, verify_server_name};
use rustls::crypto::{self, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme,
    SupportedProtocolVersion,
};

use super::legacy;
pub type Authorization = Arc<OnceLock<&'static str>>;

#[derive(Debug)]
struct NodeVerifier {
    roots: RootCertStore,
    algorithms: WebPkiSupportedAlgorithms,
    reject_unauthorized: bool,
    custom_identity: bool,
    failure: Authorization,
    pinned: Vec<CertificateDer<'static>>,
}

pub fn make_client(
    roots: RootCertStore,
    versions: &[&'static SupportedProtocolVersion],
    reject_unauthorized: bool,
    custom_identity: bool,
    pinned: Vec<CertificateDer<'static>>,
) -> (ClientConfig, Authorization) {
    let builder = ClientConfig::builder_with_protocol_versions(versions);
    let failure = Authorization::default();
    let verifier = NodeVerifier {
        roots,
        algorithms: builder.crypto_provider().signature_verification_algorithms,
        reject_unauthorized,
        custom_identity,
        failure: failure.clone(),
        pinned,
    };
    let config = builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    (config, failure)
}

impl NodeVerifier {
    fn verify(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        now: UnixTime,
    ) -> Result<(), Error> {
        if self
            .pinned
            .iter()
            .any(|cert| cert.as_ref() == leaf.as_ref())
            && legacy::is_self_issued(leaf)
        {
            return legacy::verify_pinned(leaf, now, (!self.custom_identity).then_some(name));
        }
        let cert = match ParsedCertificate::try_from(leaf) {
            Ok(cert) => cert,
            Err(_) => {
                return legacy::verify(
                    leaf,
                    &self.roots,
                    now,
                    (!self.custom_identity).then_some(name),
                    &self.algorithms,
                )
            }
        };
        verify_server_cert_signed_by_trust_anchor(
            &cert,
            &self.roots,
            chain,
            now,
            self.algorithms.all,
        )?;
        if !self.custom_identity {
            if let Err(error) = verify_server_name(&cert, name) {
                if !legacy::common_name_matches(leaf, name) {
                    return Err(error);
                }
            }
        }
        Ok(())
    }
}

macro_rules! proof_of_possession {
    () => {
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
    };
}
impl ServerCertVerifier for NodeVerifier {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        _ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if let Err(error) = self.verify(leaf, chain, name, now) {
            if self.reject_unauthorized {
                if matches!(
                    error,
                    Error::InvalidCertificate(CertificateError::UnknownIssuer)
                ) && legacy::is_self_issued(leaf)
                {
                    return Err(Error::General("self-signed certificate".to_owned()));
                }
                return Err(error);
            }
            let code = match error {
                Error::InvalidCertificate(CertificateError::UnknownIssuer) => {
                    let self_issued = legacy::is_self_issued(leaf);
                    if self_issued {
                        "DEPTH_ZERO_SELF_SIGNED_CERT"
                    } else {
                        "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
                    }
                }
                _ => tls_error_code(&error),
            };
            self.failure.get_or_init(|| code);
        }
        Ok(ServerCertVerified::assertion())
    }

    proof_of_possession!();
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
