use super::*;
/// A single SQLite value ready for binding.
pub(super) enum BoundParam {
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

#[rquickjs::class]
#[qjs(rename = "StatementSync")]
pub(super) struct StatementSync {
    pub(super) generation: u64,
    pub(super) executing: Cell<bool>,
    pub(super) db: Rc<DbInner>,
    pub(super) sql: std::string::String,
    pub(super) expanded: RefCell<Option<String>>,
    pub(super) parameters: usize,
    pub(super) pending: RefCell<Option<Vec<Option<BoundParam>>>>,
    pub(super) allow_bare: Cell<bool>,
    pub(super) allow_unknown: Cell<bool>,
    pub(super) read_bigints: Cell<bool>,
    pub(super) return_arrays: Cell<bool>,
    pub(super) closed: Cell<bool>,
}

impl<'js> rquickjs::class::Trace<'js> for StatementSync {
    fn trace<'a>(&self, _tracer: rquickjs::class::Tracer<'a, 'js>) {}
}

// The struct owns no JavaScript values.
unsafe impl<'js> rquickjs::JsLifetime<'js> for StatementSync {
    type Changed<'to> = StatementSync;
}

impl StatementSync {
    fn check_idle(&self, ctx: &Ctx) -> Result<()> {
        if self.executing.get() {
            return Err(js_state(ctx, "statement is already being executed"));
        }
        Ok(())
    }
    fn step<'a>(&'a self, ctx: &Ctx) -> Result<(Active<'a>, BusyGuard<'a>)> {
        self.check_idle(ctx)?;
        let guard = self.db.enter_statement(ctx)?;
        self.executing.set(true);
        Ok((Active(&self.executing), guard))
    }
    fn statement_connection<'a>(&'a self, ctx: &Ctx<'_>) -> Result<Ref<'a, Connection>> {
        if self.closed.get() || self.db.generation.get() != self.generation {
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

    #[qjs(rename = "checkIdle")]
    fn check(&self, ctx: Ctx<'_>) -> Result<()> {
        self.check_idle(&ctx)?;
        drop(self.statement_connection(&ctx)?);
        Ok(())
    }
    #[qjs(get, rename = "sourceSQL")]
    fn source_sql(&self, ctx: Ctx<'_>) -> Result<String> {
        drop(self.statement_connection(&ctx)?);
        Ok(self.sql.clone())
    }

    #[qjs(get, rename = "expandedSQL")]
    fn expanded_sql(&self, ctx: Ctx<'_>) -> Result<Option<String>> {
        drop(self.statement_connection(&ctx)?);
        Ok(self.expanded.borrow().clone())
    }

    #[qjs(get, rename = "parameterCount")]
    fn parameter_count(&self) -> usize {
        self.parameters
    }

    #[qjs(rename = "bindIteration")]
    fn bind_iteration<'js>(&self, ctx: Ctx<'js>, args: Rest<Value<'js>>) -> Result<()> {
        let _busy = self.step(&ctx)?;
        let connection = self.statement_connection(&ctx)?;
        let mut statement = connection
            .prepare_cached(&self.sql)
            .map_err(|e| sqlite_error(&ctx, e))?;
        let bound = self.bind(&ctx, &mut statement, &args.0, false)?;
        self.pending.replace(Some(bound));
        Ok(())
    }

    #[qjs(rename = "finishIteration")]
    fn finish_iteration<'js>(&self, ctx: Ctx<'js>, publish: Option<Function<'js>>) -> Result<()> {
        let _busy = self.step(&ctx)?;
        self.pending.take();
        if let Some(publish) = publish {
            publish.call::<_, ()>(())?;
        }
        Ok(())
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
        self.check_idle(&ctx)?;
        if self.closed.get() || self.generation != self.db.generation.get() {
            return Err(js_state(&ctx, "statement has been finalized"));
        }
        self.pending.take();
        self.expanded.take();
        self.closed.set(true);
        Ok(())
    }

    fn dispose(&self, ctx: Ctx<'_>) -> Result<()> {
        if self.closed.get() || self.db.generation.get() != self.generation {
            return Ok(());
        }
        self.close(ctx)
    }

