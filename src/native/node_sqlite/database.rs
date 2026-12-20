use super::*;
fn open_connection(ctx: &Ctx<'_>, path: &str, options: OpenOptions) -> Result<Connection> {
    let mut flags = if options.read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
    };
    flags |= OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if path.starts_with("file:") {
        flags |= OpenFlags::SQLITE_OPEN_URI;
    }
    let connection =
        Connection::open_with_flags(path, flags).map_err(|error| sqlite_error(ctx, error))?;
    if let Some(millis) = options.timeout_ms {
        connection
            .busy_timeout(Duration::from_millis(millis))
            .map_err(|error| sqlite_error(ctx, error))?;
    }
    // SQLite can be compiled with foreign keys on by default; Node's option
    // must win in both directions, so set the pragma explicitly.
    connection
        .execute_batch(if options.foreign_keys {
            "PRAGMA foreign_keys = ON"
        } else {
            "PRAGMA foreign_keys = OFF"
        })
        .map_err(|error| sqlite_error(ctx, error))?;
    connection
        .set_db_config(
            DbConfig::SQLITE_DBCONFIG_DQS_DML,
            options.double_quoted_string_literals,
        )
        .map_err(|error| sqlite_error(ctx, error))?;
    connection
        .set_db_config(
            DbConfig::SQLITE_DBCONFIG_DQS_DDL,
            options.double_quoted_string_literals,
        )
        .map_err(|error| sqlite_error(ctx, error))?;
    connection
        .set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, options.defensive)
        .map_err(|error| sqlite_error(ctx, error))?;
    if options.allow_extension {
        // Safety: extension loading is only enabled when explicitly requested
        // through the constructor, matching Node's `allowExtension` option.
        unsafe {
            connection
                .load_extension_enable()
                .map_err(|error| sqlite_error(ctx, error))?;
        }
    }
    Ok(connection)
}

fn option_bool<'js>(
    ctx: &Ctx<'js>,
    options: &Object<'js>,
    key: &str,
    fallback: bool,
) -> Result<bool> {
    match options.get::<_, Option<bool>>(key) {
        Ok(value) => Ok(value.unwrap_or(fallback)),
        Err(_) => Err(js_error_with_code(
            ctx,
            "ERR_INVALID_ARG_TYPE",
            &format!("The option '{key}' must be a boolean"),
            None,
        )),
    }
}

fn parse_options<'js>(ctx: &Ctx<'js>, options: Option<&Object<'js>>) -> Result<OpenOptions> {
    let mut parsed = OpenOptions::default();
    let Some(options) = options else {
        return Ok(parsed);
    };
    parsed.read_only = option_bool(ctx, options, "readOnly", false)?;
    parsed.foreign_keys = option_bool(ctx, options, "enableForeignKeyConstraints", true)?;
    parsed.open = option_bool(ctx, options, "open", true)?;
    parsed.defensive = option_bool(ctx, options, "defensive", true)?;
    parsed.allow_extension = option_bool(ctx, options, "allowExtension", false)?;
    parsed.double_quoted_string_literals =
        option_bool(ctx, options, "enableDoubleQuotedStringLiterals", false)?;
    if let Ok(Some(timeout)) = options.get::<_, Option<f64>>("timeout") {
        if !timeout.is_finite() || timeout < 0.0 {
            return Err(js_error_with_code(
                ctx,
                "ERR_INVALID_ARG_VALUE",
                "The option 'timeout' must be a non-negative number",
                None,
            ));
        }
        parsed.timeout_ms = Some(timeout as u64);
    }
    Ok(parsed)
}

#[rquickjs::class]
#[qjs(rename = "DatabaseSync")]
pub(super) struct DatabaseSync {
    pub(super) inner: Rc<DbInner>,
}

impl<'js> rquickjs::class::Trace<'js> for DatabaseSync {
    fn trace<'a>(&self, _tracer: rquickjs::class::Tracer<'a, 'js>) {}
}

