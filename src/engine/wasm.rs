//! Deliver compiler results on the QuickJS thread, also in standalone builds
//! that have no timers or I/O driver.
#[cfg(not(feature = "async-io"))]
use super::Shared;
use nanojs_wasm::compiler::Job;
use rquickjs::{Ctx, Exception, Promise, Result, Value};

#[cfg(not(feature = "async-io"))]
pub(super) struct Pending {
    job: Job,
    resolve: rquickjs::Persistent<rquickjs::Function<'static>>,
    reject: rquickjs::Persistent<rquickjs::Function<'static>>,
}

pub(crate) fn schedule(ctx: Ctx, job: Job) -> Result<Promise> {
    #[cfg(feature = "async-io")]
    return crate::native::promise::spawn_promise(&ctx, true, async move {
        use super::event_loop::TaskDelivery;
        match job.recv().await.unwrap_or_else(|e| Err(e.to_string())) {
            Ok(Some(module)) => TaskDelivery::resolve(move |ctx| module.into_js(ctx)),
            Ok(None) => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
            Err(message) => TaskDelivery::reject(move |ctx| {
                Ok(Exception::from_message(ctx.clone(), &message)?.into_value())
            }),
        }
    });
    #[cfg(not(feature = "async-io"))]
    {
        let (promise, resolve, reject) = ctx.promise()?;
        crate::native::shared(&ctx)?
            .compilations
            .borrow_mut()
            .push_back(Pending {
                job,
                resolve: rquickjs::Persistent::save(&ctx, resolve),
                reject: rquickjs::Persistent::save(&ctx, reject),
            });
        Ok(promise)
    }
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
