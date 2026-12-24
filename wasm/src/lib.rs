//! Private QuickJS bindings. Each connected group of instances owns a wasmi
//! store. JS owns the callbacks and can collect the entire group together.

mod externref;
mod memory;
mod shared;
mod threaded;
#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod trim;
use externref::Root;
use rquickjs::{
    class::{Trace, Tracer},
    function::{FromParam, ParamRequirement, ParamsAccessor},
    Array, ArrayBuffer, BigInt, Class, Coerced, Ctx, Exception, Function, IntoJs, JsLifetime,
    Object, Result, TypedArray, Value,
};
use smallvec::SmallVec;
use std::{
    collections::HashMap,
    rc::Rc,
    sync::{Arc, Mutex, Weak},
};
use wasmi::{
    core::{UntypedVal, ValType},
    Engine, Extern, ExternType, Func, FuncRef, Global, Instance, Memory, MemoryType, Module,
    Mutability, ResumableCall, ResumableCallHostTrap, Store, StoreAllocations, StoreLimits,
    StoreLimitsBuilder, Table, TableType, Val,
};
use wasmparser::{Parser, Payload};

// wasmi's code map is append-only. Give each compilation its own lifetime,
// including unsuccessful and abandoned streaming compilations.
fn new_engine() -> Engine {
    let mut config = wasmi::Config::default();
    config.wasm_memory64(true).consume_fuel(true);
    #[cfg(feature = "simd")]
    config.wasm_simd(true);
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    config.on_code_release(trim::released);
    Engine::new(&config)
}

// A resource can connect independently compiled modules to the same store.
// Reuse translations across all stores sharing the first module's engine.
#[derive(Default)]
struct LinkedModules {
    copies: Mutex<HashMap<Arc<[u8]>, (Weak<LinkedModules>, Module)>>,
}

