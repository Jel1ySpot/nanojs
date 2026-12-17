use super::*;
use async_io::Async;
use std::collections::HashMap;
use std::ffi::{CString, OsStr};
use std::fs::File;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
const EVENT_BUFFER: usize = 64 * 1024;

pub(super) struct WatchState {
    pub(super) target: PathBuf,
    is_dir: bool,
    recursive: bool,
    fd: RawFd,
    watches: HashMap<i32, PathBuf>,
}

pub(super) fn start_watcher(
    ctx: &Ctx,
    path: &str,
    recursive: bool,
    refed: bool,
) -> std::result::Result<u64, SysError> {
    if path.is_empty() {
        return Err(SysError::io(
            "watch",
            path,
            io::Error::new(io::ErrorKind::NotFound, "no such file or directory"),
        ));
    }
    if path.as_bytes().contains(&0) {
        return Err(SysError::io(
            "watch",
            path,
            io::Error::new(io::ErrorKind::InvalidInput, "path contains a null byte"),
        ));
    }
    let target = PathBuf::from(path);
    let metadata =
        std::fs::metadata(&target).map_err(|error| SysError::io("watch", path, error))?;
    let is_dir = metadata.is_dir();

    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    if fd < 0 {
        return Err(SysError::io("watch", path, io::Error::last_os_error()));
    }
    let file = unsafe { File::from_raw_fd(fd) };
    let io = match Async::new(file) {
        Ok(io) => io,
        Err(error) => return Err(SysError::io("watch", path, error)),
    };

    let mut watch_state = WatchState {
        target,
        is_dir,
        recursive,
        fd,
        watches: HashMap::new(),
    };
    let added = if is_dir {
        if recursive {
            add_dir_tree(&mut watch_state, Path::new(""), None)
        } else {
            add_watch(&mut watch_state, Path::new(""), true).map(|_| ())
        }
    } else {
        add_watch(&mut watch_state, Path::new(""), false).map(|_| ())
    };
    if let Err(error) = added {
        return Err(SysError::io("watch", path, error));
    }

    let state = Rc::new(RefCell::new(watch_state));
    let id = crate::native::state::<Registry>(ctx)
        .borrow_mut()
        .add(WatcherEntry {
            state,
            io: Rc::new(io),
            cancel: CancelToken::new(),
            refed,
            tasks: Default::default(),
        });
    Ok(id)
}

pub(super) async fn read_batch(
    state: &RefCell<WatchState>,
    io: &Async<File>,
) -> io::Result<Vec<RawEvent>> {
    let fd = io.get_ref().as_raw_fd();
    let mut buffer = vec![0_u8; EVENT_BUFFER];
    loop {
        io.readable().await?;
        let count =
            unsafe { libc::read(fd, buffer.as_mut_ptr() as *mut libc::c_void, buffer.len()) };
        if count < 0 {
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(libc::EAGAIN) | Some(libc::EINTR) => continue,
                _ => return Err(error),
            }
        }
        if count == 0 {
            continue;
        }
        let events = parse_events(&mut state.borrow_mut(), &buffer[..count as usize]);
        if !events.is_empty() {
            return Ok(events);
        }
    }
}

