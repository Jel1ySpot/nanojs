//! Private QuickJS bindings. Each connected group of instances owns a wasmi
//! store. JS owns the callbacks and can collect the entire group together.

mod memory;
mod shared;
mod threaded;
use rquickjs::{
    class::{Trace, Tracer},
    function::{FromParam, ParamRequirement, ParamsAccessor},
    Array, ArrayBuffer, BigInt, Class, Coerced, Ctx, Exception, Function, IntoJs, JsLifetime,
    Object, Result, TypedArray, Value,
};
use smallvec::SmallVec;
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
    config.wasm_memory64(true).consume_fuel(true);
    #[cfg(feature = "simd")]
    config.wasm_simd(true);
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
    Resume(ResumableCallHostTrap, Vals),
    // A re-exported host function has no guest frame to resume.
    Return(Vals),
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
pub mod compiler;
#[cfg(all(target_os = "linux", target_pointer_width = "64"))]
mod reservation;
#[cfg(feature = "wasi")]
pub mod wasi;

type Vals = SmallVec<[Val; 4]>;
#[derive(Clone)]
struct Start<'js> {
    callback: Function<'js>,
    owner: Object<'js>,
    memories: Vec<(usize, Memory)>,
}
struct Host<'js> {
    views: Vec<memory::View<'js>>,
    interrupt: fn(&Ctx) -> bool,
    limits: StoreLimits,
    start: Option<Start<'js>>,
    error: Option<rquickjs::Error>,
    pending: Option<(usize, Vals)>,
}
#[rquickjs::class]
struct Machine<'js> {
    store: Store<Host<'js>>,
    items: Vec<Extern>,
    functions: HashMap<u64, usize>,
}
impl<'js> Trace<'js> for Machine<'js> {
    fn trace<'a>(&self, t: Tracer<'a, 'js>) {
        if let Some(start) = &self.store.data().start {
            start.callback.trace(t);
            start.owner.trace(t);
        }
        for view in &self.store.data().views {
            view.buffer.trace(t)
        }
    }
}
// Both the start callback and live ArrayBuffer views are traced above.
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
fn validate<'js>(ctx: Ctx<'js>, data: TypedArray<'js, u8>, shared: bool) -> Result<bool> {
    // Validation only borrows the bytes and makes no JS calls.
    let bytes =
        unsafe { data.as_bytes() }.ok_or_else(|| Exception::throw_type(&ctx, "Detached buffer"))?;
    Ok(Module::validate(&ENGINE, bytes).is_ok()
        || (shared
            && (shared::MemoryModule::parse(bytes).is_some()
                || threaded::Threaded::compile(bytes).is_some())))
}
fn compile<'js>(ctx: Ctx<'js>, bytes: TypedArray<'js, u8>) -> Result<Object<'js>> {
    // No JS calls while accessing the backing store.
    let bytes = unsafe { bytes.as_bytes() }
        .ok_or_else(|| Exception::throw_type(&ctx, "Detached buffer"))?;
    compiler::Plan::compile(Module::new(&ENGINE, bytes), bytes)
        .map_err(|e| error(&ctx, e))?
        .describe(ctx)
}
fn export_indices(bytes: &[u8]) -> wasmparser::Result<Vec<(String, u32)>> {
    // wasmi exposes exports in map order. Preserve declaration order and
    // indices for aliases (including re-exported imports).
    let mut exports = vec![];
    for part in Parser::new(0).parse_all(bytes) {
        if let Payload::ExportSection(section) = part? {
            for item in section {
                let item = item?;
                exports.push((item.name.to_owned(), item.index));
            }
            break;
        }
    }
    Ok(exports)
}
fn describe_module(ctx: Ctx, module: Module, exports: Vec<(String, u32)>) -> Result<Object> {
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
            obj.set("params", f.params().len())?;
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

// Borrow the call's positional arguments through rquickjs. Common signatures
// fit on the stack on both sides of the conversion.
struct Arguments<'js>(SmallVec<[Value<'js>; 4]>);
impl<'js> FromParam<'js> for Arguments<'js> {
    fn param_requirement() -> ParamRequirement {
        ParamRequirement::any()
    }
    fn from_param<'a>(params: &mut ParamsAccessor<'a, 'js>) -> Result<Self> {
        Ok(Self((0..params.len()).map(|_| params.arg()).collect()))
    }
}
impl Arguments<'_> {
    fn convert(&self, ctx: &Ctx, types: &[ValType]) -> Result<Vals> {
        types
            .iter()
            .enumerate()
            .map(|(i, t)| match self.0.get(i) {
                Some(v) => read(v, *t),
                None => read(&Value::new_undefined(ctx.clone()), *t),
            })
            .collect()
    }
}

