//! POSIX signal delivery for `process.on('SIG…')` and TTY resize events.
//!
//! A single non-blocking self-pipe bridges the async-signal-safe handler and
//! the `async-io` reactor. Signal bytes are read on the JS-owning thread and
//! dispatched to `globalThis.__njs_on_signal`, which maintains the Node process
//! emitter and the tty `resize` event.

use std::cell::RefCell;
use std::collections::HashMap;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::atomic::{AtomicI32, Ordering};

use rquickjs::{Ctx, Exception, Function, Result, Value};

use crate::engine::event_loop::TaskDelivery;
use crate::engine::Shared;

static PIPE_WRITE: AtomicI32 = AtomicI32::new(-1);

#[derive(Default)]
struct SignalState {
    read_fd: Option<OwnedFd>,
    watched: HashMap<i32, bool>,
    pumping: bool,
    task_id: Option<u64>,
}

thread_local! {
    static STATE: RefCell<SignalState> = RefCell::new(SignalState::default());
}

extern "C" fn handle_signal(signal: libc::c_int) {
    let fd = PIPE_WRITE.load(Ordering::Relaxed);
    if fd < 0 || signal <= 0 || signal > u8::MAX as libc::c_int {
        return;
    }
    let byte = [signal as u8];
    // `write` into a non-blocking pipe is async-signal-safe. A full pipe means
    // a pending wakeup already exists, which is sufficient.
    unsafe {
        libc::write(fd, byte.as_ptr().cast(), 1);
    }
}

fn ensure_pipe() -> std::io::Result<OwnedFd> {
    if let Some(fd) = STATE.with(|state| state.borrow().read_fd.as_ref().map(|fd| fd.try_clone())) {
        return fd;
    }
    let mut fds = [0i32; 2];
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    PIPE_WRITE.store(fds[1], Ordering::Relaxed);
    let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let clone = read_fd.try_clone()?;
    STATE.with(|state| state.borrow_mut().read_fd = Some(read_fd));
    Ok(clone)
}

fn set_handler(signal: i32, handler: libc::sighandler_t) {
    unsafe {
        libc::signal(signal, handler);
    }
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>) -> Result<()> {
    let globals = ctx.globals();
    globals.set("__njs_signal_watch", Function::new(ctx.clone(), js_watch)?)?;
    globals.set(
        "__njs_signal_unwatch",
        Function::new(ctx.clone(), js_unwatch)?,
    )?;
    Ok(())
}

#[rquickjs::function]
pub fn watch<'js>(ctx: Ctx<'js>, name: String, refed: bool) -> Result<bool> {
    let Some(signal) = signal_number(&name) else {
        return Err(Exception::throw_type(
            &ctx,
            &format!("unknown signal: {name}"),
        ));
    };
    let shared = super::shared(&ctx)?;
    ensure_pipe().map_err(|error| {
        Exception::throw_internal(&ctx, &format!("cannot create signal pipe: {error}"))
    })?;
    set_handler(signal, handle_signal as *const () as libc::sighandler_t);
    let need_start = STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.watched.insert(signal, refed);
        if state.pumping {
            false
        } else {
            state.pumping = true;
            true
        }
    });
    if need_start {
        start_pump(&ctx, &shared)?;
    } else if let Some(id) = STATE.with(|state| state.borrow().task_id) {
        let any_ref = STATE.with(|state| state.borrow().watched.values().any(|refed| *refed));
        shared.event_loop.borrow_mut().set_task_ref(id, any_ref);
    }
    Ok(true)
}

#[rquickjs::function]
pub fn unwatch(ctx: Ctx<'_>, name: String) {
    let Some(signal) = signal_number(&name) else {
        return;
    };
    let any = STATE.with(|state| {
        let mut state = state.borrow_mut();
        state.watched.remove(&signal);
        state.watched.values().any(|refed| *refed)
    });
    // Restoring the default disposition matches Node: a removed listener must
    // not swallow a signal that previously had a handler.
    set_handler(signal, libc::SIG_DFL);
    if let Ok(shared) = super::shared(&ctx) {
        if let Some(id) = STATE.with(|state| state.borrow().task_id) {
            shared.event_loop.borrow_mut().set_task_ref(id, any);
        }
    }
}

fn start_pump(ctx: &Ctx, shared: &Shared) -> Result<()> {
    let read_fd = ensure_pipe().map_err(|error| {
        Exception::throw_internal(ctx, &format!("cannot create signal pipe: {error}"))
    })?;
    let any_ref = STATE.with(|state| state.borrow().watched.values().any(|refed| *refed));
    let shared_for_delivery = super::shared(ctx)?;
    let future = async move {
        let signal = read_signal(read_fd).await;
        let _ = shared;
        TaskDelivery::resolve(move |ctx| {
            STATE.with(|state| state.borrow_mut().pumping = false);
            if let Some(name) = signal_name(signal) {
                if let Ok(callback) = ctx.globals().get::<_, Function>("__njs_on_signal") {
                    let _ = callback.call::<_, ()>((name,));
                }
            }
            let watched = STATE.with(|state| !state.borrow().watched.is_empty());
            if watched {
                STATE.with(|state| state.borrow_mut().pumping = true);
                let _ = start_pump(ctx, &shared_for_delivery);
            }
            Ok(Value::new_undefined(ctx.clone()))
        })
    };

    let resolve = Function::new(ctx.clone(), |_value: Value| {})?;
    let reject = Function::new(ctx.clone(), |_value: Value| {})?;
    let id = shared
        .event_loop
        .borrow_mut()
        .spawn_task_with_ref(ctx, resolve, reject, future, any_ref)?;
    STATE.with(|state| state.borrow_mut().task_id = Some(id));
    Ok(())
}

async fn read_signal(fd: OwnedFd) -> i32 {
    let guard = match async_io::Async::new(fd) {
        Ok(guard) => guard,
        Err(_) => return 0,
    };
    loop {
        if guard.readable().await.is_err() {
            return 0;
        }
        let mut byte = [0u8; 1];
        let count = unsafe { libc::read(guard.as_raw_fd(), byte.as_mut_ptr().cast(), byte.len()) };
        if count == 1 {
            return byte[0] as i32;
        }
        if count < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::WouldBlock
                && error.kind() != std::io::ErrorKind::Interrupted
            {
                return 0;
            }
        }
    }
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
