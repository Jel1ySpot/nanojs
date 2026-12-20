//! Project and package manifests, inline metadata and runtime requirements.
use crate::compiler::Compiler;
use crate::model::{Dependency, Manifest, Runtime};
use crate::spec;
use crate::util::atomic;
use crate::util::hash;
use crate::version;
use anyhow::{bail, ensure, Context, Result};
use nanojs_package_json::{strip_bom, PackageJson};
use std::env;
use std::fs;
use std::io::Write;
use std::path::Path;

pub fn load(dir: &Path) -> Result<Manifest> {
    let path = dir.join("nano.toml");
    if path.exists() {
        let text =
            fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
        return parse(&text, Some(dir)).with_context(|| format!("invalid {}", path.display()));
    }
    let path = dir.join("package.json");
    let bytes =
        fs::read(&path).with_context(|| format!("expected nano.toml or {}", path.display()))?;
    npm(&bytes).with_context(|| format!("invalid {}", path.display()))
}

// Hash the full canonical input, including unknown fields, for existing locks.
fn npm(bytes: &[u8]) -> Result<Manifest> {
    let mut raw: serde_json::Map<_, _> = serde_json::from_slice(strip_bom(bytes))?;
    let package = PackageJson::from_value(&serde_json::Value::Object(raw.clone()))?;
    let fingerprint = fingerprint(&raw)?;
    if let Some(alias) = raw.shift_remove("bundleDependencies") {
        raw.entry("bundledDependencies").or_insert(alias);
    }
    // npm allows arbitrary metadata under keys used by nano.toml.
    raw.retain(|key, _| {
        matches!(
            key.as_str(),
            "name"
                | "version"
                | "overrides"
                | "engines"
                | "files"
                | "bundledDependencies"
                | "bin"
                | "exports"
                | "os"
                | "cpu"
                | "gypfile"
                | "dependencies"
                | "devDependencies"
                | "optionalDependencies"
                | "peerDependencies"
                | "peerDependenciesMeta"
        )
    });
    let mut m: Manifest = serde_json::from_value(raw.clone().into()).or_else(|err| {
        for (key, value) in raw {
            serde_json::from_value::<Manifest>(serde_json::json!({&key:value}))
                .with_context(|| format!("field {key}"))?;
        }
        Err(anyhow::Error::from(err))
    })?;
    m.main = package.main;
    m.imports = package.imports.unwrap_or_default();
    m.package_type = package.package_type;
    if let serde_json::Value::Object(scripts) = package.scripts {
        m.scripts = scripts
            .into_iter()
            .filter_map(|(key, value)| value.as_str().map(|cmd| (key, cmd.to_owned())))
            .collect();
    }
    m.workspace = package.workspaces.map(|members| crate::model::Workspace {
        members,
        exclude: vec![],
    });
    m.fingerprint = fingerprint;
    Ok(m)
}

fn fingerprint(raw: &impl serde::Serialize) -> Result<String> {
    let mut canonical = serde_json::to_value(raw)?;
    canonical.sort_all_objects();
    Ok(hash(serde_json::to_vec(&canonical)?))
}

fn nano(text: &str, from_file: bool) -> Result<Manifest> {
    parse(text, from_file.then_some(Path::new(".")))
}

fn validate_schema(raw: &toml::Table) -> Result<()> {
    static VALIDATOR: std::sync::LazyLock<jsonschema::Validator> = std::sync::LazyLock::new(|| {
        let schema = serde_json::from_str(include_str!("../schemas/nano-v1.schema.json"))
            .expect("bundled schema");
        jsonschema::validator_for(&schema).expect("valid nano.toml schema")
    });
    let value = serde_json::to_value(raw)?;
    ensure!(value["schema"] == 1, "unsupported nano.toml schema");
    if raw.contains_key("retract") {
        bail!("move top-level retract to [[package.retract]]")
    }
    if let Err(e) = VALIDATOR.validate(&value) {
        bail!(
            "nano.toml{}: {e}. Put third-party fields under [metadata.*]",
            e.instance_path
        );
    }
    Ok(())
}

