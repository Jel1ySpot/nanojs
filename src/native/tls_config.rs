//! Shared trust roots and rustls policy. Callers supply protocol-specific ALPN.
use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
use rustls::{ClientConfig, RootCertStore, SupportedProtocolVersion};
type Cert = CertificateDer<'static>;
type Key = PrivateKeyDer<'static>;
pub fn roots(extra: impl IntoIterator<Item = Cert>) -> RootCertStore {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    roots.add_parsable_certificates(extra);
    roots
}
pub fn parse_roots(pem: &str) -> Result<RootCertStore, String> {
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_slice_iter(pem.as_bytes()) {
        roots
            .add(cert.map_err(|e| format!("invalid CA certificate PEM: {e}"))?)
            .map_err(|_| "ca contains an invalid certificate")?;
    }
    if roots.is_empty() {
        return Err("ca must contain at least one PEM certificate".into());
    }
    Ok(roots)
}
pub fn client(
    roots: RootCertStore,
    versions: &[&'static SupportedProtocolVersion],
    credentials: Option<(Vec<Cert>, Key)>,
) -> Result<ClientConfig, rustls::Error> {
    let builder =
        ClientConfig::builder_with_protocol_versions(versions).with_root_certificates(roots);
    match credentials {
        Some((certs, key)) => builder.with_client_auth_cert(certs, key),
        None => Ok(builder.with_no_client_auth()),
    }
}
#[cfg(feature = "node")]
pub fn server(
    certs: Vec<Cert>,
    key: Key,
    versions: &[&'static SupportedProtocolVersion],
) -> Result<rustls::ServerConfig, rustls::Error> {
    rustls::ServerConfig::builder_with_protocol_versions(versions)
        .with_no_client_auth()
        .with_single_cert(certs, key)
}
