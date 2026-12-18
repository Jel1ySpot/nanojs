//! NJC v2 package metadata and aligned payloads.
use crate::{align, put};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    ops::Range,
};
/// Only the path is stored. Bytes live in the source or extraction directory.
pub const DISK_FILE: u8 = 5;

type Map = HashMap<String, String>;
type Checked<T> = Result<T, String>;
#[derive(Debug)]
pub struct File {
    pub kind: u8,
    pub names: String,
    pub range: Range<usize>,
}
#[derive(Debug)]
pub struct Archive {
    pub logical: String,
    pub deps: Map,
    pub exports: [Map; 2],
    pub files: HashMap<String, File>,
}
fn field<const N: usize>(b: &[u8], i: usize) -> Checked<[u8; N]> {
    b.get(i..i.checked_add(N).ok_or("NJC overflow")?)
        .and_then(|x| x.try_into().ok())
        .ok_or("truncated NJC".into())
}
fn word(b: &[u8], i: usize) -> Checked<usize> {
    Ok(u32::from_le_bytes(field(b, i)?) as usize)
}
fn size(b: &[u8], i: usize) -> Checked<usize> {
    u64::from_le_bytes(field(b, i)?)
        .try_into()
        .map_err(|_| "NJC overflow".into())
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|v| format!("{v:02x}")).collect()
}
pub(crate) fn valid(path: &str) -> bool {
    !path.contains(['\\', ':', '\0']) && path.split('/').all(|p| !matches!(p, "" | "." | ".."))
}

pub fn parse(engine: &[u8; 8], b: &[u8], hash: &str) -> Checked<Archive> {
    if &field::<10>(b, 0)? != b"NJSQBC\0\0\x02\0"
        || !matches!(field::<2>(b, 10)?, [0 | 2, 0])
        || word(b, 12)? != 64
        || &field::<8>(b, 24)? != engine
        || hex(&field::<32>(b, 68)?) != hash
    {
        return Err("invalid NJC header, engine or digest".into());
    }
    let end = size(b, 16)?
        .checked_add(64)
        .filter(|&v| v <= b.len())
        .ok_or("invalid NJC metadata")?;
    let n = word(b, 112)?;
    let start = end
        .checked_sub(word(b, 116)?)
        .filter(|&s| s >= 120)
        .ok_or("invalid string pool")?;
    let tables = [word(b, 100)?, word(b, 104)?, word(b, 108)?];
    if tables.iter().map(|&x| x as u64).sum::<u64>() * 8 + n as u64 * 28 + 120 != start as u64 {
        return Err("invalid table lengths".into());
    }
    let string = |i| -> Checked<String> {
        let s = b[start..end]
            .get(word(b, i)?..)
            .ok_or("bad NJC string offset")?;
        let z = s
            .iter()
            .position(|&v| v == 0)
            .ok_or("unterminated NJC string")?;
        String::from_utf8(s[..z].to_vec()).map_err(|e| e.to_string())
    };
    let logical = string(64)?;
    let mut files = HashMap::new();
    let mut names: Vec<String> = Vec::new();
    let mut last = end;
    for i in (start - 28 * n..start).step_by(28) {
        let name = string(i)?;
        let kind = b[i + 4];
        let off = size(b, i + 8)?;
        let limit = off.checked_add(size(b, i + 16)?).ok_or("NJC overflow")?;
        if !valid(&name)
            || kind > DISK_FILE
            || (kind == DISK_FILE && limit != off)
            || off % 8 != 0
            || off < last
            || limit > b.len()
            || names.last().is_some_and(|x| x >= &name)
        {
            return Err("invalid NJC file".into());
        }
        last = limit;
        files.insert(
            name.clone(),
            File {
                kind,
                names: if kind == 1 && word(b, i + 24)? != 0 {
                    let names = string(i + 24)?;
                    if !names.split(',').all(|name| {
                        !name.is_empty()
                            && name
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$'))
                    }) {
                        return Err("invalid CJS export name".into());
                    }
                    names
                } else {
                    String::new()
                },
                range: off..limit,
            },
        );
        names.push(name);
    }
    crate::signatures::signatures(&b[last..])?;
    if field::<32>(b, 32)?[..] != Sha256::digest(&b[64..last])[..] {
        return Err("NJC checksum mismatch".into());
    }
    let mut deps = Map::new();
    let mut exports = [Map::new(), Map::new()];
    let mut i = 120;
    for (t, len) in tables.into_iter().enumerate() {
        for _ in 0..len {
            let key = string(i)?;
            let old = if t == 0 {
                deps.insert(key, string(i + 4)?)
            } else {
                exports[t - 1].insert(
                    key,
                    names.get(word(b, i + 4)?).ok_or("invalid export")?.clone(),
                )
            };
            if old.is_some() {
                return Err("duplicate NJC key".into());
            }
            i += 8;
        }
    }

    Ok(Archive {
        logical,
        deps,
        exports,
        files,
    })
}

