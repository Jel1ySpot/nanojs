//! NJC v1 wire format. All integer fields are little-endian.
use crate::Format;
use sha2::{Digest, Sha256};

const MAGIC: &[u8; 8] = b"NJSQBC\0\0";
const HEADER: usize = 64;
const VERSION: u16 = 1;

pub struct Entry<'a> {
    pub format: Format,
    pub payload: &'a [u8],
    // Reserved for a future verifier. Parsing never authenticates the signer.
    #[allow(dead_code)]
    pub signatures: Vec<Signature<'a>>,
}

use crate::signatures::{signatures, Signature};
pub fn encode(engine: &[u8; 8], format: Format, payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(HEADER + payload.len());
    bytes.extend(MAGIC);
    bytes.extend(VERSION.to_le_bytes());
    let flags: u16 = match format {
        Format::Esm => 0,
        Format::Cjs => 1,
    };
    bytes.extend(flags.to_le_bytes());
    bytes.extend((HEADER as u32).to_le_bytes());
    bytes.extend((payload.len() as u64).to_le_bytes());
    bytes.extend(engine);
    bytes.extend(Sha256::digest(payload));
    bytes.extend(payload);
    bytes
}

// Offsets below are relative to fixed-size records checked before decoding.
fn field<const N: usize>(record: &[u8], offset: usize) -> [u8; N] {
    record[offset..offset + N].try_into().unwrap()
}

pub fn parse<'a>(engine: &[u8; 8], bytes: &'a [u8]) -> Result<Entry<'a>, &'static str> {
    let (header, data) = bytes
        .split_at_checked(HEADER)
        .ok_or("truncated NJC header")?;
    if &header[..8] != MAGIC {
        return Err("invalid NJC magic");
    }
    if u16::from_le_bytes(field(header, 8)) != VERSION
        || u32::from_le_bytes(field(header, 12)) != HEADER as u32
    {
        return Err("unsupported NJC header version or size");
    }
    let format = match u16::from_le_bytes(field(header, 10)) {
        0 => Format::Esm,
        1 => Format::Cjs,
        _ => return Err("unsupported NJC flags"),
    };
    if &header[24..32] != engine {
        return Err("incompatible NJC engine fingerprint, recompile with this nanojs");
    }
    let len =
        usize::try_from(u64::from_le_bytes(field(header, 16))).map_err(|_| "invalid NJC size")?;
    let (payload, tail) = data
        .split_at_checked(len)
        .filter(|_| len > 0)
        .ok_or("invalid NJC payload length")?;
    if header[32..] != Sha256::digest(payload)[..] {
        return Err("NJC checksum mismatch");
    }
    Ok(Entry {
        format,
        payload,
        signatures: signatures(tail)?,
    })
}