// Materialize inheritance before hashing or copying a member outside its workspace.
pub fn resolved_table(text: &str, dir: Option<&Path>) -> Result<toml::Table> {
    let mut raw: toml::Table = toml::from_str(text)?;
    validate_schema(&raw)?;
    let mut shared = None;
    for section in [
        "package",
        "dependencies",
        "dev-dependencies",
        "optional-dependencies",
    ] {
        let Some(table) = raw.get_mut(section).and_then(toml::Value::as_table_mut) else {
            continue;
        };
        for (key, value) in table.iter_mut() {
            if value.get("workspace").and_then(toml::Value::as_bool) != Some(true) {
                continue;
            }
            if shared.is_none() {
                let path = dir
                    .context("workspace inheritance requires a member")?
                    .canonicalize()?;
                for parent in path.ancestors().skip(1) {
                    let file = parent.join("nano.toml");
                    if !file.is_file() {
                        continue;
                    }
                    let root: toml::Table = toml::from_str(&fs::read_to_string(file)?)?;
                    let Some(ws) = root.get("workspace") else {
                        continue;
                    };
                    validate_schema(&root)?;
                    let relative = nanojs_format::archive_path(path.strip_prefix(parent)?)
                        .context("invalid workspace member")?;
                    let matches = |key: &str| -> Result<bool> {
                        Ok(files_patterns(ws, key)?.iter().any(|p| {
                            p.matches_with(
                                &relative,
                                glob::MatchOptions {
                                    require_literal_separator: true,
                                    ..Default::default()
                                },
                            )
                        }))
                    };
                    ensure!(
                        matches("members")? && !matches("exclude")?,
                        "package outside workspace"
                    );
                    shared = Some(ws.clone());
                    break;
                }
            }
            let group = if section == "package" {
                "package"
            } else {
                "dependencies"
            };
            if let Some(item) = shared
                .as_ref()
                .and_then(|w| w.get(group))
                .and_then(|v| v.get(key))
            {
                ensure!(
                    value.get("version").is_none(),
                    "cannot override workspace.dependencies.{key} version"
                );
                *value = item.clone();
            } else if section == "package" {
                bail!("missing workspace.package.{key}")
            }
        }
    }
    Ok(raw)
}

fn files_patterns(ws: &toml::Value, key: &str) -> Result<Vec<glob::Pattern>> {
    ws.get(key)
        .and_then(toml::Value::as_array)
        .into_iter()
        .flatten()
        .map(|v| {
            Ok(glob::Pattern::new(
                v.as_str()
                    .context("invalid workspace pattern")?
                    .trim_start_matches("./")
                    .trim_end_matches('/'),
            )?)
        })
        .collect()
}

fn parse(text: &str, dir: Option<&Path>) -> Result<Manifest> {
    let from_file = dir.is_some();
    let mut raw = resolved_table(text, dir)?;
    let mut data = raw.clone();
    for group in ["dependencies", "dev-dependencies", "optional-dependencies"] {
        if let Some(deps) = data.get_mut(group).and_then(toml::Value::as_table_mut) {
            for (_, value) in deps.iter_mut() {
                if let Some(t) = value.as_table_mut() {
                    if let Some(gh) = t.remove("gh") {
                        let canonical = spec::repository(&format!("gh:{}", gh.as_str().unwrap()))?;
                        t.insert("git".into(), canonical[4..].to_owned().into());
                    }
                }
            }
        }
    }
    let mut m: Manifest = toml::Value::Table(data).try_into()?;
    if let Some(repo) = &mut m.package.repository {
        *repo = spec::repository(repo)?
    }
    if let Some(njx) = &m.toolchain.njx {
        ensure!(
            version::matches(njx, &semver::Version::parse(env!("CARGO_PKG_VERSION"))?)?,
            "incompatible njx version"
        );
    }
    for r in m.package.retract.iter().flatten() {
        if let Some(range) = r["range"].as_str() {
            version::Requirement::parse(range).context("invalid package.retract range")?;
        }
    }
    m.replace = std::mem::take(&mut m.replace)
        .into_iter()
        .map(|(k, v)| {
            Ok((
                if spec::locator(&k) {
                    spec::repository(&k)?
                } else {
                    k
                },
                v,
            ))
        })
        .collect::<Result<_>>()?;
    if from_file {
        raw.insert("nano".into(), true.into());
    }
    m.nano = from_file;
    crate::bins::entries(&m)?;
    nanojs_package_json::validate(m.exports.as_ref(), Some(&m.imports))?;
    m.fingerprint = fingerprint(&raw)?;
    Ok(m)
}

