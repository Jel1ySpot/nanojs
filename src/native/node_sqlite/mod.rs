//! SQLite connections own callback state and invalidate statements on replacement.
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

mod backup;
mod database;
mod session;
mod statement;
mod udf;
use backup::backup_to_path;
use database::DatabaseSync;
use session::*;
use statement::{integer_value, StatementSync};
use udf::*;
#[derive(Default)]
struct SqliteState {
    // Park a callback exception until the enclosing SQLite operation unwinds.
    pending: RefCell<Option<Persistent<Value<'static>>>>,
    databases: RefCell<Vec<Weak<DbInner>>>,
}

impl Drop for SqliteState {
    fn drop(&mut self) {
        // Close connections to release rooted JS callbacks while QuickJS is live.
        for database in self
            .databases
            .get_mut()
            .drain(..)
            .filter_map(|db| db.upgrade())
        {
            database.force_close();
        }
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
    generation: Cell<u64>,
    authorizing: Rc<Cell<bool>>,
    options: OpenOptions,
    connection: RefCell<Option<Connection>>,
    busy: Cell<usize>,
    extension_enabled: Cell<bool>,
    sessions: RefCell<Vec<Weak<SessionInner>>>,
    authorizer: RefCell<Option<Box<AuthorizerData>>>,
}

impl DbInner {
    // The SQLite profiler runs inside sqlite3_step/reset. Copy its payload
    // there and enter JS only after SQLite returns, with busy guards intact.
    fn profiled<T>(
        &self,
        ctx: &Ctx,
        publish: Option<Function>,
        run: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        use rquickjs::{CatchResultExt, ThrowResultExt};
        use rusqlite::trace::{TraceEvent, TraceEventCodes};
        use std::sync::{Arc, Mutex};

        let Some(publish) = publish else { return run() };
        if self.busy.get() > 1 {
            // A nested query uses the profiler already on this connection.
            return run();
        }
        let events = Arc::new(Mutex::new(Vec::new()));
        let output = events.clone();
        {
            let mut slot = self.connection.borrow_mut();
            let Some(connection) = slot.as_mut() else {
                drop(slot);
                return run();
            };
            connection
                .trace_v2(
                    TraceEventCodes::SQLITE_TRACE_PROFILE,
                    Some(move |event: TraceEvent<'_>| {
                        if let TraceEvent::Profile(statement, duration) = event {
                            let sql = statement
                                .expanded_sql()
                                .unwrap_or_else(|| statement.sql().into_owned());
                            output
                                .lock()
                                .unwrap()
                                .push((sql, duration.as_nanos() as f64));
                        }
                    }),
                )
                .map_err(|error| sqlite_error(ctx, error))?;
        }
        // Park any exception while diagnostics subscribers re-enter JS.
        let result = run().catch(ctx);
        self.connection
            .borrow_mut()
            .as_mut()
            .expect("busy connection")
            .trace_v2(TraceEventCodes::empty(), None::<fn(TraceEvent<'_>)>)
            .map_err(|error| sqlite_error(ctx, error))?;
        let events = std::mem::take(&mut *events.lock().unwrap());
        for event in events {
            publish.call::<_, ()>(event)?;
        }
        result.throw(ctx)
    }

    fn check(&self, ctx: &Ctx) -> Result<()> {
        if self.authorizing.get() {
            return Err(js_state(
                ctx,
                "database cannot be accessed from an authorizer callback",
            ));
        }
        Ok(())
    }
    fn enter<'a>(&'a self, ctx: &Ctx) -> Result<BusyGuard<'a>> {
        self.check(ctx)?;
        if self.busy.get() > 0 {
            return Err(js_state(
                ctx,
                "This database connection is busy executing a statement",
            ));
        }
        self.enter_statement(ctx)
    }
    fn enter_statement<'a>(&'a self, ctx: &Ctx) -> Result<BusyGuard<'a>> {
        self.check(ctx)?;
        self.busy.set(self.busy.get() + 1);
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
        self.generation.set(self.generation.get() + 1);
        drop(connection);
        drop(authorizer);
        was_open
    }
}

struct BusyGuard<'a>(&'a Cell<usize>);
struct Active<'a>(&'a Cell<bool>);
impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.0.set(false);
    }
}

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.set(self.0.get() - 1);
    }
}

impl DbInner {
    fn connection<'a>(&'a self, ctx: &Ctx<'_>) -> Result<Ref<'a, Connection>> {
        self.check(ctx)?;
        let slot = self
            .connection
            .try_borrow()
            .map_err(|_| js_state(ctx, "database is busy"))?;
        if slot.is_none() {
            drop(slot);
            return Err(js_state(ctx, "database is not open"));
        }
        Ok(Ref::map(slot, |value| {
            value.as_ref().expect("checked database connection")
        }))
    }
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
                let description =
                    unsafe { CStr::from_ptr(ffi::sqlite3_errstr(errcode)) }.to_string_lossy();
                let _ = object.set("errstr", description.as_ref());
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
    if let rusqlite::Error::SqlInputError { error, msg, .. } = &error {
        return js_error_with_code(ctx, "ERR_SQLITE_ERROR", msg, Some(error.extended_code));
    }
    if matches!(error, rusqlite::Error::Empty) {
        return js_error_with_code(
            ctx,
            "ERR_INVALID_ARG_VALUE",
            "The SQL query contains no statements.",
            None,
        );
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
    *super::state::<SqliteState>(ctx).pending.borrow_mut() = Some(persistent);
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
    *super::state::<SqliteState>(ctx).pending.borrow_mut() = Some(persistent);
}

fn has_pending_exception(ctx: &Ctx) -> bool {
    super::state::<SqliteState>(ctx).pending.borrow().is_some()
}

fn take_pending_exception<'js>(ctx: &Ctx<'js>) -> Option<rquickjs::Error> {
    let pending = super::state::<SqliteState>(ctx).pending.take();
    pending.map(|persistent| match persistent.restore(ctx) {
        Ok(value) => ctx.throw(value),
        Err(error) => error,
    })
}

fn finish_operation<'js, T>(ctx: &Ctx<'js>, result: Result<T>) -> Result<T> {
    if let Some(pending) = take_pending_exception(ctx) {
        return Err(pending);
    }
    result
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

fn set_constant<'js>(object: &Object<'js>, name: &str, value: i32) -> Result<()> {
    object.set(name, value)
}

/// Create the private sqlite bindings used by the JavaScript facade.
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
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
    set_constant(&constants, "SQLITE_DELETE", ffi::SQLITE_DELETE)?;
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
    Ok(sqlite)
}
