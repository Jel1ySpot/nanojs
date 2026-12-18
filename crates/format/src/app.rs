//! NJSAP2 payloads and trailers. File mapping and compression belong to callers.
use crate::{align, index::Index, put};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, ops::Range};
pub fn native_library(path: &std::path::Path) -> bool {
    matches!(
        path.extension().and_then(|s| s.to_str()),
        Some("node" | "so" | "dylib")
    ) || path
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.contains(".so."))
}
pub const TRAILER: usize = 24;
const MAGIC: &[u8; 8] = b"NJSAP2\0\0";
const INVALID: &str = "invalid NJSAP2 container";
pub fn payload_len(trailer: &[u8; TRAILER]) -> Result<Option<usize>, String> {
    if &trailer[16..] != MAGIC {
        return Ok(None);
    }
    let n = usize::try_from(u64::from_le_bytes(trailer[..8].try_into().unwrap()))
        .map_err(|_| INVALID)?;
    if n < 64 || trailer[8..16] != 2u64.to_le_bytes() {
        return Err(INVALID.into());
    }
    Ok(Some(n))
}
pub struct App<'a> {
    pub entry: usize,
    pub index: Index,
    pub blobs: BTreeMap<String, Range<usize>>,
    pub hash: &'a [u8],
    pub assets: &'a [u8],
}
pub fn parse<'a>(engine: &[u8; 8], bytes: &'a [u8]) -> Result<App<'a>, String> {
    let (head, body) = bytes.split_at_checked(64).ok_or(INVALID)?;
    let word = |i: usize| u32::from_le_bytes(head[i..i + 4].try_into().unwrap()) as usize;
    if word(0) != 2 || head[20..28] != [0; 8] {
        return Err(INVALID.into());
    }
    let size = usize::try_from(u64::from_le_bytes(head[12..20].try_into().unwrap()))
        .map_err(|_| INVALID)?;
    let hash = &head[28..60];
    let mut h = Sha256::new();
    h.update(&head[..28]);
    h.update([0; 32]);
    h.update(&bytes[60..]);
    if hash != &h.finalize()[..] {
        return Err(INVALID.into());
    }
    let mut index = Index::parse(body.get(..word(60)).ok_or(INVALID)?, engine)?;
    if index.directory.len() != word(8) || index.packages.len() != word(8) {
        return Err(INVALID.into());
    }
    let mut blobs = BTreeMap::new();
    let mut off = 64 + word(60);
    for (name, len) in std::mem::take(&mut index.directory) {
        let start = off.checked_next_multiple_of(8).ok_or(INVALID)?;
        off = start
            .checked_add(len)
            .filter(|&v| v <= bytes.len())
            .ok_or(INVALID)?;
        if !index.packages.contains_key(&name) || blobs.insert(name, start..off).is_some() {
            return Err(INVALID.into());
        }
    }
    let assets = &bytes[off..];
    if assets.len() != size {
        return Err(INVALID.into());
    }
    Ok(App {
        entry: word(4),
        index,
        blobs,
        hash,
        assets,
    })
}
pub fn encode(
    mut index: Index,
    entry: usize,
    blobs: Vec<(String, Vec<u8>)>,
    assets: &[u8],
) -> Result<Vec<u8>, String> {
    index.validate()?;
    let mut names = std::collections::HashSet::new();
    if blobs.len() != index.packages.len()
        || blobs
            .iter()
            .any(|(k, _)| !index.packages.contains_key(k) || !names.insert(k))
    {
        return Err(INVALID.into());
    }
    index.directory = blobs.iter().map(|(k, b)| (k.clone(), b.len())).collect();
    let mut b = 2u32.to_le_bytes().to_vec();
    put(&mut b, entry)?;
    put(&mut b, blobs.len())?;
    b.extend((assets.len() as u64).to_le_bytes());
    b.resize(60, 0);
    let j = serde_json::to_vec(&index).map_err(|e| e.to_string())?;
    put(&mut b, j.len())?;
    b.extend(j);
    for (_, blob) in blobs {
        align(&mut b);
        b.extend(blob)
    }
    b.extend(assets);
    let hash = Sha256::digest(&b);
    b[28..60].copy_from_slice(&hash);
    b.extend((b.len() as u64).to_le_bytes());
    b.extend(2u64.to_le_bytes());
    b.extend(MAGIC);
    Ok(b)
}
pub fn append_asset(b: &mut Vec<u8>, name: &str, data: &[u8]) -> Result<(), String> {
    if !crate::archive::valid(name) {
        return Err(INVALID.into());
    }
    put(b, name.len())?;
    b.extend(name.as_bytes());
    b.extend((data.len() as u64).to_le_bytes());
    b.extend(data);
    Ok(())
}
pub fn next_asset<'a>(s: &mut &'a [u8]) -> Result<Option<(&'a str, &'a [u8])>, String> {
    fn take<'a>(s: &mut &'a [u8], n: usize) -> Result<&'a [u8], String> {
        let (b, rest) = s.split_at_checked(n).ok_or(INVALID)?;
        *s = rest;
        Ok(b)
    }
    if s.is_empty() {
        return Ok(None);
    }
    let n = u32::from_le_bytes(take(s, 4)?.try_into().unwrap()) as usize;
    let name = std::str::from_utf8(take(s, n)?).map_err(|_| INVALID)?;
    if !crate::archive::valid(name) {
        return Err(INVALID.into());
    }
    let len = usize::try_from(u64::from_le_bytes(take(s, 8)?.try_into().unwrap()))
        .map_err(|_| INVALID)?;
    Ok(Some((name, take(s, len)?)))
}
