//! QuickJS entries and trusted standalone bytecode dependencies.
use super::{caught, js_error, EngineError, Format};
use rquickjs::{qjs, Context, Ctx, Error, Exception, Function, Module, Promise, Runtime, Value};
use std::cell::RefCell;
use std::ffi::{c_char, CStr, CString};

extern "C" {
    fn njs_read_entry(
        ctx: *mut qjs::JSContext,
        buf: *const u8,
        len: qjs::size_t,
        filename: *const c_char,
        debug_filename: *const c_char,
    ) -> qjs::JSValue;
}

/// Compile only the entry. Dependencies resolve at the deployment path.
pub fn compile(source: &str, format: Format) -> Result<Vec<u8>, EngineError> {
    let runtime = Runtime::new().map_err(js_error)?;
    let context = Context::full(&runtime).map_err(js_error)?;
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let (mut input, flags) = match format {
        // Vendored NJS_EVAL_FLAG_SKIP_MODULE_RESOLVE, also used by vm.SourceTextModule.
        Format::Esm => (source.to_owned(), qjs::JS_EVAL_TYPE_MODULE | (1 << 30)),
        Format::Cjs => (
            super::commonjs::wrap(source),
            qjs::JS_EVAL_TYPE_GLOBAL | super::commonjs::WRAPPED_SCRIPT,
        ),
    };
    input.push('\0');
    context.with(|ctx| {
        let raw = ctx.as_raw().as_ptr();
        // SAFETY: input has the required trailing NUL. The compile-only result
        // belongs to this context and the writer returns a separate allocation.
        unsafe {
            let obj = qjs::JS_Eval(
                raw,
                input.as_ptr().cast(),
                (input.len() - 1) as _,
                c"<entry>".as_ptr(),
                (flags | qjs::JS_EVAL_FLAG_COMPILE_ONLY) as _,
            );
            if qjs::JS_IsException(obj) {
                return Err(caught(&ctx, rquickjs::Error::Exception));
            }
            let mut len = 0;
            let buf = qjs::JS_WriteObject(
                raw,
                &mut len,
                obj,
                (qjs::JS_WRITE_OBJ_BYTECODE | qjs::JS_WRITE_OBJ_STRIP_SOURCE) as _,
            );
            qjs::JS_FreeValue(raw, obj);
            if buf.is_null() {
                return Err(caught(&ctx, rquickjs::Error::Exception));
            }
            let bytes = std::slice::from_raw_parts(buf, len as usize).to_vec();
            qjs::js_free(raw, buf.cast());
            Ok(bytes)
        }
    })
}

// Installed only by Engine::with_trusted_njc. Keep a validated ESM payload
// available across synchronous require and the context-only rquickjs callback.
#[derive(Default)]
pub(crate) struct DiskModules(RefCell<Option<(String, Vec<u8>)>>);

enum Dependency<'js> {
    Esm(Vec<u8>),
    Cjs(Function<'js>),
}

// SAFETY: the slot holds only owned Rust data.
unsafe impl<'js> rquickjs::JsLifetime<'js> for DiskModules {
    type Changed<'to> = Self;
}

impl DiskModules {
    fn get<'a>(ctx: &'a Ctx) -> rquickjs::Result<rquickjs::runtime::UserDataGuard<'a, Self>> {
        ctx.userdata::<Self>().ok_or_else(|| {
            Exception::throw_message(ctx, "Loading trusted NJC dependencies is disabled")
        })
    }

    #[cfg(all(feature = "node", feature = "async-io"))]
    pub(crate) fn inherit(ctx: &Ctx) -> Option<Self> {
        ctx.userdata::<Self>().map(|_| Self::default())
    }

    fn with_esm<T>(&self, id: &str, bytes: Vec<u8>, load: impl FnOnce() -> T) -> T {
        let previous = self.0.replace(Some((id.to_owned(), bytes)));
        let result = load();
        self.0.replace(previous);
        result
    }
}