    #[qjs(rename = "get")]
    fn get<'js>(
        &self,
        ctx: Ctx<'js>,
        publish: Option<Function<'js>>,
        args: rquickjs::function::Rest<Value<'js>>,
    ) -> Result<Value<'js>> {
        let _busy = self.step(&ctx)?;
        self.db.profiled(&ctx, publish, || {
            let connection = self.statement_connection(&ctx)?;
            let mut statement = connection
                .prepare_cached(&self.sql)
                .map_err(|error| sqlite_error(&ctx, error))?;
            self.bind(&ctx, &mut statement, &args.0, false)?;
            let mut rows = statement.raw_query();
            let Some(row) = rows.next().map_err(|error| sqlite_error(&ctx, error))? else {
                return Ok(Value::new_undefined(ctx.clone()));
            };
            row_to_value(&ctx, row, self.read_bigints.get(), self.return_arrays.get())
        })
    }

    #[qjs(rename = "all")]
    fn all<'js>(
        &self,
        ctx: Ctx<'js>,
        publish: Option<Function<'js>>,
        resume: bool,
        args: rquickjs::function::Rest<Value<'js>>,
    ) -> Result<Array<'js>> {
        let _busy = self.step(&ctx)?;
        self.db.profiled(&ctx, publish, || {
            let connection = self.statement_connection(&ctx)?;
            let mut statement = connection
                .prepare_cached(&self.sql)
                .map_err(|error| sqlite_error(&ctx, error))?;
            self.bind(&ctx, &mut statement, &args.0, resume)?;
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
        })
    }

    #[qjs(rename = "run")]
    fn run<'js>(
        &self,
        ctx: Ctx<'js>,
        publish: Option<Function<'js>>,
        args: rquickjs::function::Rest<Value<'js>>,
    ) -> Result<Object<'js>> {
        let _busy = self.step(&ctx)?;
        self.db.profiled(&ctx, publish, || {
            let connection = self.statement_connection(&ctx)?;
            let mut statement = connection
                .prepare_cached(&self.sql)
                .map_err(|error| sqlite_error(&ctx, error))?;
            self.bind(&ctx, &mut statement, &args.0, false)?;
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
            output.set(
                "changes",
                integer_value(&ctx, changes as i64, self.read_bigints.get())?,
            )?;
            output.set(
                "lastInsertRowid",
                integer_value(&ctx, last_insert_rowid, self.read_bigints.get())?,
            )?;
            Ok(output)
        })
    }

    #[qjs(rename = "columns")]
    fn columns<'js>(&self, ctx: Ctx<'js>) -> Result<Array<'js>> {
        let _busy = self.step(&ctx)?;
        let connection = self.statement_connection(&ctx)?;
        let statement = connection
            .prepare_cached(&self.sql)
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
        rquickjs::Type::Int => Ok(BoundParam::Real(value.as_int().unwrap_or(0) as f64)),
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

fn collect_parameters<'js>(
    ctx: &Ctx<'js>,
    statement: &mut Statement<'_>,
    args: &[Value<'js>],
    allow_bare: bool,
    allow_unknown: bool,
) -> Result<Vec<Option<BoundParam>>> {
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
            let mut prior = None;
            for index in 0..count {
                let Some(name) = statement.parameter_name(index + 1) else {
                    continue;
                };
                if parameter_matches(name, &key, allow_bare) {
                    if let Some(first) = prior {
                        return Err(js_state(ctx,&format!("Cannot create bare named parameter '{key}' because of conflicting names '{first}' and '{name}'.")));
                    }
                    prior = Some(name);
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
                Some(ffi::SQLITE_RANGE),
            ));
        };
        bound[index] = Some(bind_value(ctx, argument.clone(), index + 1)?);
    }

    Ok(bound)
}

impl StatementSync {
    fn bind<'js>(
        &self,
        ctx: &Ctx<'js>,
        statement: &mut Statement<'_>,
        args: &[Value<'js>],
        resume: bool,
    ) -> Result<Vec<Option<BoundParam>>> {
        let pending = self.pending.take();
        let bound = if resume {
            pending.ok_or_else(|| js_state(ctx, "iterator was invalidated"))?
        } else {
            collect_parameters(
                ctx,
                statement,
                args,
                self.allow_bare.get(),
                self.allow_unknown.get(),
            )?
        };
        for (index, parameter) in bound.iter().enumerate() {
            if let Some(parameter) = parameter {
                statement
                    .raw_bind_parameter(index + 1, parameter)
                    .map_err(|error| sqlite_error(ctx, error))?;
            }
        }
        self.expanded.replace(statement.expanded_sql());
        Ok(bound)
    }
}

pub(super) fn integer_value<'js>(
    ctx: &Ctx<'js>,
    value: i64,
    read_bigints: bool,
) -> Result<Value<'js>> {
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
