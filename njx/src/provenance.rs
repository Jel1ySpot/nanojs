//! GitHub's verifier handles Fulcio, DSSE and Rekor. Only inspect its
//! verified results, never timestamps or claims from an unverified envelope.
use super::*;
pub const REPO: &str = "Jel1ySpot/nanojs";
pub const PACK: &str = "Jel1ySpot/nanojs/.github/workflows/njx-pack.yml";
pub const RELEASE: &str = "Jel1ySpot/nanojs/.github/workflows/release.yml";
const PREDICATE: &str = "https://slsa.dev/provenance/v1";

fn roots(cache: &Path) -> Result<PathBuf> {
    if let Some(path) = env::var_os("NJX_TRUSTED_ROOT") {
        return Ok(path.into());
    }
    let path = cache.join("sigstore/trusted_root.jsonl");
    if !path.exists() {
        let data = output(Command::new("gh").args(["attestation", "trusted-root"]))?;
        ensure!(!data.is_empty(), "empty Sigstore trust root");
        atomic(&path, &data)?;
    }
    Ok(path)
}
pub struct Policy<'a> {
    pub repo: &'a str,
    pub commit: &'a str,
    pub workflow: &'a str,
    pub reference: Option<&'a str>,
}
impl Policy<'_> {
    pub fn verify(&self, cache: &Path, artifact: &Path, bundle: &Path) -> Result<String> {
        ensure!(
            self.commit.len() == 40 && self.commit.bytes().all(|c| c.is_ascii_hexdigit()),
            "invalid source commit"
        );
        let mut cmd = Command::new("gh");
        cmd.args(["attestation", "verify"])
            .arg(artifact.canonicalize()?)
            .args([
                "--repo",
                self.repo,
                "--source-digest",
                self.commit,
                "--signer-workflow",
                self.workflow,
                "--cert-oidc-issuer",
                "https://token.actions.githubusercontent.com",
                "--predicate-type",
                PREDICATE,
                "--format",
                "json",
                "--bundle",
            ])
            .arg(bundle)
            .arg("--custom-trusted-root")
            .arg(roots(cache)?);
        if let Some(reference) = self.reference {
            cmd.args(["--source-ref", reference]);
        }
        let results: Vec<V> =
            serde_json::from_slice(&output(&mut cmd).context("Sigstore verification failed")?)?;
        let digest = hash(fs::read(artifact)?);
        for result in results {
            let verified = &result["verificationResult"];
            let stmt = &verified["statement"];
            if stmt["predicateType"] != PREDICATE
                || !stmt["subject"].as_array().is_some_and(|subjects| {
                    subjects.iter().any(|s| s["digest"]["sha256"] == digest)
                })
            {
                continue;
            }
            let entries = &result["attestation"]["bundle"]["verificationMaterial"]["tlogEntries"];
            ensure!(
                entries.as_array().is_some_and(|a| a.len() == 1
                    && a[0]["inclusionProof"]["checkpoint"]["envelope"].is_string()),
                "missing Rekor inclusion proof"
            );
            // Rekor v1 signs integratedTime. Rekor v2 uses the verified
            // RFC 3161 timestamp in addition to its inclusion proof.
            let times = verified["verifiedTimestamps"]
                .as_array()
                .context("no verified timestamps")?;
            let time = times
                .iter()
                .find(|t| t["type"] == "Tlog")
                .or_else(|| times.iter().find(|t| t["type"] == "TimestampAuthority"));
            if let Some(ts) = time {
                let timestamp = ts["timestamp"]
                    .as_str()
                    .context("missing verified timestamp")?;
                // gh uses local time. Store a stable UTC timestamp across machines.
                let fmt = time::format_description::well_known::Rfc3339;
                return Ok(time::OffsetDateTime::parse(timestamp, &fmt)?
                    .to_offset(time::UtcOffset::UTC)
                    .format(&fmt)?);
            }
        }
        bail!(
            "missing verified Sigstore timestamp for {}",
            artifact.display()
        )
    }
}

pub fn cli(args: &[String]) -> Result<()> {
    let [file, bundle, repo, commit, workflow] = args else {
        bail!("usage: njx verify FILE BUNDLE OWNER/REPO COMMIT OWNER/REPO/.github/workflows/FILE")
    };
    let policy = Policy {
        repo,
        commit,
        workflow,
        reference: None,
    };
    println!(
        "{}",
        policy.verify(&cache_dir()?, file.as_ref(), bundle.as_ref())?
    );
    Ok(())
}

pub fn package(g: &Graph, repo: &str, version: &str, release: &V, proof: &Path) -> Result<String> {
    let repository = repo
        .strip_prefix("github.com/")
        .context("GitHub provenance requires github.com")?;
    let policy = Policy {
        repo: repository,
        commit: release["commit"]
            .as_str()
            .context("missing release commit")?,
        workflow: g.root["security"]["signer_workflow"]
            .as_str()
            .unwrap_or(PACK),
        reference: Some(&format!("refs/tags/v{version}")),
    };
    let bundle = proof.join("provenance.intoto.jsonl");
    let ts = policy.verify(&g.cache, &proof.join("nano-release.json"), &bundle)?;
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
        policy.verify(&g.cache, &archive, &bundle)? == ts,
        "inconsistent attestations"
    );
    Ok(ts)
}
