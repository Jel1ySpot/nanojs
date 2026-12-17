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

mod cache;
mod modules;
use super::handle::HandleTable;
use std::cell::{Cell, RefCell};
use std::ffi::{CStr, CString};
use std::ptr::NonNull;
use std::rc::Rc;
use std::time::{Duration, Instant};

use rquickjs::{qjs, Ctx, Error as JsError, Exception, Object, Persistent, Result, Value};

/// A context created by `vm.createContext`.
struct VmRealm {
    raw: NonNull<qjs::JSContext>,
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
    synthetic: bool,
}

impl Drop for VmRealm {
    fn drop(&mut self) {
        // JS_NewContext gave the table an owning reference.
        unsafe {
            njs_vm_clear_jobs(self.raw.as_ptr());
            qjs::JS_FreeContext(self.raw.as_ptr())
        };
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
    timeout_ms: Cell<f64>,
    #[cfg(all(feature = "async-io", unix))]
    sigint: RefCell<Vec<super::signals::InterruptWatch>>,
    #[cfg(feature = "async-io")]
    terminate: RefCell<Option<std::sync::Arc<std::sync::atomic::AtomicBool>>>,
}

// Additive helpers compiled into the vendored QuickJS.  The public module API
// exposes neither requested specifiers nor linking of already-compiled
// modules, and `vm.SourceTextModule.link` has to supply exact module
// dependency pairs rather than relying on a runtime-wide loader.
extern "C" {
    fn njs_vm_lexical_snapshot(ctx: *mut qjs::JSContext) -> qjs::JSValue;
    fn njs_vm_set_global(
        ctx: *mut qjs::JSContext,
        global: qjs::JSValue,
        disable_eval: bool,
        after: bool,
        callback: qjs::JSValue,
    );
    fn njs_vm_checkpoint(ctx: *mut qjs::JSContext) -> i32;
    fn njs_vm_clear_jobs(ctx: *mut qjs::JSContext);
    fn njs_vm_bind_import(ctx: *mut qjs::JSContext, code: qjs::JSValue, callback: qjs::JSValue);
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

pub(crate) fn disable_eval(ctx: &Ctx) {
    // An undefined global keeps the existing main realm intact.
    unsafe {
        njs_vm_set_global(
            ctx.as_raw().as_ptr(),
            qjs::JS_UNDEFINED,
            true,
            false,
            qjs::JS_UNDEFINED,
        )
    }
}

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    install_interrupt(ctx);
    let vm = Object::new(ctx.clone())?;
    vm.set("createContext", js_create_context)?;
    vm.set("contextGlobal", js_context_global)?;
    vm.set("lexicalSnapshot", js_lexical_snapshot)?;
    vm.set("destroyContext", js_destroy_context)?;
    vm.set("configureContext", js_configure_context)?;
    vm.set("checkpoint", js_checkpoint)?;
    #[cfg(all(feature = "async-io", unix))]
    vm.set("sigint", js_sigint)?;
    vm.set("memoryByContext", js_memory_by_context)?;
    vm.set("runInContext", js_run_in_context)?;
    vm.set("runInThisContext", js_run_in_this_context)?;
    vm.set("validateSource", js_validate_source)?;
    vm.set("cachedData", cache::js_cached_data)?;
    vm.set("validateFunction", js_validate_function)?;
    vm.set("markFunction", js_mark_function)?;
    vm.set("compileModule", js_compile_module)?;
    vm.set("hasTla", modules::js_has_tla)?;
    vm.set("sourcePhase", modules::js_source_phase)?;
    vm.set("moduleAttributes", modules::js_attributes)?;
    vm.set("setInitializer", modules::js_set_initializer)?;
    vm.set("synthetic", modules::js_synthetic)?;
    vm.set("setExport", modules::js_set_export)?;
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
    if unsafe { crate::engine::worker_heap::njs_heap_exhausted(_runtime) } {
        return 1;
    }
    #[cfg(all(feature = "async-io", unix))]
    if state
        .sigint
        .borrow()
        .iter()
        .any(|watch| watch.interrupted())
    {
        return 1;
    }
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
    previous_ms: f64,
    duration_ms: f64,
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
        let previous_ms = state.timeout_ms.get();
        let (deadline, duration_ms) =
            if previous.is_some() && (deadline.is_none() || previous <= deadline) {
                (previous, previous_ms)
            } else {
                (deadline, timeout_ms)
            };
        state.timeout.set(deadline);
        state.timeout_ms.set(duration_ms);
        Self {
            state,
            previous,
            previous_ms,
            duration_ms,
            deadline,
        }
    }
}

