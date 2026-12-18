//! JSR module graph translation and checksum-verified downloads.
use super::{eligible, Registry, Request};
use crate::spec::{split, valid_npm};
use crate::transport::get;
use crate::util::{atomic, hash, safe};
use crate::version::latest_versions;
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value as V};

fn jsr_dependencies(info: &V, m: &mut V) -> Result<()> {
    for graph in ["moduleGraph2", "moduleGraph1"] {
        for module in info[graph].as_object().into_iter().flat_map(|o| o.values()) {
            for dep in module["dependencies"].as_array().into_iter().flatten() {
                let Some(spec) = dep["specifier"].as_str() else {
                    continue;
                };
                let Some((scheme, bare)) = spec.split_once(':') else {
                    continue;
                };
                if !matches!(scheme, "jsr" | "npm") {
                    continue;
                }
                let end = bare
                    .match_indices('/')
                    .nth(usize::from(bare.starts_with('@')))
                    .map_or(bare.len(), |(i, _)| i);
                let key = format!("{scheme}:{}", &bare[..end]);
                let (source, range) = split(&key);
                valid_npm(source.split_once(':').unwrap().1)?;
                m["dependencies"][&key] = json!(format!("{source}@{range}"));
            }
        }
    }
    Ok(())
}

pub(super) fn fetch(
    g: &Registry,
    request: &Request,
    meta: &mut super::LockedPackage,
) -> Result<String> {
    let Request {
        source,
        name,
        pin,
        prior,
        dest,
    } = *request;
    let fetch = |file: &str| {
        get(
            &format!("jsr/{name}/{file}"),
            &format!("https://jsr.io/{name}/{file}"),
        )
    };
    let doc: V = serde_json::from_slice(&fetch("meta.json")?)?;
    let mut found = None;
    for v in latest_versions(&doc["versions"], pin)? {
        let v = v.to_string();
        let info = &doc["versions"][&v];
        if prior.is_some()
            || info["yanked"] != true && eligible(g, source, info["createdAt"].as_str())?
        {
            found = Some(v);
            break;
        }
    }
    let v = found.context("no eligible JSR version")?;
    let info: V = serde_json::from_slice(&fetch(&format!("{v}_meta.json"))?)?;
    meta.published_at = doc["versions"][&v]["createdAt"].as_str().map(str::to_owned);
    let mut m = json!({"schema":1,"exports":info["exports"]});
    jsr_dependencies(&info, &mut m)?;
    let entries: Vec<_> = info["manifest"]
        .as_object()
        .context("missing JSR manifest")?
        .iter()
        .collect();
    for chunk in entries.chunks(8) {
        std::thread::scope(|scope| -> Result<()> {
            let mut jobs = vec![];
            for &(k, item) in chunk {
                let path = k.trim_start_matches('/');
                ensure!(safe(path), "invalid JSR path");
                let file = format!("{v}/{path}");
                let dest = dest.join(path);
                let fetch = &fetch;
                jobs.push(scope.spawn(move || -> Result<()> {
                    let b = fetch(&file)?;
                    ensure!(
                        item["checksum"] == format!("sha256-{}", hash(&b)),
                        "JSR checksum mismatch {path}"
                    );
                    atomic(&dest, &b)
                }));
            }
            for job in jobs {
                job.join()
                    .map_err(|_| anyhow::anyhow!("JSR worker failed"))??
            }
            Ok(())
        })?;
    }
    for dep in info["dependencies"].as_array().into_iter().flatten() {
        let key = format!(
            "{}:{}",
            dep["kind"].as_str().context("dependency kind")?,
            dep["name"].as_str().context("dependency name")?
        );
        m["dependencies"][key] = dep["constraint"].clone();
    }
    atomic(&dest.join("nano.toml"), toml::to_string(&m)?.as_bytes())?;

    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn jsr_graph() {
        let mut m = json!({});
        jsr_dependencies(&json!({"moduleGraph2":{"/walk.ts":{"dependencies":[{"specifier":"jsr:@std/path@^1.1.1/join"},{"specifier":"./local.ts"}]}}}),&mut m).unwrap();
        assert_eq!(
            m["dependencies"],
            json!({"jsr:@std/path@^1.1.1":"jsr:@std/path@^1.1.1"})
        );
    }
}
