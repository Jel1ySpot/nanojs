//! Invoke esbuild and the reusable nanojs bytecode compiler process.
use crate::{toolchain::tool, util::output};
use anyhow::{ensure, Context, Result};
use serde_json::Value as V;
use sha2::{Digest, Sha256};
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
    output(&mut cmd)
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

pub struct Compiler {
    pub bin: PathBuf,
    pub fp: Vec<u8>,
    pub version: String,
    pub features: Vec<String>,
    worker: std::cell::RefCell<Option<Worker>>,
}

impl Compiler {
    pub fn new(bin: PathBuf) -> Result<Self> {
        let info: V = serde_json::from_slice(&output(Command::new(&bin).arg("--compiler-info"))?)?;
        Ok(Self {
            bin,
            worker: Default::default(),
            fp: serde_json::from_value(info["fingerprint"].clone())?,
            version: serde_json::from_value(info["version"].clone())?,
            features: serde_json::from_value(info["features"].clone())?,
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
        ensure!(
            b.len() >= 64
                && &b[..10] == b"NJSQBC\0\0\x01\0"
                && (self.fp.is_empty() || b[24..32] == self.fp)
                && Sha256::digest(&b[64..])[..] == b[32..64],
            "invalid compiler output"
        );
        Ok(b)
    }
}
