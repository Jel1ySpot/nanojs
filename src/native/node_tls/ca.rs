//! Trust stores are local to the engine context. Read NODE_EXTRA_CA_CERTS
//! once, before application code can change the process environment.
use super::super::{state, tls_config};
use super::{RefCell, State};
use base64ct::{Base64, Encoding};
use rquickjs::{Ctx, Object, Result};
use rustls::pki_types::{pem::PemObject, CertificateDer};
use rustls::RootCertStore;
use std::collections::HashSet;

type Cert = CertificateDer<'static>;

#[derive(Default)]
pub(super) struct Authorities {
    extra: Vec<Cert>,
    replacement: Option<(RootCertStore, Vec<Cert>)>,
    generation: u64,
}

impl Authorities {
    pub(super) fn new() -> Self {
        let mut store = Self::default();
        if let Some(bytes) =
            std::env::var_os("NODE_EXTRA_CA_CERTS").and_then(|p| std::fs::read(p).ok())
        {
            store.extra = parse(&bytes).1;
        }
        store
    }
}

fn parse(pem: &[u8]) -> (RootCertStore, Vec<Cert>) {
    let mut seen = HashSet::new();
    let mut roots = RootCertStore::empty();
    let mut certs = Vec::new();
    for cert in CertificateDer::pem_slice_iter(pem).flatten() {
        if !seen.insert(cert.clone()) || roots.add(cert.clone()).is_err() {
            continue;
        }
        // Preserve additional Mozilla name constraints when a caller
        // re-installs a list obtained from getCACertificates().
        let root = roots.roots.last_mut().unwrap();
        if let Some(bundled) = webpki_roots::TLS_SERVER_ROOTS.iter().find(|r| {
            r.subject == root.subject
                && r.subject_public_key_info == root.subject_public_key_info
                && r.name_constraints.is_some()
        }) {
            root.name_constraints = bundled.name_constraints.clone();
        }
        certs.push(cert);
    }
    (roots, certs)
}

fn pem(cert: &Cert) -> String {
    let mut result = String::from("-----BEGIN CERTIFICATE-----\n");
    let encoded = Base64::encode_string(cert.as_ref());
    for line in encoded.as_bytes().chunks(64) {
        result.push_str(std::str::from_utf8(line).unwrap());
        result.push('\n');
    }
    result.push_str("-----END CERTIFICATE-----\n");
    result
}

#[rquickjs::function]
pub fn ca_certificates(ctx: Ctx<'_>, kind: String) -> Vec<String> {
    if kind == "system" {
        return rustls_native_certs::load_native_certs()
            .certs
            .iter()
            .map(pem)
            .collect();
    }
    let bundled = webpki_root_certs::TLS_SERVER_ROOT_CERTS;
    let state = state::<RefCell<State>>(&ctx);
    {
        let state = state.borrow();
        let ca = &state.ca;
        match kind.as_str() {
            "extra" => ca.extra.iter().map(pem).collect(),
            "bundled" => bundled.iter().map(pem).collect(),
            _ => match &ca.replacement {
                Some((_, certs)) => certs.iter().map(pem).collect(),
                None => bundled.iter().chain(&ca.extra).map(pem).collect(),
            },
        }
    }
}

#[rquickjs::function]
pub fn replace_certificates(ctx: Ctx<'_>, list: Vec<String>) -> bool {
    let (roots, certs) = parse(list.join("\n").as_bytes());
    if !list.is_empty() && certs.is_empty() {
        return false;
    }
    let state = state::<RefCell<State>>(&ctx);
    {
        let mut state = state.borrow_mut();
        state.ca.replacement = Some((roots, certs));
        state.ca.generation += 1;
    }
    #[cfg(feature = "winter-tc")]
    super::super::fetch::clear_client_config(&ctx);
    true
}

pub(crate) fn generation(ctx: &Ctx) -> u64 {
    state::<RefCell<State>>(ctx).borrow().ca.generation
}

pub(crate) fn default_roots(ctx: &Ctx) -> RootCertStore {
    let state = state::<RefCell<State>>(&ctx);
    {
        let state = state.borrow();
        let ca = &state.ca;
        if let Some((roots, _)) = &ca.replacement {
            return roots.clone();
        }
        tls_config::roots(ca.extra.iter().cloned())
    }
}

pub(super) fn install(tls: &Object<'_>) -> Result<()> {
    tls.set("_caCertificates", js_ca_certificates)?;
    tls.set("_replaceCertificates", js_replace_certificates)
}