impl Drop for TimeoutGuard {
    fn drop(&mut self) {
        self.state.timeout.set(self.previous);
        self.state.timeout_ms.set(self.previous_ms);
    }
}

#[rquickjs::function]
fn create_context<'js>(ctx: Ctx<'js>, _allow_wasm: bool) -> Result<f64> {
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

    {
        let sandbox = unsafe { Ctx::from_raw(raw) };
        if let Err(error) = crate::engine::intl::install(&sandbox) {
            unsafe { qjs::JS_FreeContext(raw.as_ptr()) };
            return Err(error);
        }
        #[cfg(feature = "wasm")]
        if let Err(error) = install_wasm_realm(&ctx, &sandbox, _allow_wasm) {
            unsafe { qjs::JS_FreeContext(raw.as_ptr()) };
            return Err(error);
        }
    }

    let id = super::state::<VmState>(&ctx)
        .realms
        .borrow_mut()
        .add(VmRealm { raw });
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
fn lexical_snapshot<'js>(ctx: Ctx<'js>, handle: f64) -> Result<Value<'js>> {
    let (realm, _) = module_context(&ctx, handle)?;
    // SAFETY: both contexts belong to this runtime on its owner thread.
    // QuickJS returns an owned snapshot or leaves a pending exception.
    unsafe {
        let raw = njs_vm_lexical_snapshot(realm.as_raw().as_ptr());
        if qjs::JS_IsException(raw) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Value::from_raw(ctx, raw))
    }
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

#[rquickjs::function]
fn configure_context<'js>(
    ctx: Ctx<'js>,
    handle: f64,
    global: Value<'js>,
    disable_eval: bool,
    after: bool,
    callback: Value<'js>,
) -> Result<()> {
    let raw = realm_raw(&ctx, handle)?;
    // The proxy and this realm live on the same QuickJS runtime.
    unsafe {
        njs_vm_set_global(
            raw.as_ptr(),
            global.as_raw(),
            disable_eval,
            after,
            callback.as_raw(),
        );
    }
    Ok(())
}

#[rquickjs::function]
fn memory_by_context(ctx: Ctx<'_>) -> Vec<f64> {
    extern "C" {
        fn njs_vm_context_bytes(ctx: *mut qjs::JSContext) -> qjs::size_t;
    }
    let state = super::state::<VmState>(&ctx);
    let realms = state.realms.borrow();
    std::iter::once(ctx.as_raw())
        .chain(realms.values().map(|realm| realm.raw))
        .map(|raw| unsafe { njs_vm_context_bytes(raw.as_ptr()) as f64 })
        .collect()
}
#[cfg(all(feature = "async-io", unix))]
#[rquickjs::function]
fn sigint(ctx: Ctx<'_>, enable: bool) -> Result<bool> {
    let state = super::state::<VmState>(&ctx);
    let mut watches = state.sigint.borrow_mut();
    if enable {
        watches.push(super::signals::InterruptWatch::install(&ctx)?);
        return Ok(false);
    }
    Ok(watches.pop().is_some_and(|w| w.interrupted()))
}
#[rquickjs::function]
fn checkpoint(ctx: Ctx<'_>, handle: f64, timeout_ms: f64) -> Result<()> {
    let raw = realm_raw(&ctx, handle)?;
    let guard = TimeoutGuard::install(&ctx, timeout_ms);
    if unsafe { njs_vm_checkpoint(raw.as_ptr()) } < 0 {
        reset_interrupt(&ctx);
        let thrown = unsafe { Ctx::from_raw(raw) }.catch();
        if guard.deadline.is_some_and(|d| Instant::now() >= d) && exception_is_interrupted(&thrown)
        {
            return Err(timeout_error(&ctx, guard.duration_ms));
        }
        return Err(ctx.throw(thrown));
    }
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
    callback: Value<'js>,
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
            callback.as_raw(),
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
    callback: Value<'js>,
) -> Result<Value<'js>> {
    match eval_script(
        &ctx,
        &source,
        &filename,
        line_offset,
        column_offset,
        timeout_ms,
        false,
        callback.as_raw(),
    ) {
        Ok(value) => Ok(value),
        Err(failure) => Err(failure_error(&ctx, failure)),
    }
}

