//! Native SQLite primitives for `node:sqlite`.
//!
//! The public facade lives in `src/js/node/sqlite.js`. This module owns the
//! `DatabaseSync` and `StatementSync` classes, argument binding, result
//! conversion, and SQLite error mapping. Statements are re-prepared for every
//! `run`/`get`/`all`/`columns` call: `StatementSync` keeps the SQL text rather
//! than a compiled `sqlite3_stmt`, which keeps the Rust ownership model simple
//! while preserving the observable results of Node's synchronous API.
//!
//! `iterate()` and the tag store are provided by the JavaScript facade; the
//! tag store materializes `all()` rather than holding a streaming cursor. See
//! `docs/node-sqlite.md`.

use std::cell::{Cell, Ref, RefCell};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr;
use std::rc::{Rc, Weak};
use std::time::Duration;

use rquickjs::function::{Args, Opt, Rest};
use rquickjs::{
    Array, BigInt, Class, Ctx, Exception, FromJs, Function, IntoJs, Object, Persistent, Result,
    TypedArray, Value,
};
use rusqlite::backup::{Backup, StepResult};
use rusqlite::config::DbConfig;
use rusqlite::functions::{Context as SqlContext, FunctionFlags};
use rusqlite::types::{ToSql, ToSqlOutput, Value as SqlValue, ValueRef};
use rusqlite::{ffi, Connection, OpenFlags, Row, Statement};

thread_local! {
    /// A JavaScript exception raised from a SQLite callback. SQLite requires
    /// callbacks to report C error codes, so the original JavaScript value is
    /// parked here and rethrown once the statement call unwinds.
    static PENDING_EXCEPTION: RefCell<Option<Persistent<Value<'static>>>> =
        const { RefCell::new(None) };
    /// Live database handles, used to release rooted JavaScript callbacks
    /// before the QuickJS runtime is freed.
    static DATABASES: RefCell<Vec<Weak<DbInner>>> = const { RefCell::new(Vec::new()) };
}

/// Release every rooted JavaScript callback held by SQLite.
///
/// Modules imported through ESM keep their namespace alive until the runtime
/// is destroyed, so dropping the class instances alone would leave
/// `Persistent` roots behind. Closing each connection drops the registered
/// function closures and authorizer callback while the runtime is still valid.
pub(crate) fn shutdown() {
    DATABASES.with(|databases| {
        for database in databases.borrow_mut().drain(..) {
            if let Some(database) = database.upgrade() {
                database.force_close();
            }
        }
    });
    PENDING_EXCEPTION.with(|slot| {
        slot.borrow_mut().take();
    });
}

/// A single SQLite value ready for binding.
enum BoundParam {
    Null,
    Integer(i64),
    Real(f64),
    Text(std::string::String),
    Blob(Vec<u8>),
}

impl ToSql for BoundParam {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(match self {
            BoundParam::Null => ToSqlOutput::Borrowed(ValueRef::Null),
            BoundParam::Integer(value) => ToSqlOutput::Borrowed(ValueRef::Integer(*value)),
            BoundParam::Real(value) => ToSqlOutput::Borrowed(ValueRef::Real(*value)),
            BoundParam::Text(value) => ToSqlOutput::Borrowed(ValueRef::Text(value.as_bytes())),
            BoundParam::Blob(value) => ToSqlOutput::Borrowed(ValueRef::Blob(value)),
        })
    }
}

#[derive(Clone, Copy)]
struct OpenOptions {
    read_only: bool,
    foreign_keys: bool,
    timeout_ms: Option<u64>,
    open: bool,
    defensive: bool,
    allow_extension: bool,
    double_quoted_string_literals: bool,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self {
            read_only: false,
            foreign_keys: true,
            timeout_ms: None,
            open: true,
            defensive: true,
            allow_extension: false,
            double_quoted_string_literals: false,
        }
    }
}

struct DbInner {
    path: std::string::String,
    memory: bool,
    options: OpenOptions,
    connection: RefCell<Option<Connection>>,
    /// Set while a statement or other connection operation is on the stack.
    /// JavaScript callbacks invoked by SQLite must not reenter the connection.
    busy: Cell<bool>,
    extension_enabled: Cell<bool>,
    sessions: RefCell<Vec<Weak<SessionInner>>>,
    authorizer: RefCell<Option<Box<AuthorizerData>>>,
}

impl DbInner {
    fn enter<'a>(&'a self, ctx: &Ctx<'_>) -> Result<BusyGuard<'a>> {
        if self.busy.replace(true) {
            return Err(js_state(
                ctx,
                "This database connection is busy executing a statement",
            ));
        }
        Ok(BusyGuard(&self.busy))
    }

    fn close_connection<'a>(&'a self, ctx: &Ctx<'_>) -> Result<()> {
        if !self.release() {
            return Err(js_state(ctx, "database is not open"));
        }
        Ok(())
    }

    fn force_close(&self) {
        self.release();
    }

    fn release(&self) -> bool {
        for session in self.sessions.borrow().iter().filter_map(Weak::upgrade) {
            session.delete_handle();
        }
        self.sessions.borrow_mut().clear();
        let authorizer = self.authorizer.borrow_mut().take();
        let connection = self.connection.borrow_mut().take();
        self.extension_enabled.set(false);
        let was_open = connection.is_some();
        drop(connection);
        drop(authorizer);
        was_open
    }
}

struct BusyGuard<'a>(&'a Cell<bool>);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.set(false);
    }
}

