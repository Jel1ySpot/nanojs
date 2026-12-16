//! Wire formats only. Checksums detect corruption, callers must establish trust.
pub mod app;
pub mod archive;
pub mod index;
pub mod njc;
pub mod signatures;

/// Archive keys always use '/', including files enumerated on Windows.
pub fn archive_path(path: &std::path::Path) -> Option<std::borrow::Cow<'_, str>> {
    let name = path.to_str()?;
    if cfg!(windows) && name.contains('\\') {
        return Some(name.replace('\\', "/").into());
    }
    Some(name.into())
}

/// Module format chosen for the entry point.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Esm,
    Cjs,
}

fn put(b: &mut Vec<u8>, n: usize) -> Result<(), String> {
    b.extend(
        u32::try_from(n)
            .map_err(|_| "container field exceeds u32")?
            .to_le_bytes(),
    );
    Ok(())
}
fn align(b: &mut Vec<u8>) {
    b.resize(b.len().next_multiple_of(8), 0);
}
