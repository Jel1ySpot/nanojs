//! Real OS file watching for `fs.watch` / `fs.promises.watch`.
//!
//! Linux uses a non-blocking inotify descriptor registered with `async-io`.
//! Each JS watcher owns one descriptor and one pending native read task at a
//! time; closing a watcher wakes the pending read through an `async-channel`,
//! so `watcher.close()` never waits for a filesystem event.
//!
//! Recursive watching is implemented by adding watches for existing and newly
//! created subdirectories and mapping every watch descriptor back to a path
//! relative to the watched root. Other Unix platforms and non-Unix builds
//! report `ENOTSUP`; there is no stat-polling fallback.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{CString, OsStr};
use std::fs::File;
use std::future::Future;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use async_channel::{Receiver, Sender};
use async_io::Async;
use futures_util::future::{select, Either};
use rquickjs::{Array, Ctx, Function, Object, Result, TypedArray, Value};

use crate::engine::event_loop::TaskDelivery;

use super::fs::SysError;

const EVENT_BUFFER: usize = 64 * 1024;

#[derive(Clone)]
struct Cancel {
    tx: Sender<()>,
    rx: Receiver<()>,
}

impl Cancel {
    fn new() -> Self {
        let (tx, rx) = async_channel::bounded(1);
        Self { tx, rx }
    }

    fn close(&self) {
        self.tx.close();
    }
}

struct WatchState {
    target: PathBuf,
    is_dir: bool,
    recursive: bool,
    fd: RawFd,
    watches: HashMap<i32, PathBuf>,
    closed: bool,
}

struct WatcherEntry {
    state: Rc<RefCell<WatchState>>,
    io: Rc<Async<File>>,
    cancel: Cancel,
    refed: bool,
    tasks: Vec<u64>,
}

#[derive(Default)]
struct Registry {
    watchers: HashMap<u64, WatcherEntry>,
    next_id: u64,
}

impl Registry {
    fn allocate_id(&mut self) -> u64 {
        if self.next_id == 0 {
            self.next_id = 1;
        }
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }
}

thread_local! {
    static STATE: RefCell<Registry> = RefCell::new(Registry {
        watchers: HashMap::new(),
        next_id: 1,
    });
}

#[derive(Clone)]
struct RawEvent {
    event_type: &'static str,
    filename: Vec<u8>,
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>) -> Result<()> {
    let globals = ctx.globals();
    globals.set("__njs_fs_watch_start", js_watch_start)?;
    globals.set("__njs_fs_watch_next", js_watch_next)?;
    globals.set("__njs_fs_watch_close", js_watch_close)?;
    globals.set("__njs_fs_watch_set_ref", js_watch_set_ref)?;
    globals.set("__njs_fs_watch_has_ref", js_watch_has_ref)?;
    Ok(())
}

#[rquickjs::function]
pub fn watch_start(ctx: Ctx<'_>, path: String, recursive: bool, refed: bool) -> Result<f64> {
    match start_watcher(&path, recursive, refed) {
        Ok(id) => Ok(id as f64),
        Err(error) => Err(super::fs::throw(&ctx, error)),
    }
}

#[rquickjs::function]
pub fn watch_next<'js>(
    ctx: Ctx<'js>,
    id: f64,
    resolve: Function<'js>,
    reject: Function<'js>,
) -> Result<()> {
    let id = parse_id(&ctx, id)?;
    let (state, io, cancel, refed) = STATE.with(|state| -> Result<_> {
        let state = state.borrow();
        let entry = state.watchers.get(&id).ok_or_else(|| {
            rquickjs::Exception::throw_type(&ctx, "watch handle is not registered")
        })?;
        Ok((
            entry.state.clone(),
            entry.io.clone(),
            entry.cancel.clone(),
            entry.refed,
        ))
    })?;
    let shared = super::shared(&ctx)?;
    let future = async move {
        match cancellable(&cancel, read_batch(&state, &io)).await {
            None => TaskDelivery::resolve(|ctx| Ok(Value::new_null(ctx.clone()))),
            Some(Ok(events)) => TaskDelivery::resolve(move |ctx| events_array(ctx, &events)),
            Some(Err(error)) => {
                let target = state.borrow().target.to_string_lossy().into_owned();
                let error = SysError::io("watch", &target, error);
                TaskDelivery::reject(move |ctx| error.to_js_value(ctx))
            }
        }
    };
    let task = shared
        .event_loop
        .borrow_mut()
        .spawn_task_with_ref(&ctx, resolve, reject, future, refed)?;
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if let Some(entry) = state.watchers.get_mut(&id) {
            let event_loop = shared.event_loop.borrow();
            entry.tasks.retain(|task| event_loop.has_task(*task));
            entry.tasks.push(task);
        }
    });
    Ok(())
}

