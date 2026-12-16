//! POSIX signal delivery for `process.on('SIG…')` and TTY resize events.
//!
//! A process-wide self-pipe carries signal bytes to a dispatcher. Each
//! engine receives only the signals it watches and runs JS on its own thread.

use std::cell::RefCell;
use std::collections::HashMap;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};

use rquickjs::{Ctx, Exception, Function, Result, Value};

use crate::engine::event_loop::TaskDelivery;
use async_channel::{Receiver, Sender};
use std::sync::{LazyLock, Mutex};

static IN_TRANSIT: AtomicUsize = AtomicUsize::new(0);
static PIPE_WRITE: AtomicI32 = AtomicI32::new(-1);

static INTERRUPT_WATCHERS: AtomicUsize = AtomicUsize::new(0);
static INTERRUPTS: AtomicUsize = AtomicUsize::new(0);

pub(super) struct InterruptWatch(usize);
impl InterruptWatch {
    pub(super) fn install(ctx: &Ctx) -> Result<Self> {
        let mut subscriptions = SUBSCRIPTIONS.lock().unwrap_or_else(|e| e.into_inner());
        if let std::collections::hash_map::Entry::Vacant(entry) = subscriptions.entry(libc::SIGINT)
        {
            let previous = unsafe {
                libc::signal(
                    libc::SIGINT,
                    handle_signal as *const () as libc::sighandler_t,
                )
            };
            if previous == libc::SIG_ERR {
                return Err(Exception::throw_internal(
                    ctx,
                    "cannot install SIGINT handler",
                ));
            }
            entry.insert(Subscription {
                previous,
                listeners: Vec::new(),
            });
        }
        let count = INTERRUPTS.load(Ordering::SeqCst);
        INTERRUPT_WATCHERS.fetch_add(1, Ordering::SeqCst);
        Ok(Self(count))
    }
    pub(super) fn interrupted(&self) -> bool {
        INTERRUPTS.load(Ordering::SeqCst) != self.0
    }
}
impl Drop for InterruptWatch {
    fn drop(&mut self) {
        let mut subscriptions = SUBSCRIPTIONS.lock().unwrap_or_else(|e| e.into_inner());
        if INTERRUPT_WATCHERS.fetch_sub(1, Ordering::SeqCst) == 1
            && subscriptions
                .get(&libc::SIGINT)
                .is_some_and(|s| s.listeners.is_empty())
        {
            if let Some(sub) = subscriptions.remove(&libc::SIGINT) {
                unsafe {
                    libc::signal(libc::SIGINT, sub.previous);
                }
            }
        }
    }
}
struct Subscription {
    previous: libc::sighandler_t,
    listeners: Vec<Sender<i32>>,
}

static SUBSCRIPTIONS: LazyLock<Mutex<HashMap<i32, Subscription>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Default)]
struct SignalState {
    inbox: Option<(Sender<i32>, Receiver<i32>)>,
    watched: HashMap<i32, bool>,
    task_id: Option<u64>,
}

impl SignalState {
    fn unsubscribe(&mut self, signal: i32) {
        if self.watched.remove(&signal).is_none() {
            return;
        }
        let Some((tx, _)) = &self.inbox else {
            return;
        };
        let mut subscriptions = SUBSCRIPTIONS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sub) = subscriptions.get_mut(&signal) {
            sub.listeners.retain(|other| !tx.same_channel(other));
            if sub.listeners.is_empty()
                && (signal != libc::SIGINT || INTERRUPT_WATCHERS.load(Ordering::SeqCst) == 0)
            {
                unsafe {
                    libc::signal(signal, sub.previous);
                }
                subscriptions.remove(&signal);
            }
        }
    }
}
impl Drop for SignalState {
    fn drop(&mut self) {
        for signal in self.watched.keys().copied().collect::<Vec<_>>() {
            self.unsubscribe(signal);
        }
    }
}

extern "C" fn handle_signal(signal: libc::c_int) {
    if signal == libc::SIGINT && INTERRUPT_WATCHERS.load(Ordering::SeqCst) > 0 {
        INTERRUPTS.fetch_add(1, Ordering::SeqCst);
        return;
    }
    let fd = PIPE_WRITE.load(Ordering::Relaxed);
    if fd < 0 || signal <= 0 || signal > u8::MAX as libc::c_int {
        return;
    }
    let byte = [signal as u8];
    // `write` into a non-blocking pipe is async-signal-safe. A full pipe means
    // a pending wakeup already exists, which is sufficient.
    IN_TRANSIT.fetch_add(1, Ordering::Release);
    if unsafe { libc::write(fd, byte.as_ptr().cast(), 1) } != 1 {
        IN_TRANSIT.fetch_sub(1, Ordering::Release);
    }
}

