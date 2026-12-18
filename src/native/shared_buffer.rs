//! Reference-counted backing stores for fixed-size SharedArrayBuffers.
use rquickjs::{qjs, Ctx, Exception, Result, Value};
use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

#[repr(C, align(16))]
struct Header {
    owners: AtomicUsize,
}

unsafe extern "C" fn allocate(_: *mut c_void, size: qjs::size_t) -> *mut c_void {
    let Some(total) = (size as usize).checked_add(size_of::<Header>()) else {
        return ptr::null_mut();
    };
    let header = libc::malloc(total).cast::<Header>();
    if header.is_null() {
        return ptr::null_mut();
    }
    header.write(Header {
        owners: AtomicUsize::new(1),
    });
    header.add(1).cast()
}
// External addon allocations have no room for our private prefix. Keep their
// ownership in a side table shared by worker runtimes and release the last
// owner outside the lock. The callback is the Node-API no-env variant.
#[cfg(feature = "node")]
struct External {
    owners: usize,
    finalize: Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>,
    hint: usize,
}
#[cfg(feature = "node")]
static EXTERNAL: std::sync::LazyLock<Mutex<std::collections::HashMap<usize, External>>> =
    std::sync::LazyLock::new(Default::default);

#[cfg(feature = "node")]
#[no_mangle]
unsafe extern "C" fn njs_external_sab(
    ctx: *mut qjs::JSContext,
    data: *mut u8,
    len: usize,
    finalize: Option<unsafe extern "C" fn(*mut c_void, *mut c_void)>,
    hint: *mut c_void,
    result: *mut qjs::JSValue,
) -> bool {
    {
        let mut map = EXTERNAL.lock().unwrap();
        if data.is_null() || map.contains_key(&(data as usize)) {
            return false;
        }
        map.insert(
            data as usize,
            External {
                owners: 0,
                finalize,
                hint: hint as usize,
            },
        );
    }
    *result = qjs::JS_NewArrayBuffer(ctx, data, len as _, 0, None, ptr::null_mut(), true);
    if qjs::JS_IsException(*result) {
        EXTERNAL.lock().unwrap().remove(&(data as usize));
    }
    true
}

unsafe extern "C" fn retain(_: *mut c_void, data: *mut c_void) {
    #[cfg(feature = "node")]
    if let Some(ext) = EXTERNAL.lock().unwrap().get_mut(&(data as usize)) {
        ext.owners += 1;
        return;
    }
    let header = data.cast::<Header>().sub(1);
    (*header).owners.fetch_add(1, Ordering::Relaxed);
}
unsafe extern "C" fn release(_: *mut c_void, data: *mut c_void) {
    #[cfg(feature = "node")]
    {
        let mut map = EXTERNAL.lock().unwrap();
        if let Some(ext) = map.get_mut(&(data as usize)) {
            ext.owners -= 1;
            if ext.owners == 0 {
                let ext = map.remove(&(data as usize)).unwrap();
                drop(map);
                if let Some(f) = ext.finalize {
                    f(data, ext.hint as *mut c_void);
                }
            }
            return;
        }
    }
    let header = data.cast::<Header>().sub(1);
    if (*header).owners.fetch_sub(1, Ordering::AcqRel) == 1 {
        libc::free(header.cast())
    }
}

pub(super) fn install(ctx: &Ctx) {
    let functions = qjs::JSSharedArrayBufferFunctions {
        sab_alloc: Some(allocate),
        sab_free: Some(release),
        sab_dup: Some(retain),
        sab_opaque: ptr::null_mut(),
    };
    // QuickJS copies this table before any application code can allocate a buffer.
    unsafe {
        let runtime = qjs::JS_GetRuntime(ctx.as_raw().as_ptr());
        qjs::JS_SetSharedArrayBufferFunctions(runtime, &functions);
        qjs::JS_SetCanBlock(runtime, true);
    }
}

pub(super) struct Backing {
    data: NonNull<u8>,
    len: qjs::size_t,
}
// cwd belongs to the process, including workers created by independent engines.
static CWD_COUNTER: Mutex<Option<Backing>> = Mutex::new(None);

