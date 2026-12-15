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

use rquickjs::{qjs, Ctx, Object, Result, Value};

#[derive(Default)]
struct PromiseHooks {
    main: Cell<usize>,
    in_hook: Cell<bool>,
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    super::state::<PromiseHooks>(ctx)
        .main
        .set(ctx.as_raw().as_ptr() as usize);
    let async_hooks = Object::new(ctx.clone())?;
    async_hooks.set("setPromiseTracking", js_set_promise_tracking)?;
    Ok(async_hooks)
}

#[rquickjs::function]
fn set_promise_tracking<'js>(ctx: Ctx<'js>, enabled: bool) -> Result<()> {
    let runtime = unsafe { qjs::JS_GetRuntime(ctx.as_raw().as_ptr()) };
    unsafe {
        qjs::JS_SetPromiseHook(
            runtime,
            if enabled { Some(promise_hook) } else { None },
            std::ptr::null_mut(),
        )
    };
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
    let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
        let owner = unsafe { Ctx::from_raw(NonNull::new_unchecked(ctx)) };
        let hooks = super::state::<PromiseHooks>(&owner);
        if hooks.main.get() != ctx as usize || hooks.in_hook.replace(true) {
            return;
        }
        struct Reset<'a>(&'a Cell<bool>);
        impl Drop for Reset<'_> {
            fn drop(&mut self) {
                self.0.set(false);
            }
        }
        let _reset = Reset(&hooks.in_hook);
        dispatch(ctx, kind, promise, parent);
    }));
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
    for name in ["asyncPromise", "v8Promise"] {
        let dispatcher = super::hook(&ctx, name).ok().flatten();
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