impl DbInner {
    fn connection<'a>(&'a self, ctx: &Ctx<'_>) -> Result<Ref<'a, Connection>> {
        let slot = self.connection.borrow();
        if slot.is_none() {
            drop(slot);
            return Err(js_state(ctx, "database is not open"));
        }
        Ok(Ref::map(slot, |value| {
            value.as_ref().expect("checked database connection")
        }))
    }
}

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

fn js_error_with_code<'js>(
    ctx: &Ctx<'js>,
    code: &str,
    message: &str,
    errcode: Option<i32>,
) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), message) {
        Ok(exception) => {
            let object = exception.as_object();
            let _ = object.set("code", code);
            if let Some(errcode) = errcode {
                let _ = object.set("errcode", errcode);
                let _ = object.set("errstr", message);
            }
            exception.throw()
        }
        Err(error) => error,
    }
}

fn js_state<'js>(ctx: &Ctx<'js>, message: &str) -> rquickjs::Error {
    js_error_with_code(ctx, "ERR_INVALID_STATE", message, None)
}

fn sqlite_error<'js>(ctx: &Ctx<'js>, error: rusqlite::Error) -> rquickjs::Error {
    if let Some(pending) = take_pending_exception(ctx) {
        return pending;
    }
    let errcode = match &error {
        rusqlite::Error::SqliteFailure(inner, _) => Some(inner.extended_code),
        _ => None,
    };
    js_error_with_code(ctx, "ERR_SQLITE_ERROR", &error.to_string(), errcode)
}

fn raw_sqlite_error<'js>(ctx: &Ctx<'js>, code: c_int, message: &str) -> rquickjs::Error {
    if let Some(pending) = take_pending_exception(ctx) {
        return pending;
    }
    js_error_with_code(ctx, "ERR_SQLITE_ERROR", message, Some(code))
}

fn store_pending_exception<'js>(ctx: &Ctx<'js>) {
    if !ctx.has_exception() {
        return;
    }
    let value = ctx.catch();
    let persistent = Persistent::save(ctx, value);
    PENDING_EXCEPTION.with(|slot| {
        *slot.borrow_mut() = Some(persistent);
    });
}

fn store_pending_error<'js>(ctx: &Ctx<'js>, code: &str, message: &str) {
    let value = match Exception::from_message(ctx.clone(), message) {
        Ok(exception) => {
            let _ = exception.as_object().set("code", code);
            exception.into_object().into_value()
        }
        Err(_) => return,
    };
    let persistent = Persistent::save(ctx, value);
    PENDING_EXCEPTION.with(|slot| {
        *slot.borrow_mut() = Some(persistent);
    });
}

fn has_pending_exception() -> bool {
    PENDING_EXCEPTION.with(|slot| slot.borrow().is_some())
}

fn take_pending_exception<'js>(ctx: &Ctx<'js>) -> Option<rquickjs::Error> {
    PENDING_EXCEPTION.with(|slot| {
        slot.borrow_mut()
            .take()
            .map(|persistent| match persistent.restore(ctx) {
                Ok(value) => ctx.throw(value),
                Err(error) => error,
            })
    })
}

fn finish_operation<'js, T>(ctx: &Ctx<'js>, result: Result<T>) -> Result<T> {
    if let Some(pending) = take_pending_exception(ctx) {
        return Err(pending);
    }
    result
}

/// A JavaScript function together with the context it belongs to.
///
/// SQLite may invoke callbacks from `rusqlite` APIs that require `Send`
/// closures, but those callbacks always run synchronously on the thread that
/// owns the connection. The raw context pointer and rooted function are
/// therefore safe to move into the closure; `Send` is asserted explicitly.
struct JsCallable {
    ctx: usize,
    function: Persistent<Function<'static>>,
}

unsafe impl Send for JsCallable {}
unsafe impl Sync for JsCallable {}

impl JsCallable {
    fn new<'js>(ctx: &Ctx<'js>, function: Function<'js>) -> Self {
        Self {
            ctx: ctx.as_raw().as_ptr() as usize,
            function: Persistent::save(ctx, function),
        }
    }

    fn invoke<'js, T>(
        &self,
        f: impl FnOnce(&Ctx<'js>, Function<'js>) -> Result<T>,
    ) -> std::result::Result<T, rquickjs::Error> {
        let raw = std::ptr::NonNull::new(self.ctx as *mut rquickjs_sys::JSContext)
            .expect("captured JavaScript context");
        let ctx = unsafe { Ctx::from_raw(raw) };
        let function = self.function.clone().restore(&ctx)?;
        f(&ctx, function)
    }

    fn report_error(&self, error: rquickjs::Error) -> rusqlite::Error {
        if !has_pending_exception() {
            let _ = self.invoke(|ctx, _| {
                if error.is_exception() {
                    store_pending_exception(ctx);
                } else {
                    store_pending_error(ctx, "ERR_SQLITE_ERROR", &error.to_string());
                }
                Ok(())
            });
        }
        rusqlite::Error::UserFunctionError("JavaScript callback failed".into())
    }
}

fn boolean_option<'js>(ctx: &Ctx<'js>, options: &Object<'js>, key: &str) -> Result<bool> {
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

