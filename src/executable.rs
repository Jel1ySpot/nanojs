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
