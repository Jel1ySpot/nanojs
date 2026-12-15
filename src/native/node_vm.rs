//! Native realm and evaluation primitives for `node:vm`.
//!
//! `vm` contexts are real QuickJS contexts on the same runtime as the main
//! context, not eval tricks inside the main global.  A raw context is created
//! with `JS_NewContext` and wrapped in [`Ctx`] only for the duration of one
//! call; the owning raw pointer is kept in the engine registry and released
//! either by `destroyContext` (used by the JavaScript `FinalizationRegistry`)
//! or when the engine drops its registry while QuickJS is still alive.
//!
//! The JavaScript facade owns argument validation, option merging, sandbox
//! synchronization and the public error objects.  This module only exposes the
//! operations that need a second realm.

use super::handle::HandleTable;
use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::ffi::{CStr, CString};
use std::ptr::NonNull;
use std::rc::Rc;
use std::time::{Duration, Instant};

use rquickjs::{qjs, Ctx, Error as JsError, Exception, Filter, Object, Persistent, Result, Value};

/// A context created by `vm.createContext`.
struct VmRealm {
    raw: NonNull<qjs::JSContext>,
    // Own string keys of a fresh QuickJS global.  Globals introduced by user
    // code (or copied from the sandbox) are synchronized back; builtins are
    // deliberately left alone.
    baseline: HashSet<String>,
    // Keys last synchronized from the sandbox.  If the host deletes one
    // before the next run, the corresponding realm global is deleted too.
    synced: HashSet<String>,
}

/// A `vm.SourceTextModule` compiled into one QuickJS context.
struct VmModule {
    raw: NonNull<qjs::JSModuleDef>,
    context_raw: NonNull<qjs::JSContext>,
    // `None` for the main context, `Some(handle)` for a vm sandbox.
    context_handle: Option<u64>,
    dependencies: Vec<String>,
    dependencies_set: bool,
    linked: bool,
}

impl Drop for VmRealm {
    fn drop(&mut self) {
        // JS_NewContext gave the table an owning reference.
        unsafe { qjs::JS_FreeContext(self.raw.as_ptr()) };
    }
}
#[derive(Default)]
struct VmState {
    realms: RefCell<HandleTable<VmRealm>>,
    modules: RefCell<HandleTable<VmModule>>,
    // QuickJS jobs borrow their JSContext. A sandbox finalizer can run while
    // cross-realm promise reactions are still queued on the same runtime.
    retired: RefCell<Vec<VmRealm>>,
    timeout: Cell<Option<Instant>>,
    #[cfg(feature = "async-io")]
    terminate: RefCell<Option<std::sync::Arc<std::sync::atomic::AtomicBool>>>,
}

// Additive helpers compiled into the vendored QuickJS.  The public module API
// exposes neither requested specifiers nor linking of already-compiled
// modules, and `vm.SourceTextModule.link` has to supply exact module
// dependency pairs rather than relying on a runtime-wide loader.
extern "C" {
    fn njs_vm_module_dependency_count(module: *mut qjs::JSModuleDef) -> qjs::c_int;
    fn njs_vm_module_dependency_name(
        ctx: *mut qjs::JSContext,
        module: *mut qjs::JSModuleDef,
        index: qjs::c_int,
    ) -> *const qjs::c_char;
    fn njs_vm_module_set_dependency(
        module: *mut qjs::JSModuleDef,
        index: qjs::c_int,
        dependency: *mut qjs::JSModuleDef,
    ) -> qjs::c_int;
    fn njs_vm_module_link(ctx: *mut qjs::JSContext, module: *mut qjs::JSModuleDef) -> qjs::c_int;
    fn njs_vm_module_mark_resolved(module: *mut qjs::JSModuleDef);
    fn njs_vm_module_status(module: *mut qjs::JSModuleDef) -> qjs::c_int;
    fn njs_vm_module_has_exception(module: *mut qjs::JSModuleDef) -> qjs::c_int;
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    install_interrupt(ctx);
    let vm = Object::new(ctx.clone())?;
    vm.set("createContext", js_create_context)?;
    vm.set("contextGlobal", js_context_global)?;
    vm.set("destroyContext", js_destroy_context)?;
    vm.set("syncIn", js_sync_in)?;
    vm.set("syncOut", js_sync_out)?;
    vm.set("runInContext", js_run_in_context)?;
    vm.set("runInThisContext", js_run_in_this_context)?;
    vm.set("validateSource", js_validate_source)?;
    vm.set("compileModule", js_compile_module)?;
    vm.set(
        "moduleDependencySpecifiers",
        js_module_dependency_specifiers,
    )?;
    vm.set("setModuleDependencies", js_set_module_dependencies)?;
    vm.set("finishLink", js_finish_link)?;
    vm.set("evaluateModule", js_evaluate_module)?;
    vm.set("moduleNamespace", js_module_namespace)?;
    vm.set("moduleStatus", js_module_status)?;
    vm.set("moduleHasException", js_module_has_exception)?;
    vm.set("freeModule", js_free_module)?;
    Ok(vm)
}

