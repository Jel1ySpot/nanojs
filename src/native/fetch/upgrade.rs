//! Standalone WinterTC WebSocket transport over the fetch TCP/TLS connection.
use super::*;
use crate::native::{promise::spawn_promise, state};
use futures_lite::io::{split, BufReader, ReadHalf, WriteHalf};

#[derive(Default)]
struct Endpoint {
    cancel: CancelToken,
    reader: Option<ReadHalf<BufReader<Conn>>>,
    writer: Option<WriteHalf<BufReader<Conn>>>,
}
type Sockets = RefCell<HandleTable<Endpoint>>;

pub(super) fn install(fetch: &Object) -> Result<()> {
    fetch.set("upgrade", js_upgrade)?;
    fetch.set("socketRead", js_read)?;
    fetch.set("socketWrite", js_write)?;
    fetch.set("socketClose", js_close)
}
fn failed(error: FetchError) -> TaskDelivery {
    TaskDelivery::reject(move |ctx| error.to_js(ctx))
}
#[rquickjs::function]
fn upgrade<'js>(ctx: Ctx<'js>, url: String, headers: Array<'js>) -> Result<Promise<'js>> {
    let url = Url::parse(&url).map_err(|_| Exception::throw_type(&ctx, "Invalid WebSocket URL"))?;
    let headers = copy_headers(&ctx, &headers)?;
    if !matches!(url.scheme(), "http" | "https")
        || headers
            .iter()
            .any(|(k, v)| k.contains(['\r', '\n', ':']) || v.contains(['\r', '\n']))
    {
        return Err(Exception::throw_type(&ctx, "Invalid upgrade request"));
    }
    let client = get_client_config(&ctx, &state::<FetchHandles>(&ctx).config)
        .map_err(|e| Exception::throw_type(&ctx, &e))?;
    let sockets = state::<Sockets>(&ctx);
    let endpoint = Endpoint::default();
    let cancel = endpoint.cancel.rx.clone();
    let id = sockets.borrow_mut().add(endpoint);
    let promise = spawn_promise(&ctx, true, async move {
        let start = request_head(&url, "GET", &headers, None, &client);
        match select(Box::pin(start), Box::pin(cancel.recv())).await {
            Either::Left((Ok((head, conn)), _)) => {
                let (reader, writer) = split(conn);
                if let Some(slot) = sockets.borrow_mut().get_mut(&id) {
                    slot.reader = Some(reader);
                    slot.writer = Some(writer);
                }
                TaskDelivery::resolve(move |ctx| {
                    Ok(TypedArray::new(ctx.clone(), head)?.into_value())
                })
            }
            Either::Left((Err(e), _)) => {
                sockets.borrow_mut().remove(&id);
                failed(e)
            }
            Either::Right(_) => failed(FetchError::aborted()),
        }
    })?;
    promise.set("id", id as f64)?;
    Ok(promise)
}

#[rquickjs::function]
fn read<'js>(ctx: Ctx<'js>, id: u64) -> Result<Promise<'js>> {
    let sockets = state::<Sockets>(&ctx);
    let (mut reader, cancel) = sockets
        .borrow_mut()
        .get_mut(&id)
        .and_then(|s| Some((s.reader.take()?, s.cancel.rx.clone())))
        .ok_or_else(|| Exception::throw_type(&ctx, "WebSocket is not readable"))?;
    spawn_promise(&ctx, true, async move {
        let mut buf = vec![0; READ_CHUNK_BYTES];
        let result = match select(Box::pin(reader.read(&mut buf)), Box::pin(cancel.recv())).await {
            Either::Left((r, _)) => r,
            Either::Right(_) => return failed(FetchError::aborted()),
        };
        if let Some(slot) = sockets.borrow_mut().get_mut(&id) {
            slot.reader = Some(reader);
        }
        match result {
            Ok(n) => {
                buf.truncate(n);
                TaskDelivery::resolve(
                    move |ctx| Ok(TypedArray::new(ctx.clone(), buf)?.into_value()),
                )
            }
            Err(e) => failed(FetchError::new(
                FetchErrorKind::Network,
                transport_error(&e),
            )),
        }
    })
}
#[rquickjs::function]
fn write<'js>(ctx: Ctx<'js>, id: u64, data: TypedArray<'js, u8>) -> Result<Promise<'js>> {
    let sockets = state::<Sockets>(&ctx);
    let bytes = crate::native::copy_typed_bytes(&data);
    let (mut writer, cancel) = sockets
        .borrow_mut()
        .get_mut(&id)
        .and_then(|s| Some((s.writer.take()?, s.cancel.rx.clone())))
        .ok_or_else(|| Exception::throw_type(&ctx, "WebSocket is not writable"))?;
    spawn_promise(&ctx, true, async move {
        let result = {
            let send = async {
                writer.write_all(&bytes).await?;
                writer.flush().await
            };
            match select(Box::pin(send), Box::pin(cancel.recv())).await {
                Either::Left((r, _)) => r,
                Either::Right(_) => return failed(FetchError::aborted()),
            }
        };
        if let Some(slot) = sockets.borrow_mut().get_mut(&id) {
            slot.writer = Some(writer);
        }
        match result {
            Ok(()) => TaskDelivery::resolve(|ctx| Ok(Value::new_undefined(ctx.clone()))),
            Err(e) => failed(FetchError::new(
                FetchErrorKind::Network,
                transport_error(&e),
            )),
        }
    })
}
#[rquickjs::function]
fn close(ctx: Ctx<'_>, id: u64) {
    if let Some(slot) = state::<Sockets>(&ctx).borrow_mut().remove(&id) {
        slot.cancel.close();
    }
}
