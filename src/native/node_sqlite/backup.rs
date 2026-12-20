use super::*;
pub(super) fn backup_to_path<'js>(
    ctx: Ctx<'js>,
    source: Class<'js, DatabaseSync>,
    path: std::string::String,
    source_name: String,
    target_name: String,
    rate: i32,
    progress: Option<Function<'js>>,
) -> Result<f64> {
    let source_inner = source.borrow().inner.clone();
    let _busy = source_inner.enter(&ctx)?;
    let connection = source_inner.connection(&ctx)?;
    let mut destination = Connection::open(&path).map_err(|error| {
        // rusqlite appends the destination path to SQLITE_CANTOPEN.
        if let Some(code) = error
            .sqlite_error()
            .filter(|e| e.code == ffi::ErrorCode::CannotOpen)
        {
            let message = unsafe { CStr::from_ptr(ffi::sqlite3_errstr(code.extended_code)) };
            return raw_sqlite_error(&ctx, code.extended_code, &message.to_string_lossy());
        }
        sqlite_error(&ctx, error)
    })?;
    let backup = Backup::new_with_names(
        &connection,
        source_name.as_str(),
        &mut destination,
        target_name.as_str(),
    )
    .map_err(|error| sqlite_error(&ctx, error))?;
    let total_pages = loop {
        let step = backup
            .step(rate)
            .map_err(|error| sqlite_error(&ctx, error))?;
        let progress_state = backup.progress();
        if let (StepResult::More, Some(callback)) = (&step, progress.as_ref()) {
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
