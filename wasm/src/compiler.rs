//! Compilation workers receive owned bytes only. A streaming worker acknowledges
//! each chunk when wasmi needs more input, so a pending body read neither
//! blocks QuickJS nor counts as an active compilation task.
use super::*;
use async_channel::{Receiver, Sender};
use rquickjs::Promise;
use std::io::{self, Read};

pub(super) enum Plan {
    Interpreted(Module, Vec<(String, u32)>),
    Shared(shared::MemoryModule),
    Threaded(Box<threaded::Threaded>),
}
impl Plan {
    pub(super) fn compile(
        result: std::result::Result<Module, wasmi::Error>,
        bytes: &[u8],
    ) -> std::result::Result<Self, String> {
        match result {
            Ok(module) => Ok(Self::Interpreted(
                module,
                export_indices(bytes).map_err(|e| e.to_string())?,
            )),
            Err(err) => shared::MemoryModule::parse(bytes)
                .map(Self::Shared)
                .or_else(|| {
                    threaded::Threaded::compile(bytes).map(|plan| Self::Threaded(Box::new(plan)))
                })
                .ok_or_else(|| err.to_string()),
        }
    }
    pub(super) fn describe(self, ctx: Ctx) -> Result<Object> {
        match self {
            Self::Interpreted(module, exports) => describe_module(ctx, module, exports),
            Self::Shared(plan) => plan.describe(ctx),
            Self::Threaded(plan) => plan.describe(ctx),
        }
    }
}

pub struct Compilation {
    plan: Plan,
    bytes: Vec<u8>,
}
impl Compilation {
    fn finish(
        result: std::result::Result<Module, wasmi::Error>,
        bytes: Vec<u8>,
    ) -> std::result::Result<Self, String> {
        Ok(Self {
            plan: Plan::compile(result, &bytes)?,
            bytes,
        })
    }
    pub fn into_js<'js>(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let info = self.plan.describe(ctx.clone())?;
        info.set("data", TypedArray::new(ctx.clone(), self.bytes)?)?;
        Ok(info.into_value())
    }
}

pub type Reply = std::result::Result<Option<Compilation>, String>;
pub type Job = Receiver<Reply>;
pub type Schedule = for<'js> fn(Ctx<'js>, Job) -> Result<Promise<'js>>;

fn snapshot(bytes: TypedArray<u8>) -> Result<Vec<u8>> {
    // No JS runs between obtaining the slice and taking the snapshot.
    unsafe { bytes.as_bytes() }
        .map(<[u8]>::to_vec)
        .ok_or_else(|| Exception::throw_type(bytes.ctx(), "Detached buffer"))
}

fn compile_async<'js>(
    ctx: Ctx<'js>,
    data: TypedArray<'js, u8>,
    schedule: Schedule,
) -> Result<Promise<'js>> {
    let bytes = snapshot(data)?;
    let (tx, rx) = async_channel::bounded(1);
    blocking::unblock(move || {
        let result = Compilation::finish(Module::new(&ENGINE, &bytes), bytes);
        let _ = tx.try_send(result.map(Some));
    })
    .detach();
    schedule(ctx, rx)
}

#[rquickjs::class]
struct Stream {
    chunks: Sender<Option<Vec<u8>>>,
    replies: Job,
}
native_class!(Stream);

struct Reader {
    chunks: Receiver<Option<Vec<u8>>>,
    replies: Sender<Reply>,
    bytes: Vec<u8>,
    pos: usize,
    eof: bool,
}
impl Read for Reader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.eof || out.is_empty() {
            return Ok(0);
        }
        while self.pos == self.bytes.len() {
            if self.pos != 0 {
                self.replies
                    .try_send(Ok(None))
                    .map_err(|_| io::ErrorKind::BrokenPipe)?;
            }
            match self
                .chunks
                .recv_blocking()
                .map_err(|_| io::ErrorKind::BrokenPipe)?
            {
                // Keep the original binary for worker_threads module cloning.
                // The interpreter consumes each chunk before requesting another.
                Some(chunk) if self.bytes.is_empty() => self.bytes = chunk,
                Some(chunk) => self.bytes.extend_from_slice(&chunk),
                None => {
                    self.eof = true;
                    return Ok(0);
                }
            }
        }
        let n = out.len().min(self.bytes.len() - self.pos);
        out[..n].copy_from_slice(&self.bytes[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

fn stream(ctx: Ctx) -> Result<Class<Stream>> {
    let (chunks, input) = async_channel::bounded(1);
    let (output, replies) = async_channel::bounded(1);
    // A stalled network response must never occupy the shared blocking I/O pool.
    std::thread::Builder::new()
        .name("wasm-stream".into())
        .spawn(move || {
            let mut reader = Reader {
                chunks: input,
                replies: output,
                bytes: vec![],
                pos: 0,
                eof: false,
            };
            let result = Module::new_streaming(&ENGINE, &mut reader);
            if result.is_err() && shared::declares_shared(&reader.bytes) && !reader.eof {
                // The interpreter stops at the first shared declaration.
                if let Err(err) = io::copy(&mut reader, &mut io::sink()) {
                    let _ = reader.replies.try_send(Err(err.to_string()));
                    return;
                }
            }
            let result = Compilation::finish(result, reader.bytes);
            let _ = reader.replies.try_send(result.map(Some));
        })
        .map_err(|e| error(&ctx, e))?;
    Class::instance(ctx, Stream { chunks, replies })
}

fn feed<'js>(
    ctx: Ctx<'js>,
    stream: Class<'js, Stream>,
    chunk: Option<TypedArray<'js, u8>>,
    schedule: Schedule,
) -> Result<Promise<'js>> {
    let bytes = chunk.map(snapshot).transpose()?;
    let stream = stream.borrow();
    stream.chunks.try_send(bytes).map_err(|e| error(&ctx, e))?;
    schedule(ctx, stream.replies.clone())
}

pub(super) fn install<'js>(ctx: &Ctx<'js>, obj: &Object<'js>, schedule: Schedule) -> Result<()> {
    obj.set(
        "compileAsync",
        Function::new(ctx.clone(), move |ctx, data| {
            compile_async(ctx, data, schedule)
        })?,
    )?;
    obj.set("stream", Function::new(ctx.clone(), stream)?)?;
    obj.set(
        "feed",
        Function::new(ctx.clone(), move |ctx, stream, chunk| {
            feed(ctx, stream, chunk, schedule)
        })?,
    )?;
    obj.set(
        "close",
        Function::new(ctx.clone(), |stream: Class<Stream>| {
            stream.borrow().chunks.close();
        })?,
    )?;
    Ok(())
}
