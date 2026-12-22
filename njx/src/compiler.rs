//! Invoke esbuild and the reusable nanojs bytecode compiler process.
use crate::{toolchain::tool, util::output};
use anyhow::{ensure, Context, Result};
use nanojs_format::{njc, Format};
use serde::Deserialize;
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Command,
};
/// esbuild and tsgo discover package.json independently. Give them a
/// private view of a nano package when its module scope needs projection.
pub struct ToolScope {
    root: PathBuf,
    staged: Option<tempfile::TempDir>,
}

impl ToolScope {
    pub fn new(root: &Path) -> Result<Self> {
        let root = dunce::canonicalize(root)?;
        let mut scope = Self { root, staged: None };
        let path = scope.root.join("nano.toml");
        if path.is_file() {
            let value = nanojs_package_json::nano_scope(&std::fs::read_to_string(path)?)?;
            if scope.root.join("package.json").exists()
                || value.get("imports").is_some()
                || value.get("exports").is_some()
            {
                let temp = tempfile::tempdir()?;
                for (name, bytes) in crate::files::files(&scope.root)? {
                    if name != "package.json" {
                        crate::util::atomic(&temp.path().join(name), &bytes)?;
                    }
                }
                crate::util::atomic(
                    &temp.path().join("package.json"),
                    &serde_json::to_vec(&value)?,
                )?;
                scope.staged = Some(temp);
            }
        }
        Ok(scope)
    }

    pub fn dir(&self) -> &Path {
        self.staged.as_ref().map_or(&self.root, |temp| temp.path())
    }
    pub fn entry(&self, path: &Path) -> Result<PathBuf> {
        Ok(self
            .dir()
            .join(dunce::canonicalize(path)?.strip_prefix(&self.root)?))
    }
}

