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