#[rquickjs::class]
struct Compiled {
    module: Module,
    start: Option<String>,
    link_bytes: Option<Arc<[u8]>>,
    linked: Arc<LinkedModules>,
}
#[rquickjs::class]
struct Pause {
    state: Option<(Continuation, Rc<u64>)>,
    start_fuel: Option<u64>,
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

// One attempt may reenter JS and instantiate another module during start.
// Its root range ends before the first guest instruction runs.
#[rquickjs::class]
struct Attempt {
    first: usize,
    end: Option<usize>,
    private_items: Vec<usize>,
    failed: externref::Failed,
}
native_class!(Attempt);

// The JS function's WeakMap entry holds this lease. Reclamation never
// relies on JS enumeration or the scheduling of finalization callbacks.
#[rquickjs::class]
struct FunctionLease {
    _live: Rc<()>,
}
native_class!(FunctionLease);

fn func_key(func: Func) -> u64 {
    u64::from(UntypedVal::from(FuncRef::from(func)))
}
pub mod compiler;
#[cfg(all(target_os = "linux", target_pointer_width = "64"))]
mod reservation;
#[cfg(feature = "wasi")]
pub mod wasi;

type Vals = SmallVec<[Val; 4]>;
struct Host<'js> {
    views: Vec<memory::View<'js>>,
    interrupt: fn(&Ctx) -> bool,
    limits: StoreLimits,
    pending: Option<(usize, Vals)>,
}
#[rquickjs::class]
struct Machine<'js> {
    store: Store<Host<'js>>,
    linked: Arc<LinkedModules>,
    items: slab::Slab<Extern>,
    functions: HashMap<u64, (usize, std::rc::Weak<()>)>,
    refs: externref::References<'js>,
}
impl<'js> Trace<'js> for Machine<'js> {
    fn trace<'a>(&self, t: Tracer<'a, 'js>) {
        self.refs.trace(t);
        for view in &self.store.data().views {
            view.buffer.trace(t)
        }
    }
}
// Both external references and live ArrayBuffer views are traced above.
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
    Ok(Module::validate(&new_engine(), bytes).is_ok()
        || (shared
            && (shared::MemoryModule::parse(bytes).is_some()
                || threaded::Threaded::compile(bytes).is_some())))
}
fn compile<'js>(ctx: Ctx<'js>, bytes: TypedArray<'js, u8>) -> Result<Object<'js>> {
    // No JS calls while accessing the backing store.
    let bytes = unsafe { bytes.as_bytes() }
        .ok_or_else(|| Exception::throw_type(&ctx, "Detached buffer"))?;
    compiler::Plan::compile(bytes)
        .map_err(|e| error(&ctx, e))?
        .describe(ctx)
}
fn describe_module(ctx: Ctx, compiled: Compiled, exports: Vec<(String, u32)>) -> Result<Object> {
    let module = &compiled.module;
    let info = Object::new(ctx.clone())?;
    info.set("start", compiled.start.is_some())?;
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
    info.set("module", Class::instance(ctx, compiled)?)?;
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
impl<'js> Arguments<'js> {
    fn convert(
        &self,
        machine: &mut Machine<'js>,
        ctx: &Ctx<'js>,
        types: &[ValType],
    ) -> Result<Vals> {
        types
            .iter()
            .enumerate()
            .map(|(i, t)| match self.0.get(i) {
                Some(v) => machine.read(v, *t),
                None => machine.read(&Value::new_undefined(ctx.clone()), *t),
            })
            .collect()
    }
}

impl<'js> Machine<'js> {
    fn read(&mut self, v: &Value<'js>, t: ValType) -> Result<Val> {
        Ok(match t {
            ValType::ExternRef => self.refs.insert(&mut self.store, v),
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

    fn scalar(&self, ctx: &Ctx<'js>, v: &Val) -> Result<Value<'js>> {
        match v {
            Val::ExternRef(x) => self.refs.get(&self.store, ctx, *x),
            Val::I32(x) => x.into_js(ctx),
            Val::I64(x) => Value::new_big_int(ctx.clone(), *x),
            Val::F32(x) => f32::from(*x).into_js(ctx),
            Val::F64(x) => f64::from(*x).into_js(ctx),
            _ => Err(Exception::throw_type(ctx, "Unsupported Wasm value type")),
        }
    }
    fn returned(&self, ctx: &Ctx<'js>, vals: &[Val]) -> Result<Value<'js>> {
        match vals {
            [] => Ok(Value::new_undefined(ctx.clone())),
            [v] => self.scalar(ctx, v),
            _ => {
                let out = Array::new(ctx.clone())?;
                for (i, v) in vals.iter().enumerate() {
                    out.set(i, self.scalar(ctx, v)?)?;
                }
                Ok(out.into_value())
            }
        }
    }

    fn table_value(&mut self, ctx: &Ctx<'js>, ty: ValType, value: Value<'js>) -> Result<Val> {
        if ty == ValType::ExternRef {
            return self.read(&value, ty);
        }
        let func = match value.get::<Option<usize>>()? {
            Some(id) => Some(
                self.items
                    .get(id)
                    .and_then(|v| v.into_func())
                    .ok_or_else(|| error(ctx, "missing function"))?,
            ),
            None => None,
        };
        Ok(Val::FuncRef(FuncRef::new(func)))
    }
}

fn create<'js>(
    ctx: Ctx<'js>,
    module: Option<Class<'js, Compiled>>,
    interrupt: fn(&Ctx) -> bool,
) -> Result<Class<'js, Machine<'js>>> {
    let (engine, linked) = match module {
        Some(module) => {
            let module = module.borrow();
            (module.module.engine().clone(), module.linked.clone())
        }
        // WASI can bind standalone memory before any module is linked.
        None => (new_engine(), Arc::default()),
    };
    let limits = StoreLimitsBuilder::new()
        .memory_size(256 * 1024 * 1024)
        .table_elements(1_000_000)
        .build();
    let mut store = Store::new(
        &engine,
        Host {
            interrupt,
            limits,
            pending: None,
            views: vec![],
        },
    );
    store.limiter(|h| &mut h.limits);
    Class::instance(
        ctx,
        Machine {
            store,
            linked,
            items: slab::Slab::new(),
            functions: HashMap::new(),
            refs: Default::default(),
        },
    )
}

impl Machine<'_> {
    // Intern functions so repeated table reads and aliases have stable identity.
    fn intern(&mut self, value: Extern) -> usize {
        if let Extern::Func(f) = value {
            let key = func_key(f);
            return self
                .functions
                .entry(key)
                .or_insert_with(|| (self.items.insert(value), std::rc::Weak::new()))
                .0;
        }
        self.items.insert(value)
    }
}

#[rquickjs::methods]
impl<'js> Machine<'js> {
    fn resource(
        &mut self,
        ctx: Ctx<'js>,
        desc: Object<'js>,
        attempt: Option<Class<'js, Attempt>>,
    ) -> Result<usize> {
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
            "table" => {
                let external = desc.get::<_, String>("element")? == "externref";
                let element = if external {
                    ValType::ExternRef
                } else {
                    ValType::FuncRef
                };
                let ty = if desc.get("is64")? {
                    let maximum = desc
                        .get::<_, Option<BigInt>>("maximum")?
                        .map(|n| n.to_i64().map(|n| n as u64))
                        .transpose()?;
                    TableType::new64(element, desc.get("initial")?, maximum)
                } else {
                    TableType::new(element, desc.get("initial")?, desc.get("maximum")?)
                };
                let initial = if external {
                    Val::default(element)
                } else {
                    self.table_value(&ctx, element, desc.get("fill")?)?
                };
                let table = Table::new(&mut self.store, ty, initial).map_err(|e| error(&ctx, e))?;
                if external {
                    let entries: Array = desc.get("entries")?;
                    let mut last = None;
                    for (i, value) in entries.iter::<Value>().enumerate() {
                        let value = value?;
                        let entry = match &last {
                            Some((previous, entry)) if previous == &value => entry,
                            _ => &last.insert((value.clone(), self.read(&value, element)?)).1,
                        };
                        table
                            .set(&mut self.store, i as u64, entry.clone())
                            .map_err(|e| error(&ctx, e))?;
                    }
                }
                self.refs.roots.push(Root::Table(table));
                table.into()
            }
            _ => {
                let ty = match desc.get::<_, String>("value")?.as_str() {
                    "i32" => ValType::I32,
                    "i64" => ValType::I64,
                    "f32" => ValType::F32,
                    "f64" => ValType::F64,
                    "externref" => ValType::ExternRef,
                    _ => return Err(Exception::throw_type(&ctx, "Invalid global type")),
                };
                let val = self.read(&desc.get("initial")?, ty)?;
                let mutable = if desc.get("mutable")? {
                    Mutability::Var
                } else {
                    Mutability::Const
                };
                let global = if let Some(attempt) = &attempt {
                    // An immutable value import creates a private Global.
                    // Its pooled ExternRef, if any, has independent ownership.
                    let (global, owned) = self
                        .store
                        .track_allocations(|store| Global::new(store, val, mutable));
                    attempt.borrow_mut().failed.owned.push(owned);
                    global
                } else {
                    Global::new(&mut self.store, val, mutable)
                };
                if ty == ValType::ExternRef {
                    self.refs.roots.push(Root::Global(global));
                }
                global.into()
            }
        };
        let id = self.items.insert(item);
        if let Some(attempt) = attempt {
            attempt.borrow_mut().private_items.push(id);
        }
        Ok(id)
    }

    fn begin(&self) -> Attempt {
        Attempt {
            first: self.refs.roots.len(),
            end: None,
            private_items: vec![],
            failed: externref::Failed {
                generation: self.refs.generation,
                ..Default::default()
            },
        }
    }

    fn discard(&mut self, attempt: Class<'js, Attempt>) {
        let mut attempt = attempt.borrow_mut();
        let end = attempt.end.unwrap_or(self.refs.roots.len());
        let mut failed = std::mem::take(&mut attempt.failed);
        failed
            .roots
            .extend(self.refs.roots.drain(attempt.first..end));
        // No exported object was returned. Functions may have escaped via
        // shared tables, so remove their interned handles only during sweep.
        for id in attempt.private_items.drain(..) {
            self.items.remove(id);
        }
        self.refs.failed.push(failed);
    }

    fn sweep(&mut self) -> rquickjs::prelude::List<(bool, Vec<usize>)> {
        let live = self
            .functions
            .iter()
            .filter_map(|(&key, (_, lease))| (lease.strong_count() > 0).then_some(key));
        let (released, dead) = self.refs.sweep(&self.store, live);
        for owned in dead {
            for func in owned.functions() {
                if let Some((id, _)) = self.functions.remove(&func_key(func)) {
                    self.items.remove(id);
                }
            }
            // SAFETY: recorded allocations exclude imports and reentrant calls.
            // Sweep has ruled out live function leases, Wasm references and
            // suspended stacks. Private memories never acquired JS views.
            unsafe { self.store.release_allocations(owned) };
        }
        rquickjs::prelude::List((!self.refs.failed.is_empty(), released))
    }

    fn link(
        &mut self,
        ctx: Ctx<'js>,
        module: Class<'js, Compiled>,
        ids: Vec<usize>,
        names: Vec<String>,
        attempt: Class<'js, Attempt>,
    ) -> Result<Vec<usize>> {
        let compiled = module.borrow();
        let module = compiled
            .for_store(self.store.engine(), &self.linked)
            .map_err(|e| error(&ctx, e))?;
        let mut attempt = attempt.borrow_mut();
        let mut imports = Vec::with_capacity(ids.len());
        for (item, id) in module.imports().zip(ids) {
            let value = if let ExternType::Func(ty) = item.ty() {
                let (func, owned) = self.store.track_allocations(|store| {
                    Func::new(store, ty.clone(), move |mut caller, args, _| {
                        caller.data_mut().pending = Some((id, args.iter().cloned().collect()));
                        Err(wasmi::Error::new("JS import"))
                    })
                });
                attempt.failed.imports.push((func_key(func), id, owned));
                func.into()
            } else {
                *self
                    .items
                    .get(id)
                    .ok_or_else(|| error(&ctx, "invalid import"))?
            };
            imports.push(value);
        }
        // Record even a partial link. Stop recording before start can reenter
        // JS or allocate unrelated resources in this store.
        let (instance, owned) = self
            .store
            .track_allocations(|store| Instance::new(store, &module, &imports));
        self.refs.roots.extend(owned.tables().map(Root::Table));
        self.refs.roots.extend(
            owned
                .globals()
                .filter(|g| {
                    matches!(
                        g.ty(&self.store).content(),
                        ValType::ExternRef | ValType::FuncRef
                    )
                })
                .map(Root::Global),
        );
        attempt.failed.owned.push(owned);
        let instance = match instance {
            Ok(instance) => instance,
            Err(e) => {
                use wasmi::errors::{ErrorKind, InstantiationError};
                let message = match e.kind() {
                    ErrorKind::Instantiation(InstantiationError::ElementSegmentDoesNotFit {
                        ..
                    }) => "WebAssembly element segment is out of bounds",
                    ErrorKind::Memory(wasmi::core::MemoryError::OutOfBoundsAccess) => {
                        "WebAssembly data segment is out of bounds"
                    }
                    _ => return Err(error(&ctx, e)),
                };
                let trap = Exception::from_message(ctx.clone(), message)?;
                trap.as_object().set("name", "RuntimeError")?;
                return Err(trap.throw());
            }
        };
        let mut ids = vec![];
        for name in names.into_iter().chain(compiled.start.iter().cloned()) {
            let value = instance
                .get_export(&self.store, &name)
                .ok_or_else(|| error(&ctx, "missing export"))?;
            let id = self.intern(value);
            if !matches!(value, Extern::Func(_)) {
                attempt.private_items.push(id);
            }
            ids.push(id);
        }
        attempt.end = Some(self.refs.roots.len());
        Ok(ids)
    }

    fn describe(&mut self, ctx: Ctx<'js>, id: usize) -> Result<Object<'js>> {
        let item = self
            .items
            .get(id)
            .ok_or_else(|| error(&ctx, "missing item"))?;
        let obj = Object::new(ctx.clone())?;
        match item {
            Extern::Func(f) => {
                let (_, lease) = self
                    .functions
                    .get_mut(&func_key(*f))
                    .expect("interned function");
                let live = lease.upgrade().unwrap_or_default();
                *lease = Rc::downgrade(&live);
                obj.set("lease", FunctionLease { _live: live })?;
                obj.set("length", f.ty(&self.store).params().len())?;
            }
            Extern::Global(g) => {
                obj.set("mutable", g.ty(&self.store).mutability() == Mutability::Var)?;
            }
            Extern::Memory(m) => obj.set("is64", m.ty(&self.store).is_64())?,
            Extern::Table(t) => {
                let ty = t.ty(&self.store);
                obj.set("is64", ty.is_64())?;
                obj.set("element", type_name(ty.element()))?;
            }
        }
        Ok(obj)
    }

    // An import that throws (or rejects) never resumes its guest stack.
    fn cancel(&mut self, pause: Class<'js, Pause>) {
        pause.borrow_mut().state.take();
        self.refs.collect(&self.store);
    }

    fn run(
        &mut self,
        ctx: Ctx<'js>,
        id: usize,
        pause: Option<Class<'js, Pause>>,
        start: bool,
        args: Arguments<'js>,
    ) -> Result<Value<'js>> {
        let fuel = if let Some(p) = &pause {
            p.borrow().start_fuel
        } else {
            start.then_some(100_000_000)
        };
        let result = self.execute(ctx, id, pause, args, fuel);
        self.refs.collect(&self.store);
        result
    }
    #[qjs(skip)]
    fn execute(
        &mut self,
        ctx: Ctx<'js>,
        id: usize,
        pause: Option<Class<'js, Pause>>,
        args: Arguments<'js>,
        start_fuel: Option<u64>,
    ) -> Result<Value<'js>> {
        // Periodically check VM deadlines and Worker.terminate() even during
        // a tight guest loop. There is no total fuel budget on exported calls.
        const QUANTUM: u64 = 1_000_000;
        self.store
            .set_fuel(start_fuel.unwrap_or(QUANTUM))
            .map_err(|e| error(&ctx, e))?;
        let (mut result, mut out) = if let Some(p) = pause {
            let (continuation, _) = p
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
                        *v = self.read(arg, v.ty())?;
                    }
                    return self.returned(&ctx, &out);
                }
            };
            let ty = trap.host_func().ty(&self.store);
            let input = args.convert(self, &ctx, ty.results())?;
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
            let input = args.convert(self, &ctx, ty.params())?;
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
            if start_fuel.is_some() {
                return Err(error(&ctx, "Wasm start exhausted fuel"));
            }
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
            Ok(ResumableCall::Finished) => return self.returned(&ctx, &out),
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
                state: Some((continuation, self.refs.suspend())),
                start_fuel: if start_fuel.is_some() {
                    Some(self.store.get_fuel().map_err(|e| error(&ctx, e))?)
                } else {
                    None
                },
            },
        )?;
        pause.set("callback", id)?;
        pause.set("args", self.returned(&ctx, &input)?)?;
        Ok(pause.into_value())
    }

    fn grow(
        &mut self,
        ctx: Ctx<'js>,
        id: usize,
        n: u32,
        fill: rquickjs::function::Opt<Value<'js>>,
    ) -> Result<u32> {
        match self.items.get(id).copied() {
            Some(Extern::Memory(m)) => {
                let old = m
                    .grow(&mut self.store, n.into())
                    .map_err(|e| Exception::throw_range(&ctx, &e.to_string()))?;
                memory::invalidate(&mut self.store, Some(id));
                Ok(old as u32)
            }
            Some(Extern::Table(t)) => {
                let value = self.table_value(
                    &ctx,
                    t.ty(&self.store).element(),
                    fill.0.unwrap_or_else(|| Value::new_undefined(ctx.clone())),
                )?;
                let result = t
                    .grow(&mut self.store, n.into(), value)
                    .map_err(|e| Exception::throw_range(&ctx, &e.to_string()))
                    .map(|v| v as u32);
                self.refs.collect(&self.store);
                result
            }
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
            Some(Extern::Global(g)) => self.scalar(&ctx, &g.get(&self.store)),
            Some(Extern::Table(t)) => {
                let val = t
                    .get(&self.store, index.into())
                    .ok_or_else(|| Exception::throw_range(&ctx, "Table index out of bounds"))?;
                if matches!(val, Val::ExternRef(_)) {
                    self.scalar(&ctx, &val)
                } else if let Some(func) = val.funcref().and_then(FuncRef::func) {
                    self.intern((*func).into()).into_js(&ctx)
                } else {
                    Ok(Value::new_null(ctx))
                }
            }
            _ => Err(error(&ctx, "cannot read")),
        }
    }
    fn set(&mut self, ctx: Ctx<'js>, id: usize, index: u32, args: Array<'js>) -> Result<()> {
        let value = args.get(0)?;
        let result = match self.items.get(id).copied() {
            Some(Extern::Global(g)) => {
                let val = self.read(&value, g.ty(&self.store).content())?;
                g.set(&mut self.store, val)
                    .map_err(|e| Exception::throw_type(&ctx, &e.to_string()))
            }
            Some(Extern::Table(t)) => {
                let val = self.table_value(&ctx, t.ty(&self.store).element(), value)?;
                t.set(&mut self.store, index.into(), val)
                    .map_err(|e| Exception::throw_range(&ctx, &e.to_string()))
            }
            _ => Err(error(&ctx, "cannot write")),
        };
        self.refs.collect(&self.store);
        result
    }
}

pub fn bindings<'js>(
    ctx: &Ctx<'js>,
    interrupt: fn(&Ctx) -> bool,
    schedule: compiler::Schedule,
) -> Result<Object<'js>> {
    let obj = Object::new(ctx.clone())?;
    compiler::install(ctx, &obj, schedule)?;
    obj.set(
        "isPause",
        Function::new(ctx.clone(), |obj: Object| obj.instance_of::<Pause>())?,
    )?;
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
        Function::new(ctx.clone(), move |ctx, module| {
            create(ctx, module, interrupt)
        })?,
    )?;
    obj.set(
        "detach",
        Function::new(ctx.clone(), |mut buf: ArrayBuffer| buf.detach())?,
    )?;
    Ok(obj)
}