pub fn validate(r: &Runtime) -> Result<()> {
    for key in &r.features {
        ensure!(
            matches!(
                key.as_str(),
                "node" | "async-io" | "std-api" | "winter-tc" | "wasm" | "wasm-simd"
            ),
            "invalid runtime.features entry {key}"
        )
    }
    for (key, a, value) in [
        ("os", &r.os, env::consts::OS),
        ("arch", &r.arch, env::consts::ARCH),
        ("targets", &r.targets, env!("NJX_TARGET")),
    ] {
        ensure!(
            a.is_empty() || a.iter().any(|v| v == value),
            "unsupported {key}: {value}"
        )
    }
    Ok(())
}

pub fn inline(path: &Path) -> Result<Option<(Manifest, String, String)>> {
    let source = fs::read_to_string(path)?;
    let text = source
        .strip_prefix("#!")
        .and_then(|s| s.split_once('\n'))
        .map_or(source.as_str(), |x| x.1);
    let text = text.trim_start_matches(['\n', '\r']);
    let Some(body) = text
        .strip_prefix("/* --- nano\n")
        .or_else(|| text.strip_prefix("/* --- nano\r\n"))
    else {
        return Ok(None);
    };
    let (toml, code) = body
        .split_once("\n--- */")
        .context("unterminated inline manifest")?;
    ensure!(
        code.is_empty() || code.starts_with('\n') || code.starts_with("\r\n"),
        "invalid inline terminator"
    );
    let raw: toml::Table =
        toml::from_str(toml).with_context(|| format!("inline manifest in {}", path.display()))?;
    let mut data = toml::Table::new();
    data.insert("schema".into(), 1.into());
    let mut runtime = toml::Table::new();
    for (k, v) in raw {
        match k.as_str() {
            "dependencies" | "security" => data.insert(k, v),
            "nanojs" | "features" | "os" | "arch" | "targets" => runtime.insert(k, v),
            _ => bail!("unknown inline key {k} in {}", path.display()),
        };
    }
    if !runtime.is_empty() {
        data.insert("runtime".into(), runtime.into());
    }
    let manifest_text = toml::to_string_pretty(&data)?;
    let m = nano(&manifest_text, false)
        .with_context(|| format!("inline manifest in {}", path.display()))?;
    Ok(Some((
        m,
        manifest_text,
        format!(
            "{}{}",
            &source[..source.len() - text.len()],
            code.trim_start_matches(['\r', '\n'])
        ),
    )))
}

pub fn init() -> Result<()> {
    fs::File::create_new("nano.toml")?.write_all(b"schema = 1\n\n[dependencies]\n")?;
    Ok(())
}

pub fn add(dev: bool, alias: Option<&str>, sources: &[String]) -> Result<()> {
    ensure!(
        alias.is_none() || sources.len() == 1,
        "expected one source per alias"
    );
    let mut updates = Vec::new();
    for arg in sources {
        let (name, version) = if let Some((name, _)) = arg.split_once("@workspace:") {
            (name, &arg[name.len() + 1..])
        } else {
            spec::split(arg)
        };
        let key = alias.unwrap_or(name);
        let value = if let Some(range) = version.strip_prefix("workspace:") {
            ensure!(
                !name.is_empty() && !range.is_empty(),
                "expected a workspace package and range"
            );
            spec::valid_npm(name)?;
            match spec::workspace_target(range)? {
                Some((member, range)) => format!("workspace:{member}@{range}"),
                None if alias.is_some() => format!("workspace:{name}@{range}"),
                None => version.into(),
            }
        } else if alias.is_some() {
            if name.contains(':') {
                arg.clone()
            } else {
                format!("npm:{arg}")
            }
        } else {
            version.into()
        };
        spec::parse(key, &Dependency::Range(value.clone()))?;
        updates.push((key.to_owned(), value));
    }
    update_dependencies(dev, &updates, &[])
}

