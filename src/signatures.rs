//! Parse the optional NJC signature block. Callers authenticate the signatures separately.

pub const MAX_BLOCK: usize = 65536;
pub const SIG_MAGIC: &[u8; 8] = b"NJSSIG\0\0";
pub const FOOTER: usize = 16;
#[derive(Debug)]
pub struct Signature<'a> {
    pub algorithm: u16,
    pub flags: u16,
    pub key_id: &'a [u8; 32],
    pub bytes: &'a [u8],
}

// Offsets below are relative to fixed-size records checked before decoding.
fn field<const N: usize>(record: &[u8], offset: usize) -> [u8; N] {
    record[offset..offset + N].try_into().unwrap()
}

pub fn signatures(tail: &[u8]) -> Result<Vec<Signature<'_>>, &'static str> {
    if tail.is_empty() {
        return Ok(Vec::new());
    }
    if !(FOOTER..=MAX_BLOCK + FOOTER).contains(&tail.len()) {
        return Err("invalid NJC signature block size");
    }
    let (mut block, footer) = tail.split_at(tail.len() - FOOTER);
    if &footer[..8] != SIG_MAGIC || u16::from_le_bytes(field(footer, 8)) != 1 {
        return Err("invalid NJC signature footer");
    }
    let count = u16::from_le_bytes(field(footer, 10)) as usize;
    if count == 0
        || count > block.len() / 41
        || u32::from_le_bytes(field(footer, 12)) as usize != block.len()
    {
        return Err("invalid NJC signature count or length");
    }
    let mut records = Vec::with_capacity(count);
    for _ in 0..count {
        let (head, data) = block
            .split_at_checked(40)
            .ok_or("truncated NJC signature header")?;
        let len = u32::from_le_bytes(field(head, 4)) as usize;
        let (bytes, rest) = data
            .split_at_checked(len)
            .filter(|_| len > 0)
            .ok_or("invalid NJC signature length")?;
        records.push(Signature {
            algorithm: u16::from_le_bytes(field(head, 0)),
            flags: u16::from_le_bytes(field(head, 2)),
            key_id: head[8..].try_into().unwrap(),
            bytes,
        });
        block = rest;
    }
    if !block.is_empty() {
        return Err("trailing NJC signature data");
    }
    Ok(records)
}