fn parse_events(state: &mut WatchState, buffer: &[u8]) -> Vec<RawEvent> {
    let header = std::mem::size_of::<libc::inotify_event>();
    let mut events = Vec::new();
    let mut offset = 0usize;
    while offset + header <= buffer.len() {
        let raw = unsafe {
            std::ptr::read_unaligned(buffer.as_ptr().add(offset) as *const libc::inotify_event)
        };
        let record_len = header + raw.len as usize;
        if offset + record_len > buffer.len() {
            break;
        }
        let name_bytes = if raw.len == 0 {
            &[][..]
        } else {
            let start = offset + header;
            let end = start + raw.len as usize;
            let name = &buffer[start..end];
            match name.iter().position(|byte| *byte == 0) {
                Some(end) => &name[..end],
                None => name,
            }
        };
        offset += record_len;

        if raw.mask & libc::IN_IGNORED != 0 {
            state.watches.remove(&raw.wd);
            continue;
        }
        if raw.wd < 0 {
            continue;
        }
        let Some(relative_dir) = state.watches.get(&raw.wd).cloned() else {
            continue;
        };
        let is_directory = raw.mask & libc::IN_ISDIR != 0;
        let relative_path = if name_bytes.is_empty() {
            relative_dir.clone()
        } else {
            relative_dir.join(Path::new(OsStr::from_bytes(name_bytes)))
        };
        let link = state.recursive
            && state.is_dir
            && name_bytes.is_empty()
            && !relative_dir.as_os_str().is_empty()
            && state.target.join(&relative_dir).is_symlink();
        if state.recursive && is_directory && raw.mask & libc::IN_ATTRIB != 0 {
            continue;
        }
        let event_type = if link
            || raw.mask
                & (libc::IN_CREATE
                    | libc::IN_DELETE
                    | libc::IN_MOVED_FROM
                    | libc::IN_MOVED_TO
                    | libc::IN_DELETE_SELF
                    | libc::IN_MOVE_SELF)
                != 0
        {
            "rename"
        } else {
            "change"
        };

        let filename =
            if state.recursive && event_type == "rename" && relative_path.as_os_str().is_empty() {
                Vec::new()
            } else if state.is_dir {
                if relative_path.as_os_str().is_empty() {
                    state
                        .target
                        .file_name()
                        .map(|name| name.as_bytes().to_vec())
                        .unwrap_or_default()
                } else {
                    relative_path.as_os_str().as_bytes().to_vec()
                }
            } else {
                state
                    .target
                    .file_name()
                    .map(|name| name.as_bytes().to_vec())
                    .unwrap_or_default()
            };

        if state.is_dir && state.recursive && is_directory {
            let created = raw.mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0;
            let removed = raw.mask & (libc::IN_DELETE | libc::IN_MOVED_FROM) != 0;
            if created {
                let _ = add_dir_tree(state, &relative_path, Some(&mut events));
            } else if removed && !relative_path.as_os_str().is_empty() {
                remove_tree(state, &relative_path);
            }
        }

        events.push(RawEvent {
            event_type,
            filename,
        });
    }
    events
}

fn watched_path(target: &Path, relative: &Path) -> PathBuf {
    if relative.as_os_str().is_empty() {
        target.to_path_buf()
    } else {
        target.join(relative)
    }
}

fn add_watch(state: &mut WatchState, relative: &Path, directory: bool) -> io::Result<i32> {
    let absolute = watched_path(&state.target, relative);
    let path = CString::new(absolute.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a null byte"))?;
    let mask = if directory {
        libc::IN_ATTRIB
            | libc::IN_CREATE
            | libc::IN_DELETE
            | libc::IN_MODIFY
            | libc::IN_CLOSE_WRITE
            | libc::IN_MOVED_FROM
            | libc::IN_MOVED_TO
            | libc::IN_DELETE_SELF
            | libc::IN_MOVE_SELF
    } else {
        libc::IN_ATTRIB
            | libc::IN_MODIFY
            | libc::IN_CLOSE_WRITE
            | libc::IN_DELETE_SELF
            | libc::IN_MOVE_SELF
    };
    let wd = unsafe { libc::inotify_add_watch(state.fd, path.as_ptr(), mask) };
    if wd < 0 {
        return Err(io::Error::last_os_error());
    }
    state.watches.insert(wd, relative.to_path_buf());
    Ok(wd)
}

fn add_dir_tree(
    state: &mut WatchState,
    relative: &Path,
    mut discovered: Option<&mut Vec<RawEvent>>,
) -> io::Result<()> {
    add_watch(state, relative, true)?;
    let root = state.target.clone();
    let mut stack = vec![watched_path(&root, relative)];
    while let Some(directory) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(_) => continue,
            };
            let path = entry.path();
            let relative = path.strip_prefix(&root).unwrap_or(&path);
            if let Some(events) = discovered.as_mut() {
                events.push(RawEvent {
                    event_type: "rename",
                    filename: relative.as_os_str().as_bytes().to_vec(),
                });
            }
            if file_type.is_symlink() && path.is_file() {
                let _ = add_watch(state, relative, false);
            }
            if file_type.is_dir() && add_watch(state, relative, true).is_ok() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

fn remove_tree(state: &mut WatchState, relative: &Path) {
    let stale: Vec<i32> = state
        .watches
        .iter()
        .filter(|(_, path)| path.starts_with(relative))
        .map(|(wd, _)| *wd)
        .collect();
    for wd in stale {
        unsafe {
            libc::inotify_rm_watch(state.fd, wd);
        }
        state.watches.remove(&wd);
    }
}

pub(super) type WatchIo = Async<File>;
impl WatchState {
    pub(super) fn count(&self) -> usize {
        self.watches.len()
    }
}
