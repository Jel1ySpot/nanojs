//! Private QuickJS bindings. Each connected group of instances owns a wasmi
//! store. JS owns the callbacks and can collect the entire group together.

use rquickjs::{
    class::{Trace, Tracer},
    Array, ArrayBuffer, BigInt, Class, Coerced, Ctx, Exception, Function, IntoJs, JsLifetime,
    Object, Result, TypedArray, Value,
};
use std::{collections::HashMap, sync::LazyLock};
use wasmi::{
    core::{UntypedVal, ValType},
    Engine, Extern, ExternType, Func, FuncRef, Global, Linker, Memory, MemoryType, Module,
    Mutability, ResumableCall, ResumableCallHostTrap, Store, StoreLimits, StoreLimitsBuilder,
    Table, TableType, Val,
};
use wasmparser::{Parser, Payload};

static ENGINE: LazyLock<Engine> = LazyLock::new(|| {
    let mut config = wasmi::Config::default();
    config.wasm_memory64(false).consume_fuel(true);
    Engine::new(&config)
});

#[rquickjs::class]
struct Compiled {
    module: Module,
}
#[rquickjs::class]
struct Pause {
    state: Option<Continuation>,
}

enum Continuation {
    Resume(ResumableCallHostTrap, Vec<Val>),
    // A re-exported host function has no guest frame to resume.
    Return(Vec<Val>),
}

macro_rules! native_class {
    ($name:ident) => {
        impl<'js> Trace<'js> for $name {
            fn trace<'a>(&self, _: Tracer<'a, 'js>) {}
        }
        // These handles contain only Rust-owned data.
        unsafe impl<'js> JsLifetime<'js> for $name {
            type Changed<'to> = $name;
        }
    };
}
native_class!(Compiled);
native_class!(Pause);
#[cfg(feature = "wasi")]
pub mod wasi;

struct Host<'js> {
    interrupt: fn() -> bool,
    limits: StoreLimits,
    start: Option<Function<'js>>,
    error: Option<rquickjs::Error>,
    pending: Option<(usize, Vec<Val>)>,
}
#[rquickjs::class]
struct Machine<'js> {
    store: Store<Host<'js>>,
    items: Vec<Extern>,
    functions: HashMap<u64, usize>,
}
impl<'js> Trace<'js> for Machine<'js> {
    fn trace<'a>(&self, t: Tracer<'a, 'js>) {
        self.store.data().start.trace(t)
    }
}
// The only JS reference in the store is the traced start callback.
unsafe impl<'js> JsLifetime<'js> for Machine<'js> {
    type Changed<'to> = Machine<'to>;
}

fn error(ctx: &Ctx, e: impl std::fmt::Display) -> rquickjs::Error {
    Exception::throw_message(ctx, &e.to_string())
}

fn kind(ty: &ExternType) -> &'static str {
    match ty {
        ExternType::Func(_) => "function",
        ExternType::Global(_) => "global",
        ExternType::Memory(_) => "memory",
        ExternType::Table(_) => "table",
    }
}
fn type_name(t: ValType) -> &'static str {
    match t {
        ValType::I32 => "i32",
        ValType::I64 => "i64",
        ValType::F32 => "f32",
        ValType::F64 => "f64",
        ValType::FuncRef => "anyfunc",
        ValType::ExternRef => "externref",
        ValType::V128 => "v128",
    }
}
fn compile<'js>(ctx: Ctx<'js>, bytes: TypedArray<'js, u8>) -> Result<Object<'js>> {
    // No JS calls while accessing the backing store.
    let bytes = unsafe { bytes.as_bytes() }
        .ok_or_else(|| Exception::throw_type(&ctx, "Detached buffer"))?;
    let module = Module::new(&ENGINE, bytes).map_err(|e| error(&ctx, e))?;
    // wasmi exposes exports in map order. Preserve declaration order and
    // indices for aliases (including re-exported imports).
    let mut exports = vec![];
    for part in Parser::new(0).parse_all(bytes) {
        if let Payload::ExportSection(section) = part.map_err(|e| error(&ctx, e))? {
            for item in section {
                let item = item.map_err(|e| error(&ctx, e))?;
                exports.push((item.name.to_owned(), item.index));
            }
        }
    }
    let info = Object::new(ctx.clone())?;
    let inputs = Array::new(ctx.clone())?;
    for (index, item) in module.imports().enumerate() {
        let obj = Object::new(ctx.clone())?;
        obj.set("module", item.module())?;
        obj.set("name", item.name())?;
        obj.set("kind", kind(item.ty()))?;
        if let ExternType::Global(g) = item.ty() {
            obj.set("value", type_name(g.content()))?;
            obj.set("mutable", g.mutability() == Mutability::Var)?;
        }
        if let ExternType::Func(f) = item.ty() {
            obj.set("results", f.results().len())?;
        }
        inputs.set(index, obj)?;
    }
    let outputs = Array::new(ctx.clone())?;
    for (n, (name, index)) in exports.iter().enumerate() {
        let obj = Object::new(ctx.clone())?;
        let ty = module
            .get_export(name)
            .ok_or_else(|| error(&ctx, "unknown export"))?;
        obj.set("name", name.as_str())?;
        obj.set("index", *index)?;
        obj.set("kind", kind(&ty))?;
        outputs.set(n, obj)?;
    }
    info.set("imports", inputs)?;
    info.set("exports", outputs)?;
    info.set("module", Class::instance(ctx, Compiled { module })?)?;
    Ok(info)
}