pub struct Input<'a> {
    pub id: &'a str,
    pub digest: [u8; 32],
    pub deps: &'a BTreeMap<String, String>,
    pub exports: [BTreeMap<String, usize>; 2],
    pub payload: BTreeMap<String, (u8, Vec<u8>)>,
    pub names: BTreeMap<String, String>,
}
pub fn encode(engine: &[u8; 8], input: Input<'_>) -> Checked<Vec<u8>> {
    let Input {
        id,
        digest,
        deps,
        exports: [esm, cjs],
        payload,
        names,
    } = input;
    if std::iter::once(id)
        .chain(deps.iter().flat_map(|(k, v)| [k.as_str(), v.as_str()]))
        .chain(
            esm.keys()
                .chain(cjs.keys())
                .chain(payload.keys())
                .chain(names.values())
                .map(String::as_str),
        )
        .any(|s| s.contains('\0'))
    {
        return Err("NUL in NJC string".into());
    }
    let mut pool = vec![];
    let mut string = |s: &str| {
        let off = pool.len();
        pool.extend(s.as_bytes());
        pool.push(0);
        off
    };
    let mut b = b"NJSQBC\0\0\x02\0".to_vec();
    b.extend(
        (if payload.values().any(|v| v.0 == 4) {
            2u16
        } else {
            0
        })
        .to_le_bytes(),
    );
    put(&mut b, 64)?;
    b.extend([0; 8]);
    b.extend(engine);
    b.resize(64, 0);
    put(&mut b, string(id))?;
    b.extend(digest);
    for n in [deps.len(), esm.len(), cjs.len(), payload.len(), 0] {
        put(&mut b, n)?
    }
    for (k, v) in deps {
        put(&mut b, string(k))?;
        put(&mut b, string(v))?
    }
    for table in [esm, cjs] {
        for (k, v) in table {
            put(&mut b, string(&k))?;
            put(&mut b, v)?
        }
    }
    let mut pos = vec![];
    for (k, (kind, data)) in &payload {
        put(&mut b, string(k))?;
        b.extend([*kind, 0, 0, 0]);
        pos.push(b.len());
        b.extend([0; 8]);
        b.extend((data.len() as u64).to_le_bytes());
        // Zero denotes an older archive or a file without static CJS names.
        let names = if *kind == 1 {
            names.get(k).cloned().unwrap_or_default()
        } else {
            String::new()
        };
        put(&mut b, if names.is_empty() { 0 } else { string(&names) })?;
    }
    b[116..120].copy_from_slice(
        &u32::try_from(pool.len())
            .map_err(|_| "string pool too large")?
            .to_le_bytes(),
    );
    b.extend(pool);
    let len = (b.len() - 64) as u64;
    b[16..24].copy_from_slice(&len.to_le_bytes());
    for (off, (_, data)) in pos.into_iter().zip(payload.into_values()) {
        align(&mut b);
        let offset = b.len() as u64;
        b[off..off + 8].copy_from_slice(&offset.to_le_bytes());
        b.extend(data)
    }
    let hash = Sha256::digest(&b[64..]);
    b[32..64].copy_from_slice(&hash);
    parse(engine, &b, &hex(&digest))?;
    Ok(b)
}
