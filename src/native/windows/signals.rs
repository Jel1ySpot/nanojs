//! Win32 invokes console handlers on its own threads. Only owned messages
//! cross into the event loop. No QuickJS objects leave the receiving realm.
use crate::engine::event_loop::TaskDelivery;
use async_channel::{Receiver, Sender};
use rquickjs::{Ctx, Exception, Function, Object, Result, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{mpsc, LazyLock, Mutex, OnceLock},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{HWND, WAIT_OBJECT_0},
    System::{
        Console::*,
        Threading::{CreateEventW, SetEvent, INFINITE},
    },
    UI::{Accessibility::*, WindowsAndMessaging::*},
};

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

// Registration is intentionally process-wide. With no listener, control
// returns FALSE and Windows continues dispatching to the next handler.
// Unsubscribing from inside a close callback must never enter the console lock.
static CONTROL: OnceLock<bool> = OnceLock::new();
static RESIZE: Mutex<Option<Resize>> = Mutex::new(None);
const SIGNALS: [(&str, i32); 4] = [
    ("SIGINT", 2),
    ("SIGBREAK", 21),
    ("SIGHUP", 1),
    ("SIGWINCH", 28),
];
struct Notification {
    number: i32,
    done: Option<mpsc::Sender<()>>,
}
type Listeners = HashMap<i32, Vec<Sender<Notification>>>;
static LISTENERS: LazyLock<Mutex<Listeners>> = LazyLock::new(Mutex::default);

fn notify(number: i32) -> bool {
    let (done, wait) = mpsc::channel();
    let mut sent = false;
    {
        let all = LISTENERS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(targets) = all.get(&number) {
            for target in targets {
                sent |= target
                    .try_send(Notification {
                        number,
                        done: (number == 1).then(|| done.clone()),
                    })
                    .is_ok();
            }
        }
    }
    // Windows terminates the process when the close handler returns. Give
    // synchronous cleanup a chance within the console shutdown deadline.
    drop(done);
    if sent && number == 1 {
        // Each queued notification owns one sender. Wait for all of
        // them to be released, including when a callback fails or exits.
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        while wait
            .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
            .is_ok()
        {}
    }
    sent
}
unsafe extern "system" fn control(event: u32) -> i32 {
    let number = match event {
        CTRL_C_EVENT => 2,
        CTRL_BREAK_EVENT => 21,
        CTRL_CLOSE_EVENT => 1,
        _ => return 0,
    };
    notify(number) as i32
}

unsafe extern "system" fn layout(
    _: HWINEVENTHOOK,
    _: u32,
    window: HWND,
    _: i32,
    _: i32,
    _: u32,
    _: u32,
) {
    // SAFETY: the borrowed HWND is only compared during event delivery.
    if !window.is_null() && window == unsafe { GetConsoleWindow() } {
        notify(28);
    }
}