fn sections<'js>(
    ctx: Ctx<'js>,
    module: Class<'js, Compiled>,
    name: String,
) -> Result<Vec<ArrayBuffer<'js>>> {
    module
        .borrow()
        .module
        .custom_sections()
        .filter(|s| s.name() == name)
        .map(|s| ArrayBuffer::new_copy(ctx.clone(), s.data()))
        .collect()
}

fn read(args: &Array, i: usize, t: ValType) -> Result<Val> {
    Ok(match t {
        ValType::I32 => Val::I32(args.get::<Coerced<i32>>(i)?.0),
        ValType::I64 => Val::I64(args.get::<BigInt>(i)?.to_i64()?),
        ValType::F32 => Val::F32((args.get::<Coerced<f64>>(i)?.0 as f32).into()),
        ValType::F64 => Val::F64(args.get::<Coerced<f64>>(i)?.0.into()),
        _ => {
            return Err(Exception::throw_type(
                args.ctx(),
                "Unsupported Wasm value type",
            ))
        }
    })
}
fn values<'js>(ctx: &Ctx<'js>, vals: &[Val]) -> Result<Array<'js>> {
    let out = Array::new(ctx.clone())?;
    for (i, v) in vals.iter().enumerate() {
        match v {
            Val::I32(x) => out.set(i, *x)?,
            Val::I64(x) => out.set(i, BigInt::from_i64(ctx.clone(), *x)?)?,
            Val::F32(x) => out.set(i, f32::from(*x))?,
            Val::F64(x) => out.set(i, f64::from(*x))?,
            _ => return Err(Exception::throw_type(ctx, "Unsupported Wasm value type")),
        }
    }
    Ok(out)
}

fn create<'js>(ctx: Ctx<'js>, interrupt: fn() -> bool) -> Result<Class<'js, Machine<'js>>> {
    let limits = StoreLimitsBuilder::new()
        .memory_size(256 * 1024 * 1024)
        .table_elements(1_000_000)
        .build();
    let mut store = Store::new(
        &ENGINE,
        Host {
            interrupt,
            limits,
            start: None,
            error: None,
            pending: None,
        },
    );
    store.limiter(|h| &mut h.limits);
    Class::instance(
        ctx,
        Machine {
            store,
            items: vec![],
            functions: HashMap::new(),
        },
    )
}

impl Machine<'_> {
    // Intern functions so repeated table reads and aliases have stable identity.
    fn intern(&mut self, value: Extern) -> usize {
        if let Extern::Func(f) = value {
            let key = u64::from(UntypedVal::from(FuncRef::from(f)));
            if let Some(id) = self.functions.get(&key) {
                return *id;
            }
            self.functions.insert(key, self.items.len());
        }
        self.items.push(value);
        self.items.len() - 1
    }
}

