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

pub(super) fn common_name_matches(leaf: &CertificateDer<'_>, host: &ServerName<'_>) -> bool {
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
    matches_subject(&cert, host)
}

fn matches_subject(cert: &Certificate, host: &ServerName<'_>) -> bool {
    use x509_cert::der::{Tag, Tagged};
    let ServerName::DnsName(name) = host else {
        return false;
    };
    cert.tbs_certificate
        .subject
        .0
        .iter()
        .flat_map(|rdn| rdn.0.iter())
        .any(|attr| {
            attr.oid == x509_cert::der::asn1::ObjectIdentifier::new_unwrap("2.5.4.3")
                && matches!(
                    attr.value.tag(),
                    Tag::Utf8String | Tag::PrintableString | Tag::Ia5String
                )
                && attr
                    .value
                    .value()
                    .eq_ignore_ascii_case(name.as_ref().as_bytes())
        })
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
    hostname: &ServerName<'_>,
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
    if !matches_subject(&parsed, hostname) {
        return Err(CertificateError::NotValidForName.into());
    }
    Ok(())
}