fn runtime_key<'js>(ctx: &Ctx<'js>) -> usize {
    unsafe { qjs::JS_GetRuntime(ctx.as_raw().as_ptr()) as usize }
}

fn install_interrupt(ctx: &Ctx) {
    let state = super::state::<VmState>(ctx);
    // The registry holds the allocation at a stable address throughout evaluation.
    unsafe {
        qjs::JS_SetInterruptHandler(
            qjs::JS_GetRuntime(ctx.as_raw().as_ptr()),
            Some(vm_interrupt),
            Rc::as_ptr(&state).cast_mut().cast(),
        )
    };
}
#[cfg(feature = "async-io")]
pub(crate) fn set_worker_interrupt(
    ctx: &Ctx,
    terminate: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    super::state::<VmState>(ctx)
        .terminate
        .replace(Some(terminate));
    install_interrupt(ctx);
}

unsafe extern "C" fn vm_interrupt(
    _runtime: *mut qjs::JSRuntime,
    opaque: *mut std::ffi::c_void,
) -> std::os::raw::c_int {
    let state = unsafe { &*opaque.cast::<VmState>() };
    #[cfg(feature = "async-io")]
    if state
        .terminate
        .borrow()
        .as_ref()
        .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst))
    {
        return 1;
    }
    i32::from(
        state
            .timeout
            .get()
            .is_some_and(|deadline| Instant::now() >= deadline),
    )
}
#[cfg(feature = "wasm")]
pub(crate) fn timed_out(ctx: &Ctx) -> bool {
    super::state::<VmState>(ctx)
        .timeout
        .get()
        .is_some_and(|deadline| Instant::now() >= deadline)
}

/// Restores the previous deadline even when evaluation unwinds.
struct TimeoutGuard {
    state: Rc<VmState>,
    previous: Option<Instant>,
    deadline: Option<Instant>,
}

impl TimeoutGuard {
    fn install(ctx: &Ctx, timeout_ms: f64) -> Self {
        let state = super::state::<VmState>(ctx);
        let previous = state.timeout.get();
        let deadline = if timeout_ms.is_finite() && timeout_ms > 0.0 {
            let millis = timeout_ms.min(u32::MAX as f64) as u64;
            Instant::now().checked_add(Duration::from_millis(millis))
        } else {
            None
        };
        state.timeout.set(deadline);
        Self {
            state,
            previous,
            deadline,
        }
    }
}

impl Drop for TimeoutGuard {
    fn drop(&mut self) {
        self.state.timeout.set(self.previous);
    }
}

#[rquickjs::function]
fn create_context<'js>(ctx: Ctx<'js>) -> Result<f64> {
    let runtime = runtime_key(&ctx);
    // SAFETY: same thread and runtime as the main context.  The runtime lock
    // is already held by the enclosing `Context::with`; `JS_NewContext` does
    // not take the rquickjs lock again, so this cannot deadlock.
    let raw = unsafe { qjs::JS_NewContext(runtime as *mut qjs::JSRuntime) };
    let Some(raw) = NonNull::new(raw) else {
        return Err(Exception::throw_internal(
            &ctx,
            "failed to allocate a vm context",
        ));
    };

    let baseline = {
        let sandbox = unsafe { Ctx::from_raw(raw) };
        // A vm context is a real realm: install Intl before the baseline is
        // captured so it is treated as a builtin, not sandbox state.
        if let Err(error) = crate::engine::intl::install(&sandbox) {
            unsafe { qjs::JS_FreeContext(raw.as_ptr()) };
            return Err(error);
        }
        #[cfg(feature = "wasm")]
        if let Err(error) = install_wasm_realm(&ctx, &sandbox) {
            unsafe { qjs::JS_FreeContext(raw.as_ptr()) };
            return Err(error);
        }
        let globals = sandbox.globals();
        let names = globals
            .own_keys::<String>(Filter::new().string())
            .collect::<Result<Vec<String>>>();
        drop(sandbox);
        match names {
            Ok(names) => names.into_iter().collect::<HashSet<String>>(),
            Err(error) => {
                unsafe { qjs::JS_FreeContext(raw.as_ptr()) };
                return Err(error);
            }
        }
    };

    let id = super::state::<VmState>(&ctx)
        .realms
        .borrow_mut()
        .add(VmRealm {
            raw,
            baseline,
            synced: HashSet::new(),
        });
    Ok(id as f64)
}