fn invalid(ctx: &Ctx, path: &str, reason: &str) -> Error {
    let Ok(error) = Exception::from_message(ctx.clone(), &format!("{reason}: {path}")) else {
        return Error::Exception;
    };
    if let Err(e) = error.as_object().set("code", "ERR_INVALID_NJC") {
        return e;
    }
    error.throw()
}

impl DiskModules {
    fn read<'js>(
        &self,
        ctx: &Ctx<'js>,
        path: &str,
        requested: Option<&str>,
    ) -> rquickjs::Result<Dependency<'js>> {
        #[cfg(feature = "std-api")]
        let bytes =
            crate::native::fs::read_file(path).map_err(|e| crate::native::fs::throw(ctx, e))?;
        #[cfg(not(feature = "std-api"))]
        let bytes = std::fs::read(path)
            .map_err(|e| Error::new_loading_message(path, e.kind().to_string()))?;
        let entry = crate::njc::parse(&bytes).map_err(|e| invalid(ctx, path, e))?;
        let format = match entry.format {
            Format::Esm => "module",
            Format::Cjs => "commonjs",
        };
        if requested.is_some_and(|s| s != format) {
            let error =
                Exception::from_message(ctx.clone(), "Changing NJC format requires source")?;
            error.as_object().set("code", "ERR_NANOJS_UNSUPPORTED")?;
            return Err(error.throw());
        }
        match entry.format {
            Format::Esm => Ok(Dependency::Esm(entry.payload.to_vec())),
            // SAFETY: DiskModules requires Engine::with_trusted_njc.
            Format::Cjs => unsafe {
                cjs_wrapper(ctx, path, None, entry.payload).map(Dependency::Cjs)
            },
        }
    }
}

// Module::from_load_fn calls this synchronously. Consume the slot before
// linking any dependencies so recursive imports get their own payload.
unsafe extern "C" fn read_module(
    raw: *mut qjs::JSContext,
    name: *const c_char,
) -> *mut qjs::JSModuleDef {
    let ctx = Ctx::from_raw(std::ptr::NonNull::new_unchecked(raw));
    let Some((_, bytes)) = ctx.userdata::<DiskModules>().and_then(|disk| disk.0.take()) else {
        Exception::throw_message(&ctx, "Missing NJC module payload");
        return std::ptr::null_mut();
    };
    read_esm(&ctx, name, std::ptr::null(), &bytes)
}

pub(super) unsafe fn read_esm(
    ctx: &Ctx,
    name: *const c_char,
    debug: *const c_char,
    bytes: &[u8],
) -> *mut qjs::JSModuleDef {
    match read_entry(ctx, name, debug, Format::Esm, bytes) {
        Ok(value) => qjs::JS_VALUE_GET_PTR(value).cast(),
        Err(_) => std::ptr::null_mut(),
    }
}

pub(super) fn load<'js>(
    ctx: &Ctx<'js>,
    id: &str,
    path: &str,
    requested: Option<&str>,
) -> rquickjs::Result<Module<'js>> {
    let esm = || {
        // SAFETY: read_module only consumes validated, trusted ESM payloads.
        let module = unsafe { Module::from_load_fn(ctx.clone(), id, read_module)? };
        #[cfg(feature = "node")]
        super::loader::install_file_meta(ctx, &module, id)?;
        Ok(module)
    };
    let disk = DiskModules::get(ctx)?;
    if disk.0.borrow().as_ref().is_some_and(|(key, _)| key == id) {
        return esm();
    }
    match disk.read(ctx, path, requested)? {
        Dependency::Esm(bytes) => disk.with_esm(id, bytes, esm),
        Dependency::Cjs(wrapper) => {
            let source = super::loader::cjs_facade(path, std::iter::empty());
            let module = super::loader::declare_file_module(ctx, id, source)?;
            super::loader::install_cjs_loader(ctx, &module)?;
            let meta = module.meta()?;
            meta.set("cjsSource", wrapper)?;
            meta.set("fromDisk", true)?;
            Ok(module)
        }
    }
}

