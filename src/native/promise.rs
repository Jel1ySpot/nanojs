//! Futures carry owned data. Conversion to JS runs on the engine thread.
use crate::engine::event_loop::TaskDelivery;
use rquickjs::{Ctx, IntoJs, Promise, Result};
use std::future::Future;
pub trait IntoTaskDelivery {
    fn into_delivery(self) -> TaskDelivery;
}
impl IntoTaskDelivery for TaskDelivery {
    fn into_delivery(self) -> TaskDelivery {
        self
    }
}
impl<T, E> IntoTaskDelivery for std::result::Result<T, E>
where
    T: for<'js> IntoJs<'js> + 'static,
    E: for<'js> IntoJs<'js> + 'static,
{
    fn into_delivery(self) -> TaskDelivery {
        match self {
            Ok(v) => TaskDelivery::resolve(move |ctx| v.into_js(ctx)),
            Err(e) => TaskDelivery::reject(move |ctx| e.into_js(ctx)),
        }
    }
}
pub fn spawn_promise<'js, F>(ctx: &Ctx<'js>, refed: bool, future: F) -> Result<Promise<'js>>
where
    F: Future + 'static,
    F::Output: IntoTaskDelivery,
{
    Ok(spawn_tracked(ctx, refed, future)?.0)
}
pub fn spawn_tracked<'js, F>(ctx: &Ctx<'js>, refed: bool, future: F) -> Result<(Promise<'js>, u64)>
where
    F: Future + 'static,
    F::Output: IntoTaskDelivery,
{
    let (promise, resolve, reject) = ctx.promise()?;
    let id = super::shared(ctx)?
        .event_loop
        .borrow_mut()
        .spawn_task_with_ref(
            ctx,
            resolve,
            reject,
            async move { future.await.into_delivery() },
            refed,
        )?;
    Ok((promise, id))
}

/// Pending operations attached to a ref/unref-able Node handle.
#[cfg(feature = "node")]
#[derive(Default)]
pub struct HandlePromises {
    tasks: std::cell::RefCell<super::handle::HandleTasks>,
    unrefed: std::cell::Cell<bool>,
}
#[cfg(feature = "node")]
impl HandlePromises {
    pub fn spawn<'js, F>(&self, ctx: &Ctx<'js>, future: F) -> Result<Promise<'js>>
    where
        F: Future<Output = TaskDelivery> + 'static,
    {
        let (promise, id) = spawn_tracked(ctx, !self.unrefed.get(), future)?;
        self.tasks.borrow_mut().track(ctx, id)?;
        Ok(promise)
    }
    pub fn set_ref(&self, ctx: &Ctx, refed: bool) -> Result<()> {
        self.unrefed.set(!refed);
        self.tasks.borrow_mut().set_ref(ctx, refed)
    }
}
