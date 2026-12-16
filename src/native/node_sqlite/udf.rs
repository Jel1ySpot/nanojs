use super::*;
/// A JavaScript function together with the context it belongs to.
///
/// SQLite may invoke callbacks from `rusqlite` APIs that require `Send`
/// closures, but those callbacks always run synchronously on the thread that
/// owns the connection. The raw context pointer and rooted function are
/// therefore safe to move into the closure; `Send` is asserted explicitly.
pub(super) struct JsCallable {
    pub(super) ctx: usize,
    pub(super) function: Persistent<Function<'static>>,
}

unsafe impl Send for JsCallable {}
unsafe impl Sync for JsCallable {}

impl JsCallable {
    pub(super) fn new<'js>(ctx: &Ctx<'js>, function: Function<'js>) -> Self {
        Self {
            ctx: ctx.as_raw().as_ptr() as usize,
            function: Persistent::save(ctx, function),
        }
    }

    pub(super) fn invoke<'js, T>(
        &self,
        f: impl FnOnce(&Ctx<'js>, Function<'js>) -> Result<T>,
    ) -> std::result::Result<T, rquickjs::Error> {
        let raw = std::ptr::NonNull::new(self.ctx as *mut rquickjs_sys::JSContext)
            .expect("captured JavaScript context");
        let ctx = unsafe { Ctx::from_raw(raw) };
        let function = self.function.clone().restore(&ctx)?;
        f(&ctx, function)
    }

    pub(super) fn report_error(&self, error: rquickjs::Error) -> rusqlite::Error {
        let _ = self.invoke(|ctx, _| {
            if !has_pending_exception(ctx) {
                if error.is_exception() {
                    store_pending_exception(ctx);
                } else {
                    store_pending_error(ctx, "ERR_SQLITE_ERROR", &error.to_string());
                }
            }
            Ok(())
        });
        rusqlite::Error::UserFunctionError("JavaScript callback failed".into())
    }
}

pub(super) fn boolean_option<'js>(
    ctx: &Ctx<'js>,
    options: &Object<'js>,
    key: &str,
) -> Result<bool> {
    match options.get::<_, Option<bool>>(key) {
        Ok(value) => Ok(value.unwrap_or(false)),
        Err(_) => Err(js_error_with_code(
            ctx,
            "ERR_INVALID_ARG_TYPE",
            &format!("The option '{key}' must be a boolean"),
            None,
        )),
    }
}

pub(super) fn parse_function_arguments<'js>(
    ctx: &Ctx<'js>,
    args: &[Value<'js>],
) -> Result<(std::string::String, Object<'js>, Function<'js>)> {
    let name = match args.first() {
        Some(value) if value.is_string() => {
            rquickjs::String::from_js(ctx, value.clone())?.to_string()?
        }
        _ => {
            return Err(js_error_with_code(
                ctx,
                "ERR_INVALID_ARG_TYPE",
                "The \"name\" argument must be a string",
                None,
            ))
        }
    };
    if let Some(callback) = args.get(1).and_then(Value::as_function) {
        return Ok((name, Object::new(ctx.clone())?, callback.clone()));
    }
    let options = match args.get(1).and_then(Value::as_object) {
        Some(options) => options.clone(),
        None => Object::new(ctx.clone())?,
    };
    let callback = match args.get(2).and_then(Value::as_function) {
        Some(callback) => callback.clone(),
        None => {
            return Err(js_error_with_code(
                ctx,
                "ERR_INVALID_ARG_TYPE",
                "The \"fn\" argument must be a function",
                None,
            ))
        }
    };
    Ok((name, options, callback))
}

