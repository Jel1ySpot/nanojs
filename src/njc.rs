//! Bind NJC entry points to this runtime's QuickJS fingerprint.
use crate::engine;
use clap::ValueEnum;
use nanojs_format::{njc, Format};
use std::path::Path;

pub const ENGINE: &[u8; 8] = include_bytes!(concat!(env!("OUT_DIR"), "/engine.id"));

pub fn encode(format: Format, payload: &[u8]) -> Vec<u8> {
    njc::encode(ENGINE, format, payload)
}

pub fn parse(bytes: &[u8]) -> Result<njc::Entry<'_>, &'static str> {
    njc::parse(ENGINE, bytes)
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ModuleFormat {
    Auto,
    #[value(alias = "module")]
    Esm,
    #[value(alias = "commonjs")]
    Cjs,
}

impl ModuleFormat {
    pub fn explicit(self) -> Option<Format> {
        match self {
            Self::Auto => None,
            Self::Esm => Some(Format::Esm),
            Self::Cjs => Some(Format::Cjs),
        }
    }
}

pub fn infer_format(entry: &Path) -> Result<Format, String> {
    match entry.extension().and_then(|extension| extension.to_str()) {
        Some("mjs") | Some("js") => Ok(Format::Esm),
        Some("cjs") => Ok(Format::Cjs),
        _ => Err(format!(
            "cannot infer module format for '{}'; use --format esm or --format cjs",
            entry.display()
        )),
    }
}

/// Compile a single source buffer into a complete NJC entry.
pub fn compile(source: &[u8], format: Option<Format>) -> Result<Vec<u8>, String> {
    let text = std::str::from_utf8(source).map_err(|e| e.to_string())?;
    let format = format.unwrap_or_else(|| engine::detect_source_format(text));
    engine::bytecode::compile(text, format)
        .map(|payload| encode(format, &payload))
        .map_err(|e| e.to_string())
}

/// Read the entry and its package scope through the caller's filesystem policy.
pub fn compile_file<E>(
    entry: &Path,
    format: Option<Format>,
    read: impl Fn(&Path) -> Result<Vec<u8>, E>,
    error: impl Fn(String) -> E,
) -> Result<Vec<u8>, E> {
    if entry.extension().is_some_and(|ext| ext == "njc") {
        return Err(error("compile expects JavaScript source".into()));
    }
    let source = read(entry)?;
    let format = match format {
        Some(format) => format,
        None if entry.extension().is_none_or(|ext| ext == "js") => {
            let text = std::str::from_utf8(&source).map_err(|e| error(e.to_string()))?;
            let scope = dunce::canonicalize(entry).map_err(|e| error(e.to_string()))?;
            let manifest = scope
                .ancestors()
                .skip(1)
                .take_while(|dir| !dir.ends_with("node_modules"))
                .find_map(|dir| {
                    ["nano.toml", "package.json"]
                        .into_iter()
                        .map(|name| dir.join(name))
                        .find(|p| p.is_file())
                });
            let ty = if let Some(path) = manifest {
                if path.ends_with("nano.toml") {
                    let bytes = read(&path)?;
                    nanojs_package_json::nano_scope(
                        std::str::from_utf8(&bytes).map_err(|e| error(e.to_string()))?,
                    )
                    .map_err(|e| error(format!("{e}: {}", path.display())))?;
                    None
                } else {
                    nanojs_package_json::PackageJson::parse(&read(&path)?)
                        .map_err(|e| error(format!("{e}: {}", path.display())))?
                        .package_type
                }
            } else {
                None
            };
            engine::determine_js_format(entry, text, ty)
        }
        None => infer_format(entry).map_err(&error)?,
    };
    compile(&source, Some(format)).map_err(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signatures::*;
    #[test]
    fn signature_records_are_opaque_and_length_checked() {
        let mut bytes = encode(Format::Cjs, b"payload");
        let start = bytes.len();
        for id in [0x102u16, 0xFFFF] {
            bytes.extend(id.to_le_bytes());
            bytes.extend(7u16.to_le_bytes());
            bytes.extend(3u32.to_le_bytes());
            bytes.extend([1; 32]);
            bytes.extend(b"sig");
        }
        bytes.extend(SIG_MAGIC);
        bytes.extend(1u16.to_le_bytes());
        bytes.extend(2u16.to_le_bytes());
        bytes.extend(86u32.to_le_bytes());
        let entry = parse(&bytes).unwrap();
        assert_eq!(entry.signatures.len(), 2);
        let sig = &entry.signatures[1];
        assert_eq!((sig.algorithm, sig.flags), (65535, 7));
        assert_eq!(sig.key_id, &[1; 32]);
        assert_eq!(sig.bytes, b"sig");
        for n in 0..bytes.len() {
            assert_eq!(parse(&bytes[..n]).is_ok(), n == start);
        }
        for offset in [
            start + 4,
            start + 43 + 4,
            start + 86,
            bytes.len() - 8,
            bytes.len() - 6,
            bytes.len() - 4,
        ] {
            let mut bad = bytes.clone();
            bad[offset] ^= 1;
            assert!(parse(&bad).is_err());
        }
        bytes.resize(start + MAX_BLOCK + FOOTER + 1, 0);
        assert!(parse(&bytes).is_err());
    }
}