#[rquickjs::methods]
impl<'js> Machine<'js> {
    fn resource(&mut self, ctx: Ctx<'js>, desc: Object<'js>) -> Result<usize> {
        let item = match desc.get::<_, String>("kind")?.as_str() {
            "memory" => Memory::new(
                &mut self.store,
                {
                    let mut b = MemoryType::builder();
                    b.min(desc.get("initial")?).max(desc.get("maximum")?);
                    b.build()
                }
                .map_err(|e| error(&ctx, e))?,
            )
            .map_err(|e| error(&ctx, e))?
            .into(),
            "table" => Table::new(
                &mut self.store,
                TableType::new(ValType::FuncRef, desc.get("initial")?, desc.get("maximum")?),
                Val::FuncRef(FuncRef::null()),
            )
            .map_err(|e| error(&ctx, e))?
            .into(),
            _ => {
                let ty = match desc.get::<_, String>("value")?.as_str() {
                    "i32" => ValType::I32,
                    "i64" => ValType::I64,
                    "f32" => ValType::F32,
                    "f64" => ValType::F64,
                    _ => return Err(Exception::throw_type(&ctx, "Invalid global type")),
                };
                let val = read(&desc.get("initial")?, 0, ty)?;
                Global::new(
                    &mut self.store,
                    val,
                    if desc.get("mutable")? {
                        Mutability::Var
                    } else {
                        Mutability::Const
                    },
                )
                .into()
            }
        };
        self.items.push(item);
        Ok(self.items.len() - 1)
    }

    fn link(
        &mut self,
        ctx: Ctx<'js>,
        module: Class<'js, Compiled>,
        ids: Vec<usize>,
        names: Vec<String>,
        start: Function<'js>,
    ) -> Result<Vec<usize>> {
        let module = &module.borrow().module;
        let mut linker = Linker::new(&ENGINE);
        for (item, id) in module.imports().zip(ids) {
            if linker
                .get(&self.store, item.module(), item.name())
                .is_some()
            {
                continue;
            }
            let value = if let ExternType::Func(ty) = item.ty() {
                let results = ty.results().to_vec();
                Func::new(&mut self.store, ty.clone(), move |mut caller, args, out| {
                    let host = caller.data_mut();
                    // Start sections are synchronous. Ordinary calls unwind to
                    // JS with a continuation, releasing the store for reentry.
                    if let Some(f) = &host.start {
                        let mut invoke = || -> Result<()> {
                            let returned: Array = f.call((id, values(f.ctx(), args)?))?;
                            for (i, t) in results.iter().enumerate() {
                                out[i] = read(&returned, i, *t)?;
                            }
                            Ok(())
                        };
                        return invoke().map_err(|e| {
                            host.error = Some(e);
                            wasmi::Error::new("start import failed")
                        });
                    }
                    host.pending = Some((id, args.to_vec()));
                    Err(wasmi::Error::new("JS import"))
                })
                .into()
            } else {
                *self
                    .items
                    .get(id)
                    .ok_or_else(|| error(&ctx, "invalid import"))?
            };
            linker
                .define(item.module(), item.name(), value)
                .map_err(|e| error(&ctx, e))?;
        }
        let pre = linker
            .instantiate(&mut self.store, module)
            .map_err(|e| error(&ctx, e))?;
        // wasmi runs the start section synchronously, without a continuation.
        self.store
            .set_fuel(100_000_000)
            .map_err(|e| error(&ctx, e))?;
        self.store.data_mut().start = Some(start);
        let result = pre.start(&mut self.store);
        self.store.data_mut().start = None;
        if let Some(e) = self.store.data_mut().error.take() {
            return Err(e);
        }
        let instance = match result {
            Ok(instance) => instance,
            Err(e) => {
                let exception = Exception::from_message(ctx.clone(), &e.to_string())?;
                exception.as_object().set("name", "RuntimeError")?;
                return Err(exception.throw());
            }
        };
        let mut ids = vec![];
        for name in names {
            let value = instance
                .get_export(&self.store, &name)
                .ok_or_else(|| error(&ctx, "missing export"))?;
            ids.push(self.intern(value));
        }
        Ok(ids)
    }