impl crate::model::Build {
    pub fn esbuild(&self, bundle: Option<&Compiler>) -> Result<Command> {
        let mut cmd = Command::new(tool("esbuild")?);
        cmd.args(["--target=es2022", "--platform=node", "--format=esm"]);
        if self.minify {
            cmd.arg("--minify");
        }
        if self.sourcemap == "external" {
            anyhow::bail!("external sourcemaps require a separate esbuild output file")
        }
        if self.sourcemap == true || self.sourcemap == "inline" {
            cmd.arg("--sourcemap=inline");
        }
        for (key, value) in &self.define {
            cmd.arg(format!("--define:{key}={value}"));
        }
        if let Some(compiler) = bundle {
            let conditions = std::iter::once("nanojs")
                .chain(self.conditions.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join(",");
            cmd.arg("--bundle")
                .arg(format!("--conditions={conditions}"));
            if compiler.features.iter().any(|v| v == "std-api") {
                cmd.args(["--external:nanojs", "--external:nanojs:std"]);
            }
            // esbuild leaves calls to require Node built-ins in bundled CommonJS.
            if compiler.features.iter().any(|v| v == "node") {
                cmd.arg("--banner:js=import {createRequire as __njxRequire} from 'node:module';const require=__njxRequire(import.meta.url);");
            }
        }
        Ok(cmd)
    }
}

pub fn transform(
    path: &Path,
    bundle: Option<&Compiler>,
    build: &crate::model::Build,
) -> Result<Vec<u8>> {
    let mut cmd = build.esbuild(bundle)?;
    let mut temp = None;
    let mut entry = path.to_path_buf();
    if let Some(root) = path
        .ancestors()
        .skip(1)
        .find(|p| p.join("nano.toml").is_file() || p.join("package.json").is_file())
        .filter(|p| p.join("nano.toml").is_file())
    {
        if bundle.is_some() {
            let scope = ToolScope::new(root)?;
            entry = scope.entry(path)?;
            cmd.current_dir(scope.dir());
            temp = scope.staged;
        } else if root.join("package.json").exists() {
            let dir = tempfile::tempdir()?;
            entry = dir
                .path()
                .join(path.file_name().context("missing source name")?);
            std::fs::copy(path, &entry)?;
            cmd.current_dir(dir.path());
            temp = Some(dir);
        }
    }
    let _temp = temp;
    cmd.arg(entry);
    if bundle.is_some() {
        cmd.arg("--packages=external");
    }
    // An esbuild rejection belongs to the transformed module. A failure
    // to launch the tool is an installation error and must fail sync.
    output(&mut cmd).map_err(|err| {
        if bundle.is_none() && !err.is::<std::io::Error>() {
            CompileError(err.to_string()).into()
        } else {
            err
        }
    })
}

#[derive(Debug)]
pub struct CompileError(String);
impl std::fmt::Display for CompileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for CompileError {}

struct Worker(std::process::Child);
impl Drop for Worker {
    fn drop(&mut self) {
        self.0.stdin.take();
        let _ = self.0.wait();
    }
}

#[derive(Deserialize)]
struct CompilerInfo {
    #[serde(default)]
    app_startup: bool,
    fingerprint: [u8; 8],
    version: String,
    features: Vec<String>,
}

pub struct Compiler {
    pub app_startup: bool,
    pub bin: PathBuf,
    pub fp: [u8; 8],
    pub version: String,
    pub features: Vec<String>,
    worker: std::cell::RefCell<Option<Worker>>,
}

impl Compiler {
    pub fn new(bin: PathBuf) -> Result<Self> {
        let info: CompilerInfo =
            serde_json::from_slice(&output(Command::new(&bin).arg("--compiler-info"))?)
                .with_context(|| {
                    format!(
                        "invalid {} --compiler-info (fingerprint, version, features)",
                        bin.display()
                    )
                })?;
        Ok(Self {
            bin,
            worker: Default::default(),
            fp: info.fingerprint,
            app_startup: info.app_startup,
            version: info.version,
            features: info.features,
        })
    }
    pub fn compile(&self, src: &[u8], cjs: bool) -> Result<Vec<u8>> {
        use std::{io::Read, process::Stdio};
        let mut slot = self.worker.borrow_mut();
        if slot.is_none() {
            *slot = Some(Worker(
                Command::new(&self.bin)
                    .args(["compile", "--stdio"])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()?,
            ));
        }
        let child = &mut slot.as_mut().unwrap().0;
        let input = child.stdin.as_mut().unwrap();
        input.write_all(&[cjs as u8])?;
        input.write_all(&u32::try_from(src.len())?.to_le_bytes())?;
        input.write_all(src)?;
        let out = child.stdout.as_mut().unwrap();
        let mut head = [0; 5];
        out.read_exact(&mut head)
            .context("expected nanojs compile --stdio response")?;
        let mut b = vec![0; u32::from_le_bytes(head[1..].try_into()?) as usize];
        out.read_exact(&mut b)?;
        if head[0] == 1 {
            return Err(CompileError(String::from_utf8(b)?).into());
        }
        ensure!(head[0] == 0, "invalid compiler status");
        let module = njc::parse(&self.fp, &b)
            .map_err(anyhow::Error::msg)
            .context("invalid compiler output")?;
        ensure!(
            module.format == if cjs { Format::Cjs } else { Format::Esm },
            "incorrect compiler output format"
        );
        Ok(module.payload.to_vec())
    }
}

#[derive(Deserialize)]
pub struct Metafile {
    pub inputs: std::collections::BTreeMap<String, Input>,
}
#[derive(Deserialize)]
pub struct Input {
    #[serde(default)]
    pub imports: Vec<Import>,
}
#[derive(Deserialize)]
pub struct Import {
    pub path: String,
}
impl Metafile {
    pub fn read(path: &Path) -> Result<Self> {
        serde_json::from_slice(&std::fs::read(path)?)
            .with_context(|| format!("invalid esbuild inputs in {}", path.display()))
    }
}