pub(super) enum AggregateStart {
    Literal(Persistent<Value<'static>>),
    Factory(JsCallable),
}

pub(super) struct JsAggregate {
    pub(super) start: AggregateStart,
    pub(super) step: JsCallable,
    pub(super) result: Option<JsCallable>,
    pub(super) inverse: Option<JsCallable>,
    pub(super) use_bigints: bool,
}

unsafe impl Send for JsAggregate {}

pub(super) struct JsAggregateState {
    window: bool,
    value: Option<Persistent<Value<'static>>>,
}

unsafe impl Send for JsAggregateState {}
impl std::panic::UnwindSafe for JsAggregateState {}
impl std::panic::RefUnwindSafe for JsAggregateState {}

impl JsAggregate {
    fn start_value(&self) -> std::result::Result<Persistent<Value<'static>>, rusqlite::Error> {
        match &self.start {
            AggregateStart::Literal(value) => Ok(value.clone()),
            AggregateStart::Factory(factory) => factory
                .invoke(|ctx, function| {
                    let args = Args::new_unsized(ctx.clone());
                    let value: Value = function.call_arg(args)?;
                    Ok(Persistent::save(ctx, value))
                })
                .map_err(|error| factory.report_error(error)),
        }
    }
}

impl rusqlite::functions::Aggregate<JsAggregateState, SqlValue> for JsAggregate {
    fn init(&self, _ctx: &mut SqlContext<'_>) -> rusqlite::Result<JsAggregateState> {
        Ok(JsAggregateState {
            value: Some(self.start_value()?),
            window: false,
        })
    }

    fn step(
        &self,
        sql_context: &mut SqlContext<'_>,
        state: &mut JsAggregateState,
    ) -> rusqlite::Result<()> {
        self.step
            .invoke(|ctx, function| {
                let mut args = Args::new_unsized(ctx.clone());
                let previous = match state.value.take() {
                    Some(value) => value.restore(ctx)?,
                    None => Value::new_undefined(ctx.clone()),
                };
                args.push_arg(previous)?;
                for index in 0..sql_context.len() {
                    args.push_arg(sql_argument_to_js(
                        ctx,
                        sql_context.get_raw(index),
                        self.use_bigints,
                    )?)?;
                }
                let next: Value = function.call_arg(args)?;
                state.value = Some(Persistent::save(ctx, next));
                Ok(())
            })
            .map_err(|error| self.step.report_error(error))
    }

    fn finalize(
        &self,
        _ctx: &mut SqlContext<'_>,
        state: Option<JsAggregateState>,
    ) -> rusqlite::Result<SqlValue> {
        let mut state = match state {
            Some(state) => state,
            None => JsAggregateState {
                value: Some(self.start_value()?),
                window: false,
            },
        };
        // SQLite discards xFinal's result after xValue has produced the window rows.
        if state.window {
            return Ok(SqlValue::Null);
        }
        if let Some(callable) = self.result.as_ref() {
            return callable
                .invoke(|ctx, function| {
                    let mut args = Args::new_unsized(ctx.clone());
                    let current = match state.value.take() {
                        Some(value) => value.restore(ctx)?,
                        None => Value::new_undefined(ctx.clone()),
                    };
                    args.push_arg(current)?;
                    let result: Value = function.call_arg(args)?;
                    js_to_sql_value(ctx, result)
                })
                .map_err(|error| callable.report_error(error));
        }
        self.step
            .invoke(|ctx, _| {
                let current = match state.value.take() {
                    Some(value) => value.restore(ctx)?,
                    None => Value::new_undefined(ctx.clone()),
                };
                js_to_sql_value(ctx, current)
            })
            .map_err(|error| self.step.report_error(error))
    }
}

impl rusqlite::functions::WindowAggregate<JsAggregateState, SqlValue> for JsAggregate {
    fn value(&self, mut state: Option<&mut JsAggregateState>) -> rusqlite::Result<SqlValue> {
        if let Some(state) = state.as_mut() {
            state.window = true;
        }
        if let Some(callable) = self.result.as_ref() {
            return callable
                .invoke(|ctx, function| {
                    let current = match state {
                        Some(state) => match state.value.as_ref() {
                            Some(value) => value.clone().restore(ctx)?,
                            None => Value::new_undefined(ctx.clone()),
                        },
                        None => Value::new_undefined(ctx.clone()),
                    };
                    let mut args = Args::new_unsized(ctx.clone());
                    args.push_arg(current)?;
                    let result: Value = function.call_arg(args)?;
                    js_to_sql_value(ctx, result)
                })
                .map_err(|error| callable.report_error(error));
        }
        self.step
            .invoke(|ctx, _| {
                let current = match state {
                    Some(state) => match state.value.as_ref() {
                        Some(value) => value.clone().restore(ctx)?,
                        None => Value::new_undefined(ctx.clone()),
                    },
                    None => Value::new_undefined(ctx.clone()),
                };
                js_to_sql_value(ctx, current)
            })
            .map_err(|error| self.step.report_error(error))
    }

