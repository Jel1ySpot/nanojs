//! Deliver compiler results on the QuickJS thread, also in standalone builds
//! that have no timers or I/O driver.
use super::Shared;
use nanojs_wasm::compiler::Job;
use rquickjs::{Ctx, Exception, Promise, Result, Value};
use std::rc::Weak;

pub(super) struct Compiler(pub Weak<Shared>);
// SAFETY: a weak reference to engine state, valid only on this runtime's thread.
unsafe impl<'js> rquickjs::JsLifetime<'js> for Compiler {
    type Changed<'to> = Self;
}

#[cfg(not(feature = "async-io"))]
pub(super) struct Pending {
    job: Job,
    resolve: rquickjs::Persistent<rquickjs::Function<'static>>,
    reject: rquickjs::Persistent<rquickjs::Function<'static>>,
}

pub(crate) fn schedule(ctx: Ctx, job: Job) -> Result<Promise> {
    let shared = ctx
        .userdata::<Compiler>()
        .and_then(|c| c.0.upgrade())
        .ok_or_else(|| Exception::throw_internal(&ctx, "Missing WebAssembly compiler"))?;
    let (promise, resolve, reject) = ctx.promise()?;
    #[cfg(feature = "async-io")]
    shared
        .event_loop
        .borrow_mut()
        .spawn_task(&ctx, resolve, reject, async move {
            use super::event_loop::TaskDelivery;
            match job.recv().await.unwrap_or_else(|e| Err(e.to_string())) {
                Ok(Some(module)) => TaskDelivery::resolve(move |ctx| module.into_js(ctx)),
                Ok(None) => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
                Err(message) => TaskDelivery::reject(move |ctx| {
                    Ok(Exception::from_message(ctx.clone(), &message)?.into_value())
                }),
            }
        })?;
    #[cfg(not(feature = "async-io"))]
    shared.compilations.borrow_mut().push_back(Pending {
        job,
        resolve: rquickjs::Persistent::save(&ctx, resolve),
        reject: rquickjs::Persistent::save(&ctx, reject),
    });
    Ok(promise)
}

#[cfg(not(feature = "async-io"))]
pub(super) fn deliver(ctx: &Ctx, shared: &Shared) -> Result<bool> {
    let Some(pending) = shared.compilations.borrow_mut().pop_front() else {
        return Ok(false);
    };
    let (callback, value) = match pending
        .job
        .recv_blocking()
        .unwrap_or_else(|e| Err(e.to_string()))
    {
        Ok(Some(module)) => (pending.resolve, module.into_js(ctx)?),
        Ok(None) => (pending.resolve, Value::new_undefined(ctx.clone())),
        Err(message) => (
            pending.reject,
            Exception::from_message(ctx.clone(), &message)?.into_value(),
        ),
    };
    callback.restore(ctx)?.call::<_, ()>((value,))?;
    Ok(true)
}