/// Return the realm's global object to the caller's realm.
///
/// `vm.createContext(vm.constants.DONT_CONTEXTIFY)` uses this to expose the
/// real sandbox global instead of contextifying an ordinary host object.
#[rquickjs::function]
fn context_global<'js>(ctx: Ctx<'js>, handle: f64) -> Result<Value<'js>> {
    let raw = realm_raw(&ctx, handle)?;
    let sandbox_ctx = unsafe { Ctx::from_raw(raw) };
    let persistent = Persistent::save(&sandbox_ctx, sandbox_ctx.globals().into_value());
    drop(sandbox_ctx);
    persistent.restore(&ctx)
}

#[rquickjs::function]
fn destroy_context<'js>(ctx: Ctx<'js>, handle: f64) -> Result<()> {
    if !handle.is_finite() || handle < 1.0 {
        return Ok(());
    }
    let realm = super::state::<VmState>(&ctx)
        .realms
        .borrow_mut()
        .remove(&(handle as u64));
    if let Some(realm) = realm {
        let state = super::state::<VmState>(&ctx);
        state.retired.borrow_mut().push(realm);
        state
            .modules
            .borrow_mut()
            .retain(|_, module| module.context_handle != Some(handle as u64));
    }
    Ok(())
}

pub(crate) fn release_retired(ctx: &Ctx) {
    if let Some(state) = super::state::existing::<VmState>(ctx) {
        state.retired.borrow_mut().clear();
    }
}

fn realm_raw<'js>(ctx: &Ctx<'js>, handle: f64) -> Result<NonNull<qjs::JSContext>> {
    if !handle.is_finite() || handle < 1.0 {
        return Err(Exception::throw_type(ctx, "invalid vm context handle"));
    }
    let raw = super::state::<VmState>(ctx)
        .realms
        .borrow()
        .get(&(handle as u64))
        .map(|realm| realm.raw);
    raw.ok_or_else(|| Exception::throw_type(ctx, "the vm context is no longer available"))
}

fn realm_state<'js>(
    ctx: &Ctx<'js>,
    handle: f64,
) -> Result<(NonNull<qjs::JSContext>, HashSet<String>, HashSet<String>)> {
    if !handle.is_finite() || handle < 1.0 {
        return Err(Exception::throw_type(ctx, "invalid vm context handle"));
    }
    super::state::<VmState>(ctx)
        .realms
        .borrow()
        .get(&(handle as u64))
        .map(|realm| (realm.raw, realm.baseline.clone(), realm.synced.clone()))
        .ok_or_else(|| Exception::throw_type(ctx, "the vm context is no longer available"))
}

fn update_synced<'js>(ctx: &Ctx<'js>, handle: f64, synced: HashSet<String>) {
    if let Some(realm) = super::state::<VmState>(ctx)
        .realms
        .borrow_mut()
        .get_mut(&(handle as u64))
    {
        realm.synced = synced;
    }
}

#[rquickjs::function]
fn sync_in<'js>(ctx: Ctx<'js>, handle: f64, sandbox: Object<'js>) -> Result<()> {
    let (raw, baseline, previous_synced) = realm_state(&ctx, handle)?;
    let keys = sandbox
        .own_keys::<String>(Filter::new().string())
        .collect::<Result<Vec<String>>>()?;
    let sandbox_set = keys.iter().cloned().collect::<HashSet<String>>();

    let mut pairs = Vec::with_capacity(keys.len());
    for key in keys {
        let value: Value<'js> = sandbox.get(key.as_str())?;
        pairs.push((key, value));
    }

    let sandbox_ctx = unsafe { Ctx::from_raw(raw) };
    let globals = sandbox_ctx.globals();
    for key in previous_synced.difference(&sandbox_set) {
        if baseline.contains(key) {
            continue;
        }
        match globals.contains_key(key.as_str()) {
            Ok(true) => {
                if let Err(error) = globals.remove(key.as_str()) {
                    return Err(failure_error(&ctx, capture_failure(&sandbox_ctx, error)));
                }
            }
            Ok(false) => {}
            Err(error) => {
                return Err(failure_error(&ctx, capture_failure(&sandbox_ctx, error)));
            }
        }
    }
    for (key, value) in pairs {
        let persistent = Persistent::save(&ctx, value);
        let value = match persistent.restore(&sandbox_ctx) {
            Ok(value) => value,
            Err(error) => {
                return Err(failure_error(&ctx, VmEvalFailure::Other(error.to_string())));
            }
        };
        if let Err(error) = globals.set(key.as_str(), value) {
            return Err(failure_error(&ctx, capture_failure(&sandbox_ctx, error)));
        }
    }
    let synced = sandbox_set
        .into_iter()
        .filter(|key| !baseline.contains(key))
        .collect::<HashSet<String>>();
    update_synced(&ctx, handle, synced);
    Ok(())
}