#[rquickjs::function]
fn mark_function(value: rquickjs::Function<'_>, column: i32) {
    extern "C" {
        fn njs_vm_mark_function(value: qjs::JSValue, column: i32);
    }
    unsafe {
        njs_vm_mark_function(value.as_raw(), column);
    }
}
#[rquickjs::function]
fn validate_function(ctx: Ctx<'_>, source: String) -> Result<bool> {
    extern "C" {
        fn njs_vm_check_function(
            code: qjs::JSValue,
            source: *const qjs::c_char,
            len: qjs::size_t,
        ) -> i32;
    }
    let code = raw_eval(&ctx, &source, "<anonymous>", 0, 0, true, qjs::JS_UNDEFINED)?;
    Ok(unsafe {
        njs_vm_check_function(code.as_raw(), source.as_ptr().cast(), source.len() as _) != 0
    })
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
        qjs::JS_UNDEFINED,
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
    synthetic: bool,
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
            synthetic: module.synthetic,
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
    callback: Value<'js>,
) -> Result<f64> {
    let (module_ctx, context_handle) = module_context(&ctx, handle)?;
    let context_raw = module_ctx.as_raw();
    let source = indent_module_source(&source, column_offset);
    let source = CString::new(source)
        .map_err(|_| Exception::throw_type(&ctx, "source must not contain NUL bytes"))?;
    let identifier =
        CString::new(crate::engine::loader::script_label(&identifier, "vm").as_bytes())
            .map_err(|_| Exception::throw_type(&ctx, "identifier must not contain NUL bytes"))?;

    // Vendored QuickJS flags: NJS_EVAL_FLAG_SKIP_MODULE_RESOLVE (1 << 30) and
    // NJS_EVAL_FLAG_SOURCE_PHASE (1 << 29).
    const SKIP_MODULE_RESOLVE: i32 = 1 << 30;
    const SOURCE_PHASE: i32 = 1 << 29;
    let source_phase_flag = if ctx
        .userdata::<crate::engine::Startup>()
        .is_some_and(|startup| startup.source_phase)
    {
        SOURCE_PHASE
    } else {
        0
    };

    let mut options = qjs::JSEvalOptions {
        version: qjs::JS_EVAL_OPTIONS_VERSION as i32,
        eval_flags: qjs::JS_EVAL_TYPE_MODULE as i32
            | qjs::JS_EVAL_FLAG_STRICT as i32
            | qjs::JS_EVAL_FLAG_COMPILE_ONLY as i32
            | SKIP_MODULE_RESOLVE
            | source_phase_flag,
        filename: identifier.as_ptr(),
        line_num: line_offset.saturating_add(1).max(1),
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
        reset_interrupt(&ctx);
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
    unsafe {
        njs_vm_bind_import(context_raw.as_ptr(), value, callback.as_raw());
    }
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
            synthetic: false,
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
        reset_interrupt(&ctx);
        let thrown = module_ctx.catch();
        let deadline_expired = guard
            .deadline
            .map(|deadline| Instant::now() >= deadline)
            .unwrap_or(false);
        if deadline_expired && exception_is_interrupted(&thrown) {
            return Err(failure_error(
                &ctx,
                VmEvalFailure::Timeout(guard.duration_ms),
            ));
        }
        let persistent = Persistent::save(&module_ctx, thrown);
        return Err(failure_error(&ctx, VmEvalFailure::Thrown(persistent)));
    }
    let value = unsafe { Value::from_raw(module_ctx.clone(), value) };
    if module.context_handle.is_some() {
        let rejected = unsafe {
            qjs::JS_PromiseState(module.context_raw.as_ptr(), value.as_raw())
                == qjs::JSPromiseStateEnum_JS_PROMISE_REJECTED
        };
        if !rejected && unsafe { njs_vm_checkpoint(module.context_raw.as_ptr()) } < 0 {
            reset_interrupt(&ctx);
            let thrown = module_ctx.catch();
            if guard.deadline.is_some_and(|d| Instant::now() >= d)
                && exception_is_interrupted(&thrown)
            {
                return Err(timeout_error(&ctx, guard.duration_ms));
            }
            return Err(ctx.throw(thrown));
        }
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
    callback: qjs::JSValue,
) -> std::result::Result<Value<'js>, VmEvalFailure> {
    let guard = TimeoutGuard::install(&ctx, timeout_ms);
    let result = raw_eval(
        ctx,
        source,
        filename,
        line_offset,
        column_offset,
        compile_only,
        callback,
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
                Err(VmEvalFailure::Timeout(guard.duration_ms))
            } else {
                Err(VmEvalFailure::Thrown(Persistent::save(ctx, value)))
            }
        }
    }
}

