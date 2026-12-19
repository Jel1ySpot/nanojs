//! Win32 invokes console handlers on its own threads. Only owned messages
//! cross into the event loop. No QuickJS objects leave the receiving realm.
use crate::engine::event_loop::TaskDelivery;
use async_channel::{Receiver, Sender};
use rquickjs::{Ctx, Exception, Function, Object, Result, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{mpsc, LazyLock, Mutex},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::HWND,
    System::{Console::*, Threading::GetCurrentThreadId},
    UI::{Accessibility::*, WindowsAndMessaging::*},
};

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
    if sent && number == 1 {
        let _ = wait.recv_timeout(Duration::from_secs(4));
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
struct Resize(u32);
impl Resize {
    fn start() -> std::io::Result<Self> {
        let (ready, rx) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("nanojs-resize".into())
            .spawn(move || {
                // SAFETY: the callback is static and unhooked on its owning
                // thread. PeekMessage creates the queue before publishing its id.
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
                    if ready.send(Ok(Self(GetCurrentThreadId()))).is_ok() {
                        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                            DispatchMessageW(&msg);
                        }
                    }
                    UnhookWinEvent(hook);
                }
            })?;
        rx.recv().map_err(std::io::Error::other)?
    }
}
impl Drop for Resize {
    fn drop(&mut self) {
        // SAFETY: no pointer data is posted to the window thread.
        unsafe { PostThreadMessageW(self.0, WM_QUIT, 0, 0) };
    }
}
#[derive(Default)]
struct State {
    watched: HashMap<i32, bool>,
    inbox: Option<(Sender<Notification>, Receiver<Notification>)>,
    task: Option<u64>,
    resize: Option<Resize>,
}
impl State {
    fn remove(&mut self, number: i32) {
        if self.watched.remove(&number).is_none() {
            return;
        }
        let mut all = LISTENERS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(list) = all.get_mut(&number) {
            let tx = &self.inbox.as_ref().unwrap().0;
            list.retain(|s| !s.same_channel(tx));
            if list.is_empty() {
                all.remove(&number);
            }
        }
        if number == 28 {
            self.resize.take();
        } else if !all.keys().any(|n| *n != 28) {
            // SAFETY: matching the process-wide static callback installed below.
            unsafe { SetConsoleCtrlHandler(Some(control), 0) };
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
        if n == 28 {
            state.resize =
                Some(Resize::start().map_err(|_| {
                    Exception::throw_internal(&ctx, "cannot monitor console layout")
                })?);
        }
        let mut all = LISTENERS.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: process-wide registration uses a static callback, under the subscriptions lock.
        if n != 28
            && !all.keys().any(|v| *v != 28)
            && unsafe { SetConsoleCtrlHandler(Some(control), 1) } == 0
        {
            return Err(Exception::throw_internal(
                &ctx,
                "cannot install console handler",
            ));
        }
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
