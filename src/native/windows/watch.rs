//! notify uses ReadDirectoryChangesW and owns cancellation of its Windows handles.
use super::*;
use notify::{event::ModifyKind, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

pub(super) struct WatchState {
    pub(super) target: PathBuf,
    directory: bool,
}

impl WatchState {
    pub(super) fn count(&self) -> usize {
        1
    }
}

pub(super) struct WatchIo {
    _watcher: RecommendedWatcher,
    events: async_channel::Receiver<notify::Result<notify::Event>>,
}

fn io_error(error: notify::Error) -> io::Error {
    match error.kind {
        notify::ErrorKind::Io(e) => e,
        notify::ErrorKind::PathNotFound => io::ErrorKind::NotFound.into(),
        _ => io::Error::other(error),
    }
}

pub(super) fn start_watcher(
    ctx: &Ctx,
    path: &str,
    recursive: bool,
    refed: bool,
) -> std::result::Result<u64, SysError> {
    let fail = |error| SysError::io("watch", path, error);
    let target = std::path::absolute(path).map_err(fail)?;
    let directory = target.metadata().map_err(fail)?.is_dir();
    let (sender, events) = async_channel::unbounded();
    let mut watcher = notify::recommended_watcher(move |event| {
        // A dropped receiver indicates a closed watcher.
        let _ = sender.try_send(event);
    })
    .map_err(|e| fail(io_error(e)))?;
    let mode = if recursive && directory {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    watcher
        .watch(&target, mode)
        .map_err(|e| fail(io_error(e)))?;
    Ok(crate::native::state::<Registry>(ctx)
        .borrow_mut()
        .add(WatcherEntry {
            state: Rc::new(RefCell::new(WatchState { target, directory })),
            io: Rc::new(WatchIo {
                _watcher: watcher,
                events,
            }),
            cancel: CancelToken::new(),
            refed,
            tasks: Default::default(),
        }))
}

pub(super) async fn read_batch(
    state: &RefCell<WatchState>,
    io: &WatchIo,
) -> io::Result<Vec<RawEvent>> {
    let first = io
        .events
        .recv()
        .await
        .map_err(|_| io::ErrorKind::BrokenPipe)?;
    let state = state.borrow();
    let mut batch = Vec::new();
    for event in std::iter::once(first)
        .chain(std::iter::from_fn(|| io.events.try_recv().ok()))
        .take(2049)
    {
        let event = event.map_err(io_error)?;
        if event.need_rescan() {
            return Err(io::Error::from_raw_os_error(10055));
        }
        let event_type = match event.kind {
            EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Modify(ModifyKind::Name(_)) => "rename",
            _ => "change",
        };
        for path in event.paths {
            let name = if state.directory {
                path.strip_prefix(&state.target).unwrap_or(&path)
            } else {
                Path::new(path.file_name().unwrap_or_default())
            };
            batch.push(RawEvent {
                event_type,
                filename: name.to_string_lossy().into_owned().into_bytes(),
            });
        }
    }
    Ok(batch)
}
