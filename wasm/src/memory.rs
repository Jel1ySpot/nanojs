//! Fixed-length QuickJS views of wasmi linear memory. The ArrayBuffer holds
//! a GC-visible reference to its Machine, even if only a typed array survives.
use super::*;
use nanojs_quickjs as qjs;

extern "C" {
    fn njs_wasm_buffer(
        ctx: *mut qjs::JSContext,
        owner: qjs::JSValue,
        previous: qjs::JSValue,
        data: *mut u8,
        len: usize,
    ) -> qjs::JSValue;
}

pub(super) struct View<'js> {
    id: usize,
    memory: Memory,
    len: usize,
    pub buffer: ArrayBuffer<'js>,
}

// Guest growth may reallocate storage. No JS runs inside the interpreter.
// Invalidate stale pointers before any JS callback, result conversion or trap.
pub(super) fn invalidate<'js>(
    store: &mut impl wasmi::AsContextMut<Data = Host<'js>>,
    force: Option<usize>,
) {
    let mut ctx = store.as_context_mut();
    let mut i = 0;
    while i < ctx.data().views.len() {
        let view = &ctx.data().views[i];
        if force == Some(view.id) || view.memory.data_size(&ctx) != view.len {
            ctx.data_mut().views.swap_remove(i).buffer.detach();
        } else {
            i += 1;
        }
    }
}

pub(super) fn wrap<'js>(
    ctx: Ctx<'js>,
    owner: Value<'js>,
    previous: Option<ArrayBuffer<'js>>,
    ptr: *mut u8,
    len: usize,
) -> Result<ArrayBuffer<'js>> {
    let previous = previous.into_js(&ctx)?;
    // SAFETY: null requests a standalone allocation. Otherwise the owner keeps
    // the store alive, and invalidate() detaches the view on every growth path.
    // QuickJS forbids transferring the storage to an untracked buffer.
    unsafe {
        let raw = njs_wasm_buffer(
            ctx.as_raw().as_ptr(),
            owner.as_raw(),
            previous.as_raw(),
            ptr,
            len,
        );
        if qjs::JS_IsException(raw) {
            return Err(rquickjs::Error::Exception);
        }
        ArrayBuffer::from_value(Value::from_raw(ctx, raw)).ok_or(rquickjs::Error::Unknown)
    }
}

pub(super) fn standalone(ctx: Ctx, len: usize) -> Result<ArrayBuffer> {
    wrap(
        ctx.clone(),
        Value::new_undefined(ctx),
        None,
        std::ptr::null_mut(),
        len,
    )
}

pub(super) fn buffer<'js>(
    ctx: Ctx<'js>,
    owner: Class<'js, Machine<'js>>,
    id: usize,
    previous: Option<ArrayBuffer<'js>>,
) -> Result<ArrayBuffer<'js>> {
    let mut machine = owner.try_borrow_mut()?;
    let memory = machine
        .items
        .get(id)
        .and_then(|v| v.into_memory())
        .ok_or_else(|| error(&ctx, "missing memory"))?;
    view(&mut machine.store, owner.as_value(), id, memory, previous)
}

pub(super) fn view<'js>(
    store: &mut impl wasmi::AsContextMut<Data = Host<'js>>,
    owner: &Value<'js>,
    id: usize,
    memory: Memory,
    previous: Option<ArrayBuffer<'js>>,
) -> Result<ArrayBuffer<'js>> {
    let mut store = store.as_context_mut();
    if let Some(view) = store.data().views.iter().find(|v| v.id == id) {
        return Ok(view.buffer.clone());
    }
    let len = memory.data_size(&store);
    let ptr = memory.data_ptr(&store);
    let buffer = wrap(owner.ctx().clone(), owner.clone(), previous, ptr, len)?;
    store.data_mut().views.push(View {
        id,
        memory,
        len,
        buffer: buffer.clone(),
    });
    Ok(buffer)
}
