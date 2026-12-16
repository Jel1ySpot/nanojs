//! X.509 v1 leaves lack extensions. Only accept direct signatures by unconstrained roots.
use rustls::crypto::WebPkiSupportedAlgorithms;
use rustls::pki_types::{CertificateDer, ServerName, SubjectPublicKeyInfoDer, UnixTime};
use rustls::{CertificateError, Error, RootCertStore};
use webpki::RawPublicKeyEntity;
use x509_cert::certificate::Version;
use x509_cert::der::{asn1::AnyRef, Decode, Encode};
use x509_cert::Certificate;

pub(super) fn is_self_issued(cert: &CertificateDer<'_>) -> bool {
    Certificate::from_der(cert.as_ref())
        .is_ok_and(|c| c.tbs_certificate.issuer == c.tbs_certificate.subject)
}

// A byte-for-byte pinned root is trusted directly. The handshake still proves
// possession of its key, and OpenSSL checks validity and server purpose.
pub(super) fn verify_pinned(
    leaf: &CertificateDer<'_>,
    now: UnixTime,
    host: Option<&ServerName<'_>>,
) -> Result<(), Error> {
    use openssl::{
        stack::Stack,
        x509::{
            store::X509StoreBuilder, verify::X509VerifyParam, X509PurposeId, X509StoreContext, X509,
        },
    };
    let err = |_| malformed();
    let cert = X509::from_der(leaf.as_ref()).map_err(err)?;
    let mut params = X509VerifyParam::new().map_err(err)?;
    params.set_time(now.as_secs() as _);
    params.set_purpose(X509PurposeId::SSL_SERVER).map_err(err)?;
    if let Some(name) = host {
        match name {
            ServerName::DnsName(n) => {
                let exact_cn = cert.subject_alt_names().is_none()
                    && cert
                        .subject_name()
                        .entries_by_nid(openssl::nid::Nid::COMMONNAME)
                        .filter_map(|entry| entry.data().to_string().ok())
                        .any(|cn| cn.eq_ignore_ascii_case(n.as_ref()));
                if !exact_cn {
                    params.set_host(n.as_ref()).map_err(err)?;
                }
            }
            ServerName::IpAddress(ip) => params.set_ip((*ip).into()).map_err(err)?,
            _ => return Err(CertificateError::NotValidForName.into()),
        }
    }
    let mut store = X509StoreBuilder::new().map_err(err)?;
    store.set_param(&params).map_err(err)?;
    store.add_cert(cert.clone()).map_err(err)?;
    let mut ctx = X509StoreContext::new().map_err(err)?;
    let chain = Stack::<X509>::new().map_err(err)?;
    let (ok, code) = ctx
        .init(&store.build(), &cert, &chain, |c| {
            Ok((c.verify_cert()?, c.error().as_raw()))
        })
        .map_err(err)?;
    if ok {
        return Ok(());
    }
    Err(match code {
        openssl_sys::X509_V_ERR_CERT_HAS_EXPIRED => CertificateError::Expired,
        openssl_sys::X509_V_ERR_CERT_NOT_YET_VALID => CertificateError::NotValidYet,
        openssl_sys::X509_V_ERR_HOSTNAME_MISMATCH | openssl_sys::X509_V_ERR_IP_ADDRESS_MISMATCH => {
            CertificateError::NotValidForName
        }
        _ => CertificateError::ApplicationVerificationFailure,
    }
    .into())
}
pub(super) fn common_name_matches(leaf: &CertificateDer<'_>, host: &ServerName<'_>) -> bool {
    let ServerName::DnsName(host) = host else {
        return false;
    };
    let Ok(cert) = Certificate::from_der(leaf.as_ref()) else {
        return false;
    };
    if cert
        .tbs_certificate
        .extensions
        .iter()
        .flatten()
        .any(|ext| ext.extn_id == x509_cert::der::asn1::ObjectIdentifier::new_unwrap("2.5.29.17"))
    {
        return false;
    }
    let Ok(cert) = openssl::x509::X509::from_der(leaf.as_ref()) else {
        return false;
    };
    let matched = cert
        .subject_name()
        .entries_by_nid(openssl::nid::Nid::COMMONNAME)
        .filter_map(|e| e.data().to_string().ok())
        .any(|cn| cn.eq_ignore_ascii_case(host.as_ref()));
    matched
}
fn malformed() -> Error {
    CertificateError::BadEncoding.into()
}

fn parse(cert: &CertificateDer<'_>) -> Result<Certificate, Error> {
    let parsed = Certificate::from_der(cert.as_ref()).map_err(|_| malformed())?;
    let tbs = &parsed.tbs_certificate;
    if tbs.version != Version::V1
        || tbs.extensions.is_some()
        || tbs.issuer_unique_id.is_some()
        || tbs.subject_unique_id.is_some()
        || tbs.signature != parsed.signature_algorithm
    {
        return Err(malformed());
    }
    Ok(parsed)
}

pub(super) fn public_key(
    cert: &CertificateDer<'_>,
) -> Result<SubjectPublicKeyInfoDer<'static>, Error> {
    let spki = parse(cert)?.tbs_certificate.subject_public_key_info;
    Ok(spki.to_der().map_err(|_| malformed())?.into())
}

pub(super) fn verify(
    cert: &CertificateDer<'_>,
    roots: &RootCertStore,
    now: UnixTime,
    hostname: Option<&ServerName<'_>>,
    algorithms: &WebPkiSupportedAlgorithms,
) -> Result<(), Error> {
    let parsed = parse(cert)?;
    let tbs = &parsed.tbs_certificate;
    if now.as_secs() < tbs.validity.not_before.to_unix_duration().as_secs() {
        return Err(CertificateError::NotValidYet.into());
    }
    if now.as_secs() > tbs.validity.not_after.to_unix_duration().as_secs() {
        return Err(CertificateError::Expired.into());
    }
    let issuer = tbs.issuer.to_der().map_err(|_| malformed())?;
    let issuer = AnyRef::from_der(&issuer).map_err(|_| malformed())?.value();
    let alg = tbs.signature.to_der().map_err(|_| malformed())?;
    let alg = AnyRef::from_der(&alg).map_err(|_| malformed())?.value();
    let signed = tbs.to_der().map_err(|_| malformed())?;
    let signature = parsed.signature.as_bytes().ok_or_else(malformed)?;
    let trusted = roots.roots.iter().any(|root| {
        if root.name_constraints.is_some() || root.subject.as_ref() != issuer {
            return false;
        }
        let spki = webpki::spki_for_anchor(root);
        let Ok(key) = RawPublicKeyEntity::try_from(&spki) else {
            return false;
        };
        algorithms.all.iter().any(|a| {
            a.signature_alg_id().as_ref() == alg
                && key.verify_signature(*a, &signed, signature).is_ok()
        })
    });
    if !trusted {
        return Err(CertificateError::UnknownIssuer.into());
    }
    if let Some(host) = hostname {
        let ServerName::DnsName(name) = host else {
            return Err(CertificateError::NotValidForName.into());
        };
        let matches = tbs
            .subject
            .0
            .iter()
            .flat_map(|rdn| rdn.0.iter())
            .any(|attr| {
                attr.oid == x509_cert::der::asn1::ObjectIdentifier::new_unwrap("2.5.4.3")
                    && attr
                        .value
                        .value()
                        .eq_ignore_ascii_case(name.as_ref().as_bytes())
            });
        if !matches {
            return Err(CertificateError::NotValidForName.into());
        }
    }
    Ok(())
}
