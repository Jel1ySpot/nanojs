use super::{module_context, module_snapshot, VmModule, VmState};
use crate::native::state;
use rquickjs::{qjs, Ctx, Exception, Function, Result, Value};
use std::{ffi::CString, ptr::NonNull};

extern "C" {
    fn njs_vm_source_phase(module: *mut qjs::JSModuleDef, index: i32) -> i32;
    fn njs_vm_module_has_tla(module: *mut qjs::JSModuleDef) -> qjs::c_int;
    fn njs_vm_module_attributes(
        ctx: *mut qjs::JSContext,
        module: *mut qjs::JSModuleDef,
        index: i32,
    ) -> qjs::JSValue;
}
#[rquickjs::function]
pub(super) fn source_phase(ctx: Ctx<'_>, id: f64, index: i32) -> Result<bool> {
    let module = module_snapshot(&ctx, id)?;
    Ok(unsafe { njs_vm_source_phase(module.raw.as_ptr(), index) != 0 })
}
#[rquickjs::function]
pub(super) fn has_tla(ctx: Ctx<'_>, id: f64) -> Result<bool> {
    let module = module_snapshot(&ctx, id)?;
    Ok(unsafe { njs_vm_module_has_tla(module.raw.as_ptr()) != 0 })
}
#[rquickjs::function]
pub(super) fn attributes<'js>(ctx: Ctx<'js>, id: f64, index: i32) -> Result<Value<'js>> {
    let module = module_snapshot(&ctx, id)?;
    let value =
        unsafe { njs_vm_module_attributes(ctx.as_raw().as_ptr(), module.raw.as_ptr(), index) };
    if unsafe { qjs::JS_IsException(value) } {
        return Err(rquickjs::Error::Exception);
    }
    Ok(unsafe { Value::from_raw(ctx, value) })
}
#[rquickjs::function]
pub(super) fn set_initializer<'js>(ctx: Ctx<'js>, id: f64, callback: Function<'js>) -> Result<()> {
    let module = module_snapshot(&ctx, id)?;
    // QuickJS traces the callback and consumes the duplicate.
    unsafe {
        let raw = ctx.as_raw().as_ptr();
        qjs::JS_SetModulePrivateValue(
            raw,
            module.raw.as_ptr(),
            qjs::JS_DupValue(raw, callback.as_raw()),
        );
    }
    Ok(())
}
unsafe extern "C" fn evaluate(ctx: *mut qjs::JSContext, module: *mut qjs::JSModuleDef) -> i32 {
    let callback = qjs::JS_GetModulePrivateValue(ctx, module);
    let result = qjs::JS_Call(ctx, callback, qjs::JS_UNDEFINED, 0, std::ptr::null_mut());
    qjs::JS_FreeValue(ctx, callback);
    if qjs::JS_IsException(result) {
        return -1;
    }
    qjs::JS_FreeValue(ctx, result);
    0
}
#[rquickjs::function]
pub(super) fn synthetic<'js>(
    ctx: Ctx<'js>,
    handle: f64,
    identifier: String,
    names: Vec<String>,
) -> Result<f64> {
    let (realm, context_handle) = module_context(&ctx, handle)?;
    let context_raw = realm.as_raw();
    let identifier =
        CString::new(crate::engine::loader::script_label(&identifier, "vm").as_bytes())?;
    let names = names
        .into_iter()
        .map(CString::new)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let raw = NonNull::new(unsafe {
        qjs::JS_NewCModule(context_raw.as_ptr(), identifier.as_ptr(), Some(evaluate))
    })
    .ok_or(rquickjs::Error::Exception)?;
    for name in names {
        if unsafe { qjs::JS_AddModuleExport(context_raw.as_ptr(), raw.as_ptr(), name.as_ptr()) } < 0
        {
            return Err(ctx.throw(realm.catch()));
        }
    }
    let id = state::<VmState>(&ctx).modules.borrow_mut().add(VmModule {
        raw,
        context_raw,
        context_handle,
        dependencies: Vec::new(),
        dependencies_set: true,
        linked: false,
        synthetic: true,
    });
    Ok(id as f64)
}
#[rquickjs::function]
pub(super) fn set_export<'js>(
    ctx: Ctx<'js>,
    id: f64,
    name: String,
    value: Value<'js>,
) -> Result<()> {
    let module = module_snapshot(&ctx, id)?;
    if !module.synthetic || !module.linked {
        return Err(Exception::throw_type(
            &ctx,
            "Expected a linked synthetic module",
        ));
    }
    let name = CString::new(name)?;
    let raw = ctx.as_raw().as_ptr();
    // The setter consumes its argument on both success and failure.
    if unsafe {
        qjs::JS_SetModuleExport(
            raw,
            module.raw.as_ptr(),
            name.as_ptr(),
            qjs::JS_DupValue(raw, value.as_raw()),
        )
    } < 0
    {
        return Err(Exception::throw_reference(&ctx, "Unknown export"));
    }
    Ok(())
}
