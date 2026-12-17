//! Synchronous filesystem primitives behind `globalThis.njs.fs`.
//!
//! Async operations reuse these exact functions on the blocking pool; the JS
//! adapters only add Promise plumbing and encoding conversion.

use std::fs::{self, Metadata, OpenOptions};
use std::io::{self, Write};
use std::time::{SystemTime, UNIX_EPOCH};

use rquickjs::{object::Property, Array, Ctx, Exception, Object, Result, TypedArray, Value};

use super::copy_typed_bytes;

#[path = "node_fs_handles.rs"]
pub(crate) mod handles;

#[derive(Clone, Debug)]
pub(crate) struct SysError {
    pub code: &'static str,
    pub message: String,
    pub path: String,
    pub syscall: &'static str,
    #[cfg(not(windows))]
    raw_errno: Option<i32>,
}

impl SysError {
    pub(crate) fn io(syscall: &'static str, path: &str, error: io::Error) -> Self {
        #[cfg(windows)]
        {
            let code = if matches!(
                (syscall, error.raw_os_error()),
                ("mkdir" | "fsync" | "fdatasync", Some(5)) | ("rm", Some(5 | 32))
            ) {
                "EPERM"
            } else if syscall == "rmdir" && error.raw_os_error() == Some(267) {
                "ENOENT"
            } else if syscall == "open"
                && error.raw_os_error() == Some(5)
                && std::path::Path::new(path).is_dir()
            {
                "EISDIR"
            } else {
                error_code(&error)
            };
            Self::new(code, super::windows::errno::message(code), path, syscall)
        }
        #[cfg(not(windows))]
        let raw_errno = error.raw_os_error();
        #[cfg(not(windows))]
        {
            let mut message = match error.kind() {
                io::ErrorKind::AlreadyExists => "file already exists".to_owned(),
                io::ErrorKind::IsADirectory => "illegal operation on a directory".to_owned(),
                _ => error.to_string(),
            };
            if raw_errno.is_some() {
                if let Some(end) = message.rfind(" (os error ") {
                    message.truncate(end);
                }
                if let Some(first) = message.get_mut(..1) {
                    first.make_ascii_lowercase();
                }
            }
            Self {
                code: error_code(&error),
                message,
                path: path.to_string(),
                syscall,
                #[cfg(not(windows))]
                raw_errno,
            }
        }
    }

    pub(crate) fn new(
        code: &'static str,
        message: impl Into<String>,
        path: impl Into<String>,
        syscall: &'static str,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            path: path.into(),
            syscall,
            #[cfg(not(windows))]
            raw_errno: None,
        }
    }

    pub(crate) fn to_js_value<'js>(&self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let detail = if self.path.is_empty() {
            format!("{}: {}, {}", self.code, self.message, self.syscall)
        } else {
            format!(
                "{}: {}, {} '{}'",
                self.code, self.message, self.syscall, self.path
            )
        };
        let exception = Exception::from_message(ctx.clone(), &detail)?;
        let object = exception.as_object();
        object.remove("message")?;
        object.prop("message", Property::from(detail).writable().configurable())?;
        object.set("code", self.code)?;
        if !self.path.is_empty() {
            object.set("path", self.path.as_str())?;
        }
        object.set("syscall", self.syscall)?;
        // Node reports errno as the negative platform error number.
        #[cfg(not(windows))]
        let errno = self.raw_errno.unwrap_or_else(|| error_number(self.code));
        #[cfg(windows)]
        let errno = super::windows::errno::number(self.code);
        object.set("errno", -errno)?;
        Ok(object.clone().into_value())
    }
}

#[cfg(not(windows))]
fn error_number(code: &str) -> i32 {
    match code {
        "EPERM" => 1,
        "ENOENT" => 2,
        "ESRCH" => 3,
        "EBADF" => 9,
        "EAGAIN" => 11,
        "EACCES" => 13,
        "EEXIST" => 17,
        "EXDEV" => 18,
        "ENOTDIR" => 20,
        "EISDIR" => 21,
        "EINVAL" => 22,
        "EMFILE" => 24,
        "ENOSPC" => 28,
        "EROFS" => 30,
        "EPIPE" => 32,
        "ENAMETOOLONG" => 36,
        "ENOSYS" => 38,
        "ENOTEMPTY" => 39,
        "ELOOP" => 40,
        "ENOTSUP" => 95,
        "EOPNOTSUPP" => 95,
        "EIO" => 5,
        _ => 0,
    }
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<Object<'js>> {
    let fs_object = Object::new(ctx.clone())?;
    fs_object.set("readFileSync", js_read_file_sync)?;
    fs_object.set("readTextFileSync", js_read_text_file_sync)?;
    fs_object.set("writeFileSync", js_write_file_sync)?;
    fs_object.set("appendFileSync", js_append_file_sync)?;
    fs_object.set("readdirSync", js_readdir_sync)?;
    fs_object.set("mkdirSync", js_mkdir_sync)?;
    fs_object.set("removeSync", js_remove_sync)?;
    fs_object.set("renameSync", js_rename_sync)?;
    fs_object.set("copyFileSync", js_copy_file_sync)?;
    fs_object.set("statSync", js_stat_sync)?;
    fs_object.set("realpathSync", js_realpath_sync)?;
    fs_object.set("accessSync", js_access_sync)?;
    njs.set("fs", fs_object)?;

    // Keep extended and descriptor-level bindings on a separate object used by
    // the JS adapters, so they do not become part of the public njs.fs surface.
    let native_fs = Object::new(ctx.clone())?;
    native_fs.set("_removeEntrySync", js_remove_entry_sync)?;
    install_extended(ctx, &native_fs)?;
    handles::install(ctx, &native_fs)?;
    Ok(native_fs)
}