fn read(v: &Value, t: ValType) -> Result<Val> {
    Ok(match t {
        ValType::I32 => Val::I32(v.get::<Coerced<i32>>()?.0),
        ValType::I64 => Val::I64(v.get::<BigInt>()?.to_i64()?),
        ValType::F32 => Val::F32((v.get::<Coerced<f64>>()?.0 as f32).into()),
        ValType::F64 => Val::F64(v.get::<Coerced<f64>>()?.0.into()),
        _ => {
            return Err(Exception::throw_type(
                v.ctx(),
                "Unsupported Wasm value type",
            ))
        }
    })
}

fn scalar<'js>(ctx: &Ctx<'js>, v: &Val) -> Result<Value<'js>> {
    match v {
        Val::I32(x) => x.into_js(ctx),
        Val::I64(x) => Value::new_big_int(ctx.clone(), *x),
        Val::F32(x) => f32::from(*x).into_js(ctx),
        Val::F64(x) => f64::from(*x).into_js(ctx),
        _ => Err(Exception::throw_type(ctx, "Unsupported Wasm value type")),
    }
}
fn values<'js>(ctx: &Ctx<'js>, vals: &[Val]) -> Result<Array<'js>> {
    let out = Array::new(ctx.clone())?;
    for (i, v) in vals.iter().enumerate() {
        out.set(i, scalar(ctx, v)?)?;
    }
    Ok(out)
}
fn returned<'js>(ctx: &Ctx<'js>, vals: &[Val]) -> Result<Value<'js>> {
    match vals {
        [] => Ok(Value::new_undefined(ctx.clone())),
        [v] => scalar(ctx, v),
        _ => values(ctx, vals).map(Array::into_value),
    }
}