// Listen for layout changes without consuming key records from stdin.
struct Resize {
    stop: OwnedHandle,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Resize {
    fn start() -> std::io::Result<Self> {
        let (ready, rx) = mpsc::sync_channel(1);
        // SAFETY: unnamed, non-inheritable event owned until the hook thread exits.
        let stop = unsafe {
            let event = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
            if event.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            OwnedHandle::from_raw_handle(event)
        };
        let signal = stop.try_clone()?;
        let thread = std::thread::Builder::new()
            .name("nanojs-resize".into())
            .spawn(move || {
                // SAFETY: the callback is static and unhooked on its owning
                // thread. The stop event belongs to this hook, independent of thread IDs.
                unsafe {
                    let mut msg = MSG::default();
                    PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
                    let hook = SetWinEventHook(
                        EVENT_CONSOLE_LAYOUT,
                        EVENT_CONSOLE_LAYOUT,
                        std::ptr::null_mut(),
                        Some(layout),
                        0,
                        0,
                        WINEVENT_OUTOFCONTEXT,
                    );
                    if hook.is_null() {
                        let _ = ready.send(Err(std::io::Error::last_os_error()));
                        return;
                    }
                    if ready.send(Ok(())).is_ok() {
                        let handle = signal.as_raw_handle();
                        while MsgWaitForMultipleObjects(1, &handle, 0, INFINITE, QS_ALLINPUT)
                            == WAIT_OBJECT_0 + 1
                        {
                            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0
                            {
                                DispatchMessageW(&msg);
                            }
                        }
                    }
                    UnhookWinEvent(hook);
                }
            })?;
        let guard = Self {
            stop,
            thread: Some(thread),
        };
        rx.recv().map_err(std::io::Error::other)??;
        Ok(guard)
    }
}
impl Drop for Resize {
    fn drop(&mut self) {
        // SAFETY: the event is owned by this guard and duplicated for the hook.
        unsafe { SetEvent(self.stop.as_raw_handle()) };
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
#[derive(Default)]
struct State {
    watched: HashMap<i32, bool>,
    inbox: Option<(Sender<Notification>, Receiver<Notification>)>,
    task: Option<u64>,
}
impl State {
    fn remove(&mut self, number: i32) {
        if self.watched.remove(&number).is_none() {
            return;
        }
        let mut resize = (number == 28).then(|| RESIZE.lock().unwrap_or_else(|e| e.into_inner()));
        let mut all = LISTENERS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(list) = all.get_mut(&number) {
            let tx = &self.inbox.as_ref().unwrap().0;
            list.retain(|s| !s.same_channel(tx));
            if list.is_empty() {
                all.remove(&number);
            }
        }
        let last = !all.contains_key(&number);
        drop(all);
        // The hook may be inside notify, so join only outside LISTENERS.
        if last {
            if let Some(slot) = resize.as_mut() {
                slot.take();
            }
        }
    }
}
impl Drop for State {
    fn drop(&mut self) {
        for number in self.watched.keys().copied().collect::<Vec<_>>() {
            self.remove(number);
        }
    }
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let bridge = Object::new(ctx.clone())?;
    bridge.set("signal_watch", Function::new(ctx.clone(), watch)?)?;
    bridge.set("signal_unwatch", Function::new(ctx.clone(), unwatch)?)?;
    Ok(bridge)
}
fn number(name: &str) -> Option<i32> {
    SIGNALS.iter().find(|s| s.0 == name).map(|s| s.1)
}
fn watch(ctx: Ctx, name: String, refed: bool) -> Result<bool> {
    let Some(n) = number(&name) else {
        return Ok(false);
    };
    let registry = super::state::<RefCell<State>>(&ctx);
    let mut state = registry.borrow_mut();
    if !state.watched.contains_key(&n) {
        let mut resize = (n == 28).then(|| RESIZE.lock().unwrap_or_else(|e| e.into_inner()));
        if let Some(slot) = resize.as_mut() {
            if slot.is_none() {
                **slot = Some(Resize::start().map_err(|_| {
                    Exception::throw_internal(&ctx, "cannot monitor console layout")
                })?);
            }
        } else if !*CONTROL.get_or_init(|| {
            // SAFETY: static callback. No listener lock is held during registration.
            unsafe { SetConsoleCtrlHandler(Some(control), 1) != 0 }
        }) {
            return Err(Exception::throw_internal(
                &ctx,
                "cannot install console handler",
            ));
        }
        let mut all = LISTENERS.lock().unwrap_or_else(|e| e.into_inner());
        let tx = &state
            .inbox
            .get_or_insert_with(|| async_channel::bounded(1024))
            .0;
        all.entry(n).or_default().push(tx.clone());
    }
    state.watched.insert(n, refed);
    drop(state);
    pump(&ctx)?;
    Ok(true)
}
fn unwatch(ctx: Ctx, name: String) -> Result<()> {
    if let Some(n) = number(&name) {
        super::state::<RefCell<State>>(&ctx).borrow_mut().remove(n);
        pump(&ctx)?;
    }
    Ok(())
}
pub(crate) fn pending(ctx: &Ctx) -> bool {
    let registry = super::state::<RefCell<State>>(ctx);
    let state = registry.borrow();
    !state.watched.is_empty() && state.inbox.as_ref().is_some_and(|(_, rx)| !rx.is_empty())
}
fn pump(ctx: &Ctx) -> Result<()> {
    let registry = super::state::<RefCell<State>>(ctx);
    let mut state = registry.borrow_mut();
    let refed = state.watched.values().any(|v| *v);
    if let Some(id) = state.task {
        super::shared(ctx)?
            .event_loop
            .borrow_mut()
            .set_task_ref(id, refed);
        return Ok(());
    }
    if state.watched.is_empty() {
        return Ok(());
    }
    let rx = state.inbox.as_ref().unwrap().1.clone();
    let (_, id) = super::promise::spawn_tracked(ctx, refed, async move {
        let event = rx.recv().await.ok();
        TaskDelivery::resolve(move |ctx| {
            let registry = super::state::<RefCell<State>>(ctx);
            registry.borrow_mut().task = None;
            pump(ctx)?;
            if let Some(event) = event.filter(|e| registry.borrow().watched.contains_key(&e.number))
            {
                if let Some(callback) = super::hook(ctx, "signal")? {
                    let name = SIGNALS.iter().find(|s| s.1 == event.number).unwrap().0;
                    callback.call::<_, ()>((name, event.number))?;
                }
                if let Some(done) = event.done {
                    let _ = done.send(());
                }
            }
            Ok(Value::new_undefined(ctx.clone()))
        })
    })?;
    state.task = Some(id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    static TEST_LOCK: Mutex<()> = Mutex::new(());
    #[test]
    fn close_waits_for_every_subscriber() {
        let _guard = TEST_LOCK.lock().unwrap();
        let (a, first) = async_channel::bounded(1);
        let (b, second) = async_channel::bounded(1);
        LISTENERS
            .lock()
            .unwrap()
            .entry(1)
            .or_default()
            .extend([a.clone(), b.clone()]);
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::spawn(move || tx.send(notify(1)).unwrap());
        first
            .recv_blocking()
            .unwrap()
            .done
            .unwrap()
            .send(())
            .unwrap();
        let last = second.recv_blocking().unwrap();
        LISTENERS
            .lock()
            .unwrap()
            .get_mut(&1)
            .unwrap()
            .retain(|s| !s.same_channel(&a) && !s.same_channel(&b));
        assert!(matches!(
            rx.recv_timeout(Duration::from_millis(75)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        drop(last);
        assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap());
        thread.join().unwrap();
    }
    #[test]
    fn abandoned_close_notification_releases_handler() {
        let _guard = TEST_LOCK.lock().unwrap();
        let (tx, rx) = async_channel::bounded(1);
        LISTENERS
            .lock()
            .unwrap()
            .entry(1)
            .or_default()
            .push(tx.clone());
        let (end, wait) = mpsc::channel();
        let worker = std::thread::spawn(move || end.send(notify(1)).unwrap());
        let event = rx.recv_blocking().unwrap();
        LISTENERS
            .lock()
            .unwrap()
            .get_mut(&1)
            .unwrap()
            .retain(|t| !t.same_channel(&tx));
        drop(event);
        assert!(wait.recv_timeout(Duration::from_secs(2)).unwrap());
        worker.join().unwrap();
    }
}
