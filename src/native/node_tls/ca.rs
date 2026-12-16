//! Trust stores are local to the engine context. Read NODE_EXTRA_CA_CERTS
//! once, before application code can change the process environment.
use super::super::state;
#[cfg(feature = "winter-tc")]
use super::super::tls_config;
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
    bundled: Option<Vec<String>>,
    system: Vec<Cert>,
    openssl_only: bool,
    replacement: Option<(RootCertStore, Vec<Cert>)>,
    generation: u64,
}

impl Authorities {
    pub(super) fn defaults(&self) -> impl Iterator<Item = &Cert> {
        let bundled = if self.openssl_only {
            &[][..]
        } else {
            webpki_root_certs::TLS_SERVER_ROOT_CERTS
        };
        bundled.iter().chain(&self.system).chain(&self.extra)
    }
    pub(super) fn certificates(&self) -> Box<dyn Iterator<Item = &Cert> + '_> {
        match &self.replacement {
            Some((_, certs)) => Box::new(certs.iter()),
            None => Box::new(self.defaults()),
        }
    }
    pub(super) fn new(ctx: &Ctx) -> Self {
        let mut store = Self::default();
        let options = ctx.userdata::<crate::engine::Startup>();
        store.openssl_only = options.as_ref().is_some_and(|o| o.network.openssl_ca);
        let system = options
            .as_ref()
            .and_then(|o| o.network.system_ca)
            .unwrap_or_else(|| std::env::var_os("NODE_USE_SYSTEM_CA").is_some_and(|v| v == "1"));
        let path = match options.as_ref() {
            Some(options) => options.env("NODE_EXTRA_CA_CERTS"),
            None => std::env::var_os("NODE_EXTRA_CA_CERTS"),
        }
        .filter(|p| !p.is_empty());
        if options.as_ref().is_some_and(|o| o.network.bundled_ca) {
            let debug = std::env::var("NODE_DEBUG_NATIVE")
                .is_ok_and(|v| v.split(',').any(|s| s == "crypto"));
            let (bundled, extra, system_certs) = std::thread::scope(|scope| {
                let bundled = scope.spawn(move || {
                    if debug {
                        eprintln!("Started loading bundled root certificates off-thread");
                    }
                    webpki_root_certs::TLS_SERVER_ROOT_CERTS
                        .iter()
                        .map(pem)
                        .collect::<Vec<_>>()
                });
                let extra = path.map(|p| {
                    scope.spawn(move || {
                        if debug {
                            eprintln!("Started loading extra root certificates off-thread");
                        }
                        std::fs::read(&p)
                            .map(|data| parse(&data).1)
                            .unwrap_or_else(|e| {
                                eprintln!(
                                    "Warning: Ignoring extra certs from {}, load failed: {e}",
                                    p.to_string_lossy()
                                );
                                Vec::new()
                            })
                    })
                });
                let system = system.then(|| {
                    scope.spawn(move || {
                        if debug {
                            eprintln!("Started loading system root certificates off-thread");
                        }
                        rustls_native_certs::load_native_certs().certs
                    })
                });
                (
                    bundled.join().unwrap(),
                    extra.map(|t| t.join().unwrap()).unwrap_or_default(),
                    system.map(|t| t.join().unwrap()).unwrap_or_default(),
                )
            });
            store.bundled = Some(bundled);
            store.extra = extra;
            store.system = system_certs;
            return store;
        }
        if system || store.openssl_only {
            store.system = rustls_native_certs::load_native_certs().certs;
        }
        if let Some(path) = path {
            match std::fs::read(&path) {
                Ok(bytes) => {
                    store.extra = parse(&bytes).1;
                    if store.extra.is_empty() && !bytes.is_empty() {
                        eprintln!("Warning: Ignoring extra certs from {}, load failed: invalid certificate",path.to_string_lossy());
                    }
                }
                Err(error) => eprintln!(
                    "Warning: Ignoring extra certs from {}, load failed: {}",
                    path.to_string_lossy(),
                    error
                ),
            }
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
    result.push_str("-----END CERTIFICATE-----");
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
            "extra" => ca.extra.iter().map(|c| pem(c) + "\n").collect(),
            "bundled" => ca
                .bundled
                .clone()
                .unwrap_or_else(|| bundled.iter().map(pem).collect()),
            _ => match &ca.replacement {
                Some((_, certs)) => certs.iter().map(pem).collect(),
                None => ca
                    .defaults()
                    .map(|cert| {
                        if ca.extra.contains(cert) {
                            pem(cert) + "\n"
                        } else {
                            pem(cert)
                        }
                    })
                    .collect(),
            },
        }
    }
}

#[rquickjs::function]
pub fn replace_certificates(ctx: Ctx<'_>, list: Vec<String>) -> Result<bool> {
    for pem in &list {
        if pem.contains("-----BEGIN CERTIFICATE-----")
            && openssl::x509::X509::stack_from_pem(pem.as_bytes()).is_err()
        {
            let error = rquickjs::Exception::from_message(ctx, "PEM routines::ASN1 lib")?;
            error.as_object().set("code", "ERR_OSSL_PEM_ASN1_LIB")?;
            return Err(error.throw());
        }
    }
    let (roots, certs) = parse(list.join("\n").as_bytes());
    if !list.is_empty() && certs.is_empty() {
        return Ok(false);
    }
    let state = state::<RefCell<State>>(&ctx);
    {
        let mut state = state.borrow_mut();
        state.ca.replacement = Some((roots, certs));
        state.ca.generation += 1;
    }
    #[cfg(feature = "winter-tc")]
    super::super::fetch::clear_client_config(&ctx);
    Ok(true)
}

#[rquickjs::function]
fn generation(ctx: Ctx<'_>) -> u64 {
    state::<RefCell<State>>(&ctx).borrow().ca.generation
}

#[cfg(feature = "winter-tc")]
pub(crate) fn default_roots(ctx: &Ctx) -> RootCertStore {
    let state = state::<RefCell<State>>(&ctx);
    {
        let state = state.borrow();
        let ca = &state.ca;
        if let Some((roots, _)) = &ca.replacement {
            return roots.clone();
        }
        if ca.openssl_only {
            let mut roots = RootCertStore::empty();
            roots.add_parsable_certificates(ca.defaults().cloned());
            roots
        } else {
            tls_config::roots(ca.system.iter().chain(&ca.extra).cloned())
        }
    }
}

pub(super) fn install(tls: &Object<'_>) -> Result<()> {
    tls.set("_caGeneration", js_generation)?;
    tls.set("_caCertificates", js_ca_certificates)?;
    tls.set("_replaceCertificates", js_replace_certificates)
}