#[rquickjs::class]
#[qjs(rename = "DatabaseSync")]
struct DatabaseSync {
    inner: Rc<DbInner>,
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
        let memory = path == ":memory:";
        let inner = Rc::new(DbInner {
            path,
            memory,
            options: parsed,
            connection: RefCell::new(None),
            busy: Cell::new(false),
            extension_enabled: Cell::new(false),
            sessions: RefCell::new(Vec::new()),
            authorizer: RefCell::new(None),
        });
        if parsed.open {
            let connection = open_connection(&ctx, &inner.path, parsed)?;
            *inner.connection.borrow_mut() = Some(connection);
            inner.extension_enabled.set(parsed.allow_extension);
        }
        DATABASES.with(|databases| {
            databases.borrow_mut().push(Rc::downgrade(&inner));
        });
        Class::instance(ctx, Self { inner })
    }

    #[qjs(get, rename = "isOpen")]
    fn is_open(&self) -> bool {
        self.inner.connection.borrow().is_some()
    }

    #[qjs(get, rename = "isTransaction")]
    fn is_transaction(&self) -> bool {
        self.inner
            .connection
            .borrow()
            .as_ref()
            .map(|connection| !connection.is_autocommit())
            .unwrap_or(false)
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
        let _busy = self.inner.enter(&ctx)?;
        self.inner.close_connection(&ctx)
    }

    #[qjs(rename = "exec")]
    fn exec<'js>(&self, ctx: Ctx<'js>, sql: std::string::String) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        let connection = self.inner.connection(&ctx)?;
        finish_operation(
            &ctx,
            connection
                .execute_batch(&sql)
                .map_err(|error| sqlite_error(&ctx, error)),
        )
    }

    #[qjs(rename = "prepare")]
    fn prepare<'js>(
        &self,
        ctx: Ctx<'js>,
        sql: std::string::String,
    ) -> Result<Class<'js, StatementSync>> {
        let _busy = self.inner.enter(&ctx)?;
        let connection = self.inner.connection(&ctx)?;
        // Validate the SQL and schema now, matching Node's eager prepare
        // failure. The compiled statement is not retained.
        drop(
            connection
                .prepare(&sql)
                .map_err(|error| sqlite_error(&ctx, error))?,
        );
        Class::instance(
            ctx,
            StatementSync {
                db: self.inner.clone(),
                sql,
                allow_bare: Cell::new(true),
                allow_unknown: Cell::new(false),
                read_bigints: Cell::new(false),
                return_arrays: Cell::new(false),
                closed: Cell::new(false),
            },
        )
    }

    #[qjs(rename = "location")]
    fn location<'js>(&self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        if self.inner.memory || self.inner.path.is_empty() {
            return Ok(Value::new_null(ctx));
        }
        self.inner.path.as_str().into_js(&ctx)
    }

    #[qjs(rename = "function")]
    fn function<'js>(&self, ctx: Ctx<'js>, args: Rest<Value<'js>>) -> Result<()> {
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
            step_length.saturating_sub(1)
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
        if has_pending_exception() {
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
        connection
            .deserialize_read_exact(db_name.as_str(), std::io::Cursor::new(bytes), length, false)
            .map_err(|error| sqlite_error(&ctx, error))
    }

    #[qjs(rename = "setAuthorizer")]
    fn set_authorizer<'js>(&self, ctx: Ctx<'js>, callback: Value<'js>) -> Result<()> {
        let _busy = self.inner.enter(&ctx)?;
        let connection = self.inner.connection(&ctx)?;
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

fn option_string<'js>(
    ctx: &Ctx<'js>,
    options: Option<&Object<'js>>,
    key: &str,
) -> Result<Option<std::string::String>> {
    let Some(options) = options else {
        return Ok(None);
    };
    match options.get::<_, Option<rquickjs::String>>(key) {
        Ok(Some(value)) => Ok(Some(value.to_string()?)),
        Ok(None) => Ok(None),
        Err(_) => Err(js_error_with_code(
            ctx,
            "ERR_INVALID_ARG_TYPE",
            &format!("The option '{key}' must be a string"),
            None,
        )),
    }
}

fn optional_callback<'js>(
    ctx: &Ctx<'js>,
    options: Option<&Object<'js>>,
    key: &str,
) -> Result<Option<Function<'js>>> {
    let Some(options) = options else {
        return Ok(None);
    };
    let value = options.get::<_, Value>(key)?;
    if value.is_undefined() || value.is_null() {
        return Ok(None);
    }
    match value.as_function() {
        Some(function) => Ok(Some(function.clone())),
        None => Err(js_error_with_code(
            ctx,
            "ERR_INVALID_ARG_TYPE",
            &format!("The option '{key}' must be a function"),
            None,
        )),
    }
}

fn connection_message(connection: &Connection) -> std::string::String {
    sqlite_message(unsafe { connection.handle() })
}

fn sqlite_message(db: *mut ffi::sqlite3) -> std::string::String {
    if db.is_null() {
        return "SQLite error".into();
    }
    unsafe {
        let pointer = ffi::sqlite3_errmsg(db);
        if pointer.is_null() {
            "SQLite error".into()
        } else {
            CStr::from_ptr(pointer).to_string_lossy().into_owned()
        }
    }
}

fn value_bytes<'js>(ctx: &Ctx<'js>, value: &Value<'js>) -> Result<Vec<u8>> {
    if let Some(object) = value.as_object() {
        let bytes = object_bytes(object);
        if ctx.has_exception() {
            let _ = ctx.catch();
        }
        if let Some(bytes) = bytes {
            return Ok(bytes);
        }
    }
    Err(js_error_with_code(
        ctx,
        "ERR_INVALID_ARG_TYPE",
        "Expected a Uint8Array, Buffer, or ArrayBuffer",
        None,
    ))
}

fn parse_function_arguments<'js>(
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