fn error_code(error: &io::Error) -> &'static str {
    #[cfg(windows)]
    if let Some(code) = crate::native::windows::errno::code(error) {
        return code;
    }
    #[cfg(target_os = "linux")]
    if let Some(raw) = error.raw_os_error() {
        let code = match raw {
            1 => "EPERM",
            2 => "ENOENT",
            3 => "ESRCH",
            9 => "EBADF",
            11 => "EAGAIN",
            13 => "EACCES",
            17 => "EEXIST",
            18 => "EXDEV",
            20 => "ENOTDIR",
            21 => "EISDIR",
            22 => "EINVAL",
            24 => "EMFILE",
            28 => "ENOSPC",
            30 => "EROFS",
            27 => "EFBIG",
            32 => "EPIPE",
            75 => "EOVERFLOW",
            36 => "ENAMETOOLONG",
            38 => "ENOSYS",
            39 => "ENOTEMPTY",
            40 => "ELOOP",
            95 => "ENOTSUP",
            _ => return "EIO",
        };
        return code;
    }

    match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::NotADirectory => "ENOTDIR",
        io::ErrorKind::IsADirectory => "EISDIR",
        io::ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::WouldBlock => "EAGAIN",
        io::ErrorKind::InvalidInput => "EINVAL",
        io::ErrorKind::InvalidData => "EINVAL",
        io::ErrorKind::WriteZero => "EIO",
        io::ErrorKind::UnexpectedEof => "EIO",
        _ => "EIO",
    }
}

pub(crate) fn throw(ctx: &Ctx, error: SysError) -> rquickjs::Error {
    match error.to_js_value(ctx) {
        Ok(value) => ctx.throw(value),
        Err(error) => error,
    }
}

#[derive(Clone, Debug)]
pub(crate) struct StatData {
    pub is_file: bool,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_block: bool,
    pub is_char: bool,
    pub is_fifo: bool,
    pub is_socket: bool,
    pub size: u64,
    pub mtime_ms: f64,
    pub atime_ms: f64,
    pub ctime_ms: f64,
    pub birthtime_ms: f64,
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
    pub dev: u64,
    pub ino: u64,
    pub nlink: u64,
    pub rdev: u64,
    pub blksize: u64,
    pub blocks: u64,
}

impl StatData {
    pub(crate) fn from_metadata(metadata: &Metadata, is_symlink: bool) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        #[cfg(unix)]
        let (mode, uid, gid, dev, ino, nlink, rdev, blksize, blocks) = (
            metadata.mode(),
            metadata.uid(),
            metadata.gid(),
            metadata.dev(),
            metadata.ino(),
            metadata.nlink(),
            metadata.rdev(),
            metadata.blksize(),
            metadata.blocks(),
        );
        #[cfg(windows)]
        let (mode, uid, gid, dev, ino, nlink, rdev, blksize, blocks) = {
            let mode = super::windows::file::mode(metadata, is_symlink);
            (mode, 0, 0, 0, 0, 1, 0, 4096, metadata.len().div_ceil(512))
        };
        #[cfg(not(any(unix, windows)))]
        let (mode, uid, gid, dev, ino, nlink, rdev, blksize, blocks) = (0, 0, 0, 0, 0, 0, 0, 0, 0);

        #[cfg(unix)]
        let ctime_ms =
            metadata.ctime() as f64 * 1000.0 + metadata.ctime_nsec() as f64 / 1_000_000.0;
        #[cfg(not(unix))]
        let ctime_ms = system_time_ms(metadata.created());

        #[cfg(unix)]
        let file_type = metadata.file_type();
        #[cfg(unix)]
        use std::os::unix::fs::FileTypeExt;
        #[cfg(unix)]
        let (is_block, is_char, is_fifo, is_socket) = (
            file_type.is_block_device(),
            file_type.is_char_device(),
            file_type.is_fifo(),
            file_type.is_socket(),
        );
        #[cfg(not(unix))]
        let (is_block, is_char, is_fifo, is_socket) = (false, false, false, false);

