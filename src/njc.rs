//! Bind NJC entry points to this runtime's QuickJS fingerprint.
use nanojs_format::{njc, Format};

pub const ENGINE: &[u8; 8] = include_bytes!(concat!(env!("OUT_DIR"), "/engine.id"));

pub fn encode(format: Format, payload: &[u8]) -> Vec<u8> {
    njc::encode(ENGINE, format, payload)
}

pub fn parse(bytes: &[u8]) -> Result<njc::Entry<'_>, &'static str> {
    njc::parse(ENGINE, bytes)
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