// Called under SUBSCRIPTIONS. The signal handler can be in flight even
// after the last listener is removed, so the pipe lives for the process.
fn ensure_pipe() -> std::io::Result<()> {
    if PIPE_WRITE.load(Ordering::Relaxed) >= 0 {
        return Ok(());
    }
    let mut fds = [0; 2];
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let read = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let write = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    if unsafe { libc::fcntl(write.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    std::thread::Builder::new()
        .name("nanojs-signals".into())
        .spawn(move || {
            use std::io::Read;
            let mut read = std::fs::File::from(read);
            let mut byte = [0u8];
            while read.read_exact(&mut byte).is_ok() {
                let signal = i32::from(byte[0]);
                let subscriptions = SUBSCRIPTIONS.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(sub) = subscriptions.get(&signal) {
                    for listener in &sub.listeners {
                        let _ = listener.try_send(signal);
                    }
                }
                IN_TRANSIT.fetch_sub(1, Ordering::Release);
            }
        })?;
    use std::os::fd::IntoRawFd;
    PIPE_WRITE.store(write.into_raw_fd(), Ordering::Relaxed);
    Ok(())
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    let bridge = rquickjs::Object::new(ctx.clone())?;
    bridge.set("signal_watch", Function::new(ctx.clone(), js_watch)?)?;
    bridge.set("signal_unwatch", Function::new(ctx.clone(), js_unwatch)?)?;
    Ok(bridge)
}

#[rquickjs::function]
pub fn watch<'js>(ctx: Ctx<'js>, name: String, refed: bool) -> Result<bool> {
    let Some(signal) = signal_number(&name) else {
        return Err(Exception::throw_type(
            &ctx,
            &format!("unknown signal: {name}"),
        ));
    };
    let registry = super::state::<RefCell<SignalState>>(&ctx);
    {
        let mut state = registry.borrow_mut();
        if !state.watched.contains_key(&signal) {
            let mut subscriptions = SUBSCRIPTIONS.lock().unwrap_or_else(|e| e.into_inner());
            ensure_pipe().map_err(|err| {
                Exception::throw_internal(&ctx, &format!("cannot create signal pipe: {err}"))
            })?;
            let sub = match subscriptions.entry(signal) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(e) => {
                    let previous = unsafe {
                        libc::signal(signal, handle_signal as *const () as libc::sighandler_t)
                    };
                    if previous == libc::SIG_ERR {
                        return Err(Exception::throw_internal(
                            &ctx,
                            "cannot install signal handler",
                        ));
                    }
                    e.insert(Subscription {
                        previous,
                        listeners: Vec::new(),
                    })
                }
            };
            let (tx, _) = state
                .inbox
                .get_or_insert_with(|| async_channel::bounded(1024));
            sub.listeners.push(tx.clone());
        }
        state.watched.insert(signal, refed);
    }
    update_pump(&ctx)?;
    Ok(true)
}

#[rquickjs::function]
pub fn unwatch(ctx: Ctx<'_>, name: String) -> Result<()> {
    if let Some(signal) = signal_number(&name) {
        super::state::<RefCell<SignalState>>(&ctx)
            .borrow_mut()
            .unsubscribe(signal);
        update_pump(&ctx)?;
    }
    Ok(())
}

// Only signals already received by the process can extend an active loop turn.
pub(crate) fn pending(ctx: &Ctx) -> bool {
    let state = super::state::<RefCell<SignalState>>(ctx);
    let state = state.borrow();
    !state.watched.is_empty()
        && (IN_TRANSIT.load(Ordering::Acquire) > 0
            || state.inbox.as_ref().is_some_and(|(_, rx)| !rx.is_empty()))
}

