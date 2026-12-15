//! npm package selection and tarball integrity.
use super::{eligible, Registry, Request, Unavailable};
use crate::spec::platform_matches;
use crate::transport::{get, unpack};
use crate::util::hash;
use crate::version;
use crate::version::latest_versions;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value as V};
use sha2::Digest;

pub(super) fn fetch(
    g: &Registry,
    request: &Request,
    peers: &[String],
    meta: &mut V,
) -> Result<String> {
    let Request {
        source,
        name,
        pin,
        prior,
        dest,
    } = *request;
    let url = format!("https://registry.npmjs.org/{name}");
    let doc: V = serde_json::from_slice(&get(&format!("npm/{name}"), &url)?)?;
    let mut found = None;
    for v in latest_versions(&doc["versions"], pin)? {
        if !version::compatible(&v, peers)? {
            continue;
        }
        let version = v.to_string();
        if prior.is_some()
            || platform_matches(&doc["versions"][&version])
                && eligible(g, source, doc["time"][&version].as_str())?
        {
            found = Some(version);
            break;
        }
    }
    let v = found.ok_or_else(|| Unavailable(format!("{source}@{pin}")))?;
    let dist = &doc["versions"][&v]["dist"];
    let file = format!("{}-{v}.tgz", name.rsplit('/').next().unwrap());
    let bytes = get(&format!("npm/{name}/-/{file}"), &format!("{url}/-/{file}"))?;
    let sri = dist["integrity"]
        .as_str()
        .and_then(|x| x.strip_prefix("sha512-"))
        .context("npm requires SHA-512 integrity")?;
    ensure!(
        STANDARD.encode(sha2::Sha512::digest(&bytes)) == sri,
        "npm integrity mismatch"
    );
    meta["archive_sha256"] = json!(hash(&bytes));
    meta["published_at"] = doc["time"][&v].clone();
    unpack(flate2::read::GzDecoder::new(&bytes[..]), dest, true)
        .with_context(|| format!("unpacking {source}@{v}"))?;

    Ok(v)
}
