use nanojs_format::app;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

pub fn write(output: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = File::create_new(output)?;
    let result = (|| {
        file.write_all(bytes)?;
        Ok(())
    })();
    if result.is_err() {
        drop(file);
        let _ = std::fs::remove_file(output);
    }
    result
}

pub struct App {
    pub startup_args: Vec<String>,
    pub index: Vec<u8>,
    pub blobs: std::collections::HashMap<String, nanojs::engine::ArchiveBytes>,
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid NJSAP2 container")
}
pub fn application(path: &Path) -> io::Result<Option<App>> {
    let mut f = File::open(path)?;
    let end = f.seek(SeekFrom::End(-(app::TRAILER as i64)))?;
    let mut trailer = [0; app::TRAILER];
    f.read_exact(&mut trailer)?;
    let Some(n) = app::payload_len(&trailer).map_err(io::Error::other)? else {
        return Ok(None);
    };
    let start = end.checked_sub(n as u64).ok_or_else(invalid)?;
    // SAFETY: the running executable is immutable. Each embedded archive
    // retains the same mapping even after the file handle closes.
    let bytes =
        std::sync::Arc::new(unsafe { memmap2::MmapOptions::new().offset(start).len(n).map(&f)? });
    let app = app::parse(crate::njc::ENGINE, &bytes).map_err(io::Error::other)?;
    let mut index = app.index;
    let mut blobs = std::collections::HashMap::new();
    for (name, range) in app.blobs {
        let view = nanojs::engine::ArchiveBytes::new(bytes.clone(), range).ok_or_else(invalid)?;
        blobs.insert(name, view);
    }
    if !app.assets.is_empty() {
        index.extract_root = Some(extract(app.hash, app.assets, &index.executable_assets)?);
    }
    Ok(Some(App {
        startup_args: std::mem::take(&mut index.startup_args),
        index: index.encode().map_err(io::Error::other)?,
        blobs,
    }))
}

#[cfg(any(feature = "node", feature = "winter-tc"))]
fn extract(
    hash: &[u8],
    data: &[u8],
    _executable: &std::collections::BTreeSet<String>,
) -> io::Result<std::path::PathBuf> {
    use std::{env, fs};
    let id: String = hash[..8].iter().map(|x| format!("{x:02x}")).collect();
    let parent = env::var_os("NANOJS_EXTRACT_DIR")
        .map(std::path::PathBuf::from)
        .or_else(|| env::var_os("XDG_CACHE_HOME").map(|p| Path::new(&p).join("nanojs/extract")))
        .or_else(|| env::var_os("HOME").map(|p| Path::new(&p).join(".cache/nanojs/extract")))
        .map(Ok)
        .unwrap_or_else(|| -> io::Result<_> {
            #[cfg(unix)]
            {
                use std::os::unix::fs::{DirBuilderExt, MetadataExt};
                // SAFETY: geteuid has no preconditions.
                let uid = unsafe { libc::geteuid() };
                let dir = env::temp_dir().join(format!("nanojs-{uid}"));
                if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&dir) {
                    if e.kind() != io::ErrorKind::AlreadyExists {
                        return Err(e);
                    }
                }
                let m = fs::symlink_metadata(&dir)?;
                if !m.is_dir() || m.uid() != uid || m.mode() & 0o077 != 0 {
                    return Err(invalid());
                }
                Ok(dir)
            }
            #[cfg(not(unix))]
            {
                Ok(env::temp_dir().join("nanojs"))
            }
        })?;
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
        while let Some((name, data)) = app::next_asset(&mut s).map_err(io::Error::other)? {
            let p = tmp.join(name);
            fs::create_dir_all(p.parent().unwrap())?;
            let mut file = File::create_new(&p)?;
            file.write_all(data)?;
            #[cfg(unix)]
            if _executable.contains(name) || app::native_library(&p) {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(fs::Permissions::from_mode(0o555))?;
            }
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
fn extract(
    _: &[u8],
    _: &[u8],
    _: &std::collections::BTreeSet<String>,
) -> io::Result<std::path::PathBuf> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "asset extraction requires node or winter-tc",
    ))
}
