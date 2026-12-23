//! Compilation workers receive owned bytes only. A streaming worker acknowledges
//! each chunk when wasmi needs more input, so a pending body read neither
//! blocks QuickJS nor counts as an active compilation task.
use super::*;
use async_channel::{Receiver, Sender};
use rquickjs::Promise;
use std::io::{self, Read};

type Exports = Vec<(String, u32)>;

// Validation requires ref.func targets to be declared outside function
// bodies. Collect declarations in initializers, elements and exports without
// scanning the instruction stream or exposing internal names to JS.
fn declared_functions(
    expr: wasmparser::ConstExpr,
    indices: &mut std::collections::BTreeSet<u32>,
) -> wasmparser::Result<()> {
    for op in expr.get_operators_reader() {
        if let wasmparser::Operator::RefFunc { function_index } = op? {
            indices.insert(function_index);
        }
    }
    Ok(())
}

impl Compiled {
    // wasmi only exposes exported storage. Give private reference storage
    // internal names, and invoke start through the normal resumable call
    // path so its imports can reenter the store. The original, validated
    // binary remains authoritative for JS reflection and worker cloning.
    pub(super) fn prepare(
        module: Module,
        bytes: &[u8],
    ) -> std::result::Result<(Self, Exports), String> {
        use wasm_encoder::{ExportKind, ExportSection, RawSection};
        use wasmparser::{ExternalKind, TypeRef};
        let mut exports = vec![];
        let mut roots = vec![];
        let mut functions = vec![];
        let mut declared = std::collections::BTreeSet::new();
        let mut imported_functions = 0;
        let mut shared_functions = false;
        let mut imported_tables = vec![];
        let mut active_tables = vec![];
        let mut start = None;
        let mut globals = 0;
        let mut tables = 0;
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
                Payload::ImportSection(s) => {
                    for (index, item) in s.into_iter().enumerate() {
                        match item.map_err(parse_error)?.ty {
                            TypeRef::Func(_) => imported_functions += 1,
                            TypeRef::Global(g) => {
                                globals += 1;
                                shared_functions |=
                                    g.mutable && g.content_type == wasmparser::ValType::FUNCREF;
                            }
                            TypeRef::Table(t) => {
                                tables += 1;
                                shared_functions |= t.element_type.is_func_ref();
                                imported_tables.push(t.element_type.is_func_ref().then_some(index));
                            }
                            _ => {}
                        }
                    }
                }
                Payload::TableSection(s) => {
                    for t in s {
                        let table = t.map_err(parse_error)?;
                        if let wasmparser::TableInit::Expr(expr) = table.init {
                            declared_functions(expr, &mut declared).map_err(parse_error)?;
                        }
                        let ty = table.ty.element_type;
                        if ty.is_extern_ref() || ty.is_func_ref() {
                            let name = private();
                            section.export(&name, ExportKind::Table, tables);
                            roots.push(name);
                        }
                        tables += 1;
                    }
                }
                Payload::GlobalSection(s) => {
                    for g in s {
                        let global = g.map_err(parse_error)?;
                        let ty = global.ty;
                        if shared_functions && ty.content_type == wasmparser::ValType::FUNCREF {
                            declared_functions(global.init_expr, &mut declared)
                                .map_err(parse_error)?;
                        }
                        if ty.content_type == wasmparser::ValType::EXTERNREF
                            || (ty.mutable && ty.content_type == wasmparser::ValType::FUNCREF)
                        {
                            let name = private();
                            section.export(&name, ExportKind::Global, globals);
                            roots.push(name);
                        }
                        globals += 1;
                    }
                }
                Payload::ExportSection(s) => {
                    for item in s {
                        let item = item.map_err(parse_error)?;
                        let kind = match item.kind {
                            ExternalKind::Func => {
                                if shared_functions && item.index >= imported_functions {
                                    functions.push(item.name.to_owned());
                                }
                                ExportKind::Func
                            }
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
                Payload::ElementSection(s) if shared_functions => {
                    for segment in s {
                        use wasmparser::{ElementItems, ElementKind};
                        let segment = segment.map_err(parse_error)?;
                        if let ElementKind::Active { table_index, .. } = segment.kind {
                            if let Some(Some(index)) =
                                imported_tables.get(table_index.unwrap_or(0) as usize)
                            {
                                active_tables.push(*index);
                            }
                        }
                        if start.is_some() {
                            match segment.items {
                                ElementItems::Functions(items) => {
                                    for item in items {
                                        declared.insert(item.map_err(parse_error)?);
                                    }
                                }
                                ElementItems::Expressions(_, items) => {
                                    for item in items {
                                        declared_functions(
                                            item.map_err(parse_error)?,
                                            &mut declared,
                                        )
                                        .map_err(parse_error)?;
                                    }
                                }
                            }
                        }
                    }
                }
                Payload::CodeSectionStart { .. } | Payload::DataSection(_) => break,
                _ => {}
            }
        }
        active_tables.sort_unstable();
        active_tables.dedup();
        if start.is_some() && shared_functions {
            for index in declared {
                if index >= imported_functions {
                    let name = private();
                    section.export(&name, ExportKind::Func, index);
                    functions.push(name);
                }
            }
        }
        let module = if roots.is_empty() && start.is_none() {
            module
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
            Module::new(&ENGINE, &out.finish()).map_err(|e| e.to_string())?
        };
        Ok((
            Self {
                module,
                roots,
                start,
                functions,
                active_tables,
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
    pub(super) fn compile(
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