        Self {
            is_file: metadata.is_file(),
            is_dir: metadata.is_dir(),
            is_symlink,
            is_block,
            is_char,
            is_fifo,
            is_socket,
            size: metadata.len(),
            mtime_ms: system_time_ms(metadata.modified()),
            atime_ms: system_time_ms(metadata.accessed()),
            ctime_ms,
            birthtime_ms: system_time_ms(metadata.created()),
            mode,
            uid,
            gid,
            dev,
            ino,
            nlink,
            rdev,
            blksize,
            blocks,
        }
    }

    pub(crate) fn to_object<'js>(&self, ctx: &Ctx<'js>) -> Result<Object<'js>> {
        let object = Object::new(ctx.clone())?;
        object.set("isFile", self.is_file)?;
        object.set("isDirectory", self.is_dir)?;
        object.set("isSymbolicLink", self.is_symlink)?;
        object.set("isBlockDevice", self.is_block)?;
        object.set("isCharacterDevice", self.is_char)?;
        object.set("isFIFO", self.is_fifo)?;
        object.set("isSocket", self.is_socket)?;
        object.set("size", self.size as f64)?;
        object.set("mtimeMs", self.mtime_ms)?;
        object.set("atimeMs", self.atime_ms)?;
        object.set("ctimeMs", self.ctime_ms)?;
        object.set("birthtimeMs", self.birthtime_ms)?;
        object.set("mode", self.mode)?;
        object.set("uid", self.uid)?;
        object.set("gid", self.gid)?;
        object.set("dev", self.dev as f64)?;
        object.set("ino", self.ino as f64)?;
        object.set("nlink", self.nlink as f64)?;
        object.set("rdev", self.rdev as f64)?;
        object.set("blksize", self.blksize as f64)?;
        object.set("blocks", self.blocks as f64)?;
        Ok(object)
    }
}

fn system_time_ms(time: io::Result<SystemTime>) -> f64 {
    match time {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_secs_f64() * 1000.0,
            Err(error) => -error.duration().as_secs_f64() * 1000.0,
        },
        Err(_) => 0.0,
    }
}

#[derive(Clone, Debug)]
pub(crate) struct DirEntryData {
    pub name: std::ffi::OsString,
    pub kind: &'static str,
}

impl DirEntryData {
    pub(crate) fn to_object<'js>(&self, ctx: &Ctx<'js>) -> Result<Object<'js>> {
        let object = Object::new(ctx.clone())?;
        object.set("name", self.name.to_string_lossy().as_ref())?;
        #[cfg(unix)]
        if self.name.to_str().is_none() {
            use std::os::unix::ffi::OsStrExt;
            object.set(
                "rawName",
                TypedArray::new_copy(ctx.clone(), self.name.as_bytes())?,
            )?;
        }
        object.set("kind", self.kind)?;
        Ok(object)
    }
}

pub(crate) fn read_file(path: &str) -> std::result::Result<Vec<u8>, SysError> {
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|error| SysError::io("open", path, error))?;
    let size = file
        .metadata()
        .map_err(|error| SysError::io("fstat", path, error))?
        .len();
    if size > i32::MAX as u64 {
        return Err(SysError::new(
            "ERR_FS_FILE_TOO_LARGE",
            "File size exceeds 2 GiB",
            path,
            "read",
        ));
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.read_to_end(&mut bytes)
        .map_err(|error| SysError::io("read", path, error))?;
    Ok(bytes)
}

pub(crate) fn read_text_file(path: &str) -> std::result::Result<String, SysError> {
    let bytes = read_file(path)?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.strip_prefix('\u{feff}').unwrap_or(&text).to_string())
}

pub(crate) fn write_file(
    path: &str,
    data: &[u8],
    append: bool,
) -> std::result::Result<(), SysError> {
    if append {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|error| SysError::io("open", path, error))?;
        file.write_all(data)
            .map_err(|error| SysError::io("write", path, error))
    } else {
        fs::write(path, data).map_err(|error| SysError::io("open", path, error))
    }
}

pub(crate) fn readdir(path: &str) -> std::result::Result<Vec<DirEntryData>, SysError> {
    let entries = fs::read_dir(path).map_err(|error| SysError::io("scandir", path, error))?;
    let mut result = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| SysError::io("scandir", path, error))?;
        let file_type = entry
            .file_type()
            .map_err(|error| SysError::io("scandir", path, error))?;
        let kind = if file_type.is_dir() {
            "dir"
        } else if file_type.is_file() {
            "file"
        } else if file_type.is_symlink() {
            "symlink"
        } else {
            "other"
        };
        result.push(DirEntryData {
            name: entry.file_name(),
            kind,
        });
    }
    result.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(result)
}