#[rquickjs::class]
#[qjs(rename = "StatementSync")]
struct StatementSync {
    db: Rc<DbInner>,
    sql: std::string::String,
    allow_bare: Cell<bool>,
    allow_unknown: Cell<bool>,
    read_bigints: Cell<bool>,
    return_arrays: Cell<bool>,
    closed: Cell<bool>,
}

impl<'js> rquickjs::class::Trace<'js> for StatementSync {
    fn trace<'a>(&self, _tracer: rquickjs::class::Tracer<'a, 'js>) {}
}

// The struct owns no JavaScript values.
unsafe impl<'js> rquickjs::JsLifetime<'js> for StatementSync {
    type Changed<'to> = StatementSync;
}

impl StatementSync {
    fn statement_connection<'a>(&'a self, ctx: &Ctx<'_>) -> Result<Ref<'a, Connection>> {
        if self.closed.get() {
            return Err(js_state(ctx, "statement has been finalized"));
        }
        if self.db.connection.borrow().is_none() {
            return Err(js_state(ctx, "statement has been finalized"));
        }
        self.db.connection(ctx)
    }
}

#[rquickjs::methods]
impl StatementSync {
    #[qjs(constructor)]
    fn new<'js>(ctx: Ctx<'js>) -> Result<Class<'js, Self>> {
        // Node exposes StatementSync as a function but only returns instances
        // from DatabaseSync.prepare(); direct construction is illegal.
        Err(Exception::throw_type(&ctx, "Illegal constructor"))
    }

    #[qjs(get, rename = "sourceSQL")]
    fn source_sql(&self) -> std::string::String {
        self.sql.clone()
    }

    #[qjs(rename = "setAllowBareNamedParameters")]
    fn set_allow_bare_named_parameters(&self, value: bool) {
        self.allow_bare.set(value);
    }

    #[qjs(rename = "setAllowUnknownNamedParameters")]
    fn set_allow_unknown_named_parameters(&self, value: bool) {
        self.allow_unknown.set(value);
    }

    #[qjs(rename = "setReadBigInts")]
    fn set_read_big_ints(&self, value: bool) {
        self.read_bigints.set(value);
    }

    #[qjs(rename = "setReturnArrays")]
    fn set_return_arrays(&self, value: bool) {
        self.return_arrays.set(value);
    }

    #[qjs(rename = "close")]
    fn close<'js>(&self, ctx: Ctx<'js>) -> Result<()> {
        let _busy = self.db.enter(&ctx)?;
        self.closed.set(true);
        Ok(())
    }

    #[qjs(rename = "get")]
    fn get<'js>(
        &self,
        ctx: Ctx<'js>,
        args: rquickjs::function::Rest<Value<'js>>,
    ) -> Result<Value<'js>> {
        let _busy = self.db.enter(&ctx)?;
        let connection = self.statement_connection(&ctx)?;
        let mut statement = connection
            .prepare(&self.sql)
            .map_err(|error| sqlite_error(&ctx, error))?;
        bind_parameters(
            &ctx,
            &mut statement,
            &args.0,
            self.allow_bare.get(),
            self.allow_unknown.get(),
        )?;
        let mut rows = statement.raw_query();
        let Some(row) = rows.next().map_err(|error| sqlite_error(&ctx, error))? else {
            return Ok(Value::new_undefined(ctx));
        };
        row_to_value(&ctx, row, self.read_bigints.get(), self.return_arrays.get())
    }

    #[qjs(rename = "all")]
    fn all<'js>(
        &self,
        ctx: Ctx<'js>,
        args: rquickjs::function::Rest<Value<'js>>,
    ) -> Result<Array<'js>> {
        let _busy = self.db.enter(&ctx)?;
        let connection = self.statement_connection(&ctx)?;
        let mut statement = connection
            .prepare(&self.sql)
            .map_err(|error| sqlite_error(&ctx, error))?;
        bind_parameters(
            &ctx,
            &mut statement,
            &args.0,
            self.allow_bare.get(),
            self.allow_unknown.get(),
        )?;
        let mut rows = statement.raw_query();
        let output = Array::new(ctx.clone())?;
        let mut index = 0usize;
        while let Some(row) = rows.next().map_err(|error| sqlite_error(&ctx, error))? {
            output.set(
                index,
                row_to_value(&ctx, row, self.read_bigints.get(), self.return_arrays.get())?,
            )?;
            index += 1;
        }
        Ok(output)
    }

    #[qjs(rename = "run")]
    fn run<'js>(
        &self,
        ctx: Ctx<'js>,
        args: rquickjs::function::Rest<Value<'js>>,
    ) -> Result<Object<'js>> {
        let _busy = self.db.enter(&ctx)?;
        let connection = self.statement_connection(&ctx)?;
        let mut statement = connection
            .prepare(&self.sql)
            .map_err(|error| sqlite_error(&ctx, error))?;
        bind_parameters(
            &ctx,
            &mut statement,
            &args.0,
            self.allow_bare.get(),
            self.allow_unknown.get(),
        )?;
        // Step the statement exactly once to completion and drain any
        // returned rows. `raw_execute` reports `ExecuteReturnedResults` after
        // stepping once for `INSERT ... RETURNING`; re-stepping the reset
        // statement would execute the DML a second time. A single raw_query
        // path handles both plain DML and row-returning DML, after which
        // SQLite's connection-level change counter is the value Node reports.
        // For row-returning SELECT it retains the previous DML count, so a
        // fresh database reports zero and a SELECT after INSERT reports the
        // INSERT's changes.
        {
            let mut rows = statement.raw_query();
            while rows
                .next()
                .map_err(|error| sqlite_error(&ctx, error))?
                .is_some()
            {}
        }
        let changes = connection.changes();
        let last_insert_rowid = connection.last_insert_rowid();
        let output = Object::new(ctx.clone())?;
        output.set("changes", changes as f64)?;
        output.set("lastInsertRowid", last_insert_rowid as f64)?;
        Ok(output)
    }

    #[qjs(rename = "columns")]
    fn columns<'js>(&self, ctx: Ctx<'js>) -> Result<Array<'js>> {
        let _busy = self.db.enter(&ctx)?;
        let connection = self.statement_connection(&ctx)?;
        let statement = connection
            .prepare(&self.sql)
            .map_err(|error| sqlite_error(&ctx, error))?;
        let declarations = statement.columns().collect::<Vec<_>>();
        let metadata = statement.columns_with_metadata().collect::<Vec<_>>();
        let output = Array::new(ctx.clone())?;
        for (index, declaration) in declarations.iter().enumerate() {
            let object = Object::new(ctx.clone())?;
            set_optional_string(
                &object,
                "column",
                metadata.get(index).and_then(|item| item.origin_name()),
            )?;
            set_optional_string(
                &object,
                "database",
                metadata.get(index).and_then(|item| item.database_name()),
            )?;
            object.set("name", declaration.name())?;
            set_optional_string(
                &object,
                "table",
                metadata.get(index).and_then(|item| item.table_name()),
            )?;
            set_optional_string(&object, "type", declaration.decl_type())?;
            output.set(index, object)?;
        }
        Ok(output)
    }
}

