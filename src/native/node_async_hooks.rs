//! Native promise-hook support for `node:async_hooks`.
//!
//! QuickJS exposes `JS_SetPromiseHook` with INIT/BEFORE/AFTER/RESOLVE events.
//! The JavaScript facade owns all public state (`asyncId` allocation, hooks,
//! `AsyncLocalStorage`, `AsyncResource`); this module only forwards promise
//! events from the main realm.  Promises created inside `vm` realms are
//! intentionally ignored because the facade cannot safely run in those
//! realms.
//!
//! The hook is installed lazily: `setPromiseTracking(true)` is called by the
//! JavaScript bootstrap the first time an async-hooks consumer is used, so
//! applications that never touch `node:async_hooks` pay no promise-hook cost.

use std::cell::Cell;
use std::panic::AssertUnwindSafe;
use std::ptr::NonNull;

use rquickjs::{qjs, Ctx, Function, Object, Result, Value};

thread_local! {
    static MAIN_CONTEXT: Cell<usize> = const { Cell::new(0) };
    static TRACKING_ENABLED: Cell<bool> = const { Cell::new(false) };
    static HOOK_INSTALLED: Cell<usize> = const { Cell::new(0) };
    static IN_HOOK: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    MAIN_CONTEXT.with(|cell| cell.set(ctx.as_raw().as_ptr() as usize));
    TRACKING_ENABLED.with(|cell| cell.set(false));
    HOOK_INSTALLED.with(|cell| cell.set(0));
    IN_HOOK.with(|cell| cell.set(false));
    let async_hooks = Object::new(ctx.clone())?;
    async_hooks.set("setPromiseTracking", js_set_promise_tracking)?;
    njs.set("asyncHooks", async_hooks)?;
    Ok(())
}

#[rquickjs::function]
fn set_promise_tracking<'js>(ctx: Ctx<'js>, enabled: bool) -> Result<()> {
    TRACKING_ENABLED.with(|cell| cell.set(enabled));
    let runtime = unsafe { qjs::JS_GetRuntime(ctx.as_raw().as_ptr()) } as usize;
    if enabled && HOOK_INSTALLED.with(|cell| cell.get()) != runtime {
        // SAFETY: a single promise hook is installed for this runtime.  The
        // callback only forwards events while TRACKING_ENABLED is true and
        // never captures Rust values across threads.
        unsafe {
            qjs::JS_SetPromiseHook(
                runtime as *mut qjs::JSRuntime,
                Some(promise_hook),
                std::ptr::null_mut(),
            );
        }
        HOOK_INSTALLED.with(|cell| cell.set(runtime));
    }
    Ok(())
}

unsafe extern "C" fn promise_hook(
    ctx: *mut qjs::JSContext,
    kind: qjs::JSPromiseHookType,
    promise: qjs::JSValue,
    parent: qjs::JSValue,
    _opaque: *mut std::ffi::c_void,
) {
    if ctx.is_null() {
        return;
    }
    let enabled = TRACKING_ENABLED
        .try_with(|cell| cell.get())
        .unwrap_or(false);
    if !enabled {
        return;
    }
    let main = MAIN_CONTEXT.try_with(|cell| cell.get()).unwrap_or(0);
    if main == 0 || ctx as usize != main {
        return;
    }
    if IN_HOOK.try_with(|cell| cell.get()).unwrap_or(true) {
        return;
    }
    IN_HOOK.with(|cell| cell.set(true));
    let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
        dispatch(ctx, kind, promise, parent);
    }));
    IN_HOOK.with(|cell| cell.set(false));
    // A panic in the hook must not unwind through QuickJS.  The JavaScript
    // dispatcher already reports hook exceptions through its own queue; a
    // Rust panic here is an internal bug and is deliberately swallowed.
    let _ = result;
}

unsafe fn dispatch(
    ctx_ptr: *mut qjs::JSContext,
    kind: qjs::JSPromiseHookType,
    promise: qjs::JSValue,
    parent: qjs::JSValue,
) {
    let kind = match kind as u32 {
        value if value == qjs::JSPromiseHookType_JS_PROMISE_HOOK_INIT as u32 => 0u32,
        value if value == qjs::JSPromiseHookType_JS_PROMISE_HOOK_BEFORE as u32 => 1u32,
        value if value == qjs::JSPromiseHookType_JS_PROMISE_HOOK_AFTER as u32 => 2u32,
        value if value == qjs::JSPromiseHookType_JS_PROMISE_HOOK_RESOLVE as u32 => 3u32,
        _ => return,
    };
    // SAFETY: the callback receives a live context on the JS-owning thread.
    let ctx = unsafe { Ctx::from_raw(NonNull::new_unchecked(ctx_ptr)) };
    // `node:async_hooks` and `node:v8` promise hooks are independent
    // consumers of the same QuickJS hook.  Each dispatcher duplicates the
    // borrowed values it needs and is responsible for its own error handling.
    for name in ["__njs_async_promise_event", "__njs_v8_promise_event"] {
        let dispatcher: Option<Function> = ctx
            .globals()
            .get::<_, Option<Function>>(name)
            .ok()
            .flatten();
        let Some(dispatcher) = dispatcher else {
            continue;
        };
        // SAFETY: hook arguments are borrowed, so duplicate before moving them
        // into rquickjs values.  All values belong to this runtime.
        let promise = unsafe { Value::from_raw(ctx.clone(), qjs::JS_DupValue(ctx_ptr, promise)) };
        let parent = unsafe { Value::from_raw(ctx.clone(), qjs::JS_DupValue(ctx_ptr, parent)) };
        if dispatcher.call::<_, ()>((kind, promise, parent)).is_err() {
            // User hooks run inside the JavaScript dispatcher, which catches
            // and re-queues their errors.  Clear any residual exception so
            // QuickJS continues with a clean context.
            let _ = ctx.catch();
        }
    }
}