#[rquickjs::function]
fn sync_out<'js>(ctx: Ctx<'js>, handle: f64, sandbox: Object<'js>) -> Result<()> {
    let (raw, baseline, _previous_synced) = realm_state(&ctx, handle)?;

    let sandbox_ctx = unsafe { Ctx::from_raw(raw) };
    let globals = sandbox_ctx.globals();
    let target_keys = match globals
        .own_keys::<String>(Filter::new().string())
        .collect::<Result<Vec<String>>>()
    {
        Ok(keys) => keys,
        Err(error) => {
            return Err(failure_error(&ctx, capture_failure(&sandbox_ctx, error)));
        }
    };
    let target_set = target_keys.iter().cloned().collect::<HashSet<String>>();

    for key in &target_keys {
        if baseline.contains(key) {
            continue;
        }
        let value: Value = match globals.get(key.as_str()) {
            Ok(value) => value,
            Err(error) => {
                return Err(failure_error(&ctx, capture_failure(&sandbox_ctx, error)));
            }
        };
        let persistent = Persistent::save(&sandbox_ctx, value);
        let value = match persistent.restore(&ctx) {
            Ok(value) => value,
            Err(error) => {
                return Err(failure_error(&ctx, VmEvalFailure::Other(error.to_string())));
            }
        };
        sandbox.set(key.as_str(), value)?;
    }

    let sandbox_keys = sandbox
        .own_keys::<String>(Filter::new().string())
        .collect::<Result<Vec<String>>>()?;
    for key in sandbox_keys {
        // Builtins are never copied back or removed; a sandbox property that
        // shadows a standard global stays a shadow in future runs.
        if baseline.contains(&key) || target_set.contains(&key) {
            continue;
        }
        sandbox.remove(key.as_str())?;
    }
    let synced = target_set
        .into_iter()
        .filter(|key| !baseline.contains(key))
        .collect::<HashSet<String>>();
    update_synced(&ctx, handle, synced);
    Ok(())
}

#[rquickjs::function]
fn run_in_context<'js>(
    ctx: Ctx<'js>,
    handle: f64,
    source: String,
    filename: String,
    line_offset: i32,
    column_offset: i32,
    timeout_ms: f64,
) -> Result<Value<'js>> {
    let raw = realm_raw(&ctx, handle)?;
    let outcome = {
        let sandbox_ctx = unsafe { Ctx::from_raw(raw) };
        match eval_script(
            &sandbox_ctx,
            &source,
            &filename,
            line_offset,
            column_offset,
            timeout_ms,
            false,
        ) {
            Ok(value) => Ok(Persistent::save(&sandbox_ctx, value)),
            Err(failure) => Err(failure),
        }
    };
    match outcome {
        Ok(value) => value.restore(&ctx),
        Err(failure) => Err(failure_error(&ctx, failure)),
    }
}

#[rquickjs::function]
fn run_in_this_context<'js>(
    ctx: Ctx<'js>,
    source: String,
    filename: String,
    line_offset: i32,
    column_offset: i32,
    timeout_ms: f64,
) -> Result<Value<'js>> {
    match eval_script(
        &ctx,
        &source,
        &filename,
        line_offset,
        column_offset,
        timeout_ms,
        false,
    ) {
        Ok(value) => Ok(value),
        Err(failure) => Err(failure_error(&ctx, failure)),
    }
}

#[rquickjs::function]
fn validate_source<'js>(
    ctx: Ctx<'js>,
    source: String,
    filename: String,
    line_offset: i32,
    column_offset: i32,
) -> Result<()> {
    match eval_script(
        &ctx,
        &source,
        &filename,
        line_offset,
        column_offset,
        0.0,
        true,
    ) {
        // The compiled function object is not needed; dropping the Value
        // releases it from the main context.
        Ok(_) => Ok(()),
        Err(failure) => Err(failure_error(&ctx, failure)),
    }
}

struct ModuleSnapshot {
    raw: NonNull<qjs::JSModuleDef>,
    context_raw: NonNull<qjs::JSContext>,
    context_handle: Option<u64>,
    dependencies: Vec<String>,
    dependencies_set: bool,
    linked: bool,
}

