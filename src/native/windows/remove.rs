//! Unlink through a handle opened for DELETE. DeleteFileW can succeed via
//! the parent's DELETE_CHILD permission even when this open would fail.
use cap_fs_ext::OpenOptionsFollowExt;
use cap_primitives::fs::{read_base_dir, FollowSymlinks, OpenOptions, OpenOptionsExt};
use std::fs::{self, File};
use std::io;
use std::mem::size_of_val;
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt as StdOpenOptionsExt},
    io::AsRawHandle,
};
use windows_sys::Win32::Storage::FileSystem::*;

fn dispose(file: &File) -> io::Result<()> {
    let disposition = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE
            | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
            | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
    };
    // SAFETY: both buffers match the requested information class and the
    // borrowed handle remains live throughout the synchronous operation.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfoEx,
            (&raw const disposition).cast(),
            size_of_val(&disposition) as u32,
        )
    } != 0
    {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if !matches!(error.raw_os_error(), Some(1 | 50 | 87)) {
        return Err(error);
    }
    // Filesystems without POSIX disposition still support delete-on-close.
    let legacy = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: same ownership and buffer lifetime as above.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&raw const legacy).cast(),
            size_of_val(&legacy) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

const ACCESS: u32 = DELETE | FILE_READ_ATTRIBUTES;
const FLAGS: u32 = FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS;
const SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;

pub(in crate::native) fn remove_file(path: &str) -> io::Result<()> {
    let file = fs::OpenOptions::new()
        .access_mode(ACCESS)
        .custom_flags(FLAGS)
        .open(path)?;
    let metadata = file.metadata()?;
    if metadata.is_dir() && !metadata.file_type().is_symlink() {
        return Err(io::Error::from_raw_os_error(5));
    }
    dispose(&file)
}

pub(in crate::native) fn remove_dir_all(path: &str) -> io::Result<()> {
    let root = fs::OpenOptions::new()
        .access_mode(ACCESS)
        .share_mode(SHARE)
        .custom_flags(FLAGS)
        .open(path)?;
    if root.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return dispose(&root);
    }
    // Pin each directory without delete sharing until all of its children
    // are gone. Inspect the opened object, never a cached directory entry.
    let mut options = OpenOptions::new();
    options
        .access_mode(ACCESS)
        .share_mode(SHARE)
        .custom_flags(FLAGS)
        .follow(FollowSymlinks::No);
    let entries = read_base_dir(&root)?;
    let mut stack = vec![(root, entries)];
    while let Some((directory, entries)) = stack.last_mut() {
        if let Some(entry) = entries.next() {
            let child = entry?.open_with(&options)?;
            let attributes = child.metadata()?.file_attributes();
            if attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
                == FILE_ATTRIBUTE_DIRECTORY
            {
                let children = read_base_dir(&child)?;
                stack.push((child, children));
            } else {
                dispose(&child)?;
            }
        } else {
            dispose(directory)?;
            stack.pop();
        }
    }
    Ok(())
}