    fn inverse(
        &self,
        sql_context: &mut SqlContext<'_>,
        state: &mut JsAggregateState,
    ) -> rusqlite::Result<()> {
        let callable = self.inverse.as_ref().expect("window inverse callback");
        callable
            .invoke(|ctx, function| {
                let mut args = Args::new_unsized(ctx.clone());
                let previous = match state.value.take() {
                    Some(value) => value.restore(ctx)?,
                    None => Value::new_undefined(ctx.clone()),
                };
                args.push_arg(previous)?;
                for index in 0..sql_context.len() {
                    args.push_arg(sql_argument_to_js(
                        ctx,
                        sql_context.get_raw(index),
                        self.use_bigints,
                    )?)?;
                }
                let next: Value = function.call_arg(args)?;
                state.value = Some(Persistent::save(ctx, next));
                Ok(())
            })
            .map_err(|error| callable.report_error(error))
    }
}

pub(super) struct AuthorizerData {
    pub(super) active: Rc<Cell<bool>>,
    pub(super) callable: JsCallable,
}

pub(super) unsafe extern "C" fn authorizer_trampoline(
    data: *mut c_void,
    action: c_int,
    arg1: *const c_char,
    arg2: *const c_char,
    database: *const c_char,
    accessor: *const c_char,
) -> c_int {
    let data = unsafe { &*(data as *const AuthorizerData) };
    data.active.set(true);
    let _guard = Active(&data.active);
    match data.callable.invoke(|ctx, function| {
        let mut args = Args::new_unsized(ctx.clone());
        args.push_arg(action)?;
        for raw in [arg1, arg2, database, accessor] {
            match optional_c_string(raw)? {
                Some(value) => args.push_arg(value)?,
                None => args.push_arg(Value::new_null(ctx.clone()))?,
            }
        }
        let result: Value = function.call_arg(args)?;
        Ok(result)
    }) {
        Ok(result) => match result.as_int() {
            Some(code @ (ffi::SQLITE_OK | ffi::SQLITE_DENY | ffi::SQLITE_IGNORE)) => code,
            Some(_) => {
                let _ = data.callable.invoke(|ctx, _| {
                    store_pending_error(
                        ctx,
                        "ERR_INVALID_ARG_VALUE",
                        "Authorizer callback returned a invalid authorization code",
                    );
                    Ok(())
                });
                ffi::SQLITE_DENY
            }
            None => {
                let _ = data.callable.invoke(|ctx, _| {
                    store_pending_error(
                        ctx,
                        "ERR_INVALID_ARG_TYPE",
                        "Authorizer callback must return an integer authorization code",
                    );
                    Ok(())
                });
                ffi::SQLITE_DENY
            }
        },
        Err(error) => {
            data.callable.report_error(error);
            ffi::SQLITE_DENY
        }
    }
}

pub(super) fn optional_c_string<'js>(value: *const c_char) -> Result<Option<std::string::String>> {
    if value.is_null() {
        return Ok(None);
    }
    Ok(Some(
        unsafe { CStr::from_ptr(value) }
            .to_string_lossy()
            .into_owned(),
    ))
}