// The struct owns no JavaScript values.
unsafe impl<'js> rquickjs::JsLifetime<'js> for DatabaseSync {
    type Changed<'to> = DatabaseSync;
}

#[rquickjs::methods]
impl DatabaseSync {
    #[qjs(constructor)]
    fn new<'js>(
        ctx: Ctx<'js>,
        path: std::string::String,
        options: rquickjs::function::Opt<Object<'js>>,
    ) -> Result<Class<'js, Self>> {
        let parsed = parse_options(&ctx, options.0.as_ref())?;

        let inner = Rc::new(DbInner {
            path,
            generation: Cell::new(0),
            authorizing: Rc::new(Cell::new(false)),
            options: parsed,
            connection: RefCell::new(None),
            busy: Cell::new(0),
            extension_enabled: Cell::new(false),
            sessions: RefCell::new(Vec::new()),
            authorizer: RefCell::new(None),
        });
        if parsed.open {
            let connection = open_connection(&ctx, &inner.path, parsed)?;
            *inner.connection.borrow_mut() = Some(connection);
            inner.extension_enabled.set(parsed.allow_extension);
        }
        crate::native::state::<SqliteState>(&ctx)
            .databases
            .borrow_mut()
            .push(Rc::downgrade(&inner));
        Class::instance(ctx, Self { inner })
    }

    #[qjs(get, rename = "isOpen")]
    fn is_open(&self) -> bool {
        self.inner.connection.borrow().is_some()
    }

    #[qjs(get, rename = "isTransaction")]
    fn is_transaction(&self, ctx: Ctx<'_>) -> Result<bool> {
        Ok(!self.inner.connection(&ctx)?.is_autocommit())
    }
    #[qjs(rename = "checkAccess")]
    fn check_access(&self, ctx: Ctx<'_>) -> Result<()> {
        drop(self.inner.connection(&ctx)?);
        Ok(())
    }
    #[qjs(rename = "limit")]
    fn limit(&self, ctx: Ctx<'_>, category: i32, value: i32) -> Result<i32> {
        let conn = self.inner.connection(&ctx)?;
        Ok(unsafe { ffi::sqlite3_limit(conn.handle(), category, value) })
    }
    #[qjs(rename = "open")]
    fn open<'js>(&self, ctx: Ctx<'js>) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        {
            let slot = self.inner.connection.borrow();
            if slot.is_some() {
                drop(slot);
                return Err(js_state(&ctx, "database is already open"));
            }
        }
        let connection = open_connection(&ctx, &self.inner.path, self.inner.options)?;
        *self.inner.connection.borrow_mut() = Some(connection);
        self.inner
            .extension_enabled
            .set(self.inner.options.allow_extension);
        Ok(())
    }

    #[qjs(rename = "close")]
    fn close<'js>(&self, ctx: Ctx<'js>) -> Result<()> {
        if self.inner.busy.get() > 0 {
            return Err(js_state(
                &ctx,
                "database cannot be closed while in a callback",
            ));
        }
        let _busy = self.inner.enter(&ctx)?;
        self.inner.close_connection(&ctx)
    }

    #[qjs(rename = "exec")]
    fn exec<'js>(
        &self,
        ctx: Ctx<'js>,
        sql: std::string::String,
        publish: Option<Function<'js>>,
    ) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        self.inner.profiled(&ctx, publish, || {
            let connection = self.inner.connection(&ctx)?;
            finish_operation(
                &ctx,
                connection
                    .execute_batch(&sql)
                    .map_err(|error| sqlite_error(&ctx, error)),
            )
        })
    }

    #[qjs(rename = "prepare")]
    fn prepare<'js>(
        &self,
        ctx: Ctx<'js>,
        sql: std::string::String,
    ) -> Result<Class<'js, StatementSync>> {
        let _busy = self.inner.enter_statement(&ctx)?;
        let connection = self.inner.connection(&ctx)?;
        let statement = connection
            .prepare_cached(&sql)
            .map_err(|err| sqlite_error(&ctx, err))?;
        let parameters = statement.parameter_count();
        let expanded = RefCell::new(statement.expanded_sql());
        Class::instance(
            ctx,
            StatementSync {
                db: self.inner.clone(),
                parameters,
                expanded,
                pending: RefCell::new(None),
                sql,
                generation: self.inner.generation.get(),
                executing: Cell::new(false),
                allow_bare: Cell::new(true),
                allow_unknown: Cell::new(false),
                read_bigints: Cell::new(false),
                return_arrays: Cell::new(false),
                closed: Cell::new(false),
            },
        )
    }

    #[qjs(rename = "location")]
    fn location<'js>(&self, ctx: Ctx<'js>, name: String) -> Result<Value<'js>> {
        let connection = self.inner.connection(&ctx)?;
        let name = CString::new(name)?;
        let file = unsafe { ffi::sqlite3_db_filename(connection.handle(), name.as_ptr()) };
        if file.is_null() {
            return Ok(Value::new_null(ctx));
        }
        let file = unsafe { CStr::from_ptr(file) }.to_string_lossy();
        if file.is_empty() {
            return Ok(Value::new_null(ctx));
        }
        file.as_ref().into_js(&ctx)
    }
    #[qjs(rename = "function")]
    fn function<'js>(&self, ctx: Ctx<'js>, args: Rest<Value<'js>>) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        let (name, options, callback) = parse_function_arguments(&ctx, &args.0)?;
        let deterministic = boolean_option(&ctx, &options, "deterministic")?;
        let direct_only = boolean_option(&ctx, &options, "directOnly")?;
        let use_bigints = boolean_option(&ctx, &options, "useBigIntArguments")?;
        let varargs = boolean_option(&ctx, &options, "varargs")?;
        let n_arg = if varargs {
            -1
        } else {
            callback.get::<_, i32>("length").unwrap_or(0)
        };
        let mut flags = FunctionFlags::SQLITE_UTF8;
        if deterministic {
            flags |= FunctionFlags::SQLITE_DETERMINISTIC;
        }
        if direct_only {
            flags |= FunctionFlags::SQLITE_DIRECTONLY;
        }
        let callable = JsCallable::new(&ctx, callback);
        let connection = self.inner.connection(&ctx)?;
        connection
            .create_scalar_function(
                name.as_str(),
                n_arg,
                flags,
                move |sql_context: &mut SqlContext<'_>| -> rusqlite::Result<SqlValue> {
                    match call_js_function(&callable, sql_context, use_bigints, None) {
                        Ok(value) => callable
                            .invoke(|ctx, _| js_to_sql_value(ctx, value))
                            .map_err(|error| callable.report_error(error)),
                        Err(error) => Err(callable.report_error(error)),
                    }
                },
            )
            .map_err(|error| sqlite_error(&ctx, error))
    }

    #[qjs(rename = "aggregate")]
    fn aggregate<'js>(&self, ctx: Ctx<'js>, args: Rest<Value<'js>>) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        let name = match args.0.first() {
            Some(value) if value.is_string() => {
                rquickjs::String::from_js(&ctx, value.clone())?.to_string()?
            }
            _ => {
                return Err(js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_TYPE",
                    "The \"name\" argument must be a string",
                    None,
                ))
            }
        };
        let options = match args.0.get(1).and_then(Value::as_object) {
            Some(options) => options.clone(),
            None => {
                return Err(js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_TYPE",
                    "The \"options\" argument must be an object",
                    None,
                ))
            }
        };
        let start = options.get::<_, Value>("start")?;
        if start.is_undefined() {
            return Err(js_error_with_code(
                &ctx,
                "ERR_INVALID_ARG_TYPE",
                "The \"options.start\" argument must be a function or a primitive value.",
                None,
            ));
        }
        let step = match options.get::<_, Option<Function>>("step")? {
            Some(step) => step,
            None => {
                return Err(js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_TYPE",
                    "The \"options.step\" argument must be a function.",
                    None,
                ))
            }
        };
        let result = options.get::<_, Option<Function>>("result")?;
        let inverse = options.get::<_, Option<Function>>("inverse")?;
        let deterministic = boolean_option(&ctx, &options, "deterministic")?;
        let direct_only = boolean_option(&ctx, &options, "directOnly")?;
        let use_bigints = boolean_option(&ctx, &options, "useBigIntArguments")?;
        let varargs = boolean_option(&ctx, &options, "varargs")?;
        let step_length = step.get::<_, i32>("length").unwrap_or(1);
        let n_arg = if varargs {
            -1
        } else {
            let inverse_length = match &inverse {
                Some(function) => function.get::<_, i32>("length")?,
                None => 0,
            };
            step_length.max(inverse_length).saturating_sub(1).max(0)
        };
        let mut flags = FunctionFlags::SQLITE_UTF8;
        if deterministic {
            flags |= FunctionFlags::SQLITE_DETERMINISTIC;
        }
        if direct_only {
            flags |= FunctionFlags::SQLITE_DIRECTONLY;
        }
        let start = if let Some(factory) = start.as_function().cloned() {
            AggregateStart::Factory(JsCallable::new(&ctx, factory))
        } else {
            AggregateStart::Literal(Persistent::save(&ctx, start))
        };
        let aggregate = JsAggregate {
            start,
            step: JsCallable::new(&ctx, step),
            result: result.map(|function| JsCallable::new(&ctx, function)),
            inverse: inverse.map(|function| JsCallable::new(&ctx, function)),
            use_bigints,
        };
        let connection = self.inner.connection(&ctx)?;
        let registration = if aggregate.inverse.is_some() {
            connection.create_window_function(name.as_str(), n_arg, flags, aggregate)
        } else {
            connection.create_aggregate_function(name.as_str(), n_arg, flags, aggregate)
        };
        registration.map_err(|error| sqlite_error(&ctx, error))
    }

    #[qjs(rename = "createSession")]
    fn create_session<'js>(
        &self,
        ctx: Ctx<'js>,
        options: Opt<Object<'js>>,
    ) -> Result<Class<'js, SessionSync>> {
        let _busy = self.inner.enter(&ctx)?;
        let db_name =
            option_string(&ctx, options.0.as_ref(), "db")?.unwrap_or_else(|| "main".into());
        let table = option_string(&ctx, options.0.as_ref(), "table")?;
        let connection = self.inner.connection(&ctx)?;
        let db_name = CString::new(db_name).map_err(|_| {
            js_error_with_code(
                &ctx,
                "ERR_INVALID_ARG_VALUE",
                "Database name contains NUL",
                None,
            )
        })?;
        let mut handle = ptr::null_mut();
        let code = unsafe {
            ffi::sqlite3session_create(connection.handle(), db_name.as_ptr(), &mut handle)
        };
        if code != ffi::SQLITE_OK {
            return Err(raw_sqlite_error(
                &ctx,
                code,
                &connection_message(&connection),
            ));
        }
        let table = match table {
            Some(table) => Some(CString::new(table).map_err(|_| {
                js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_VALUE",
                    "Table name contains NUL",
                    None,
                )
            })?),
            None => None,
        };
        // `NULL` attaches every table, which is also Node's default.
        let code = unsafe {
            ffi::sqlite3session_attach(
                handle,
                table.as_ref().map_or(ptr::null(), |table| table.as_ptr()),
            )
        };
        if code != ffi::SQLITE_OK {
            unsafe { ffi::sqlite3session_delete(handle) };
            return Err(raw_sqlite_error(
                &ctx,
                code,
                &connection_message(&connection),
            ));
        }
        let inner = Rc::new(SessionInner {
            db: self.inner.clone(),
            handle: Cell::new(handle),
            closed: Cell::new(false),
        });
        self.inner.sessions.borrow_mut().push(Rc::downgrade(&inner));
        Class::instance(ctx, SessionSync { inner })
    }

    #[qjs(rename = "applyChangeset")]
    fn apply_changeset<'js>(&self, ctx: Ctx<'js>, args: Rest<Value<'js>>) -> Result<bool> {
        let _busy = self.inner.enter(&ctx)?;
        let changeset = match args.0.first() {
            Some(value) => value_bytes(&ctx, value)?,
            None => {
                return Err(js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_TYPE",
                    "The \"changeset\" argument must be a Uint8Array",
                    None,
                ))
            }
        };
        let options = args.0.get(1).and_then(Value::as_object);
        let filter = optional_callback(&ctx, options, "filter")?;
        let on_conflict = optional_callback(&ctx, options, "onConflict")?;
        let connection = self.inner.connection(&ctx)?;
        let mut callbacks = ApplyCallbacks {
            filter: filter.map(|function| JsCallable::new(&ctx, function)),
            on_conflict: on_conflict.map(|function| JsCallable::new(&ctx, function)),
            aborted: false,
        };
        let code = unsafe {
            ffi::sqlite3changeset_apply(
                connection.handle(),
                changeset.len() as c_int,
                changeset.as_ptr() as *mut c_void,
                if callbacks.filter.is_some() {
                    Some(filter_trampoline)
                } else {
                    None
                },
                Some(conflict_trampoline),
                &mut callbacks as *mut ApplyCallbacks as *mut c_void,
            )
        };
        if has_pending_exception(&ctx) {
            return finish_operation(
                &ctx,
                Err(raw_sqlite_error(
                    &ctx,
                    code,
                    &connection_message(&connection),
                )),
            );
        }
        if code == ffi::SQLITE_ABORT && callbacks.aborted {
            return Ok(false);
        }
        if code != ffi::SQLITE_OK {
            return finish_operation(
                &ctx,
                Err(raw_sqlite_error(
                    &ctx,
                    code,
                    &connection_message(&connection),
                )),
            );
        }
        let aborted = callbacks.aborted;
        Ok(!aborted)
    }

    #[qjs(rename = "enableLoadExtension")]
    fn enable_load_extension<'js>(&self, ctx: Ctx<'js>, allow: bool) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        if allow && !self.inner.options.allow_extension {
            return Err(js_state(
                &ctx,
                "Cannot enable extension loading because it was disabled at database creation.",
            ));
        }
        let connection = self.inner.connection(&ctx)?;
        let result = unsafe {
            if allow {
                connection.load_extension_enable()
            } else {
                connection.load_extension_disable()
            }
        };
        result.map_err(|error| sqlite_error(&ctx, error))?;
        self.inner.extension_enabled.set(allow);
        Ok(())
    }

    #[qjs(rename = "enableDefensive")]
    fn enable_defensive<'js>(&self, ctx: Ctx<'js>, active: bool) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        let connection = self.inner.connection(&ctx)?;
        connection
            .set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, active)
            .map_err(|error| sqlite_error(&ctx, error))?;
        Ok(())
    }

    #[qjs(rename = "loadExtension")]
    fn load_extension<'js>(
        &self,
        ctx: Ctx<'js>,
        path: std::string::String,
        entry_point: Opt<std::string::String>,
    ) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        if !self.inner.options.allow_extension || !self.inner.extension_enabled.get() {
            return Err(js_state(&ctx, "extension loading is not allowed"));
        }
        let connection = self.inner.connection(&ctx)?;
        let path = std::path::Path::new(&path);
        unsafe {
            connection
                .load_extension(path, entry_point.0.as_deref())
                .map_err(|error| match &error {
                    rusqlite::Error::SqliteFailure(inner, _) => js_error_with_code(
                        &ctx,
                        "ERR_LOAD_SQLITE_EXTENSION",
                        &error.to_string(),
                        Some(inner.extended_code),
                    ),
                    _ => sqlite_error(&ctx, error),
                })
        }
    }

    #[qjs(rename = "serialize")]
    fn serialize<'js>(
        &self,
        ctx: Ctx<'js>,
        db_name: Opt<std::string::String>,
    ) -> Result<TypedArray<'js, u8>> {
        let _busy = self.inner.enter(&ctx)?;
        let name = db_name.0.unwrap_or_else(|| "main".into());
        let mut slot = self.inner.connection.borrow_mut();
        let connection = slot
            .as_mut()
            .ok_or_else(|| js_state(&ctx, "database is not open"))?;
        let data = connection
            .serialize(name.as_str())
            .map_err(|error| sqlite_error(&ctx, error))?;
        TypedArray::new(ctx.clone(), data.to_vec())
    }

    #[qjs(rename = "deserialize")]
    fn deserialize<'js>(&self, ctx: Ctx<'js>, args: Rest<Value<'js>>) -> Result<()> {
        if self.inner.busy.get() > 0 {
            return Err(js_state(
                &ctx,
                "database cannot be deserialized while in a callback",
            ));
        }
        let _busy = self.inner.enter(&ctx)?;
        let bytes = match args.0.first() {
            Some(value) => value_bytes(&ctx, value)?,
            None => {
                return Err(js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_TYPE",
                    "The \"buffer\" argument must be a Uint8Array",
                    None,
                ))
            }
        };
        let db_name = args
            .0
            .get(1)
            .and_then(Value::as_object)
            .and_then(|options| {
                options
                    .get::<_, Option<std::string::String>>("dbName")
                    .ok()
                    .flatten()
            })
            .unwrap_or_else(|| "main".into());
        let mut slot = self.inner.connection.borrow_mut();
        let connection = slot
            .as_mut()
            .ok_or_else(|| js_state(&ctx, "database is not open"))?;
        let length = bytes.len();
        connection.flush_prepared_statement_cache();
        self.inner.generation.set(self.inner.generation.get() + 1);
        connection
            .deserialize_read_exact(db_name.as_str(), std::io::Cursor::new(bytes), length, false)
            .map_err(|error| sqlite_error(&ctx, error))
    }

    #[qjs(rename = "setAuthorizer")]
    fn set_authorizer<'js>(&self, ctx: Ctx<'js>, callback: Value<'js>) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        let connection = self.inner.connection(&ctx)?;
        connection.flush_prepared_statement_cache();
        if callback.is_null() {
            let code =
                unsafe { ffi::sqlite3_set_authorizer(connection.handle(), None, ptr::null_mut()) };
            if code != ffi::SQLITE_OK {
                return Err(raw_sqlite_error(
                    &ctx,
                    code,
                    &connection_message(&connection),
                ));
            }
            self.inner.authorizer.borrow_mut().take();
            return Ok(());
        }
        let function = match callback.as_function() {
            Some(function) => function.clone(),
            None => {
                return Err(js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_TYPE",
                    "The \"callback\" argument must be a function or null",
                    None,
                ))
            }
        };
        let data = Box::new(AuthorizerData {
            active: self.inner.authorizing.clone(),
            callable: JsCallable::new(&ctx, function),
        });
        let pointer = &*data as *const AuthorizerData as *mut c_void;
        let code = unsafe {
            ffi::sqlite3_set_authorizer(connection.handle(), Some(authorizer_trampoline), pointer)
        };
        if code != ffi::SQLITE_OK {
            return Err(raw_sqlite_error(
                &ctx,
                code,
                &connection_message(&connection),
            ));
        }
        *self.inner.authorizer.borrow_mut() = Some(data);
        Ok(())
    }
}
