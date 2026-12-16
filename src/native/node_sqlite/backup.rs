use super::*;
pub(super) fn backup_to_path<'js>(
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
