use super::{worker_context_event_sender, WorkerContext, WorkerEvent, Workers};
use crate::engine::event_loop::TaskDelivery;
use crate::native::{promise, state};
use rquickjs::{Ctx, Exception, Promise, Result, TypedArray, Value};

#[rquickjs::function]
pub(super) fn output(ctx: Ctx<'_>, stderr: bool, input: TypedArray<'_, u8>) -> Result<()> {
    let _ = worker_context_event_sender(&ctx)?.try_send(WorkerEvent::Output(
        stderr,
        crate::native::copy_typed_bytes(&input),
    ));
    Ok(())
}
#[rquickjs::function]
pub(super) fn report_error(ctx: Ctx<'_>, error: String) -> Result<()> {
    // A quota error is reported by the worker owner after unwinding the runtime.
    if !super::terminating(&ctx) && !crate::engine::worker_heap::exhausted(&ctx) {
        let _ = worker_context_event_sender(&ctx)?.try_send(WorkerEvent::Thrown(error));
    }
    Ok(())
}
#[rquickjs::function]
pub(super) fn write_stdin(
    ctx: Ctx<'_>,
    id: u64,
    input: Option<TypedArray<'_, u8>>,
) -> Result<bool> {
    let owner = state::<Workers>(&ctx);
    let mut workers = owner.workers.borrow_mut();
    let Some(worker) = workers.get_mut(&id) else {
        return Ok(false);
    };
    let Some(input) = input else {
        worker.stdin.take();
        return Ok(true);
    };
    let Some(sender) = &worker.stdin else {
        return Ok(false);
    };
    Ok(sender
        .try_send(crate::native::copy_typed_bytes(&input))
        .is_ok())
}
#[rquickjs::function]
pub(super) fn read_stdin<'js>(ctx: Ctx<'js>) -> Result<Promise<'js>> {
    let rx = ctx
        .userdata::<WorkerContext>()
        .and_then(|worker| worker.stdin.clone())
        .ok_or_else(|| Exception::throw_type(&ctx, "Worker stdin is not piped"))?;
    promise::spawn_promise(&ctx, true, async move {
        let chunk = rx.recv().await.ok();
        TaskDelivery::resolve(move |ctx| match chunk {
            Some(bytes) => Ok(TypedArray::<u8>::new(ctx.clone(), bytes)?.into_value()),
            None => Ok(Value::new_null(ctx.clone())),
        })
    })
}
