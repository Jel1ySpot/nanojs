//! Compilation workers receive owned bytes only. A streaming worker acknowledges
//! each chunk when wasmi needs more input, so a pending body read neither
//! blocks QuickJS nor counts as an active compilation task.
use super::*;
use async_channel::{Receiver, Sender};
use rquickjs::Promise;
use std::io::{self, Read};

type Exports = Vec<(String, u32)>;

impl Compiled {
    pub(super) fn for_store(
        &self,
        engine: &Engine,
        linked: &LinkedModules,
    ) -> std::result::Result<Module, wasmi::Error> {
        if Engine::same(self.module.engine(), engine) {
            return Ok(self.module.clone());
        }
        // Function imports go through JS. Only an already bound memory,
        // table or global can select a different engine.
        let bytes = self
            .link_bytes
            .as_ref()
            .ok_or_else(|| wasmi::Error::new("Missing WebAssembly resource import"))?;
        let mut copies = linked.copies.lock().unwrap();
        if let Some((source, module)) = copies.get_mut(bytes) {
            *source = Arc::downgrade(&self.linked);
            return Ok(module.clone());
        }
        // The engine owns the instructions needed by live instances. Keep
        // source bytes and module metadata only for reusable translations.
        copies.retain(|_, (source, _)| source.strong_count() != 0);
        let module = Module::new(engine, bytes)?;
        copies.insert(
            bytes.clone(),
            (Arc::downgrade(&self.linked), module.clone()),
        );
        Ok(module)
    }

    // Run start through the resumable call path so imports can reenter the
    // store. Keep the validated original for JS reflection and worker cloning.
    pub(super) fn prepare(
        module: Module,
        bytes: &[u8],
    ) -> std::result::Result<(Self, Exports), String> {
        use wasm_encoder::{ExportKind, ExportSection, RawSection};
        use wasmparser::ExternalKind;
        let mut exports = vec![];
        let mut start = None;
        let mut section = ExportSection::new();
        let mut serial = 0;
        let mut private = || loop {
            serial += 1;
            let name = format!("njs:{serial}");
            if module.get_export(&name).is_none() {
                break name;
            }
        };
        let parse_error = |e: wasmparser::BinaryReaderError| e.to_string();
        for part in Parser::new(0).parse_all(bytes) {
            match part.map_err(parse_error)? {
                Payload::ExportSection(s) => {
                    for item in s {
                        let item = item.map_err(parse_error)?;
                        let kind = match item.kind {
                            ExternalKind::Func => ExportKind::Func,
                            ExternalKind::Global => ExportKind::Global,
                            ExternalKind::Table => ExportKind::Table,
                            ExternalKind::Memory => ExportKind::Memory,
                            ExternalKind::Tag => ExportKind::Tag,
                        };
                        section.export(item.name, kind, item.index);
                        exports.push((item.name.to_owned(), item.index));
                    }
                }
                Payload::StartSection { func, .. } => {
                    let name = private();
                    section.export(&name, ExportKind::Func, func);
                    start = Some(name);
                }
                Payload::ElementSection(_)
                | Payload::CodeSectionStart { .. }
                | Payload::DataSection(_) => break,
                _ => {}
            }
        }
        let rewritten;
        let (module, bytes) = if start.is_none() {
            (module, bytes)
        } else {
            let mut out = wasm_encoder::Module::new();
            let mut pending = Some(section);
            for part in Parser::new(0).parse_all(bytes) {
                let Some((id, range)) = part.map_err(parse_error)?.as_section() else {
                    continue;
                };
                if (7..=12).contains(&id) {
                    if let Some(section) = pending.take() {
                        out.section(&section);
                    }
                    if matches!(id, 7 | 8) {
                        continue;
                    }
                }
                out.section(&RawSection {
                    id,
                    data: &bytes[range],
                });
            }
            if let Some(section) = pending {
                out.section(&section);
            }
            // Discard the original translation before compiling the new one.
            drop(module);
            rewritten = out.finish();
            let module = Module::new(&new_engine(), &rewritten).map_err(|e| e.to_string())?;
            (module, rewritten.as_slice())
        };
        let link_bytes = module
            .imports()
            .any(|item| !matches!(item.ty(), ExternType::Func(_)))
            .then(|| Arc::from(bytes));
        Ok((
            Self {
                module,
                start,
                link_bytes,
                linked: Arc::default(),
            },
            exports,
        ))
    }
}