fn module_key(ctx: &Ctx<'_>, id: f64) -> Result<u64> {
    if !id.is_finite() || id < 1.0 {
        return Err(Exception::throw_type(ctx, "invalid vm module handle"));
    }
    Ok(id as u64)
}

fn module_snapshot(ctx: &Ctx<'_>, id: f64) -> Result<ModuleSnapshot> {
    let id = module_key(ctx, id)?;
    super::state::<VmState>(ctx)
        .modules
        .borrow()
        .get(&id)
        .map(|module| ModuleSnapshot {
            raw: module.raw,
            context_raw: module.context_raw,
            context_handle: module.context_handle,
            dependencies: module.dependencies.clone(),
            dependencies_set: module.dependencies_set,
            linked: module.linked,
        })
        .ok_or_else(|| Exception::throw_type(ctx, "the vm module is no longer available"))
}

fn module_context<'js>(ctx: &Ctx<'js>, handle: f64) -> Result<(Ctx<'js>, Option<u64>)> {
    if handle == 0.0 {
        Ok((ctx.clone(), None))
    } else {
        let raw = realm_raw(ctx, handle)?;
        Ok((unsafe { Ctx::from_raw(raw) }, Some(handle as u64)))
    }
}

fn module_dependency_names(
    ctx: &Ctx<'_>,
    context_raw: NonNull<qjs::JSContext>,
    module: NonNull<qjs::JSModuleDef>,
) -> Result<Vec<String>> {
    let count = unsafe { njs_vm_module_dependency_count(module.as_ptr()) };
    if count < 0 {
        return Err(Exception::throw_internal(
            ctx,
            "failed to read module dependencies",
        ));
    }
    let mut names = Vec::with_capacity(count as usize);
    for index in 0..count {
        let name =
            unsafe { njs_vm_module_dependency_name(context_raw.as_ptr(), module.as_ptr(), index) };
        if name.is_null() {
            return Err(Exception::throw_internal(
                ctx,
                "failed to read a module dependency specifier",
            ));
        }
        let value = unsafe { CStr::from_ptr(name) }
            .to_string_lossy()
            .into_owned();
        unsafe { qjs::JS_FreeCString(context_raw.as_ptr(), name) };
        names.push(value);
    }
    Ok(names)
}

fn indent_module_source(source: &str, column_offset: i32) -> String {
    if column_offset > 0 {
        let mut adjusted = String::with_capacity(source.len() + column_offset as usize);
        adjusted.extend(std::iter::repeat_n(' ', column_offset as usize));
        adjusted.push_str(source);
        adjusted
    } else {
        source.to_string()
    }
}

#[rquickjs::function]
fn compile_module<'js>(
    ctx: Ctx<'js>,
    handle: f64,
    source: String,
    identifier: String,
    line_offset: i32,
    column_offset: i32,
) -> Result<f64> {
    let (module_ctx, context_handle) = module_context(&ctx, handle)?;
    let context_raw = module_ctx.as_raw();
    let source = indent_module_source(&source, column_offset);
    let source = CString::new(source)
        .map_err(|_| Exception::throw_type(&ctx, "source must not contain NUL bytes"))?;
    let identifier =
        CString::new(crate::engine::loader::script_label(&identifier, "vm").as_bytes())
            .map_err(|_| Exception::throw_type(&ctx, "identifier must not contain NUL bytes"))?;

    let mut options = qjs::JSEvalOptions {
        version: qjs::JS_EVAL_OPTIONS_VERSION as i32,
        eval_flags: qjs::JS_EVAL_TYPE_MODULE as i32
            | qjs::JS_EVAL_FLAG_STRICT as i32
            | qjs::JS_EVAL_FLAG_COMPILE_ONLY as i32
            // Vendored QuickJS flag: compile without calling the runtime
            // module loader; vm.SourceTextModule supplies dependencies in
            // link().
            | (1i32 << 30),
        filename: identifier.as_ptr(),
        line_num: (1 + line_offset).max(1),
    };
    // SAFETY: both C strings outlive the call, and the context belongs to the
    // same runtime as the caller.
    let value = unsafe {
        qjs::JS_Eval2(
            context_raw.as_ptr(),
            source.as_ptr(),
            source.as_bytes().len() as _,
            &mut options,
        )
    };
    if unsafe { qjs::JS_IsException(value) } {
        unsafe { qjs::JS_ResetUncatchableError(context_raw.as_ptr()) };
        let thrown = module_ctx.catch();
        let persistent = Persistent::save(&module_ctx, thrown);
        return Err(failure_error(&ctx, VmEvalFailure::Thrown(persistent)));
    }
    if unsafe { qjs::JS_VALUE_GET_TAG(value) } != qjs::JS_TAG_MODULE {
        return Err(Exception::throw_internal(
            &ctx,
            "QuickJS did not return a compiled module",
        ));
    }
    let raw = unsafe { qjs::JS_VALUE_GET_PTR(value).cast::<qjs::JSModuleDef>() };
    let Some(raw) = NonNull::new(raw) else {
        return Err(Exception::throw_internal(
            &ctx,
            "QuickJS returned a null compiled module",
        ));
    };
    let dependencies = module_dependency_names(&ctx, context_raw, raw)?;

    let id = super::state::<VmState>(&ctx)
        .modules
        .borrow_mut()
        .add(VmModule {
            raw,
            context_raw,
            context_handle,
            dependencies,
            dependencies_set: false,
            linked: false,
        });
    Ok(id as f64)
}