fn reset_interrupt(ctx: &Ctx) {
    // An explicit process.exit must cross the VM boundary uncatchably.
    if !ctx
        .userdata::<super::SharedData>()
        .is_some_and(|shared| shared.0.exiting.get())
    {
        unsafe { qjs::JS_ResetUncatchableError(ctx.as_raw().as_ptr()) };
    }
}

fn raw_eval<'js>(
    ctx: &Ctx<'js>,
    source: &str,
    filename: &str,
    line_offset: i32,
    column_offset: i32,
    compile_only: bool,
    callback: qjs::JSValue,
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
        eval_flags: (qjs::JS_EVAL_TYPE_GLOBAL | qjs::JS_EVAL_FLAG_COMPILE_ONLY) as i32,
        filename: filename.as_ptr(),
        line_num: line_offset.saturating_add(1).max(1),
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
    let value = unsafe {
        let raw = ctx.as_raw().as_ptr();
        if !compile_only && !qjs::JS_IsException(value) {
            njs_vm_bind_import(raw, value, callback);
            let result = qjs::JS_EvalFunction(raw, value);
            if !qjs::JS_IsException(result) && njs_vm_checkpoint(raw) < 0 {
                qjs::JS_FreeValue(raw, result);
                return {
                    reset_interrupt(ctx);
                    Err(JsError::Exception)
                };
            }
            result
        } else {
            value
        }
    };
    if unsafe { qjs::JS_IsException(value) } {
        // Timeout interruptions are uncatchable; reset the flag so the caller
        // can decide whether to surface a normal timeout error.
        reset_interrupt(ctx);
        let value = ctx.catch();
        return Err(ctx.throw(value));
    }
    // SAFETY: JS_Eval2 returns an owned JSValue on success.
    unsafe { Ok(Value::from_raw(ctx.clone(), value)) }
}

// Each realm gets its own constructors. Share the private resource registry
// so WASI can recognize a memory created in another realm of this runtime.
#[cfg(feature = "wasm")]
fn install_wasm_realm(ctx: &Ctx, sandbox: &Ctx, allow: bool) -> Result<()> {
    use crate::engine::internal::import;
    let resources: Object = import(ctx, "wasm.js")?.get("resources")?;
    let shared = Persistent::save(ctx, resources).restore(sandbox)?;
    import(sandbox, "wasm.js")?
        .get::<_, rquickjs::Function>("install")?
        .call((shared, allow))
}