enum AggregateStart {
    Literal(Persistent<Value<'static>>),
    Factory(JsCallable),
}

struct JsAggregate {
    start: AggregateStart,
    step: JsCallable,
    result: Option<JsCallable>,
    inverse: Option<JsCallable>,
    use_bigints: bool,
}

unsafe impl Send for JsAggregate {}

struct JsAggregateState {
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
            },
        };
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
    fn value(&self, state: Option<&mut JsAggregateState>) -> rusqlite::Result<SqlValue> {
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

struct AuthorizerData {
    callable: JsCallable,
}

unsafe extern "C" fn authorizer_trampoline(
    data: *mut c_void,
    action: c_int,
    arg1: *const c_char,
    arg2: *const c_char,
    database: *const c_char,
    accessor: *const c_char,
) -> c_int {
    let data = unsafe { &*(data as *const AuthorizerData) };
    match data.callable.invoke(|ctx, function| {
        let mut args = Args::new_unsized(ctx.clone());
        args.push_arg(action)?;
        args.push_arg(optional_c_string(arg1)?)?;
        args.push_arg(optional_c_string(arg2)?)?;
        args.push_arg(optional_c_string(database)?)?;
        args.push_arg(optional_c_string(accessor)?)?;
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

fn optional_c_string<'js>(value: *const c_char) -> Result<Option<std::string::String>> {
    if value.is_null() {
        return Ok(None);
    }
    Ok(Some(
        unsafe { CStr::from_ptr(value) }
            .to_string_lossy()
            .into_owned(),
    ))
}

struct ApplyCallbacks {
    filter: Option<JsCallable>,
    on_conflict: Option<JsCallable>,
    aborted: bool,
}

unsafe extern "C" fn filter_trampoline(data: *mut c_void, table: *const c_char) -> c_int {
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

unsafe extern "C" fn conflict_trampoline(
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
        Ok(result) => match result.as_int() {
            Some(ffi::SQLITE_CHANGESET_OMIT) => ffi::SQLITE_CHANGESET_OMIT,
            Some(ffi::SQLITE_CHANGESET_REPLACE) => ffi::SQLITE_CHANGESET_REPLACE,
            Some(ffi::SQLITE_CHANGESET_ABORT) => {
                callbacks.aborted = true;
                ffi::SQLITE_CHANGESET_ABORT
            }
            _ => {
                callbacks.aborted = true;
                let _ = on_conflict.invoke(|ctx, _| {
                    store_pending_error(
                        ctx,
                        "ERR_INVALID_ARG_VALUE",
                        "onConflict callback must return a valid conflict resolution code",
                    );
                    Ok(())
                });
                ffi::SQLITE_CHANGESET_ABORT
            }
        },
        Err(error) => {
            on_conflict.report_error(error);
            callbacks.aborted = true;
            ffi::SQLITE_CHANGESET_ABORT
        }
    }
}

struct SessionInner {
    db: Rc<DbInner>,
    handle: Cell<*mut ffi::sqlite3_session>,
    closed: Cell<bool>,
}

impl SessionInner {
    fn delete_handle(&self) {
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
struct SessionSync {
    inner: Rc<SessionInner>,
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
        if self.inner.closed.replace(true) {
            return Err(js_state(&ctx, "session is not open"));
        }
        self.inner.delete_handle();
        Ok(())
    }
}

impl SessionSync {
    fn generate<'js>(&self, ctx: &Ctx<'js>, patchset: bool) -> Result<TypedArray<'js, u8>> {
        let _busy = self.inner.db.enter(ctx)?;
        let connection = self.inner.db.connection(ctx)?;
        if self.inner.closed.get() || self.inner.handle.get().is_null() {
            return Err(js_state(ctx, "session is not open"));
        }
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
        TypedArray::new(ctx.clone(), bytes)
    }
}

fn set_optional_string<'js>(object: &Object<'js>, key: &str, value: Option<&str>) -> Result<()> {
    match value {
        Some(value) => object.set(key, value),
        None => object.set(key, Value::new_null(object.ctx().clone())),
    }
}

fn invalid_parameter<'js>(ctx: &Ctx<'js>, index: usize) -> rquickjs::Error {
    js_error_with_code(
        ctx,
        "ERR_INVALID_ARG_TYPE",
        &format!("Provided value cannot be bound to SQLite parameter {index}."),
        None,
    )
}

