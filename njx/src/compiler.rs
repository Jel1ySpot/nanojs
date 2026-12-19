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
pub fn transform(path: &Path, bundle: bool) -> Result<Vec<u8>> {
    let mut cmd = Command::new(tool("esbuild")?);
    cmd.arg(path)
        .args(["--target=es2022", "--platform=node", "--format=esm"]);
    if bundle {
        cmd.args(["--bundle", "--packages=external"]);
    }
    // An esbuild rejection belongs to the transformed module. A failure
    // to launch the tool is an installation error and must fail sync.
    output(&mut cmd).map_err(|err| {
        if !bundle && !err.is::<std::io::Error>() {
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
    fingerprint: [u8; 8],
    version: String,
    features: Vec<String>,
}

pub struct Compiler {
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