#[rquickjs::function]
fn module_dependency_specifiers<'js>(ctx: Ctx<'js>, id: f64) -> Result<Vec<String>> {
    Ok(module_snapshot(&ctx, id)?.dependencies)
}

#[rquickjs::function]
fn set_module_dependencies<'js>(ctx: Ctx<'js>, id: f64, dependencies: Vec<f64>) -> Result<()> {
    let module = module_snapshot(&ctx, id)?;
    if module.linked {
        return Err(Exception::throw_type(
            &ctx,
            "the vm module is already linked",
        ));
    }
    if dependencies.len() != module.dependencies.len() {
        return Err(Exception::throw_type(
            &ctx,
            "the dependency list does not match the module's imports",
        ));
    }
    let mut raws = Vec::with_capacity(dependencies.len());
    for dependency in dependencies {
        let dep = module_snapshot(&ctx, dependency)?;
        if dep.context_raw != module.context_raw {
            return Err(Exception::throw_type(
                &ctx,
                "linked modules must use the same context",
            ));
        }
        raws.push(dep.raw);
    }
    for (index, dependency) in raws.into_iter().enumerate() {
        let status = unsafe {
            njs_vm_module_set_dependency(
                module.raw.as_ptr(),
                index as qjs::c_int,
                dependency.as_ptr(),
            )
        };
        if status < 0 {
            return Err(Exception::throw_internal(
                &ctx,
                "failed to attach a module dependency",
            ));
        }
    }
    let module_id = module_key(&ctx, id)?;
    if let Some(module) = super::state::<VmState>(&ctx)
        .modules
        .borrow_mut()
        .get_mut(&module_id)
    {
        module.dependencies_set = true;
    }
    Ok(())
}

#[rquickjs::function]
fn finish_link<'js>(ctx: Ctx<'js>, root: f64, ids: Vec<f64>) -> Result<()> {
    let root_module = module_snapshot(&ctx, root)?;
    if root_module.linked {
        return Err(Exception::throw_type(
            &ctx,
            "the vm module is already linked",
        ));
    }
    let mut root_present = false;
    let mut linked_ids = Vec::with_capacity(ids.len());
    for id in &ids {
        let module = module_snapshot(&ctx, *id)?;
        if module.context_raw != root_module.context_raw {
            return Err(Exception::throw_type(
                &ctx,
                "linked modules must use the same context",
            ));
        }
        if !module.dependencies_set {
            return Err(Exception::throw_internal(
                &ctx,
                "a module dependency graph was not fully specified",
            ));
        }
        if *id == root {
            root_present = true;
        }
        linked_ids.push(module_key(&ctx, *id)?);
    }
    if !root_present {
        return Err(Exception::throw_internal(
            &ctx,
            "the linked module graph does not contain its root",
        ));
    }
    {
        let state = super::state::<VmState>(&ctx);
        let mut modules = state.modules.borrow_mut();
        for id in &linked_ids {
            if let Some(module) = modules.get_mut(id) {
                module.linked = true;
            }
        }
    }
    for id in &linked_ids {
        let module = module_snapshot(&ctx, *id as f64)?;
        unsafe { njs_vm_module_mark_resolved(module.raw.as_ptr()) };
    }
    let status =
        unsafe { njs_vm_module_link(root_module.context_raw.as_ptr(), root_module.raw.as_ptr()) };
    if status < 0 {
        let module_ctx = unsafe { Ctx::from_raw(root_module.context_raw) };
        let thrown = module_ctx.catch();
        let persistent = Persistent::save(&module_ctx, thrown);
        return Err(failure_error(&ctx, VmEvalFailure::Thrown(persistent)));
    }
    Ok(())
}