pub(crate) fn mkdir(
    path: &str,
    recursive: bool,
    mode: u32,
) -> std::result::Result<Option<String>, SysError> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(mode & 0o7777);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let target = std::path::Path::new(path);
    if !recursive || path.is_empty() {
        return builder
            .create(target)
            .map(|_| None)
            .map_err(|error| SysError::io("mkdir", path, error));
    }
    let mut missing = Vec::new();
    let mut cursor = target;
    let mut descending = false;
    let mut created = None;
    loop {
        match builder.create(cursor) {
            Ok(()) => {
                created.get_or_insert_with(|| cursor.to_string_lossy().into_owned());
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && cursor.is_dir() => {}
            #[cfg(windows)]
            Err(error) if cursor != target && error.kind() == io::ErrorKind::AlreadyExists => {
                return Err(SysError::io(
                    "mkdir",
                    path,
                    io::Error::from_raw_os_error(267),
                ));
            }
            Err(error) if !descending && error.kind() == io::ErrorKind::NotFound => {
                if let Some(parent) = cursor.parent().filter(|p| !p.as_os_str().is_empty()) {
                    missing.push(cursor);
                    cursor = parent;
                    continue;
                }
                return Err(SysError::io("mkdir", path, error));
            }
            Err(error) => return Err(SysError::io("mkdir", path, error)),
        }
        let Some(child) = missing.pop() else {
            return Ok(created);
        };
        descending = true;
        cursor = child;
    }
}

fn unlink(path: &str) -> std::result::Result<(), SysError> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink_dir()) {
            return fs::remove_dir(path).map_err(|error| SysError::io("unlink", path, error));
        }
    }
    fs::remove_file(path).map_err(|error| SysError::io("unlink", path, error))
}

pub(crate) fn remove_entry(
    path: &str,
    directory: bool,
    recursive: bool,
) -> std::result::Result<(), SysError> {
    if directory {
        if recursive
            && fs::symlink_metadata(path)
                .map_err(|e| SysError::io("rmdir", path, e))?
                .is_dir()
        {
            return fs::remove_dir_all(path).map_err(|e| SysError::io("rmdir", path, e));
        }
        fs::remove_dir(path).map_err(|e| SysError::io("rmdir", path, e))
    } else {
        unlink(path)
    }
}

#[rquickjs::function]
pub fn remove_entry_sync(
    ctx: Ctx<'_>,
    path: String,
    directory: bool,
    recursive: bool,
) -> Result<()> {
    remove_entry(&path, directory, recursive).map_err(|e| throw(&ctx, e))
}

pub(crate) fn remove(
    path: &str,
    recursive: bool,
    force: bool,
) -> std::result::Result<(), SysError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if force && error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(SysError::io("unlink", path, error)),
    };
    if metadata.is_dir() && !metadata.file_type().is_symlink() {
        if recursive {
            fs::remove_dir_all(path).map_err(|error| SysError::io("rm", path, error))
        } else {
            Err(SysError::new(
                "ERR_FS_EISDIR",
                "Path is a directory",
                path,
                "rm",
            ))
        }
    } else {
        unlink(path)
    }
}

pub(crate) fn rename(from: &str, to: &str) -> std::result::Result<(), SysError> {
    fs::rename(from, to).map_err(|error| SysError::io("rename", from, error))
}

pub(crate) fn copy_file(from: &str, to: &str, mode: u32) -> std::result::Result<(), SysError> {
    const EXCL: u32 = 1;
    const CLONE: u32 = 2;
    const FORCE_CLONE: u32 = 4;
    let source_error = |e| SysError::io("copyfile", from, e);
    let dest_error = |e| SysError::io("copyfile", to, e);
    let mut source = fs::File::open(from).map_err(source_error)?;
    let metadata = source.metadata().map_err(source_error)?;
    if metadata.is_dir() {
        return Err(SysError::new(
            "EISDIR",
            "source is a directory",
            from,
            "copyfile",
        ));
    }
    // Never truncate by path. Compare the actual open files, including hard
    // links and symlinks, so a rename between lookup and open is harmless.
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create(true)
        .create_new(mode & EXCL != 0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        options.mode(metadata.mode() & 0o777);
    }
    let mut dest = options.open(to).map_err(dest_error)?;
    let target = dest.metadata().map_err(dest_error)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (metadata.dev(), metadata.ino()) == (target.dev(), target.ino()) {
            return Ok(());
        }
    }
    #[cfg(windows)]
    if super::windows::file::same_file(&source, &dest).map_err(dest_error)? {
        return Ok(());
    }
    #[cfg(not(any(unix, windows)))]
    if fs::canonicalize(from).map_err(source_error)? == fs::canonicalize(to).map_err(dest_error)? {
        return Ok(());
    }

    if mode & (CLONE | FORCE_CLONE) != 0 {
        #[cfg(all(target_os = "linux", any(feature = "node", feature = "async-io")))]
        {
            use std::os::fd::AsRawFd;
            // SAFETY: both descriptors remain open for the entire ioctl.
            if unsafe { libc::ioctl(dest.as_raw_fd(), libc::FICLONE, source.as_raw_fd()) } == 0 {
                dest.set_len(metadata.len()).map_err(dest_error)?;
                return dest
                    .set_permissions(metadata.permissions())
                    .map_err(dest_error);
            }
            if mode & FORCE_CLONE != 0 {
                return Err(dest_error(io::Error::last_os_error()));
            }
        }
        #[cfg(not(all(target_os = "linux", any(feature = "node", feature = "async-io"))))]
        if mode & FORCE_CLONE != 0 {
            return Err(SysError::new(
                "ENOTSUP",
                "reflinks unavailable",
                to,
                "copyfile",
            ));
        }
    }
    if target.is_file() {
        dest.set_len(0).map_err(dest_error)?;
    }
    io::copy(&mut source, &mut dest).map_err(dest_error)?;
    if target.is_file() {
        dest.set_permissions(metadata.permissions())
            .map_err(dest_error)?;
    }
    Ok(())
}