pub(super) fn cwd_counter<'js>(ctx: &Ctx<'js>) -> Result<Value<'js>> {
    let mut slot = CWD_COUNTER.lock().unwrap();
    if slot.is_none() {
        // The shared buffer allocator returns aligned storage with one owning reference.
        let data = unsafe { allocate(ptr::null_mut(), 4) }.cast::<u8>();
        let data = NonNull::new(data)
            .ok_or_else(|| Exception::throw_internal(ctx, "Cannot allocate cwd counter"))?;
        unsafe {
            data.cast::<std::sync::atomic::AtomicU32>()
                .as_ptr()
                .write(std::sync::atomic::AtomicU32::new(0))
        };
        *slot = Some(Backing { data, len: 4 });
    }
    let counter = slot.as_ref().unwrap().clone();
    drop(slot);
    counter.attach(ctx)
}

pub(super) fn cwd_changed() {
    if let Some(counter) = CWD_COUNTER.lock().unwrap().as_ref() {
        // Workers access this private word only with Atomics.load.
        unsafe { counter.data.cast::<std::sync::atomic::AtomicU32>().as_ref() }
            .fetch_add(1, Ordering::SeqCst);
    }
}
// The only cross-thread operation on the backing is atomic ownership management.
// QuickJS owns all access to the shared bytes.
unsafe impl Send for Backing {}
impl Clone for Backing {
    fn clone(&self) -> Self {
        unsafe { retain(ptr::null_mut(), self.data.as_ptr().cast()) }
        Self {
            data: self.data,
            len: self.len,
        }
    }
}
impl Drop for Backing {
    fn drop(&mut self) {
        unsafe { release(ptr::null_mut(), self.data.as_ptr().cast()) }
    }
}
#[rquickjs::function]
pub(super) fn shared_view<'js>(ctx: Ctx<'js>, value: Value<'js>) -> Result<Value<'js>> {
    Backing::capture(&ctx, value)?.attach(&ctx)
}

#[cfg(feature = "wasm")]
#[rquickjs::function]
pub(super) fn wasm_storage<'js>(ctx: Ctx<'js>, capacity: u32) -> Result<Value<'js>> {
    // calloc leaves untouched pages demand-zero until the guest grows into them.
    let header =
        unsafe { libc::calloc(1, size_of::<Header>() + capacity as usize) }.cast::<Header>();
    if header.is_null() {
        return Err(Exception::throw_range(
            &ctx,
            "WebAssembly.Memory(): could not allocate memory",
        ));
    }
    let data = unsafe {
        header.write(Header {
            owners: AtomicUsize::new(1),
        });
        NonNull::new_unchecked(header.add(1).cast())
    };
    Backing {
        data,
        len: capacity.into(),
    }
    .attach(&ctx)
}

#[cfg(feature = "wasm")]
#[rquickjs::function]
pub(super) fn wasm_prefix<'js>(
    ctx: Ctx<'js>,
    value: Value<'js>,
    length: u32,
) -> Result<Value<'js>> {
    let mut storage = Backing::capture(&ctx, value)?;
    if length as usize > storage.len as usize {
        return Err(Exception::throw_range(
            &ctx,
            "WebAssembly.Memory growth exceeds limit",
        ));
    }
    storage.len = length.into();
    storage.attach(&ctx)
}

impl Backing {
    pub(super) fn capture<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> Result<Self> {
        let mut len = 0;
        unsafe {
            if qjs::JS_IsArrayBuffer(value.as_raw()) {
                return Err(Exception::throw_type(ctx, "Expected SharedArrayBuffer"));
            }
            let data = NonNull::new(qjs::JS_GetArrayBuffer(
                ctx.as_raw().as_ptr(),
                &mut len,
                value.as_raw(),
            ))
            .ok_or(rquickjs::Error::Exception)?;
            retain(ptr::null_mut(), data.as_ptr().cast());
            Ok(Self { data, len })
        }
    }
    pub(super) fn attach<'js>(&self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        // JS_NewArrayBuffer takes its own reference via sab_dup on success.
        unsafe {
            let raw = qjs::JS_NewArrayBuffer(
                ctx.as_raw().as_ptr(),
                self.data.as_ptr(),
                self.len,
                0,
                None,
                ptr::null_mut(),
                true,
            );
            if qjs::JS_IsException(raw) {
                return Err(rquickjs::Error::Exception);
            }
            Ok(Value::from_raw(ctx.clone(), raw))
        }
    }
}