pub fn remove(names: &[String]) -> Result<()> {
    update_dependencies(false, &[], names)
}
fn update_dependencies(dev: bool, updates: &[(String, String)], remove: &[String]) -> Result<()> {
    let project = Path::new("nano.toml");
    if project.exists() {
        let mut m: toml::Table = toml::from_str(&fs::read_to_string(project)?)?;
        validate_schema(&m)?;
        let dest = if dev {
            "dev-dependencies"
        } else {
            "dependencies"
        };
        for group in ["dependencies", "dev-dependencies", "optional-dependencies"] {
            if let Some(values) = m.get_mut(group) {
                let values = values.as_table_mut().context("invalid dependencies")?;
                for name in remove {
                    values.remove(name);
                }
                if group != dest {
                    for (key, _) in updates {
                        values.remove(key);
                    }
                }
            }
        }
        for (key, value) in updates {
            m.entry(dest)
                .or_insert(toml::Value::Table(Default::default()))
                .as_table_mut()
                .context("invalid dependencies")?
                .insert(key.clone(), value.clone().into());
        }
        validate_schema(&m)?;
        return atomic(project, toml::to_string_pretty(&m)?.as_bytes());
    }
    let path = Path::new("package.json");
    let mut m: serde_json::Map<_, _> = serde_json::from_slice(strip_bom(&fs::read(path)?))?;
    let dest = if dev {
        "devDependencies"
    } else {
        "dependencies"
    };
    for group in ["dependencies", "devDependencies", "optionalDependencies"] {
        if let Some(values) = m.get_mut(group) {
            let values = values.as_object_mut().context("invalid dependencies")?;
            for name in remove {
                values.shift_remove(name);
            }
            if group != dest {
                for (key, _) in updates {
                    values.shift_remove(key);
                }
            }
        }
    }
    for (key, value) in updates {
        m.entry(dest)
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .context("invalid dependencies")?
            .insert(key.clone(), value.clone().into());
    }
    let mut bytes = serde_json::to_vec_pretty(&m)?;
    bytes.push(b'\n');
    npm(&bytes)?;
    atomic(path, &bytes)
}

