//! Offline verification against pinned Sigstore trust material.
use crate::util::{hash, safe};
use crate::verification;
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value as V;
use std::env;
use std::fs;
use std::path::Path;

pub const REPO: &str = "Jel1ySpot/nanojs";
pub const PACK: &str = "Jel1ySpot/nanojs/.github/workflows/njx-pack.yml";
pub const RELEASE: &str = "Jel1ySpot/nanojs/.github/workflows/release.yml";
const PREDICATE: &str = "https://slsa.dev/provenance/v1";

use sigstore_verify::{
    trust_root::{TrustedRoot, SIGSTORE_PRODUCTION_TRUSTED_ROOT},
    types::Bundle,
    VerificationPolicy,
};

fn documents(text: &str) -> impl Iterator<Item = serde_json::Result<V>> + '_ {
    serde_json::Deserializer::from_str(text).into_iter()
}

pub struct Policy<'a> {
    pub repo: &'a str,
    pub commit: &'a str,
    pub workflow: &'a str,
    pub reference: Option<&'a str>,
}

impl Policy<'_> {
    pub fn verify(&self, artifact: &Path, bundle: &Path) -> Result<String> {
        verification::init();
        ensure!(
            self.commit.len() == 40 && self.commit.bytes().all(|c| c.is_ascii_hexdigit()),
            "invalid source commit"
        );
        let roots = match env::var_os("NJX_TRUSTED_ROOT") {
            Some(path) => fs::read_to_string(path)?,
            None => SIGSTORE_PRODUCTION_TRUSTED_ROOT.to_owned(),
        };
        let bytes = fs::read(artifact)?;
        let mut failure = anyhow::anyhow!("empty trust root or bundle");
        for doc in documents(&fs::read_to_string(bundle)?) {
            let doc = doc.context("invalid Sigstore bundle")?;
            for root in documents(&roots) {
                let root = root.context("invalid Sigstore root")?;
                match self.check(&bytes, &doc, &root) {
                    Ok(ts) => return Ok(ts),
                    Err(e) => failure = e,
                }
            }
        }
        Err(failure).context("Sigstore verification failed")
    }
    fn check(&self, bytes: &[u8], doc: &V, root: &V) -> Result<String> {
        let trusted = TrustedRoot::from_json(&root.to_string())?;
        let bundle = Bundle::from_json(&doc.to_string())?;
        let policy = VerificationPolicy::any_identity()
            .require_issuer("https://token.actions.githubusercontent.com");
        let result = sigstore_verify::verify(bytes, &bundle, &policy, &trusted)?;
        let claims = &result
            .certificate()
            .context("missing certificate")?
            .ci_claims;
        ensure!(
            claims.source_repository_uri.as_deref()
                == Some(&format!("https://github.com/{}", self.repo))
                && claims.source_repository_digest.as_deref() == Some(self.commit)
                && self
                    .reference
                    .is_none_or(|r| claims.source_repository_ref.as_deref() == Some(r)),
            "unexpected source identity"
        );
        let signer = claims
            .build_signer_uri
            .as_deref()
            .context("missing signer workflow")?;
        ensure!(
            signer.split_once('@').is_some_and(|(path, reference)| path
                == format!("https://github.com/{}", self.workflow)
                && !reference.is_empty()),
            "unexpected signer workflow"
        );
        let entries = &doc["verificationMaterial"]["tlogEntries"];
        ensure!(
            result.tlog_verified()
                && entries.as_array().is_some_and(|a| a.len() == 1
                    && a[0]["inclusionProof"]["checkpoint"]["envelope"].is_string()),
            "missing Rekor proof"
        );
        let stmt: V = serde_json::from_slice(
            &STANDARD.decode(
                doc["dsseEnvelope"]["payload"]
                    .as_str()
                    .context("expected DSSE")?,
            )?,
        )?;
        let digest = hash(bytes);
        ensure!(
            stmt["predicateType"] == PREDICATE
                && stmt["subject"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|s| s["digest"]["sha256"] == digest)),
            "invalid provenance statement"
        );
        Ok(result
            .verified_timestamps()
            .iter()
            .min()
            .context("missing verified timestamp")?
            .to_string())
    }
}

pub fn artifact(
    security: &crate::model::Security,
    repo: &str,
    tag: &str,
    release: &V,
    proof: &Path,
    file: &str,
) -> Result<String> {
    let repo = repo
        .strip_prefix("github.com/")
        .context("GitHub provenance requires github.com")?;
    ensure!(
        crate::registry::git::identity(release, &format!("git:github.com/{repo}.git"))
            && release["tag"] == tag,
        "provenance release identity mismatch"
    );
    let reference = format!("refs/tags/{tag}");
    let commit = release["commit"]
        .as_str()
        .context("missing release commit")?;
    let mut workflows: Vec<_> = security
        .trusted_workflows
        .iter()
        .map(String::as_str)
        .collect();
    workflows.extend(security.signer_workflow.as_deref());
    if workflows.is_empty() {
        workflows.push(PACK)
    }
    let mut failure = None;
    for workflow in workflows {
        let policy = Policy {
            repo,
            commit,
            workflow,
            reference: Some(&reference),
        };
        match policy.verify(&proof.join(file), &proof.join("provenance.intoto.jsonl")) {
            Ok(ts) => return Ok(ts),
            Err(e) => failure = Some(e),
        }
    }
    Err(failure.context("no trusted workflow")?)
}

pub fn metadata(
    security: &crate::model::Security,
    repo: &str,
    tag: &str,
    release: &V,
    proof: &Path,
) -> Result<String> {
    artifact(security, repo, tag, release, proof, "nano-release.json")
}

pub fn package(
    security: &crate::model::Security,
    repo: &str,
    tag: &str,
    release: &V,
    proof: &Path,
) -> Result<String> {
    let ts = metadata(security, repo, tag, release, proof)?;
    let file = release["archive"]["file"]
        .as_str()
        .context("missing archive name")?;
    ensure!(safe(file) && !file.contains('/'), "invalid archive name");
    let archive = proof.join(file);
    ensure!(
        release["archive"]["sha256"] == hash(fs::read(&archive)?),
        "signed archive mismatch"
    );
    ensure!(
        artifact(security, repo, tag, release, proof, file)? == ts,
        "inconsistent attestations"
    );
    Ok(ts)
}