#[rquickjs::function]
fn evaluate_module<'js>(ctx: Ctx<'js>, id: f64, timeout_ms: f64) -> Result<Value<'js>> {
    let module = module_snapshot(&ctx, id)?;
    if !module.linked {
        return Err(Exception::throw_type(&ctx, "the vm module is not linked"));
    }
    let module_ctx = unsafe { Ctx::from_raw(module.context_raw) };
    let guard = TimeoutGuard::install(&ctx, timeout_ms);
    let value = unsafe {
        // The compiled module reference is owned by the context; JS_EvalFunction
        // consumes one reference, so hand it a duplicate.
        let value = qjs::JS_MKPTR(qjs::JS_TAG_MODULE, module.raw.as_ptr().cast());
        let value = qjs::JS_DupValue(module_ctx.as_raw().as_ptr(), value);
        qjs::JS_EvalFunction(module_ctx.as_raw().as_ptr(), value)
    };
    if unsafe { qjs::JS_IsException(value) } {
        unsafe { qjs::JS_ResetUncatchableError(module_ctx.as_raw().as_ptr()) };
        let thrown = module_ctx.catch();
        let deadline_expired = guard
            .deadline
            .map(|deadline| Instant::now() >= deadline)
            .unwrap_or(false);
        if deadline_expired && exception_is_interrupted(&thrown) {
            return Err(failure_error(&ctx, VmEvalFailure::Timeout(timeout_ms)));
        }
        let persistent = Persistent::save(&module_ctx, thrown);
        return Err(failure_error(&ctx, VmEvalFailure::Thrown(persistent)));
    }
    let value = unsafe { Value::from_raw(module_ctx.clone(), value) };
    if module.context_handle.is_some() {
        let persistent = Persistent::save(&module_ctx, value);
        drop(module_ctx);
        persistent.restore(&ctx)
    } else {
        Ok(value)
    }
}

#[rquickjs::function]
fn module_namespace<'js>(ctx: Ctx<'js>, id: f64) -> Result<Value<'js>> {
    let module = module_snapshot(&ctx, id)?;
    let module_ctx = unsafe { Ctx::from_raw(module.context_raw) };
    let value =
        unsafe { qjs::JS_GetModuleNamespace(module_ctx.as_raw().as_ptr(), module.raw.as_ptr()) };
    if unsafe { qjs::JS_IsException(value) } {
        let thrown = module_ctx.catch();
        let persistent = Persistent::save(&module_ctx, thrown);
        return Err(failure_error(&ctx, VmEvalFailure::Thrown(persistent)));
    }
    let value = unsafe { Value::from_raw(module_ctx.clone(), value) };
    if module.context_handle.is_some() {
        let persistent = Persistent::save(&module_ctx, value);
        drop(module_ctx);
        persistent.restore(&ctx)
    } else {
        Ok(value)
    }
}

#[rquickjs::function]
fn module_status<'js>(ctx: Ctx<'js>, id: f64) -> Result<i32> {
    let module = module_snapshot(&ctx, id)?;
    Ok(unsafe { njs_vm_module_status(module.raw.as_ptr()) })
}

#[rquickjs::function]
fn module_has_exception<'js>(ctx: Ctx<'js>, id: f64) -> Result<bool> {
    let module = module_snapshot(&ctx, id)?;
    Ok(unsafe { njs_vm_module_has_exception(module.raw.as_ptr()) } != 0)
}

#[rquickjs::function]
fn free_module<'js>(ctx: Ctx<'js>, id: f64) -> Result<()> {
    let Ok(id) = module_key(&ctx, id) else {
        return Ok(());
    };
    super::state::<VmState>(&ctx)
        .modules
        .borrow_mut()
        .remove(&id);
    Ok(())
}

enum VmEvalFailure {
    /// An exception from the evaluation realm, owned through a Persistent so
    /// it can be rethrown in the caller's realm.
    Thrown(Persistent<Value<'static>>),
    Timeout(f64),
    Other(String),
}

fn capture_failure<'js>(ctx: &Ctx<'js>, error: JsError) -> VmEvalFailure {
    if matches!(error, JsError::Exception) {
        let value = ctx.catch();
        VmEvalFailure::Thrown(Persistent::save(ctx, value))
    } else {
        VmEvalFailure::Other(error.to_string())
    }
}

fn failure_error<'js>(ctx: &Ctx<'js>, failure: VmEvalFailure) -> JsError {
    match failure {
        VmEvalFailure::Thrown(persistent) => match persistent.restore(ctx) {
            Ok(value) => ctx.throw(value),
            Err(error) => error,
        },
        VmEvalFailure::Timeout(timeout_ms) => timeout_error(ctx, timeout_ms),
        VmEvalFailure::Other(message) => Exception::throw_internal(ctx, &message),
    }
}