#[rquickjs::function]
pub fn watch_close(_ctx: Ctx<'_>, id: f64) {
    if !id.is_finite() || id <= 0.0 {
        return;
    }
    close_watcher(id as u64);
}

#[rquickjs::function]
pub fn watch_set_ref(ctx: Ctx<'_>, id: f64, refed: bool) -> bool {
    if !id.is_finite() || id <= 0.0 {
        return false;
    }
    let Ok(shared) = super::shared(&ctx) else {
        return false;
    };
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let Some(entry) = state.watchers.get_mut(&(id as u64)) else {
            return false;
        };
        entry.refed = refed;
        let mut tasks = Vec::new();
        {
            let event_loop = shared.event_loop.borrow();
            entry.tasks.retain(|task| event_loop.has_task(*task));
            tasks.extend_from_slice(&entry.tasks);
        }
        for task in tasks {
            shared.event_loop.borrow_mut().set_task_ref(task, refed);
        }
        true
    })
}

#[rquickjs::function]
pub fn watch_has_ref(_ctx: Ctx<'_>, id: f64) -> bool {
    if !id.is_finite() || id <= 0.0 {
        return false;
    }
    STATE.with(|state| {
        state
            .borrow()
            .watchers
            .get(&(id as u64))
            .map(|entry| entry.refed && !entry.state.borrow().closed)
            .unwrap_or(false)
    })
}

fn parse_id(ctx: &Ctx<'_>, id: f64) -> Result<u64> {
    if !id.is_finite() || id <= 0.0 {
        return Err(rquickjs::Exception::throw_type(ctx, "invalid watch handle"));
    }
    Ok(id as u64)
}

fn start_watcher(path: &str, recursive: bool, refed: bool) -> std::result::Result<u64, SysError> {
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
        closed: false,
    };
    let added = if is_dir {
        if recursive {
            add_dir_tree(&mut watch_state, Path::new(""))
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
    let id = STATE.with(|registry| {
        let mut registry = registry.borrow_mut();
        let id = registry.allocate_id();
        registry.watchers.insert(
            id,
            WatcherEntry {
                state,
                io: Rc::new(io),
                cancel: Cancel::new(),
                refed,
                tasks: Vec::new(),
            },
        );
        id
    });
    Ok(id)
}

fn close_watcher(id: u64) {
    let entry = STATE.with(|state| state.borrow_mut().watchers.remove(&id));
    if let Some(entry) = entry {
        entry.state.borrow_mut().closed = true;
        entry.cancel.close();
    }
}

async fn cancellable<T, F>(cancel: &Cancel, future: F) -> Option<T>
where
    F: Future<Output = T>,
{
    let future = Box::pin(future);
    let closed = Box::pin(cancel.rx.recv());
    match select(future, closed).await {
        Either::Left((value, _)) => Some(value),
        Either::Right((_, _)) => None,
    }
}

async fn read_batch(state: &RefCell<WatchState>, io: &Async<File>) -> io::Result<Vec<RawEvent>> {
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
        let event_type = if raw.mask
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

        let filename = if state.is_dir {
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
                let _ = add_dir_tree(state, &relative_path);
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

fn add_dir_tree(state: &mut WatchState, relative: &Path) -> io::Result<()> {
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
            if !file_type.is_dir() {
                continue;
            }
            let path = entry.path();
            let relative = path.strip_prefix(&root).unwrap_or(&path).to_path_buf();
            if add_watch(state, &relative, true).is_ok() {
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

fn events_array<'js>(ctx: &Ctx<'js>, events: &[RawEvent]) -> Result<Value<'js>> {
    let array = Array::new(ctx.clone())?;
    for (index, event) in events.iter().enumerate() {
        let object = Object::new(ctx.clone())?;
        object.set("eventType", event.event_type)?;
        let filename = TypedArray::new(ctx.clone(), event.filename.clone())?;
        object.set("filename", filename)?;
        array.set(index, object)?;
    }
    Ok(array.into_value())
}