fn bind_value<'js>(ctx: &Ctx<'js>, value: Value<'js>, index: usize) -> Result<BoundParam> {
    if value.is_undefined() || value.type_of() == rquickjs::Type::Uninitialized {
        return Err(js_error_with_code(
            ctx,
            "ERR_INVALID_ARG_TYPE",
            &format!("Provided value cannot be bound to SQLite parameter {index}."),
            None,
        ));
    }
    if value.is_null() {
        return Ok(BoundParam::Null);
    }
    match value.type_of() {
        rquickjs::Type::Bool => Ok(BoundParam::Integer(if bool::from_js(ctx, value)? {
            1
        } else {
            0
        })),
        rquickjs::Type::Int => Ok(BoundParam::Integer(value.as_int().unwrap_or(0) as i64)),
        rquickjs::Type::Float => Ok(BoundParam::Real(value.as_float().unwrap_or(0.0))),
        rquickjs::Type::String => {
            let text = rquickjs::String::from_js(ctx, value)?.to_string()?;
            Ok(BoundParam::Text(text))
        }
        rquickjs::Type::BigInt => {
            let integer = value
                .as_big_int()
                .expect("checked BigInt")
                .clone()
                .to_i64()
                .map_err(|_| invalid_parameter(ctx, index))?;
            Ok(BoundParam::Integer(integer))
        }
        rquickjs::Type::Object => {
            let object = value.as_object().expect("checked object");
            if let Some(array) = object.as_typed_array::<u8>() {
                // The slice is copied before returning to JavaScript.
                let bytes = unsafe { array.as_bytes() }
                    .ok_or_else(|| invalid_parameter(ctx, index))?
                    .to_vec();
                return Ok(BoundParam::Blob(bytes));
            }
            if let Some(buffer) = object.as_array_buffer() {
                // The buffer is copied immediately; no JavaScript runs while
                // the slice is borrowed.
                let bytes = buffer
                    .as_raw()
                    .map(|raw| unsafe { raw.as_ref() }.to_vec())
                    .unwrap_or_default();
                return Ok(BoundParam::Blob(bytes));
            }
            if ctx.has_exception() {
                let _ = ctx.catch();
            }
            Err(invalid_parameter(ctx, index))
        }
        _ => Err(invalid_parameter(ctx, index)),
    }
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

fn object_bytes<'js>(object: &Object<'js>) -> Option<Vec<u8>> {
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

fn js_to_sql_value<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> Result<SqlValue> {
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

fn js_truthy<'js>(ctx: &Ctx<'js>, value: &Value<'js>) -> bool {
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

fn call_js_function<'js>(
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

fn parameter_matches(parameter: &str, key: &str, allow_bare: bool) -> bool {
    if parameter == key {
        return true;
    }
    if !allow_bare {
        return false;
    }
    parameter
        .strip_prefix(':')
        .or_else(|| parameter.strip_prefix('@'))
        .or_else(|| parameter.strip_prefix('$'))
        .is_some_and(|bare| bare == key)
}

fn is_positional(statement: &Statement<'_>, index: usize) -> bool {
    match statement.parameter_name(index + 1) {
        None => true,
        Some(name) => name.starts_with('?'),
    }
}

fn bind_parameters<'js>(
    ctx: &Ctx<'js>,
    statement: &mut Statement<'_>,
    args: &[Value<'js>],
    allow_bare: bool,
    allow_unknown: bool,
) -> Result<()> {
    let count = statement.parameter_count();
    let mut bound: Vec<Option<BoundParam>> = (0..count).map(|_| None).collect();
    let first_is_named = args.first().is_some_and(|value| {
        value
            .as_object()
            .is_some_and(|object| !object.is_typed_array::<u8>() && !object.is_array_buffer())
    });

    let mut positional_start = 0usize;
    if first_is_named {
        let object = args[0].as_object().expect("checked object");
        for item in object.props::<std::string::String, Value>() {
            let (key, value) = item?;
            let mut matched = false;
            for index in 0..count {
                let Some(name) = statement.parameter_name(index + 1) else {
                    continue;
                };
                if parameter_matches(name, &key, allow_bare) {
                    bound[index] = Some(bind_value(ctx, value.clone(), index + 1)?);
                    matched = true;
                }
            }
            if !matched && !allow_unknown {
                return Err(js_state(ctx, &format!("Unknown named parameter '{key}'")));
            }
        }
        positional_start = 1;
    }

    for argument in args.iter().skip(positional_start) {
        let Some(index) =
            (0..count).find(|index| bound[*index].is_none() && is_positional(statement, *index))
        else {
            return Err(js_error_with_code(
                ctx,
                "ERR_SQLITE_ERROR",
                "column index out of range",
                None,
            ));
        };
        bound[index] = Some(bind_value(ctx, argument.clone(), index + 1)?);
    }

    for (index, parameter) in bound.into_iter().enumerate() {
        if let Some(parameter) = parameter {
            statement
                .raw_bind_parameter(index + 1, &parameter)
                .map_err(|error| sqlite_error(ctx, error))?;
        }
    }
    Ok(())
}

fn integer_value<'js>(ctx: &Ctx<'js>, value: i64, read_bigints: bool) -> Result<Value<'js>> {
    if read_bigints {
        return Ok(BigInt::from_i64(ctx.clone(), value)?.into_value());
    }
    const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
    if value < -MAX_SAFE_INTEGER || value > MAX_SAFE_INTEGER {
        return Err(js_error_with_code(
            ctx,
            "ERR_OUT_OF_RANGE",
            &format!("Value is too large to be represented as a JavaScript number: {value}"),
            None,
        ));
    }
    (value as f64).into_js(ctx)
}

