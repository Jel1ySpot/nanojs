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