pub(crate) fn stat(path: &str, follow: bool) -> std::result::Result<StatData, SysError> {
    #[cfg(windows)]
    {
        super::windows::file::stat(path, follow)
            .map_err(|error| SysError::io(if follow { "stat" } else { "lstat" }, path, error))
    }
    #[cfg(not(windows))]
    {
        let metadata = if follow {
            fs::metadata(path)
        } else {
            fs::symlink_metadata(path)
        }
        .map_err(|error| SysError::io(if follow { "stat" } else { "lstat" }, path, error))?;
        Ok(StatData::from_metadata(
            &metadata,
            metadata.file_type().is_symlink(),
        ))
    }
}

pub(crate) fn realpath(path: &str) -> std::result::Result<String, SysError> {
    match dunce::canonicalize(path) {
        #[cfg(windows)]
        Ok(resolved) => Ok(super::windows::file::realpath(path, &resolved)),
        #[cfg(not(windows))]
        Ok(path) => Ok(path.to_string_lossy().into_owned()),
        Err(error) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::FileTypeExt;
                if fs::metadata(path)
                    .is_ok_and(|m| m.file_type().is_fifo() || m.file_type().is_socket())
                {
                    let mut current = std::path::PathBuf::from(path);
                    while let Ok(link) = fs::read_link(&current) {
                        let parent = current.parent().unwrap_or(std::path::Path::new("."));
                        current = if link.is_absolute() {
                            link
                        } else {
                            fs::canonicalize(parent)
                                .map_err(|e| SysError::io("realpath", path, e))?
                                .join(link)
                        };
                    }
                    return Ok(current.to_string_lossy().into_owned());
                }
            }
            Err(SysError::io("realpath", path, error))
        }
    }
}

pub(crate) fn access(path: &str) -> std::result::Result<(), SysError> {
    fs::metadata(path)
        .map(|_| ())
        .map_err(|error| SysError::io("access", path, error))
}

pub(crate) fn access_mode(path: &str, mode: i32) -> std::result::Result<(), SysError> {
    #[cfg(windows)]
    if mode & 2 != 0 {
        let metadata = fs::metadata(path).map_err(|error| SysError::io("access", path, error))?;
        if metadata.is_file() && metadata.permissions().readonly() {
            return Err(SysError::new(
                "EPERM",
                "operation not permitted",
                path,
                "access",
            ));
        }
        return Ok(());
    }
    #[cfg(unix)]
    {
        let c_path = c_string(path, "access")?;
        let result = unsafe { sys_access(c_path.as_ptr(), mode) };
        if result == 0 {
            Ok(())
        } else {
            Err(SysError::io("access", path, io::Error::last_os_error()))
        }
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
        access(path)
    }
}

pub(crate) fn chmod(path: &str, mode: u32) -> std::result::Result<(), SysError> {
    #[cfg(windows)]
    {
        let metadata = fs::metadata(path).map_err(|e| SysError::io("chmod", path, e))?;
        let permissions = super::windows::file::permissions(&metadata, mode);
        fs::set_permissions(path, permissions).map_err(|e| SysError::io("chmod", path, e))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode & 0o7777))
            .map_err(|error| SysError::io("chmod", path, error))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = mode;
        Err(SysError::new(
            "ENOSYS",
            "chmod is not supported on this platform",
            path,
            "chmod",
        ))
    }
}

pub(crate) fn chown(
    path: &str,
    uid: u32,
    gid: u32,
    follow: bool,
) -> std::result::Result<(), SysError> {
    #[cfg(unix)]
    {
        let c_path = c_string(path, "chown")?;
        let result = unsafe {
            if follow {
                sys_chown(c_path.as_ptr(), uid, gid)
            } else {
                sys_lchown(c_path.as_ptr(), uid, gid)
            }
        };
        if result == 0 {
            Ok(())
        } else {
            Err(SysError::io(
                if follow { "chown" } else { "lchown" },
                path,
                io::Error::last_os_error(),
            ))
        }
    }
    #[cfg(not(unix))]
    {
        let syscall = if follow { "chown" } else { "lchown" };
        #[cfg(windows)]
        if (uid, gid) == (u32::MAX, u32::MAX) {
            return (if follow {
                fs::metadata(path)
            } else {
                fs::symlink_metadata(path)
            })
            .map(|_| ())
            .map_err(|e| SysError::io(syscall, path, e));
        }
        let _ = (uid, gid);
        Err(SysError::new(
            "ENOSYS",
            "chown is not supported on this platform",
            path,
            syscall,
        ))
    }
}

