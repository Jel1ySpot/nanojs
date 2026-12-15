//! NJC v1 wire format. All integer fields are little-endian.
use nanojs::Format;
use sha2::{Digest, Sha256};

const MAGIC: &[u8; 8] = b"NJSQBC\0\0";
const ENGINE: &[u8; 8] = include_bytes!(concat!(env!("OUT_DIR"), "/engine.id"));
const HEADER: usize = 64;
const VERSION: u16 = 1;

pub struct Entry<'a> {
    pub format: Format,
    pub payload: &'a [u8],
    // Reserved for a future verifier. Parsing never authenticates the signer.
    #[allow(dead_code)]
    pub signatures: Vec<Signature<'a>>,
}

use nanojs::signatures::{signatures, Signature};
pub fn encode(format: Format, payload: &[u8]) -> Vec<u8> {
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
    bytes.extend(ENGINE);
    bytes.extend(Sha256::digest(payload));
    bytes.extend(payload);
    bytes
}

// Offsets below are relative to fixed-size records checked before decoding.
fn field<const N: usize>(record: &[u8], offset: usize) -> [u8; N] {
    record[offset..offset + N].try_into().unwrap()
}

pub fn parse(bytes: &[u8]) -> Result<Entry<'_>, &'static str> {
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
    if &header[24..32] != ENGINE {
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

#[cfg(test)]
mod tests {
    use super::*;
    use nanojs::signatures::*;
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