pub(super) fn require<'js>(
    ctx: Ctx<'js>,
    path: String,
    requested: Option<String>,
    require_module: Function<'js>,
) -> rquickjs::Result<Value<'js>> {
    if let Some(check) = crate::native::hook(&ctx, "moduleRead")? {
        check.call::<_, ()>((path.as_str(),))?;
    }
    let disk = DiskModules::get(&ctx)?;
    match disk.read(&ctx, &path, requested.as_deref())? {
        Dependency::Esm(bytes) => {
            disk.with_esm(&path, bytes, || require_module.call((path.as_str(),)))
        }
        Dependency::Cjs(wrapper) => Ok(wrapper.into_value()),
    }
}

// SAFETY: caller guarantees trusted bytecode from the matching engine.
unsafe fn read_entry(
    ctx: &Ctx,
    name: *const c_char,
    debug: *const c_char,
    format: Format,
    bytes: &[u8],
) -> rquickjs::Result<qjs::JSValue> {
    let raw = ctx.as_raw().as_ptr();
    let obj = njs_read_entry(raw, bytes.as_ptr(), bytes.len() as _, name, debug);
    if qjs::JS_IsException(obj) {
        return Err(rquickjs::Error::Exception);
    }
    let expected = match format {
        Format::Esm => qjs::JS_TAG_MODULE,
        Format::Cjs => qjs::JS_TAG_FUNCTION_BYTECODE,
    };
    if qjs::JS_VALUE_GET_TAG(obj) != expected {
        qjs::JS_FreeValue(raw, obj);
        return Err(invalid(
            ctx,
            &CStr::from_ptr(name).to_string_lossy(),
            "NJC entry format mismatch",
        ));
    }
    Ok(obj)
}

pub(super) unsafe fn cjs_wrapper<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    debug: Option<&CString>,
    bytes: &[u8],
) -> rquickjs::Result<Function<'js>> {
    let filename = CString::new(name)?;
    let debug = debug.map_or(std::ptr::null(), |s| s.as_ptr());
    let obj = read_entry(ctx, filename.as_ptr(), debug, Format::Cjs, bytes)?;
    let raw = ctx.as_raw().as_ptr();
    // JS_EvalFunction consumes the owned bytecode even on exception.
    let result = qjs::JS_EvalFunction(raw, obj);
    if qjs::JS_IsException(result) {
        return Err(Error::Exception);
    }
    Ok(super::commonjs::mark_wrapper(
        Value::from_raw(ctx.clone(), result).get()?,
    ))
}

pub(super) unsafe fn evaluate<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    format: Format,
    bytes: &[u8],
) -> rquickjs::Result<Promise<'js>> {
    if format == Format::Cjs {
        let wrapper = cjs_wrapper(ctx, name, None, bytes)?;
        let execute: Function = super::internal::import(ctx, "core.js")?.get("cjsExecuteEntry")?;
        let promise = ctx.eval("Promise.resolve()")?;
        execute.call::<_, Value>((wrapper, name, true))?;
        return Ok(promise);
    }
    let filename = CString::new(name)?;
    let obj = read_entry(ctx, filename.as_ptr(), std::ptr::null(), Format::Esm, bytes)?;
    let obj = Value::from_raw(ctx.clone(), obj);
    let raw = ctx.as_raw().as_ptr();
    #[cfg(feature = "node")]
    {
        let ptr = qjs::JS_VALUE_GET_PTR(obj.as_raw()).cast();
        let meta = qjs::JS_GetImportMeta(raw, ptr);
        if qjs::JS_IsException(meta) {
            return Err(rquickjs::Error::Exception);
        }
        let meta = Value::from_raw(ctx.clone(), meta);
        let url = crate::node_url::from_file_path(std::path::Path::new(name))
            .map_err(|e| Exception::throw_message(ctx, e.message()))?;
        let meta = meta.as_object().ok_or(rquickjs::Error::Unknown)?;
        meta.set("url", url)?;
        meta.set("main", true)?;
    }
    // JS_EvalFunction consumes the duplicate even on exception.
    let result = qjs::JS_EvalFunction(raw, qjs::JS_DupValue(raw, obj.as_raw()));
    if qjs::JS_IsException(result) {
        return Err(rquickjs::Error::Exception);
    }
    Value::from_raw(ctx.clone(), result).get()
}