fn sql_argument_to_js<'js>(
    ctx: &Ctx<'js>,
    value: ValueRef<'_>,
    read_bigints: bool,
) -> Result<Value<'js>> {
    match value {
        ValueRef::Null => Ok(Value::new_null(ctx.clone())),
        ValueRef::Integer(value) => {
            if !read_bigints {
                const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
                if value < -MAX_SAFE_INTEGER || value > MAX_SAFE_INTEGER {
                    store_pending_error(
                        ctx,
                        "ERR_OUT_OF_RANGE",
                        &format!(
                            "Value is too large to be represented as a JavaScript number: {value}"
                        ),
                    );
                    return Err(rquickjs::Error::Exception);
                }
            }
            integer_value(ctx, value, read_bigints)
        }
        ValueRef::Real(value) => value.into_js(ctx),
        ValueRef::Text(bytes) => {
            let text = std::string::String::from_utf8_lossy(bytes);
            rquickjs::String::from_str(ctx.clone(), &text)?.into_js(ctx)
        }
        ValueRef::Blob(bytes) => TypedArray::new(ctx.clone(), bytes.to_vec())?.into_js(ctx),
    }
}

pub(super) fn object_bytes<'js>(object: &Object<'js>) -> Option<Vec<u8>> {
    if let Some(array) = object.as_typed_array::<u8>() {
        return unsafe { array.as_bytes() }.map(|bytes| bytes.to_vec());
    }
    if let Some(buffer) = object.as_array_buffer() {
        return Some(
            buffer
                .as_raw()
                .map(|raw| unsafe { raw.as_ref() }.to_vec())
                .unwrap_or_default(),
        );
    }
    None
}

pub(super) fn js_to_sql_value<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> Result<SqlValue> {
    match value.type_of() {
        rquickjs::Type::Uninitialized | rquickjs::Type::Undefined | rquickjs::Type::Null => {
            Ok(SqlValue::Null)
        }
        rquickjs::Type::Int => Ok(SqlValue::Real(value.as_int().unwrap_or(0) as f64)),
        rquickjs::Type::Float => Ok(SqlValue::Real(value.as_float().unwrap_or(0.0))),
        rquickjs::Type::String => {
            let text = rquickjs::String::from_js(ctx, value)?.to_string()?;
            Ok(SqlValue::Text(text))
        }
        rquickjs::Type::BigInt => {
            let integer = value
                .as_big_int()
                .expect("checked BigInt")
                .clone()
                .to_i64()
                .map_err(|_| invalid_return(ctx))?;
            Ok(SqlValue::Integer(integer))
        }
        rquickjs::Type::Object => {
            let object = value.as_object().expect("checked object");
            let bytes = object_bytes(object);
            // Type probes may leave their own exception behind when the
            // object is neither a typed array nor an ArrayBuffer.
            if ctx.has_exception() {
                let _ = ctx.catch();
            }
            match bytes {
                Some(bytes) => Ok(SqlValue::Blob(bytes)),
                None => Err(invalid_return(ctx)),
            }
        }
        _ => Err(invalid_return(ctx)),
    }
}

pub(super) fn js_truthy<'js>(ctx: &Ctx<'js>, value: &Value<'js>) -> bool {
    rquickjs::Coerced::<bool>::from_js(ctx, value.clone())
        .map(|value| value.0)
        .unwrap_or(false)
}

fn invalid_return<'js>(ctx: &Ctx<'js>) -> rquickjs::Error {
    store_pending_error(
        ctx,
        "ERR_SQLITE_ERROR",
        "Returned JavaScript value cannot be converted to a SQLite value",
    );
    rquickjs::Error::Exception
}

pub(super) fn call_js_function<'js>(
    callable: &JsCallable,
    sql_context: &SqlContext<'_>,
    read_bigints: bool,
    state: Option<Value<'js>>,
) -> Result<Value<'js>> {
    callable.invoke(|ctx, function| {
        let mut args = Args::new_unsized(ctx.clone());
        if let Some(state) = state {
            args.push_arg(state)?;
        }
        for index in 0..sql_context.len() {
            args.push_arg(sql_argument_to_js(
                ctx,
                sql_context.get_raw(index),
                read_bigints,
            )?)?;
        }
        function.call_arg(args)
    })
}