#[cfg(all(unix, any(feature = "async-io", feature = "node")))]
fn time_spec(seconds: f64) -> libc::timespec {
    const UTIME_NOW: libc::c_long = (1 << 30) - 1;
    if !seconds.is_finite() {
        return libc::timespec {
            tv_sec: 0,
            tv_nsec: UTIME_NOW,
        };
    }
    let whole = seconds.floor();
    let mut nanos = ((seconds - whole) * 1_000_000_000.0).round() as i64;
    let mut secs = whole as i64;
    if nanos >= 1_000_000_000 {
        nanos -= 1_000_000_000;
        secs += 1;
    }
    libc::timespec {
        tv_sec: secs as libc::time_t,
        tv_nsec: nanos as libc::c_long,
    }
}

pub(crate) fn utimes(
    path: &str,
    atime: f64,
    mtime: f64,
    follow: bool,
) -> std::result::Result<(), SysError> {
    #[cfg(all(unix, any(feature = "async-io", feature = "node")))]
    {
        let syscall = if follow { "utime" } else { "lutime" };
        let c_path = c_string(path, syscall)?;
        let times = [time_spec(atime), time_spec(mtime)];
        let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
        let result =
            unsafe { libc::utimensat(libc::AT_FDCWD, c_path.as_ptr(), times.as_ptr(), flags) };
        if result == 0 {
            Ok(())
        } else {
            Err(SysError::io(syscall, path, io::Error::last_os_error()))
        }
    }
    #[cfg(windows)]
    {
        super::windows::file::utimes(path, follow, atime, mtime)
            .map_err(|e| SysError::io(if follow { "utime" } else { "lutime" }, path, e))
    }
    #[cfg(not(any(windows, all(unix, any(feature = "async-io", feature = "node")))))]
    {
        let _ = (path, atime, mtime, follow);
        Err(SysError::new(
            "ENOSYS",
            "utimes is not supported on this platform",
            path,
            "utime",
        ))
    }
}

pub(crate) fn lchmod(path: &str, mode: u32) -> std::result::Result<(), SysError> {
    #[cfg(unix)]
    {
        let metadata =
            fs::symlink_metadata(path).map_err(|error| SysError::io("lchmod", path, error))?;
        if metadata.file_type().is_symlink() {
            return Err(SysError::new(
                "ENOTSUP",
                "lchmod is not supported for symbolic links on this platform",
                path,
                "lchmod",
            ));
        }
        chmod(path, mode)
    }
    #[cfg(not(unix))]
    {
        let _ = mode;
        Err(SysError::new(
            "ENOSYS",
            "lchmod is not supported on this platform",
            path,
            "lchmod",
        ))
    }
}

#[derive(Clone, Debug)]
pub(crate) struct StatFsData {
    pub type_: u64,
    pub bsize: u64,
    pub frsize: u64,
    pub blocks: u64,
    pub bfree: u64,
    pub bavail: u64,
    pub files: u64,
    pub ffree: u64,
}

impl StatFsData {
    pub(crate) fn to_object<'js>(&self, ctx: &Ctx<'js>) -> Result<Object<'js>> {
        let object = Object::new(ctx.clone())?;
        object.set("type", self.type_)?;
        object.set("bsize", self.bsize)?;
        object.set("frsize", self.frsize)?;
        object.set("blocks", self.blocks)?;
        object.set("bfree", self.bfree)?;
        object.set("bavail", self.bavail)?;
        object.set("files", self.files)?;
        object.set("ffree", self.ffree)?;
        Ok(object)
    }
}

pub(crate) fn statfs(path: &str) -> std::result::Result<StatFsData, SysError> {
    #[cfg(all(target_os = "linux", any(feature = "async-io", feature = "node")))]
    {
        let c_path = c_string(path, "statfs")?;
        let mut raw: libc::statfs = unsafe { std::mem::zeroed() };
        let result = unsafe { libc::statfs(c_path.as_ptr(), &mut raw) };
        if result != 0 {
            return Err(SysError::io("statfs", path, io::Error::last_os_error()));
        }
        Ok(StatFsData {
            type_: raw.f_type as u64,
            bsize: raw.f_bsize as u64,
            frsize: raw.f_frsize as u64,
            blocks: raw.f_blocks as u64,
            bfree: raw.f_bfree as u64,
            bavail: raw.f_bavail as u64,
            files: raw.f_files as u64,
            ffree: raw.f_ffree as u64,
        })
    }
    #[cfg(windows)]
    {
        super::windows::file::statfs(path).map_err(|error| SysError::io("statfs", path, error))
    }
    #[cfg(not(any(
        windows,
        all(target_os = "linux", any(feature = "async-io", feature = "node"))
    )))]
    {
        Err(SysError::new(
            "ENOSYS",
            "statfs is not supported on this platform",
            path,
            "statfs",
        ))
    }
}

pub(crate) fn truncate(path: &str, length: u64) -> std::result::Result<(), SysError> {
    let file = OpenOptions::new()
        .write(true)
        .open(path)
        .map_err(|error| SysError::io("open", path, error))?;
    file.set_len(length)
        .map_err(|error| SysError::io("ftruncate", path, error))
}