    fn describe(&self, ctx: Ctx<'js>, id: usize) -> Result<Object<'js>> {
        let item = self
            .items
            .get(id)
            .ok_or_else(|| error(&ctx, "missing item"))?;
        let obj = Object::new(ctx.clone())?;
        match item {
            Extern::Func(f) => {
                obj.set("length", f.ty(&self.store).params().len())?;
            }
            Extern::Global(g) => {
                obj.set("mutable", g.ty(&self.store).mutability() == Mutability::Var)?;
            }
            Extern::Table(t) if t.ty(&self.store).element() != ValType::FuncRef => {
                return Err(error(&ctx, "Unsupported table element"))
            }
            _ => {}
        }
        Ok(obj)
    }

    fn run(
        &mut self,
        ctx: Ctx<'js>,
        id: usize,
        args: Array<'js>,
        pause: Option<Class<'js, Pause>>,
    ) -> Result<Object<'js>> {
        // Periodically check VM deadlines and Worker.terminate() even during
        // a tight guest loop. There is no total fuel budget on exported calls.
        const QUANTUM: u64 = 1_000_000;
        self.store.set_fuel(QUANTUM).map_err(|e| error(&ctx, e))?;
        let (mut result, mut out) = if let Some(p) = pause {
            let continuation = p
                .borrow_mut()
                .state
                .take()
                .ok_or_else(|| error(&ctx, "Already resumed"))?;
            let (trap, mut out) = match continuation {
                Continuation::Resume(trap, out) => (trap, out),
                Continuation::Return(out) => {
                    let converted = out
                        .iter()
                        .enumerate()
                        .map(|(i, v)| read(&args, i, v.ty()))
                        .collect::<Result<Vec<_>>>()?;
                    let obj = Object::new(ctx.clone())?;
                    obj.set("values", values(&ctx, &converted)?)?;
                    return Ok(obj);
                }
            };
            let ty = trap.host_func().ty(&self.store);
            let input = ty
                .results()
                .iter()
                .enumerate()
                .map(|(i, t)| read(&args, i, *t))
                .collect::<Result<Vec<_>>>()?;
            (trap.resume(&mut self.store, &input, &mut out), out)
        } else {
            let func = self
                .items
                .get(id)
                .and_then(|v| v.into_func())
                .ok_or_else(|| error(&ctx, "missing function"))?;
            let ty = func.ty(&self.store);
            let input = ty
                .params()
                .iter()
                .enumerate()
                .map(|(i, t)| read(&args, i, *t))
                .collect::<Result<Vec<_>>>()?;
            let mut out = ty
                .results()
                .iter()
                .copied()
                .map(Val::default)
                .collect::<Vec<_>>();
            (func.call_resumable(&mut self.store, &input, &mut out), out)
        };
        let obj = Object::new(ctx.clone())?;
        while let Ok(ResumableCall::OutOfFuel(call)) = result {
            if (self.store.data().interrupt)() {
                return Err(Exception::throw_internal(&ctx, "interrupted"));
            }
            self.store
                .set_fuel(QUANTUM.max(call.required_fuel()))
                .map_err(|e| error(&ctx, e))?;
            result = call.resume(&mut self.store, &mut out);
        }
        let continuation = match result {
            Ok(ResumableCall::Finished) => {
                obj.set("values", values(&ctx, &out)?)?;
                return Ok(obj);
            }
            Ok(ResumableCall::HostTrap(trap)) => Continuation::Resume(trap, out),
            Err(_) if self.store.data().pending.is_some() => Continuation::Return(out),
            Err(e) => return Err(error(&ctx, e)),
            Ok(ResumableCall::OutOfFuel(_)) => {
                return Err(error(&ctx, "Wasm execution exhausted fuel"))
            }
        };
        let (id, input) = self
            .store
            .data_mut()
            .pending
            .take()
            .ok_or_else(|| error(&ctx, "Missing Wasm callback"))?;
        obj.set("callback", id)?;
        obj.set("values", values(&ctx, &input)?)?;
        obj.set(
            "pause",
            Class::instance(
                ctx,
                Pause {
                    state: Some(continuation),
                },
            )?,
        )?;
        Ok(obj)
    }

