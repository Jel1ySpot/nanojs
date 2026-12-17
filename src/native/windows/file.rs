//! Windows file attributes and handle identity.
use super::super::fs::StatData;
use std::{
    fs, io,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    time::{Duration, SystemTime},
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES,
};

// CreateSymbolicLinkW resolves its target separately from the link name.
// Preserve relative (including dangling) targets. For absolute paths use
// the Win32 extended namespace without requiring the target to exist.
pub(in crate::native) fn link_target(path: &str) -> io::Result<std::path::PathBuf> {
    use std::path::{Component, Path, Prefix};
    let path = Path::new(path);
    if path.is_absolute() {
        let absolute = std::path::absolute(path)?;
        if let Some(Component::Prefix(prefix)) = absolute.components().next() {
            let text = absolute.to_string_lossy();
            match prefix.kind() {
                Prefix::Disk(_) => return Ok(format!(r"\\?\{text}").into()),
                Prefix::UNC(..) => return Ok(format!(r"\\?\UNC\{}", &text[2..]).into()),
                _ => {}
            }
        }
    }
    Ok(path.to_owned())
}

// Keep the logical drive of a SUBST mapping when the resolved target
// remains beneath its physical root. Links outside that root keep their
// actual target. UNC share roots require a final directory separator.
pub(in crate::native) fn realpath(input: &str, resolved: &std::path::Path) -> String {
    use std::path::{Component, Path, Prefix};
    let path = Path::new(input);
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        if let Prefix::Disk(letter) = prefix.kind() {
            let root = std::path::PathBuf::from(format!("{}:\\", char::from(letter)));
            if !resolved.starts_with(&root) {
                if let Ok(actual) = dunce::canonicalize(&root) {
                    if let Ok(suffix) = resolved.strip_prefix(actual) {
                        return display_path(&root.join(suffix));
                    }
                }
            }
        }
    }
    let mut result = display_path(resolved);
    if matches!(resolved.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::UNC(..)|Prefix::VerbatimUNC(..)))
        && resolved.parent().is_none()
        && !result.ends_with('\\')
    {
        result.push('\\');
    }
    result
}

pub(in crate::native) fn display_path(path: &std::path::Path) -> String {
    use std::path::{Component, Prefix};
    let text = path.to_string_lossy();
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        match prefix.kind() {
            Prefix::VerbatimDisk(_) => return text[4..].to_owned(),
            Prefix::VerbatimUNC(..) => return format!(r"\\{}", &text[8..]),
            _ => {}
        }
    }
    text.into_owned()
}

pub(in crate::native) fn mode(metadata: &fs::Metadata, is_symlink: bool) -> u32 {
    let kind = if is_symlink {
        0o120000
    } else if metadata.is_dir() {
        0o040000
    } else {
        0o100000
    };
    let permissions = if metadata.permissions().readonly() {
        0o444
    } else {
        0o666
    };
    kind | permissions
}

pub(in crate::native) fn permissions(metadata: &fs::Metadata, mode: u32) -> fs::Permissions {
    let mut permissions = metadata.permissions();
    permissions.set_readonly(mode & 0o200 == 0);
    permissions
}

fn information(file: &fs::File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the borrowed file stays open and info is writable for the call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

fn identity(info: &BY_HANDLE_FILE_INFORMATION) -> (u64, u64) {
    (
        info.dwVolumeSerialNumber.into(),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    )
}

pub(in crate::native) fn same_file(a: &fs::File, b: &fs::File) -> io::Result<bool> {
    Ok(identity(&information(a)?) == identity(&information(b)?))
}

fn open_attributes(path: &str, follow: bool, access: u32) -> io::Result<fs::File> {
    let mut flags = FILE_FLAG_BACKUP_SEMANTICS;
    if !follow {
        flags |= FILE_FLAG_OPEN_REPARSE_POINT;
    }
    fs::OpenOptions::new()
        .access_mode(access)
        .custom_flags(flags)
        .open(path)
}

pub(in crate::native) fn open_directory_attributes(path: &str) -> io::Result<fs::File> {
    // FlushFileBuffers requires GENERIC_WRITE in addition to metadata access.
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    if !file.metadata()?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    Ok(file)
}

pub(in crate::native) fn stat(path: &str, follow: bool) -> io::Result<StatData> {
    fstat(&open_attributes(path, follow, FILE_READ_ATTRIBUTES)?)
}

pub(in crate::native) fn fstat(file: &fs::File) -> io::Result<StatData> {
    let metadata = file.metadata()?;
    let mut data = StatData::from_metadata(&metadata, metadata.is_symlink());
    let info = information(file)?;
    (data.dev, data.ino) = identity(&info);
    data.nlink = info.nNumberOfLinks.into();
    Ok(data)
}

pub(in crate::native) fn utimes(
    path: &str,
    follow: bool,
    atime: f64,
    mtime: f64,
) -> io::Result<()> {
    futimes(
        &open_attributes(path, follow, FILE_WRITE_ATTRIBUTES)?,
        atime,
        mtime,
    )
}

pub(in crate::native) fn futimes(file: &fs::File, atime: f64, mtime: f64) -> io::Result<()> {
    fn timestamp(seconds: f64) -> io::Result<SystemTime> {
        if !seconds.is_finite() {
            return Ok(SystemTime::now());
        }
        let offset =
            Duration::try_from_secs_f64(seconds.abs()).map_err(|_| io::ErrorKind::InvalidInput)?;
        let epoch = SystemTime::UNIX_EPOCH;
        if seconds < 0.0 {
            epoch.checked_sub(offset)
        } else {
            epoch.checked_add(offset)
        }
        .ok_or_else(|| io::ErrorKind::InvalidInput.into())
    }
    file.set_times(
        fs::FileTimes::new()
            .set_accessed(timestamp(atime)?)
            .set_modified(timestamp(mtime)?),
    )
}

pub(in crate::native) fn creation_mode(options: &mut fs::OpenOptions, mode: Option<u32>) {
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY;
    // CreateFile only applies these attributes when creating a new file.
    if mode.unwrap_or(0o666) & !(super::super::process::umask() as u32) & 0o200 == 0 {
        options.attributes(FILE_ATTRIBUTE_READONLY);
    }
}

pub(in crate::native) fn statfs(path: &str) -> io::Result<super::super::fs::StatFsData> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDiskFreeSpaceW, GetVolumePathNameW,
    };
    let path = fs::canonicalize(path)?;
    let directory = if path.is_file() {
        path.parent().ok_or(io::ErrorKind::NotFound)?
    } else {
        &path
    };
    let wide: Vec<_> = directory.as_os_str().encode_wide().chain([0]).collect();
    let mut root = vec![0u16; 32768];
    let (mut sectors, mut bytes) = (0, 0);
    let (mut available, mut total, mut free) = (0, 0, 0);
    // SAFETY: wide is NUL-terminated, root is sized in UTF-16 units. The
    // volume root supplies geometry, the directory supplies caller quotas.
    unsafe {
        if GetVolumePathNameW(wide.as_ptr(), root.as_mut_ptr(), root.len() as u32) == 0
            || GetDiskFreeSpaceW(
                root.as_ptr(),
                &mut sectors,
                &mut bytes,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ) == 0
            || GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut free) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    let bsize = u64::from(sectors) * u64::from(bytes);
    if bsize == 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // Win32 reports neither a POSIX filesystem magic nor inode counts.
    Ok(super::super::fs::StatFsData {
        type_: 0,
        bsize,
        frsize: bsize,
        blocks: total / bsize,
        bfree: free / bsize,
        bavail: available / bsize,
        files: 0,
        ffree: 0,
    })
}