fn cell_value<'js>(
    ctx: &Ctx<'js>,
    row: &Row<'_>,
    index: usize,
    read_bigints: bool,
) -> Result<Value<'js>> {
    match row
        .get_ref(index)
        .map_err(|error| sqlite_error(ctx, error))?
    {
        ValueRef::Null => Ok(Value::new_null(ctx.clone())),
        ValueRef::Integer(value) => integer_value(ctx, value, read_bigints),
        ValueRef::Real(value) => value.into_js(ctx),
        ValueRef::Text(bytes) => {
            let text = std::string::String::from_utf8_lossy(bytes);
            rquickjs::String::from_str(ctx.clone(), &text)?.into_js(ctx)
        }
        ValueRef::Blob(bytes) => TypedArray::new(ctx.clone(), bytes.to_vec())?.into_js(ctx),
    }
}

fn row_to_value<'js>(
    ctx: &Ctx<'js>,
    row: &Row<'_>,
    read_bigints: bool,
    return_arrays: bool,
) -> Result<Value<'js>> {
    let count = row.as_ref().column_count();
    if return_arrays {
        let output = Array::new(ctx.clone())?;
        for index in 0..count {
            output.set(index, cell_value(ctx, row, index, read_bigints)?)?;
        }
        return output.into_js(ctx);
    }
    let output = Object::new_proto(ctx.clone(), None)?;
    for index in 0..count {
        let name = row
            .as_ref()
            .column_name(index)
            .map_err(|error| sqlite_error(ctx, error))?
            .to_owned();
        output.set(name.as_str(), cell_value(ctx, row, index, read_bigints)?)?;
    }
    output.into_js(ctx)
}

fn set_constant<'js>(object: &Object<'js>, name: &str, value: i32) -> Result<()> {
    object.set(name, value)
}

fn backup_to_path<'js>(
    ctx: Ctx<'js>,
    source: Class<'js, DatabaseSync>,
    path: std::string::String,
    options: Opt<Object<'js>>,
) -> Result<f64> {
    let source_inner = source.borrow().inner.clone();
    let _busy = source_inner.enter(&ctx)?;
    let source_name =
        option_string(&ctx, options.0.as_ref(), "source")?.unwrap_or_else(|| "main".into());
    let target_name =
        option_string(&ctx, options.0.as_ref(), "target")?.unwrap_or_else(|| "main".into());
    let progress = match options.0.as_ref() {
        Some(options) => options.get::<_, Option<Function>>("progress")?,
        None => None,
    };
    let mut rate = 100_i64;
    if let Some(options) = options.0.as_ref() {
        if let Ok(Some(value)) = options.get::<_, Option<f64>>("rate") {
            if !value.is_finite() || value <= 0.0 {
                return Err(js_error_with_code(
                    &ctx,
                    "ERR_INVALID_ARG_VALUE",
                    "The option 'rate' must be a positive integer",
                    None,
                ));
            }
            rate = value as i64;
        }
    }
    let connection = source_inner.connection(&ctx)?;
    let mut destination = Connection::open(&path).map_err(|error| sqlite_error(&ctx, error))?;
    let backup = Backup::new_with_names(
        &connection,
        source_name.as_str(),
        &mut destination,
        target_name.as_str(),
    )
    .map_err(|error| sqlite_error(&ctx, error))?;
    let total_pages = loop {
        let step = backup
            .step(rate as c_int)
            .map_err(|error| sqlite_error(&ctx, error))?;
        let progress_state = backup.progress();
        if let Some(callback) = progress.as_ref() {
            let object = Object::new(ctx.clone())?;
            object.set("remainingPages", progress_state.remaining)?;
            object.set("totalPages", progress_state.pagecount)?;
            callback.call::<_, Value>((object,))?;
        }
        match step {
            StepResult::Done => break i64::from(progress_state.pagecount),
            StepResult::More => {}
            StepResult::Busy | StepResult::Locked => {
                std::thread::sleep(Duration::from_millis(1));
            }
            _ => return Err(raw_sqlite_error(&ctx, ffi::SQLITE_ERROR, "backup failed")),
        }
    };
    Ok(total_pages as f64)
}