pub(crate) fn symlink(
    target: &str,
    path: &str,
    kind: Option<&str>,
) -> std::result::Result<(), SysError> {
    #[cfg(unix)]
    {
        let _ = kind;
        std::os::unix::fs::symlink(target, path)
            .map_err(|error| SysError::io("symlink", path, error))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        use std::path::Path;
        let fail = |error| SysError::io("symlink", path, error);
        if kind == Some("junction") {
            return junction::create(target, path).map_err(fail);
        }
        let target = super::windows::file::link_target(target).map_err(fail)?;
        let directory = kind == Some("dir")
            || (kind.is_none()
                && Path::new(path)
                    .parent()
                    .is_some_and(|base| base.join(&target).is_dir()));
        if directory {
            symlink_dir(target, path)
        } else {
            symlink_file(target, path)
        }
        .map_err(fail)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (target, path, kind);
        Err(SysError::new(
            "ENOSYS",
            "symlink is not supported on this platform",
            path,
            "symlink",
        ))
    }
}

pub(crate) fn readlink(path: &str) -> std::result::Result<String, SysError> {
    let target = fs::read_link(path).map_err(|error| SysError::io("readlink", path, error))?;
    #[cfg(windows)]
    return Ok(super::windows::file::display_path(&target));
    #[cfg(not(windows))]
    Ok(target.to_string_lossy().into_owned())
}

pub(crate) fn hard_link(existing: &str, path: &str) -> std::result::Result<(), SysError> {
    fs::hard_link(existing, path).map_err(|error| SysError::io("link", path, error))
}

pub(crate) fn mkdtemp(prefix: &str) -> std::result::Result<String, SysError> {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    for attempt in 0..1000u64 {
        let mut value = nanos
            ^ (std::process::id() as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)
            ^ COUNTER
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                .wrapping_mul(0xbf58_476d_1ce4_e5b9)
            ^ attempt.wrapping_mul(0x94d0_49bb_1331_11eb);
        let mut suffix = String::with_capacity(6);
        for _ in 0..6 {
            suffix.push(ALPHABET[(value % ALPHABET.len() as u64) as usize] as char);
            value = value / ALPHABET.len() as u64 + 0x9e37_79b9_7f4a_7c15;
        }
        let candidate = format!("{prefix}{suffix}");
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(SysError::io("mkdtemp", &candidate, error)),
        }
    }
    Err(SysError::new(
        "EEXIST",
        "could not create a unique temporary directory",
        prefix,
        "mkdtemp",
    ))
}

#[cfg(unix)]
fn c_string(path: &str, syscall: &'static str) -> std::result::Result<std::ffi::CString, SysError> {
    std::ffi::CString::new(path)
        .map_err(|_| SysError::new("EINVAL", "path must not contain null bytes", path, syscall))
}

#[cfg(unix)]
extern "C" {
    #[link_name = "access"]
    fn sys_access(path: *const std::os::raw::c_char, mode: i32) -> i32;
    #[link_name = "chown"]
    fn sys_chown(path: *const std::os::raw::c_char, owner: u32, group: u32) -> i32;
    #[link_name = "lchown"]
    fn sys_lchown(path: *const std::os::raw::c_char, owner: u32, group: u32) -> i32;
}

#[rquickjs::function]
pub fn read_file_sync<'js>(ctx: Ctx<'js>, path: String) -> Result<TypedArray<'js, u8>> {
    match read_file(&path) {
        Ok(bytes) => TypedArray::new(ctx, bytes),
        Err(error) => Err(throw(&ctx, error)),
    }
}

#[rquickjs::function]
pub fn read_text_file_sync<'js>(ctx: Ctx<'js>, path: String) -> Result<String> {
    read_text_file(&path).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn write_file_sync<'js>(ctx: Ctx<'js>, path: String, data: TypedArray<'js, u8>) -> Result<()> {
    let bytes = copy_typed_bytes(&data);
    write_file(&path, &bytes, false).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn append_file_sync<'js>(ctx: Ctx<'js>, path: String, data: TypedArray<'js, u8>) -> Result<()> {
    let bytes = copy_typed_bytes(&data);
    write_file(&path, &bytes, true).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn readdir_sync<'js>(ctx: Ctx<'js>, path: String) -> Result<Array<'js>> {
    let entries = readdir(&path).map_err(|error| throw(&ctx, error))?;
    let array = Array::new(ctx.clone())?;
    for (index, entry) in entries.iter().enumerate() {
        array.set(index, entry.to_object(&ctx)?)?;
    }
    Ok(array)
}

#[rquickjs::function]
pub fn mkdir_sync<'js>(
    ctx: Ctx<'js>,
    path: String,
    recursive: bool,
    mode: rquickjs::function::Opt<u32>,
) -> Result<Value<'js>> {
    use rquickjs::IntoJs;
    let created =
        mkdir(&path, recursive, mode.0.unwrap_or(0o777)).map_err(|error| throw(&ctx, error))?;
    match created {
        Some(path) if mode.0.is_some() => path.into_js(&ctx),
        _ => Ok(Value::new_undefined(ctx)),
    }
}

