use super::{throw_code, WorkerContext, Workers};
use crate::engine::event_loop::TaskDelivery;
use crate::native::{promise, state};
use async_channel::{bounded, Sender};
use rquickjs::{Ctx, Exception, Function, IntoJs, Object, Promise, Result, Value};

pub(super) struct Request {
    operation: String,
    response: Sender<(String, Option<String>)>,
}
#[rquickjs::function]
pub(super) fn control<'js>(ctx: Ctx<'js>, id: u64, operation: String) -> Result<Promise<'js>> {
    let owner = state::<Workers>(&ctx);
    let (response, reply) = bounded(1);
    if let Some(worker) = owner.workers.borrow().get(&id) {
        let _ = worker.control.try_send(Request {
            operation,
            response,
        });
    }
    promise::spawn_promise(&ctx, true, async move {
        match reply.recv().await {
            Ok((data, None)) => TaskDelivery::resolve(move |ctx| data.into_js(ctx)),
            Ok((message, Some(code))) => TaskDelivery::reject(move |ctx| {
                let error = Exception::from_message(ctx.clone(), &message)?;
                error.as_object().set("code", code)?;
                Err(error.throw())
            }),
            Err(_) => TaskDelivery::reject(|ctx| {
                Err(throw_code(
                    ctx,
                    "ERR_WORKER_NOT_RUNNING",
                    "Worker instance not running",
                ))
            }),
        }
    })
}
#[rquickjs::function]
pub(super) fn read_control<'js>(ctx: Ctx<'js>) -> Result<Promise<'js>> {
    let rx = ctx
        .userdata::<WorkerContext>()
        .ok_or_else(|| Exception::throw_type(&ctx, "Not a worker"))?
        .control
        .clone();
    promise::spawn_promise(&ctx, false, async move {
        let request = rx.recv().await.ok();
        TaskDelivery::resolve(move |ctx| {
            let Some(request) = request else {
                return Ok(Value::new_null(ctx.clone()));
            };
            let object = Object::new(ctx.clone())?;
            object.set("operation", request.operation)?;
            object.set(
                "reply",
                Function::new(ctx.clone(), move |data: String, code: Option<String>| {
                    let _ = request.response.try_send((data, code));
                })?,
            )?;
            Ok(object.into_value())
        })
    })
}