    fn buffer(
        &self,
        ctx: Ctx<'js>,
        id: usize,
        buffer: Option<ArrayBuffer<'js>>,
    ) -> Result<ArrayBuffer<'js>> {
        let memory = self
            .items
            .get(id)
            .and_then(|v| v.into_memory())
            .ok_or_else(|| error(&ctx, "missing memory"))?;
        let data = memory.data(&self.store);
        if let Some(mut buf) = buffer {
            if let Some(mut raw) = buf.as_raw() {
                if raw.len() == data.len() {
                    // A private fixed-size buffer. No JS runs while writing.
                    unsafe { raw.as_mut().copy_from_slice(data) };
                    return Ok(buf);
                }
                buf.detach();
            }
        }
        ArrayBuffer::new_copy(ctx, data)
    }
    fn write(&mut self, ctx: Ctx<'js>, id: usize, buffer: ArrayBuffer<'js>) -> Result<()> {
        let m = self
            .items
            .get(id)
            .and_then(|v| v.into_memory())
            .ok_or_else(|| error(&ctx, "missing memory"))?;
        // No JS runs during the copy.
        let data =
            unsafe { buffer.as_bytes() }.ok_or_else(|| error(&ctx, "Detached Wasm memory"))?;
        m.write(&mut self.store, 0, data)
            .map_err(|e| error(&ctx, e))
    }
    fn grow(&mut self, ctx: Ctx<'js>, id: usize, n: u32) -> Result<u32> {
        match self.items.get(id) {
            Some(Extern::Memory(m)) => m
                .grow(&mut self.store, n.into())
                .map_err(|e| Exception::throw_range(&ctx, &e.to_string()))
                .map(|v| v as u32),
            Some(Extern::Table(t)) => t
                .grow(&mut self.store, n.into(), Val::FuncRef(FuncRef::null()))
                .map_err(|e| Exception::throw_range(&ctx, &e.to_string()))
                .map(|v| v as u32),
            _ => Err(error(&ctx, "cannot grow")),
        }
    }
    fn size(&self, ctx: Ctx<'js>, id: usize) -> Result<u32> {
        let t = self
            .items
            .get(id)
            .and_then(|v| v.into_table())
            .ok_or_else(|| error(&ctx, "missing table"))?;
        Ok(t.size(&self.store) as u32)
    }
    fn get(&mut self, ctx: Ctx<'js>, id: usize, index: u32) -> Result<Value<'js>> {
        match self.items.get(id) {
            Some(Extern::Global(g)) => values(&ctx, &[g.get(&self.store)])?.get(0),
            Some(Extern::Table(t)) => {
                let val = t
                    .get(&self.store, index.into())
                    .ok_or_else(|| Exception::throw_range(&ctx, "Table index out of bounds"))?;
                if let Some(func) = val.funcref().and_then(FuncRef::func) {
                    self.intern((*func).into()).into_js(&ctx)
                } else {
                    Ok(Value::new_null(ctx))
                }
            }
            _ => Err(error(&ctx, "cannot read")),
        }
    }
    fn set(&mut self, ctx: Ctx<'js>, id: usize, index: u32, args: Array<'js>) -> Result<()> {
        match self.items.get(id) {
            Some(Extern::Global(g)) => {
                let val = read(&args, 0, g.ty(&self.store).content())?;
                g.set(&mut self.store, val)
                    .map_err(|e| Exception::throw_type(&ctx, &e.to_string()))
            }
            Some(Extern::Table(t)) => {
                let f = match args.get::<Option<usize>>(0)? {
                    Some(id) => Some(
                        self.items
                            .get(id)
                            .and_then(|v| v.into_func())
                            .ok_or_else(|| error(&ctx, "missing function"))?,
                    ),
                    None => None,
                };
                t.set(&mut self.store, index.into(), Val::FuncRef(FuncRef::new(f)))
                    .map_err(|e| Exception::throw_range(&ctx, &e.to_string()))
            }
            _ => Err(error(&ctx, "cannot write")),
        }
    }
}

pub fn bindings<'js>(ctx: &Ctx<'js>, interrupt: fn() -> bool) -> Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    obj.set("compile", Function::new(ctx.clone(), compile)?)?;
    obj.set("sections", Function::new(ctx.clone(), sections)?)?;
    obj.set(
        "create",
        Function::new(ctx.clone(), move |ctx| create(ctx, interrupt))?,
    )?;
    obj.set(
        "detach",
        Function::new(ctx.clone(), |mut buf: ArrayBuffer| buf.detach())?,
    )?;
    Ok(obj)
}