/// Install the private `njs.sqlite` namespace used by the JavaScript facade.
pub(crate) fn install<'js>(ctx: &Ctx<'js>, njs: &Object<'js>) -> Result<()> {
    let sqlite = Object::new(ctx.clone())?;
    Class::<DatabaseSync>::define(&sqlite)?;
    Class::<StatementSync>::define(&sqlite)?;
    Class::<SessionSync>::define(&sqlite)?;

    let constants = Object::new(ctx.clone())?;
    set_constant(&constants, "SQLITE_OK", ffi::SQLITE_OK)?;
    set_constant(&constants, "SQLITE_DENY", ffi::SQLITE_DENY)?;
    set_constant(&constants, "SQLITE_IGNORE", ffi::SQLITE_IGNORE)?;
    set_constant(&constants, "SQLITE_CREATE_INDEX", ffi::SQLITE_CREATE_INDEX)?;
    set_constant(&constants, "SQLITE_CREATE_TABLE", ffi::SQLITE_CREATE_TABLE)?;
    set_constant(
        &constants,
        "SQLITE_CREATE_TEMP_INDEX",
        ffi::SQLITE_CREATE_TEMP_INDEX,
    )?;
    set_constant(
        &constants,
        "SQLITE_CREATE_TEMP_TABLE",
        ffi::SQLITE_CREATE_TEMP_TABLE,
    )?;
    set_constant(
        &constants,
        "SQLITE_CREATE_TEMP_TRIGGER",
        ffi::SQLITE_CREATE_TEMP_TRIGGER,
    )?;
    set_constant(
        &constants,
        "SQLITE_CREATE_TEMP_VIEW",
        ffi::SQLITE_CREATE_TEMP_VIEW,
    )?;
    set_constant(
        &constants,
        "SQLITE_CREATE_TRIGGER",
        ffi::SQLITE_CREATE_TRIGGER,
    )?;
    set_constant(&constants, "SQLITE_CREATE_VIEW", ffi::SQLITE_CREATE_VIEW)?;
    set_constant(
        &constants,
        "SQLITE_CREATE_VTABLE",
        ffi::SQLITE_CREATE_VTABLE,
    )?;
    set_constant(&constants, "SQLITE_DROP_INDEX", ffi::SQLITE_DROP_INDEX)?;
    set_constant(&constants, "SQLITE_DROP_TABLE", ffi::SQLITE_DROP_TABLE)?;
    set_constant(
        &constants,
        "SQLITE_DROP_TEMP_INDEX",
        ffi::SQLITE_DROP_TEMP_INDEX,
    )?;
    set_constant(
        &constants,
        "SQLITE_DROP_TEMP_TABLE",
        ffi::SQLITE_DROP_TEMP_TABLE,
    )?;
    set_constant(
        &constants,
        "SQLITE_DROP_TEMP_TRIGGER",
        ffi::SQLITE_DROP_TEMP_TRIGGER,
    )?;
    set_constant(
        &constants,
        "SQLITE_DROP_TEMP_VIEW",
        ffi::SQLITE_DROP_TEMP_VIEW,
    )?;
    set_constant(&constants, "SQLITE_DROP_TRIGGER", ffi::SQLITE_DROP_TRIGGER)?;
    set_constant(&constants, "SQLITE_DROP_VIEW", ffi::SQLITE_DROP_VIEW)?;
    set_constant(&constants, "SQLITE_DROP_VTABLE", ffi::SQLITE_DROP_VTABLE)?;
    set_constant(&constants, "SQLITE_INSERT", ffi::SQLITE_INSERT)?;
    set_constant(&constants, "SQLITE_PRAGMA", ffi::SQLITE_PRAGMA)?;
    set_constant(&constants, "SQLITE_READ", ffi::SQLITE_READ)?;
    set_constant(&constants, "SQLITE_SELECT", ffi::SQLITE_SELECT)?;
    set_constant(&constants, "SQLITE_TRANSACTION", ffi::SQLITE_TRANSACTION)?;
    set_constant(&constants, "SQLITE_UPDATE", ffi::SQLITE_UPDATE)?;
    set_constant(&constants, "SQLITE_ATTACH", ffi::SQLITE_ATTACH)?;
    set_constant(&constants, "SQLITE_DETACH", ffi::SQLITE_DETACH)?;
    set_constant(&constants, "SQLITE_ALTER_TABLE", ffi::SQLITE_ALTER_TABLE)?;
    set_constant(&constants, "SQLITE_REINDEX", ffi::SQLITE_REINDEX)?;
    set_constant(&constants, "SQLITE_ANALYZE", ffi::SQLITE_ANALYZE)?;
    set_constant(&constants, "SQLITE_FUNCTION", ffi::SQLITE_FUNCTION)?;
    set_constant(&constants, "SQLITE_SAVEPOINT", ffi::SQLITE_SAVEPOINT)?;
    set_constant(&constants, "SQLITE_COPY", ffi::SQLITE_COPY)?;
    set_constant(&constants, "SQLITE_RECURSIVE", ffi::SQLITE_RECURSIVE)?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_DATA",
        ffi::SQLITE_CHANGESET_DATA,
    )?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_NOTFOUND",
        ffi::SQLITE_CHANGESET_NOTFOUND,
    )?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_CONFLICT",
        ffi::SQLITE_CHANGESET_CONFLICT,
    )?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_CONSTRAINT",
        ffi::SQLITE_CHANGESET_CONSTRAINT,
    )?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_FOREIGN_KEY",
        ffi::SQLITE_CHANGESET_FOREIGN_KEY,
    )?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_OMIT",
        ffi::SQLITE_CHANGESET_OMIT,
    )?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_REPLACE",
        ffi::SQLITE_CHANGESET_REPLACE,
    )?;
    set_constant(
        &constants,
        "SQLITE_CHANGESET_ABORT",
        ffi::SQLITE_CHANGESET_ABORT,
    )?;

    sqlite.set("constants", constants)?;
    sqlite.set("backupSync", Function::new(ctx.clone(), backup_to_path)?)?;
    njs.set("sqlite", sqlite)?;
    Ok(())
}