fn create<'js>(ctx: Ctx<'js>, interrupt: fn(&Ctx) -> bool) -> Result<Class<'js, Machine<'js>>> {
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
            views: vec![],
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
                    b.memory64(desc.get("is64")?)
                        .min(desc.get("initial")?)
                        .max(desc.get("maximum")?);
                    b.build()
                }
                .map_err(|e| error(&ctx, e))?,
            )
            .map_err(|e| error(&ctx, e))?
            .into(),
            "table" => Table::new(
                &mut self.store,
                if desc.get("is64")? {
                    TableType::new64(ValType::FuncRef, desc.get("initial")?, desc.get("maximum")?)
                } else {
                    TableType::new(ValType::FuncRef, desc.get("initial")?, desc.get("maximum")?)
                },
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
                let val = read(&desc.get("initial")?, ty)?;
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
        this: rquickjs::function::This<Object<'js>>,
        module: Class<'js, Compiled>,
        ids: Vec<usize>,
        names: Vec<String>,
        start: Function<'js>,
    ) -> Result<Vec<usize>> {
        let module = &module.borrow().module;
        let mut linker = Linker::new(&ENGINE);
        let mut memories = Vec::new();
        for (item, id) in module.imports().zip(ids) {
            if matches!(item.ty(), ExternType::Memory(_)) {
                let memory = self
                    .items
                    .get(id)
                    .and_then(|v| v.into_memory())
                    .ok_or_else(|| error(&ctx, "missing memory"))?;
                memories.push((id, memory));
            }
            if linker
                .get(&self.store, item.module(), item.name())
                .is_some()
            {
                continue;
            }
            let value = if let ExternType::Func(ty) = item.ty() {
                let results = ty.results().to_vec();
                Func::new(&mut self.store, ty.clone(), move |mut caller, args, out| {
                    // A synchronous start callback cannot reborrow Machine. Supply
                    // its imported memory views directly from the live Caller.
                    if let Some(start) = caller.data().start.clone() {
                        memory::invalidate(&mut caller, None);
                        let invoke = || -> Result<()> {
                            let f = start.callback;
                            let mut buffers = Vec::with_capacity(start.memories.len());
                            for (slot, memory) in start.memories {
                                buffers.push(memory::view(
                                    &mut caller,
                                    start.owner.as_value(),
                                    slot,
                                    memory,
                                    None,
                                )?);
                            }
                            let returned: Array = f.call((id, values(f.ctx(), args)?, buffers))?;
                            for (i, t) in results.iter().enumerate() {
                                out[i] = read(&returned.get(i)?, *t)?;
                            }
                            Ok(())
                        };
                        return invoke().map_err(|e| {
                            caller.data_mut().error = Some(e);
                            wasmi::Error::new("start import failed")
                        });
                    }
                    // Ordinary calls release the store and resume after JS returns.
                    caller.data_mut().pending = Some((id, args.iter().cloned().collect()));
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
        self.store.data_mut().start = Some(Start {
            callback: start,
            owner: this.0,
            memories,
        });
        let result = pre.start(&mut self.store);
        memory::invalidate(&mut self.store, None);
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
            Extern::Memory(m) => obj.set("is64", m.ty(&self.store).is_64())?,
            Extern::Table(t) => obj.set("is64", t.ty(&self.store).is_64())?,
        }
        Ok(obj)
    }

    fn run(
        &mut self,
        ctx: Ctx<'js>,
        id: usize,
        pause: Option<Class<'js, Pause>>,
        args: Arguments<'js>,
    ) -> Result<Value<'js>> {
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
                Continuation::Return(mut out) => {
                    for (i, v) in out.iter_mut().enumerate() {
                        let arg = args.0.get(i).ok_or_else(|| {
                            Exception::throw_type(&ctx, "Missing WebAssembly result")
                        })?;
                        *v = read(arg, v.ty())?;
                    }
                    return returned(&ctx, &out);
                }
            };
            let ty = trap.host_func().ty(&self.store);
            let input = args.convert(&ctx, ty.results())?;
            (trap.resume(&mut self.store, &input, &mut out), out)
        } else {
            let func = self
                .items
                .get(id)
                .and_then(|v| v.into_func())
                .ok_or_else(|| error(&ctx, "missing function"))?;
            let ty = func.ty(&self.store);
            #[cfg(feature = "simd")]
            if ty.results().contains(&ValType::V128) {
                return Err(Exception::throw_type(
                    &ctx,
                    "Cannot return v128 to JavaScript",
                ));
            }
            let input = args.convert(&ctx, ty.params())?;
            let mut out = ty
                .results()
                .iter()
                .copied()
                .map(Val::default)
                .collect::<Vals>();
            (func.call_resumable(&mut self.store, &input, &mut out), out)
        };
        memory::invalidate(&mut self.store, None);
        while let Ok(ResumableCall::OutOfFuel(call)) = result {
            if (self.store.data().interrupt)(&ctx) {
                return Err(Exception::throw_internal(&ctx, "interrupted"));
            }
            self.store
                .set_fuel(QUANTUM.max(call.required_fuel()))
                .map_err(|e| error(&ctx, e))?;
            result = call.resume(&mut self.store, &mut out);
            memory::invalidate(&mut self.store, None);
        }
        let continuation = match result {
            Ok(ResumableCall::Finished) => return returned(&ctx, &out),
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
        let pause = Class::instance(
            ctx.clone(),
            Pause {
                state: Some(continuation),
            },
        )?;
        pause.set("callback", id)?;
        pause.set("args", returned(&ctx, &input)?)?;
        Ok(pause.into_value())
    }

    fn grow(&mut self, ctx: Ctx<'js>, id: usize, n: u32) -> Result<u32> {
        match self.items.get(id) {
            Some(Extern::Memory(m)) => {
                let old = m
                    .grow(&mut self.store, n.into())
                    .map_err(|e| Exception::throw_range(&ctx, &e.to_string()))?;
                memory::invalidate(&mut self.store, Some(id));
                Ok(old as u32)
            }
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
            Some(Extern::Global(g)) => scalar(&ctx, &g.get(&self.store)),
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
                let val = read(&args.get(0)?, g.ty(&self.store).content())?;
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

pub fn bindings<'js>(
    ctx: &Ctx<'js>,
    interrupt: fn(&Ctx) -> bool,
    schedule: compiler::Schedule,
) -> Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    compiler::install(ctx, &obj, schedule)?;
    obj.set("validate", Function::new(ctx.clone(), validate)?)?;
    obj.set("compile", Function::new(ctx.clone(), compile)?)?;
    obj.set("buffer", Function::new(ctx.clone(), memory::buffer)?)?;
    #[cfg(all(target_os = "linux", target_pointer_width = "64"))]
    obj.set("reserve", Function::new(ctx.clone(), reservation::reserve)?)?;
    obj.set(
        "standalone",
        Function::new(ctx.clone(), memory::standalone)?,
    )?;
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