fn update_pump(ctx: &Ctx) -> Result<()> {
    let registry = super::state::<RefCell<SignalState>>(ctx);
    let receiver;
    let refed;
    {
        let state = registry.borrow();
        refed = state.watched.values().any(|r| *r);
        if let Some(id) = state.task_id {
            super::shared(ctx)?
                .event_loop
                .borrow_mut()
                .set_task_ref(id, refed);
            return Ok(());
        }
        if state.watched.is_empty() {
            return Ok(());
        }
        receiver = state.inbox.as_ref().unwrap().1.clone();
    }
    let (_, id) = super::promise::spawn_tracked(ctx, refed, async move {
        let signal = receiver.recv().await.ok();
        TaskDelivery::resolve(move |ctx| {
            let registry = super::state::<RefCell<SignalState>>(ctx);
            registry.borrow_mut().task_id = None;
            update_pump(ctx)?;
            if let Some(name) = signal
                .filter(|s| registry.borrow().watched.contains_key(s))
                .and_then(signal_name)
            {
                if let Some(callback) = super::hook(ctx, "signal")? {
                    callback.call::<_, ()>((name, signal))?;
                }
            }
            Ok(Value::new_undefined(ctx.clone()))
        })
    })?;
    registry.borrow_mut().task_id = Some(id);
    Ok(())
}

fn signal_number(name: &str) -> Option<i32> {
    let signal = match name {
        "SIGHUP" => libc::SIGHUP,
        "SIGINT" => libc::SIGINT,
        "SIGQUIT" => libc::SIGQUIT,
        "SIGILL" => libc::SIGILL,
        "SIGTRAP" => libc::SIGTRAP,
        "SIGABRT" => libc::SIGABRT,
        "SIGBUS" => libc::SIGBUS,
        "SIGFPE" => libc::SIGFPE,
        "SIGKILL" => libc::SIGKILL,
        "SIGUSR1" => libc::SIGUSR1,
        "SIGSEGV" => libc::SIGSEGV,
        "SIGUSR2" => libc::SIGUSR2,
        "SIGPIPE" => libc::SIGPIPE,
        "SIGALRM" => libc::SIGALRM,
        "SIGTERM" => libc::SIGTERM,
        "SIGCHLD" => libc::SIGCHLD,
        "SIGCONT" => libc::SIGCONT,
        "SIGSTOP" => libc::SIGSTOP,
        "SIGTSTP" => libc::SIGTSTP,
        "SIGTTIN" => libc::SIGTTIN,
        "SIGTTOU" => libc::SIGTTOU,
        "SIGURG" => libc::SIGURG,
        "SIGXCPU" => libc::SIGXCPU,
        "SIGXFSZ" => libc::SIGXFSZ,
        "SIGVTALRM" => libc::SIGVTALRM,
        "SIGPROF" => libc::SIGPROF,
        "SIGWINCH" => libc::SIGWINCH,
        "SIGIO" => libc::SIGIO,
        "SIGPWR" => libc::SIGPWR,
        "SIGSYS" => libc::SIGSYS,
        _ => return None,
    };
    Some(signal)
}

fn signal_name(signal: i32) -> Option<&'static str> {
    let name = match signal {
        value if value == libc::SIGHUP => "SIGHUP",
        value if value == libc::SIGINT => "SIGINT",
        value if value == libc::SIGQUIT => "SIGQUIT",
        value if value == libc::SIGILL => "SIGILL",
        value if value == libc::SIGTRAP => "SIGTRAP",
        value if value == libc::SIGABRT => "SIGABRT",
        value if value == libc::SIGBUS => "SIGBUS",
        value if value == libc::SIGFPE => "SIGFPE",
        value if value == libc::SIGKILL => "SIGKILL",
        value if value == libc::SIGUSR1 => "SIGUSR1",
        value if value == libc::SIGSEGV => "SIGSEGV",
        value if value == libc::SIGUSR2 => "SIGUSR2",
        value if value == libc::SIGPIPE => "SIGPIPE",
        value if value == libc::SIGALRM => "SIGALRM",
        value if value == libc::SIGTERM => "SIGTERM",
        value if value == libc::SIGCHLD => "SIGCHLD",
        value if value == libc::SIGCONT => "SIGCONT",
        value if value == libc::SIGSTOP => "SIGSTOP",
        value if value == libc::SIGTSTP => "SIGTSTP",
        value if value == libc::SIGTTIN => "SIGTTIN",
        value if value == libc::SIGTTOU => "SIGTTOU",
        value if value == libc::SIGURG => "SIGURG",
        value if value == libc::SIGXCPU => "SIGXCPU",
        value if value == libc::SIGXFSZ => "SIGXFSZ",
        value if value == libc::SIGVTALRM => "SIGVTALRM",
        value if value == libc::SIGPROF => "SIGPROF",
        value if value == libc::SIGWINCH => "SIGWINCH",
        value if value == libc::SIGIO => "SIGIO",
        value if value == libc::SIGPWR => "SIGPWR",
        value if value == libc::SIGSYS => "SIGSYS",
        _ => return None,
    };
    Some(name)
}