impl Compiler {
    pub fn compatible(&self, m: &Runtime) -> Result<()> {
        validate(m)?;
        if let Some(version) = m.nanojs.as_deref() {
            ensure!(
                version::matches(version, &semver::Version::parse(&self.version)?)?,
                "incompatible nanojs version"
            )
        }
        for feature in &m.features {
            ensure!(
                self.features.iter().any(|s| feature == s),
                "runtime lacks {feature}"
            )
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_metadata_survives_cache_copy() -> Result<()> {
        let root = tempfile::tempdir()?;
        let pkg = root.path().join("packages/tool");
        fs::create_dir_all(&pkg)?;
        fs::write(root.path().join("nano.toml"),"schema=1\n[workspace]\nmembers=['packages/*']\n[workspace.package]\nrepository='gh:org/tools'\nversion='1.0.0'\n[workspace.dependencies]\nlib='npm:lib@^2'")?;
        fs::write(pkg.join("nano.toml"),"schema=1\n[package]\nname='tool'\nrepository.workspace=true\nversion.workspace=true\n[dependencies]\nlib.workspace=true")?;
        let cache = tempfile::tempdir()?;
        fs::create_dir(cache.path().join("src"))?;
        let (_, _, copy) = crate::cache::store(cache.path(), &pkg, "tool", None)?;
        let m = load(&copy)?;
        assert_eq!(
            m.package.repository.as_deref(),
            Some("git:github.com/org/tools.git")
        );
        assert_eq!(m.package.version.as_deref(), Some("1.0.0"));
        assert_eq!(spec::parse("lib", &m.dependencies["lib"])?.1, "^2");
        Ok(())
    }

    #[test]
    fn strict_schema_one() {
        for extra in [
            "name='oops'",
            "overrides={}",
            "optionalDependencies={}",
            "retract=[]",
            "[unknown]",
            "[package]\nname='git:github.com/o/p.git'",
            "[package]\nname='A'",
            "[package]\nrepository='https://github.com/o/../p'",
            "[[package.retract]]\nreason='why'",
            "[[package.retract]]\nversion='1.0.0'\nrange='*'\nreason='x'",
            "bin='./app.ts'",
            "[bin.foo]\nentry='../escape'",
            "[bin.foo]\nentry='./../escape'",
            "[bin.foo]\nentry='./a'\nprofile='bad'",
            "[bin.foo]\nentry='./a'\nunknown=true",
            "[bin.foo]\nentry='./a'\n[bin.foo.man]\ngenerate=[]",
            "[release.binaries]\ntargets=[]",
            "[build.runtime_flags]\ndisable_proto='bad'",
        ] {
            assert!(
                nano(&format!("schema=1\n{extra}"), true).is_err(),
                "{extra}"
            );
        }
        let m = nano(
            "schema=1\nbin='./cli.ts'\n[package]\nname='app'\n[metadata.plugin]\nanything=[1,2]",
            true,
        )
        .unwrap();
        assert_eq!(crate::bins::entries(&m).unwrap()["app"].entry, "cli.ts");
        let m = npm(br#"{"name":"@org/app","bin":"lib.js","extra":true}"#).unwrap();
        assert_eq!(crate::bins::entries(&m).unwrap()["app"].entry, "lib.js");
    }

    #[test]
    fn repository_identity_and_structured_bins() {
        for locator in [
            "gh:Owner/Repo",
            "github:Owner/Repo",
            "git:github.com/Owner/Repo.git",
            "https://github.com/Owner/Repo",
            "https://github.com/Owner/Repo.git",
        ] {
            let mut m = nano(
                &format!(
                    r#"schema=1
[package]
name="tool"
repository="{locator}"
version="1.2.0"
[[package.retract]]
range="^1.0"
reason="withdrawn"
[bin]
first="./first.js"
[bin.tool]
entry="./cli.ts"
bundle=false
default=true
profile="minimal"
man="./cli.1"
completions={{ generate=["complete","{{shell}}"] }}
runtime_flags={{ no_warnings=false }}
permissions={{ fs_read=["$CWD"] }}
[build]
bundle=true
runtime_flags={{no_warnings=true,disable_proto="throw"}}
[dependencies]
foo={{gh="Owner/Repo",version="^1"}}"#
                ),
                true,
            )
            .unwrap();
            assert_eq!(
                m.package.repository.as_deref(),
                Some("git:github.com/Owner/Repo.git")
            );
            assert_eq!(
                spec::parse("foo", &m.dependencies["foo"]).unwrap().0,
                m.package.repository.clone().unwrap()
            );
            let t = &crate::bins::entries(&m).unwrap()["tool"];
            crate::bins::configure(&mut m, t);
            assert!(!m.build.bundle);
            assert_eq!(
                crate::startup::arguments(&m).unwrap(),
                [
                    "--disable-proto=throw",
                    "--permission",
                    "--allow-fs-read=$CWD"
                ]
            );
        }
    }

    #[test]
    fn both_manifests_resolve_npm_ranges_identically() {
        let versions = serde_json::json!({
            "1.0.0": {}, "1.0.9": {}, "1.0.10": {}, "1.1.0-beta.1": {}, "2.0.0": {}
        });
        for (range, expected) in [
            ("^1", "1.0.10"),
            ("1.0.x", "1.0.10"),
            ("1.0.0 - 1.0.9 || ^3", "1.0.9"),
            (" v1.0.0 ", "1.0.0"),
            ("", "2.0.0"),
        ] {
            let json =
                npm(format!(r#"{{"dependencies":{{"pkg":"{range}"}}}}"#).as_bytes()).unwrap();
            let toml = nano(
                &format!("schema = 1\n[dependencies]\npkg = 'npm:pkg@{range}'"),
                true,
            )
            .unwrap();
            for manifest in [json, toml] {
                let (source, constraint) =
                    spec::parse("pkg", &manifest.dependencies["pkg"]).unwrap();
                assert_eq!(source, "npm:pkg");
                let candidates = version::latest_versions(&versions, &constraint).unwrap();
                assert_eq!(candidates[0].to_string(), expected, "{range}");
            }
        }
    }

    #[test]
    fn manifest_fingerprint_preserves_schema_one_locks() {
        let m = nano("schema = 1\n[dependencies]\nz = {path = './z'}\n", true).unwrap();
        assert_eq!(
            m.fingerprint,
            hash(r#"{"dependencies":{"z":{"path":"./z"}},"nano":true,"schema":1}"#)
        );
    }

    #[test]
    fn npm_imports_only_archive_private_keys() {
        let m = npm(
            br##"{"imports":{"fs":{"bare":"./empty.js","default":"fs"},"#local":"./local.js"}}"##,
        )
        .unwrap();
        let ids =
            std::collections::BTreeMap::from([("empty.js".into(), 0), ("local.js".into(), 1)]);
        for mode in ["import", "require"] {
            let routes = crate::exports::exports(&m, &ids, mode).unwrap();
            assert_eq!(routes["#local"], 1);
            assert!(!routes.contains_key("fs"));
        }
    }

    #[test]
    fn npm_optional_metadata_is_tolerant() {
        let m = npm("\u{feff}{\"type\":false,\"scripts\":{\"bad\":true,\"ok\":\"echo ok\"},\"bundleDependencies\":true,\"bundledDependencies\":[\"a\"]}".as_bytes()).unwrap();
        assert_eq!(m.package_type, None);
        assert_eq!(m.scripts.len(), 1);
        assert_eq!(m.scripts["ok"], "echo ok");
        assert_eq!(m.bundled_dependencies, serde_json::json!(["a"]));
        let m = npm(br#"{"scripts":false,"type":"module","bundleDependencies":true}"#).unwrap();
        assert_eq!(
            m.package_type,
            Some(nanojs_package_json::PackageType::Module)
        );
        assert!(m.scripts.is_empty());
        assert_eq!(m.bundled_dependencies, true);
    }

    #[test]
    fn toml_parent_override() {
        let m = nano("schema=1\n[package]\nname='parent'", true).unwrap();
        let rules = serde_json::json!({"child":"^1","parent":{"child":"^2"}});
        let root = Manifest {
            overrides: rules,
            ..Default::default()
        };
        let scoped = crate::model::Overrides::new(&root)
            .unwrap()
            .under(&m)
            .unwrap();
        assert_eq!(scoped.range("child", Some("1")).unwrap(), Some("^2"));
    }

    #[test]
    fn nested_override_scope_and_root_references() {
        use crate::model::Overrides;
        let root=npm(br#"{"dependencies":{"shared":"^2"},"overrides":{"@org/p@^1":{"child":{"nested":"$shared"}},"nested":"^3"}}"#).unwrap();
        let parent = npm(br#"{"name":"@org/p","version":"v1.1.0"}"#).unwrap();
        let child = npm(br#"{"name":"child"}"#).unwrap();
        let rules = Overrides::new(&root).unwrap();
        assert_eq!(
            rules
                .under(&parent)
                .unwrap()
                .under(&child)
                .unwrap()
                .range("nested", Some("^1"))
                .unwrap(),
            Some("^2")
        );
        assert_eq!(
            rules
                .under(&child)
                .unwrap()
                .range("nested", Some("^1"))
                .unwrap(),
            Some("^3")
        );
        let bad = npm(br#"{"overrides":{"nested":"$missing"}}"#).unwrap();
        assert!(Overrides::new(&bad)
            .err()
            .unwrap()
            .to_string()
            .contains("$missing"));
    }

    #[test]
    fn qualified_leaf_overrides_use_original_ranges_and_nearest_scope() {
        use crate::model::Overrides;
        let root = npm(br#"{"dependencies":{"pin":"^2"},"overrides":{
            "foo":"^4","foo@^1":"$pin","@org/lib@~1.2":{".":"^3"},
            "parent":{"foo@^1":"^5","foo":"^6"}
        }}"#)
        .unwrap();
        let rules = Overrides::new(&root).unwrap();
        for request in [
            "1.2.3",
            "^1",
            "~1.3",
            "^1 || ^2",
            "workspace:foo@^1",
            "npm:foo@^1",
        ] {
            assert_eq!(
                rules.range("foo", Some(request)).unwrap(),
                Some("^2"),
                "{request}"
            );
        }
        for request in ["^2", "0.9.1", "file:../foo", "latest"] {
            assert_eq!(
                rules.range("foo", Some(request)).unwrap(),
                Some("^4"),
                "{request}"
            );
        }
        assert_eq!(rules.range("@org/lib", Some("1.2.3")).unwrap(), Some("^3"));
        assert_eq!(rules.range("@org/lib", Some("1.3.0")).unwrap(), None);
        let parent = npm(br#"{"name":"parent"}"#).unwrap();
        let child = rules.under(&parent).unwrap();
        assert_eq!(child.range("foo", Some("^1")).unwrap(), Some("^5"));
        assert_eq!(child.range("foo", Some("^2")).unwrap(), Some("^6"));
    }

    #[test]
    fn reports_manifest_and_invalid_field() {
        let dir = tempfile::tempdir().unwrap();
        for (file, document, field) in [
            (
                "package.json",
                r#"{"dependencies":{"invalid":42}}"#,
                "dependencies",
            ),
            ("nano.toml", "schema=1\n[runtime]\nfeatures=42", "features"),
        ] {
            fs::write(dir.path().join(file), document).unwrap();
            let err = load(dir.path()).err().unwrap();
            let message = format!("{err:#}");
            assert!(
                message.contains(file) && message.contains(field),
                "{message}"
            );
        }
    }
}
