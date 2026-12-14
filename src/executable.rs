//! A built executable ends with [NJC bytes][NJC length as LE u64][magic].
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

const MAGIC: &[u8; 8] = b"NJSAPP\0\0";

pub fn embedded(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let mut file = File::open(path)?;
    let end = file.seek(SeekFrom::End(-16))?;
    let mut trailer = [0; 16];
    file.read_exact(&mut trailer)?;
    if &trailer[8..] != MAGIC {
        return Ok(None);
    }
    let len = u64::from_le_bytes(trailer[..8].try_into().unwrap());
    let start = end
        .checked_sub(len)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid embedded NJC length"))?;
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(len).read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

pub fn write(output: &Path, runtime: Option<&Path>, bytes: &[u8]) -> io::Result<()> {
    let mut file = File::create_new(output)?;
    let result = (|| {
        if let Some(path) = runtime {
            io::copy(&mut File::open(path)?, &mut file)?;
        }
        file.write_all(bytes)?;
        if runtime.is_some() {
            file.write_all(&(bytes.len() as u64).to_le_bytes())?;
            file.write_all(MAGIC)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = file.metadata()?.permissions().mode();
                file.set_permissions(std::fs::Permissions::from_mode(
                    mode | ((mode & 0o444) >> 2),
                ))?;
            }
        }
        Ok(())
    })();
    if result.is_err() {
        drop(file);
        let _ = std::fs::remove_file(output);
    }
    result
}

pub struct App {
    pub index: Vec<u8>,
    pub blobs: std::collections::HashMap<String, nanojs::engine::ArchiveBytes>,
}
fn take<'a>(s: &mut &'a [u8], n: usize) -> io::Result<&'a [u8]> {
    let (b, rest) = s.split_at_checked(n).ok_or_else(invalid)?;
    *s = rest;
    Ok(b)
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid NJSAP2 container")
}
fn length(s: &mut &[u8]) -> io::Result<usize> {
    u64::from_le_bytes(take(s, 8)?.try_into().unwrap())
        .try_into()
        .map_err(|_| invalid())
}
fn word(s: &mut &[u8]) -> io::Result<usize> {
    Ok(u32::from_le_bytes(take(s, 4)?.try_into().unwrap()) as usize)
}
pub fn application(path: &Path) -> io::Result<Option<App>> {
    use sha2::{Digest, Sha256};
    let mut f = File::open(path)?;
    let end = f.seek(SeekFrom::End(-24))?;
    let mut trailer = [0; 24];
    f.read_exact(&mut trailer)?;
    if &trailer[16..] != b"NJSAP2\0\0" {
        return Ok(None);
    }
    let mut tail = &trailer[..];
    let n = length(&mut tail)?;
    if word(&mut tail)? != 2 || word(&mut tail)? != 0 || n < 64 {
        return Err(invalid());
    }
    let start = end.checked_sub(n as u64).ok_or_else(invalid)?;
    // SAFETY: the running executable is immutable. Each embedded archive
    // retains the same mapping even after the file handle closes.
    let bytes =
        std::sync::Arc::new(unsafe { memmap2::MmapOptions::new().offset(start).len(n).map(&f)? });
    let mut s = &bytes[..];
    if word(&mut s)? != 2 {
        return Err(invalid());
    }
    let _entry = word(&mut s)?;
    let count = word(&mut s)?;
    let assets = length(&mut s)?;
    if length(&mut s)? != 0 {
        return Err(invalid());
    }
    let hash = take(&mut s, 32)?;
    let mut h = Sha256::new();
    h.update(&bytes[..28]);
    h.update([0; 32]);
    h.update(s);
    if hash != &h.finalize()[..] {
        return Err(invalid());
    }
    let len = word(&mut s)?;
    let mut index: serde_json::Value = serde_json::from_slice(take(&mut s, len)?)?;
    let directory: Vec<(String, usize)> = serde_json::from_value(index["directory"].take())?;
    if directory.len() != count {
        return Err(invalid());
    }
    let mut blobs = std::collections::HashMap::new();
    for (k, v) in directory {
        let off = n - s.len();
        take(&mut s, off.next_multiple_of(8) - off)?;
        let begin = n - s.len();
        take(&mut s, v)?;
        let view = nanojs::engine::ArchiveBytes::new(bytes.clone(), begin..n - s.len())
            .ok_or_else(invalid)?;
        if blobs.insert(k, view).is_some() {
            return Err(invalid());
        }
    }
    if assets != s.len() {
        return Err(invalid());
    }
    if assets > 0 {
        index["extract_root"] = serde_json::json!(extract(hash, s)?);
    }
    Ok(Some(App {
        index: serde_json::to_vec(&index)?,
        blobs,
    }))
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
fn extract(hash: &[u8], data: &[u8]) -> io::Result<std::path::PathBuf> {
    use std::{env, fs};
    let id: String = hash.iter().map(|x| format!("{x:02x}")).collect();
    let parent = env::var_os("NANOJS_EXTRACT_DIR")
        .map(std::path::PathBuf::from)
        .or_else(|| env::var_os("XDG_CACHE_HOME").map(|p| Path::new(&p).join("nanojs/extract")))
        .or_else(|| env::var_os("HOME").map(|p| Path::new(&p).join(".cache/nanojs/extract")))
        .ok_or_else(invalid)?;
    let root = parent.join(&id);
    if root.join(".ready").is_file() {
        return Ok(root);
    }
    fs::create_dir_all(&parent)?;
    let tmp = parent.join(format!(".{id}-{}", std::process::id()));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&tmp)?;
    let result = (|| {
        let b = zstd::decode_all(data)?;
        let mut s = &b[..];
        while !s.is_empty() {
            let n = word(&mut s)?;
            let name = std::str::from_utf8(take(&mut s, n)?).map_err(|_| invalid())?;
            if name.contains(['\\', ':']) || name.split('/').any(|x| matches!(x, "" | "." | "..")) {
                return Err(invalid());
            }
            let p = tmp.join(name);
            fs::create_dir_all(p.parent().unwrap())?;
            let len = length(&mut s)?;
            File::create_new(p)?.write_all(take(&mut s, len)?)?;
        }
        File::create_new(tmp.join(".ready"))?;
        match fs::rename(&tmp, &root) {
            Ok(()) => Ok(root.clone()),
            Err(_) if root.join(".ready").is_file() => Ok(root.clone()),
            Err(e) => Err(e),
        }
    })();
    if tmp.exists() {
        let _ = fs::remove_dir_all(tmp);
    }
    result
}
#[cfg(not(any(feature = "node", feature = "winter-tc")))]
fn extract(_: &[u8], _: &[u8]) -> io::Result<std::path::PathBuf> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "asset extraction requires node or winter-tc",
    ))
}
