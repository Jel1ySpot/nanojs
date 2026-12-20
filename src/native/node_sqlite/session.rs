use super::*;
pub(super) struct ApplyCallbacks {
    pub(super) filter: Option<JsCallable>,
    pub(super) on_conflict: Option<JsCallable>,
    pub(super) aborted: bool,
}

pub(super) unsafe extern "C" fn filter_trampoline(
    data: *mut c_void,
    table: *const c_char,
) -> c_int {
    let callbacks = unsafe { &mut *(data as *mut ApplyCallbacks) };
    let Some(filter) = callbacks.filter.as_ref() else {
        return 1;
    };
    let table = if table.is_null() {
        None
    } else {
        Some(
            unsafe { CStr::from_ptr(table) }
                .to_string_lossy()
                .into_owned(),
        )
    };
    match filter.invoke(|ctx, function| {
        let mut args = Args::new_unsized(ctx.clone());
        args.push_arg(table)?;
        let result: Value = function.call_arg(args)?;
        Ok(js_truthy(ctx, &result))
    }) {
        Ok(allowed) => i32::from(allowed),
        Err(error) => {
            filter.report_error(error);
            callbacks.aborted = true;
            0
        }
    }
}

pub(super) unsafe extern "C" fn conflict_trampoline(
    data: *mut c_void,
    conflict: c_int,
    _iterator: *mut ffi::sqlite3_changeset_iter,
) -> c_int {
    let callbacks = unsafe { &mut *(data as *mut ApplyCallbacks) };
    let Some(on_conflict) = callbacks.on_conflict.as_ref() else {
        callbacks.aborted = true;
        return ffi::SQLITE_CHANGESET_ABORT;
    };
    match on_conflict.invoke(|ctx, function| {
        let mut args = Args::new_unsized(ctx.clone());
        args.push_arg(conflict)?;
        let result: Value = function.call_arg(args)?;
        Ok(result)
    }) {
        Ok(result) => match result.as_number() {
            Some(n) if n == f64::from(ffi::SQLITE_CHANGESET_OMIT) => ffi::SQLITE_CHANGESET_OMIT,
            Some(n) if n == f64::from(ffi::SQLITE_CHANGESET_REPLACE) => {
                ffi::SQLITE_CHANGESET_REPLACE
            }
            Some(n) if n == f64::from(ffi::SQLITE_CHANGESET_ABORT) => {
                callbacks.aborted = true;
                ffi::SQLITE_CHANGESET_ABORT
            }
            // An invalid callback result makes SQLite roll back with SQLITE_MISUSE.
            _ => -1,
        },
        Err(error) => {
            on_conflict.report_error(error);
            callbacks.aborted = true;
            ffi::SQLITE_CHANGESET_ABORT
        }
    }
}

pub(super) struct SessionInner {
    pub(super) db: Rc<DbInner>,
    pub(super) handle: Cell<*mut ffi::sqlite3_session>,
    pub(super) generating: Cell<bool>,
}

impl SessionInner {
    pub(super) fn delete_handle(&self) {
        let handle = self.handle.replace(ptr::null_mut());
        if !handle.is_null() {
            unsafe { ffi::sqlite3session_delete(handle) };
        }
    }
}

impl Drop for SessionInner {
    fn drop(&mut self) {
        self.delete_handle();
    }
}

#[rquickjs::class]
#[qjs(rename = "SqliteSession")]
pub(super) struct SessionSync {
    pub(super) inner: Rc<SessionInner>,
}

impl<'js> rquickjs::class::Trace<'js> for SessionSync {
    fn trace<'a>(&self, _tracer: rquickjs::class::Tracer<'a, 'js>) {}
}

unsafe impl<'js> rquickjs::JsLifetime<'js> for SessionSync {
    type Changed<'to> = SessionSync;
}

#[rquickjs::methods]
impl SessionSync {
    #[qjs(constructor)]
    fn new<'js>(ctx: Ctx<'js>) -> Result<Class<'js, Self>> {
        Err(Exception::throw_type(&ctx, "Illegal constructor"))
    }

    #[qjs(rename = "changeset")]
    fn changeset<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        self.generate(&ctx, false)
    }

    #[qjs(rename = "patchset")]
    fn patchset<'js>(&self, ctx: Ctx<'js>) -> Result<TypedArray<'js, u8>> {
        self.generate(&ctx, true)
    }

    #[qjs(rename = "close")]
    fn close<'js>(&self, ctx: Ctx<'js>) -> Result<()> {
        if self.inner.db.connection.borrow().is_none() {
            return Err(js_state(&ctx, "database is not open"));
        }
        if self.inner.handle.get().is_null() {
            return Err(js_state(&ctx, "session is not open"));
        }
        self.dispose(ctx)
    }

    fn dispose(&self, ctx: Ctx<'_>) -> Result<()> {
        if self.inner.generating.get() {
            return Err(js_state(&ctx, "session is currently in use"));
        }
        self.inner.delete_handle();
        Ok(())
    }
}

impl SessionSync {
    fn generate<'js>(&self, ctx: &Ctx<'js>, patchset: bool) -> Result<TypedArray<'js, u8>> {
        let _busy = self.inner.db.enter(ctx)?;
        let connection = self.inner.db.connection(ctx)?;
        if self.inner.handle.get().is_null() {
            return Err(js_state(ctx, "session is not open"));
        }
        self.inner.generating.set(true);
        let _active = Active(&self.inner.generating);
        let mut length: c_int = 0;
        let mut pointer: *mut c_void = ptr::null_mut();
        let code = unsafe {
            if patchset {
                ffi::sqlite3session_patchset(self.inner.handle.get(), &mut length, &mut pointer)
            } else {
                ffi::sqlite3session_changeset(self.inner.handle.get(), &mut length, &mut pointer)
            }
        };
        if code != ffi::SQLITE_OK {
            return Err(raw_sqlite_error(
                ctx,
                code,
                &connection_message(&connection),
            ));
        }
        let bytes = if length <= 0 || pointer.is_null() {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(pointer as *const u8, length as usize).to_vec() }
        };
        if !pointer.is_null() {
            unsafe { ffi::sqlite3_free(pointer) };
        }
        finish_operation(ctx, Ok(()))?;
        TypedArray::new(ctx.clone(), bytes)
    }
}