fn timeout_error<'js>(ctx: &Ctx<'js>, timeout_ms: f64) -> JsError {
    let message = format!("Script execution timed out after {timeout_ms}ms");
    match Exception::from_message(ctx.clone(), &message) {
        Ok(exception) => {
            if let Err(error) = exception
                .as_object()
                .set("code", "ERR_SCRIPT_EXECUTION_TIMEOUT")
            {
                return error;
            }
            ctx.throw(exception.into_object().into_value())
        }
        Err(error) => error,
    }
}

fn exception_is_interrupted(value: &Value<'_>) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let name = object
        .get::<_, Option<String>>("name")
        .ok()
        .flatten()
        .unwrap_or_default();
    let message = object
        .get::<_, Option<String>>("message")
        .ok()
        .flatten()
        .unwrap_or_default();
    name == "InternalError" && message.contains("interrupt") || message.contains("interrupted")
}

fn eval_script<'js>(
    ctx: &Ctx<'js>,
    source: &str,
    filename: &str,
    line_offset: i32,
    column_offset: i32,
    timeout_ms: f64,
    compile_only: bool,
) -> std::result::Result<Value<'js>, VmEvalFailure> {
    let guard = TimeoutGuard::install(&ctx, timeout_ms);
    let result = raw_eval(
        ctx,
        source,
        filename,
        line_offset,
        column_offset,
        compile_only,
    );
    match result {
        Ok(value) => Ok(value),
        Err(error) => {
            if !matches!(error, JsError::Exception) {
                return Err(VmEvalFailure::Other(error.to_string()));
            }
            let value = ctx.catch();
            let deadline_expired = guard
                .deadline
                .map(|deadline| Instant::now() >= deadline)
                .unwrap_or(false);
            if deadline_expired && exception_is_interrupted(&value) {
                Err(VmEvalFailure::Timeout(timeout_ms))
            } else {
                Err(VmEvalFailure::Thrown(Persistent::save(ctx, value)))
            }
        }
    }
}

fn raw_eval<'js>(
    ctx: &Ctx<'js>,
    source: &str,
    filename: &str,
    line_offset: i32,
    column_offset: i32,
    compile_only: bool,
) -> Result<Value<'js>> {
    let source = if column_offset > 0 {
        let mut adjusted = String::with_capacity(source.len() + column_offset as usize);
        adjusted.extend(std::iter::repeat_n(' ', column_offset as usize));
        adjusted.push_str(source);
        adjusted
    } else {
        source.to_string()
    };
    let source = CString::new(source)
        .map_err(|_| Exception::throw_type(ctx, "source must not contain NUL bytes"))?;
    let filename = CString::new(crate::engine::loader::script_label(filename, "vm").as_bytes())
        .map_err(|_| Exception::throw_type(ctx, "filename must not contain NUL bytes"))?;

    let mut options = qjs::JSEvalOptions {
        version: qjs::JS_EVAL_OPTIONS_VERSION as i32,
        eval_flags: qjs::JS_EVAL_TYPE_GLOBAL as i32
            | if compile_only {
                qjs::JS_EVAL_FLAG_COMPILE_ONLY as i32
            } else {
                0
            },
        filename: filename.as_ptr(),
        line_num: (1 + line_offset).max(1),
    };
    // SAFETY: both C strings outlive the call, and the context belongs to the
    // same runtime as the caller.
    let value = unsafe {
        qjs::JS_Eval2(
            ctx.as_raw().as_ptr(),
            source.as_ptr(),
            source.as_bytes().len() as _,
            &mut options,
        )
    };
    if unsafe { qjs::JS_IsException(value) } {
        // Timeout interruptions are uncatchable; reset the flag so the caller
        // can decide whether to surface a normal timeout error.
        unsafe { qjs::JS_ResetUncatchableError(ctx.as_raw().as_ptr()) };
        let value = ctx.catch();
        return Err(ctx.throw(value));
    }
    // SAFETY: JS_Eval2 returns an owned JSValue on success.
    unsafe { Ok(Value::from_raw(ctx.clone(), value)) }
}

// Each realm gets its own constructors. Share the private resource registry
// so WASI can recognize a memory created in another realm of this runtime.
#[cfg(feature = "wasm")]
fn install_wasm_realm(ctx: &Ctx, sandbox: &Ctx) -> Result<()> {
    use crate::engine::internal::import;
    let resources: Object = import(ctx, "wasm.js")?.get("resources")?;
    let shared = Persistent::save(ctx, resources).restore(sandbox)?;
    import(sandbox, "wasm.js")?
        .get::<_, rquickjs::Function>("install")?
        .call((shared,))
}