#[rquickjs::function]
pub fn remove_sync(
    ctx: Ctx<'_>,
    path: String,
    recursive: bool,
    force: bool,
    retries: rquickjs::function::Opt<u32>,
    delay: rquickjs::function::Opt<u32>,
) -> Result<()> {
    let limit = if recursive { retries.0.unwrap_or(0) } else { 0 };
    let mut attempt = 0;
    loop {
        match remove(&path, recursive, force) {
            Err(e)
                if attempt < limit
                    && matches!(
                        e.code,
                        "EBUSY" | "EMFILE" | "ENFILE" | "ENOTEMPTY" | "EPERM"
                    ) =>
            {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(
                    u64::from(delay.0.unwrap_or(100)) * u64::from(attempt),
                ));
            }
            result => return result.map_err(|error| throw(&ctx, error)),
        }
    }
}

#[rquickjs::function]
pub fn rename_sync(ctx: Ctx<'_>, from: String, to: String) -> Result<()> {
    rename(&from, &to).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn copy_file_sync(
    ctx: Ctx<'_>,
    from: String,
    to: String,
    mode: rquickjs::function::Opt<u32>,
) -> Result<()> {
    copy_file(&from, &to, mode.0.unwrap_or(0)).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn stat_sync<'js>(ctx: Ctx<'js>, path: String, follow: bool) -> Result<Object<'js>> {
    stat(&path, follow)
        .map_err(|error| throw(&ctx, error))
        .and_then(|data| data.to_object(&ctx))
}

#[rquickjs::function]
pub fn realpath_sync(ctx: Ctx<'_>, path: String) -> Result<String> {
    realpath(&path).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn access_sync(ctx: Ctx<'_>, path: String) -> Result<()> {
    access(&path).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn access_mode_sync(ctx: Ctx<'_>, path: String, mode: f64) -> Result<()> {
    access_mode(&path, mode as i32).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn chmod_sync(ctx: Ctx<'_>, path: String, mode: f64) -> Result<()> {
    chmod(&path, mode as u32).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn chown_sync(ctx: Ctx<'_>, path: String, uid: f64, gid: f64) -> Result<()> {
    chown(&path, uid as u32, gid as u32, true).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn lchown_sync(ctx: Ctx<'_>, path: String, uid: f64, gid: f64) -> Result<()> {
    chown(&path, uid as u32, gid as u32, false).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn truncate_sync(ctx: Ctx<'_>, path: String, length: f64) -> Result<()> {
    truncate(&path, length.max(0.0) as u64).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn symlink_sync(
    ctx: Ctx<'_>,
    target: String,
    path: String,
    kind: Option<String>,
) -> Result<()> {
    symlink(&target, &path, kind.as_deref()).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn readlink_sync(ctx: Ctx<'_>, path: String) -> Result<String> {
    readlink(&path).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn link_sync(ctx: Ctx<'_>, existing: String, path: String) -> Result<()> {
    hard_link(&existing, &path).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn mkdtemp_sync(ctx: Ctx<'_>, prefix: String) -> Result<String> {
    mkdtemp(&prefix).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn utimes_sync(ctx: Ctx<'_>, path: String, atime: f64, mtime: f64) -> Result<()> {
    utimes(&path, atime, mtime, true).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn lutimes_sync(ctx: Ctx<'_>, path: String, atime: f64, mtime: f64) -> Result<()> {
    utimes(&path, atime, mtime, false).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn futimes_sync(ctx: Ctx<'_>, fd: f64, atime: f64, mtime: f64) -> Result<()> {
    handles::futimes(fd as u32, atime, mtime).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn lchmod_sync(ctx: Ctx<'_>, path: String, mode: f64) -> Result<()> {
    lchmod(&path, mode as u32).map_err(|error| throw(&ctx, error))
}

#[rquickjs::function]
pub fn statfs_sync<'js>(ctx: Ctx<'js>, path: String) -> Result<Object<'js>> {
    statfs(&path)
        .map_err(|error| throw(&ctx, error))
        .and_then(|data| data.to_object(&ctx))
}

pub(crate) fn install_extended<'js>(_ctx: &Ctx<'js>, fs_object: &Object<'js>) -> Result<()> {
    fs_object.set("accessModeSync", js_access_mode_sync)?;
    fs_object.set("utimesSync", js_utimes_sync)?;
    fs_object.set("lutimesSync", js_lutimes_sync)?;
    fs_object.set("futimesSync", js_futimes_sync)?;
    fs_object.set("lchmodSync", js_lchmod_sync)?;
    fs_object.set("statfsSync", js_statfs_sync)?;
    fs_object.set("chmodSync", js_chmod_sync)?;
    fs_object.set("chownSync", js_chown_sync)?;
    fs_object.set("lchownSync", js_lchown_sync)?;
    fs_object.set("truncateSync", js_truncate_sync)?;
    fs_object.set("symlinkSync", js_symlink_sync)?;
    fs_object.set("readlinkSync", js_readlink_sync)?;
    fs_object.set("linkSync", js_link_sync)?;
    fs_object.set("mkdtempSync", js_mkdtemp_sync)?;
    Ok(())
}