pub(super) enum Plan {
    Interpreted(Compiled, Vec<(String, u32)>),
    Shared(shared::MemoryModule),
    Threaded(Box<threaded::Threaded>),
}
impl Plan {
    pub(super) fn compile(bytes: &[u8]) -> std::result::Result<Self, String> {
        Self::from_result(Module::new(&new_engine(), bytes), bytes)
    }
    fn from_result(
        result: std::result::Result<Module, wasmi::Error>,
        bytes: &[u8],
    ) -> std::result::Result<Self, String> {
        match result {
            Ok(module) => {
                let (module, exports) = Compiled::prepare(module, bytes)?;
                Ok(Self::Interpreted(module, exports))
            }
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
        let result = Plan::compile(&bytes).map(|plan| Compilation { plan, bytes });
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
            let result = Module::new_streaming(&new_engine(), &mut reader);
            if result.is_err() && shared::declares_shared(&reader.bytes) && !reader.eof {
                // The interpreter stops at the first shared declaration.
                if let Err(err) = io::copy(&mut reader, &mut io::sink()) {
                    let _ = reader.replies.try_send(Err(err.to_string()));
                    return;
                }
            }
            let bytes = reader.bytes;
            let result = Plan::from_result(result, &bytes).map(|plan| Compilation { plan, bytes });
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

#[cfg(test)]
mod tests {
    use super::*;

    fn compile(bytes: &[u8]) -> Compiled {
        let Plan::Interpreted(compiled, _) = Plan::compile(bytes).unwrap() else {
            panic!("expected an interpreted module")
        };
        compiled
    }

    #[test]
    fn compiled_code_lives_only_as_long_as_its_module_or_store() {
        // (module (func (export "f") (result i32) i32.const 42))
        let bytes = b"\0asm\x01\0\0\0\x01\x05\x01\x60\0\x01\x7f\x03\x02\x01\0\
                      \x07\x05\x01\x01f\0\0\x0a\x06\x01\x04\0\x41\x2a\x0b";
        let first = compile(bytes);
        let engine = first.module.engine().weak();
        let mut store = Store::new(first.module.engine(), ());
        store.set_fuel(1000).unwrap();
        let instance = Instance::new(&mut store, &first.module, &[]).unwrap();
        drop(first);
        for _ in 0..8 {
            let other = compile(bytes);
            let temporary = other.module.engine().weak();
            drop(other);
            assert!(temporary.upgrade().is_none());
        }
        let f = instance.get_typed_func::<(), i32>(&store, "f").unwrap();
        assert_eq!(f.call(&mut store, ()).unwrap(), 42);
        drop(store);
        assert!(engine.upgrade().is_none());
    }

    #[test]
    fn linked_code_is_reused_without_pinning_the_source_engine() {
        // (module (import "j" "t" (table 1 funcref)) (func) (start 0))
        let bytes = b"\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x02\x09\x01\x01j\x01t\x01\x70\0\x01\
                      \x03\x02\x01\0\x08\x01\0\x0a\x04\x01\x02\0\x0b";
        let compiled = compile(bytes);
        let source = compiled.module.engine().weak();
        let engine = new_engine();
        let linked = LinkedModules::default();
        for _ in 0..3 {
            let copy = compiled.for_store(&engine, &linked).unwrap();
            assert!(Engine::same(copy.engine(), &engine));
            assert!(copy.get_export(compiled.start.as_ref().unwrap()).is_some());
        }
        assert_eq!(linked.copies.lock().unwrap().len(), 1);
        drop(compiled);
        assert!(source.upgrade().is_none());
        let target = engine.weak();
        drop(engine);
        drop(linked);
        assert!(target.upgrade().is_none());
    }
}
