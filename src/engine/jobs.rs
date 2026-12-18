//! Job checkpoints and process lifecycle shared by both engine drivers.
use rquickjs::{promise::PromiseState, Ctx, Promise, Value};

use super::{caught, format_thrown, js_error, EngineError, Shared};

#[derive(Clone, Copy)]
pub(super) enum EntryCheckpoint {
    Pending,
    Resolved,
    Exited,
}

/// Drain jobs, honor `process.exit`, and recheck the entry promise.
///
/// This runs after the initial job drain and after every I/O or timer
/// callback. A rejected entry promise is a fatal module error immediately;
/// it must never fall through to the quiescence check and look like a
/// successfully completed process.
pub(super) fn checkpoint(
    ctx: &Ctx,
    shared: &Shared,
    entry: &Promise,
) -> Result<EntryCheckpoint, EngineError> {
    #[cfg(all(feature = "node", feature = "async-io"))]
    if let Some(budget) = shared.worker_heap.get() {
        budget.checkpoint(ctx)?;
    }
    while !shared.exiting.get() {
        drain_jobs(ctx, shared)?;
        #[cfg(feature = "node")]
        if let Err(error) = crate::native::napi::flush(ctx) {
            uncaught(ctx, error)?;
            continue;
        }
        if shared.exiting.get() || shared.unhandled.borrow().is_empty() {
            break;
        }
        if entry.state() == PromiseState::Rejected {
            return rejected_entry(ctx, entry);
        }
        dispatch_unhandled_rejections(ctx, shared)?;
    }
    if shared.exiting.get() {
        return Ok(EntryCheckpoint::Exited);
    }
    match entry.state() {
        PromiseState::Rejected => rejected_entry(ctx, entry),
        PromiseState::Resolved => {
            let _ = entry.result::<Value>();
            Ok(EntryCheckpoint::Resolved)
        }
        PromiseState::Pending => Ok(EntryCheckpoint::Pending),
    }
}

/// Emit Node's natural-shutdown events. Returns `Some(code)` when the process
/// may exit, or `None` when a `beforeExit` listener scheduled new work.
pub(super) fn emit_natural_exit(
    ctx: &Ctx,
    shared: &Shared,
    entry: &Promise,
) -> Result<Option<i32>, EngineError> {
    let Some(emit) = crate::native::hook(ctx, "processEvent").map_err(|e| caught(ctx, e))? else {
        return Ok(Some(shared.exit_code.get()));
    };
    if let Err(error) = emit.call::<_, ()>(("beforeExit", shared.exit_code.get())) {
        if !shared.exiting.get() {
            uncaught(ctx, error)?;
        }
    }
    if shared.exiting.get() {
        return Ok(Some(shared.exit_code.get()));
    }
    if let EntryCheckpoint::Exited = checkpoint(ctx, shared, entry)? {
        return Ok(Some(shared.exit_code.get()));
    }
    #[cfg(all(feature = "wasm", not(feature = "async-io")))]
    if !shared.compilations.borrow().is_empty() {
        return Ok(None);
    }
    #[cfg(feature = "async-io")]
    if shared.event_loop.borrow_mut().has_work() {
        return Ok(None);
    }
    #[cfg(feature = "async-io")]
    shared.event_loop.borrow_mut().finish_run();
    if let Err(error) = emit.call::<_, ()>(("exit", shared.exit_code.get())) {
        if !shared.exiting.get() {
            uncaught(ctx, error)?;
        }
    }
    Ok(Some(shared.exit_code.get()))
}

fn drain_jobs(ctx: &Ctx, shared: &Shared) -> Result<(), EngineError> {
    loop {
        #[cfg(feature = "node")]
        let had_ticks = !shared.next_ticks.borrow().is_empty();
        // Node's nextTick queue has priority over Promise reactions, and a
        // nextTick scheduled by a nextTick still runs before microtasks.
        loop {
            let tick = shared.next_ticks.borrow_mut().pop_front();
            let Some(tick) = tick else {
                break;
            };
            let callback = tick.callback.restore(ctx).map_err(js_error)?;
            let args = tick
                .args
                .into_iter()
                .map(|arg| arg.restore(ctx).map_err(js_error))
                .collect::<Result<Vec<_>, _>>()?;
            let mut call_args = rquickjs::function::Args::new(ctx.clone(), args.len());
            call_args.push_args(args).map_err(js_error)?;
            if let Err(error) = callback.call_arg::<()>(call_args) {
                if shared.exiting.get() {
                    return Ok(());
                }
                uncaught(ctx, error)?;
            }
        }
        #[cfg(feature = "node")]
        // Jobs resumed after nextTick run inside the Node checkpoint, unlike initial ESM jobs.
        if had_ticks
            && unsafe {
                rquickjs_sys::JS_IsJobPending(rquickjs_sys::JS_GetRuntime(ctx.as_raw().as_ptr()))
            }
        {
            let run = crate::native::hook(ctx, "afterTicks")
                .map_err(|e| caught(ctx, e))?
                .ok_or_else(|| EngineError::new("missing Node tick checkpoint"))?;
            if let Some(error) = run
                .call::<_, Option<String>>(())
                .map_err(|e| caught(ctx, e))?
            {
                return Err(EngineError::new(error));
            }
        } else {
            drain_microtasks(ctx, shared)?;
        }
        #[cfg(not(feature = "node"))]
        drain_microtasks(ctx, shared)?;
        if shared.exiting.get() || shared.next_ticks.borrow().is_empty() {
            return Ok(());
        }
    }
}

pub(super) fn uncaught(ctx: &Ctx, error: rquickjs::Error) -> Result<(), EngineError> {
    if !matches!(error, rquickjs::Error::Exception) {
        return Err(caught(ctx, error));
    }
    let value = ctx.catch();
    #[cfg(feature = "node")]
    let site = super::debug::take_site(ctx)?;
    if dispatch_uncaught(ctx, &value)? {
        return Ok(());
    }
    #[cfg(feature = "node")]
    if let Some(error) = super::diagnostic::uncaught(ctx, value.clone(), site)? {
        return Err(error);
    }
    let error = caught(ctx, ctx.throw(value));
    let shared = crate::native::shared(ctx).map_err(js_error)?;
    if let Some(diagnostic) = entry_diagnostic(ctx, &shared.entry_display, error.message()) {
        return Err(diagnostic);
    }
    Err(error)
}
pub(super) fn dispatch_uncaught<'js>(
    ctx: &Ctx<'js>,
    value: &Value<'js>,
) -> Result<bool, EngineError> {
    if let Some(emit) = crate::native::hook(ctx, "uncaughtException").map_err(|e| caught(ctx, e))? {
        return match emit.call::<_, bool>((value.clone(),)) {
            Ok(handled) => Ok(handled),
            Err(_) if crate::native::shared(ctx).map_err(js_error)?.exiting.get() => {
                ctx.catch();
                Ok(true)
            }
            Err(error) => Err(caught(ctx, error)),
        };
    }
    Ok(false)
}

fn entry_diagnostic(_ctx: &Ctx, filename: &str, message: &str) -> Option<EngineError> {
    let frame = message.lines().find(|line| line.starts_with("    at "))?;
    let frame = frame.strip_prefix("    at ")?;
    let site = frame
        .strip_suffix(')')
        .and_then(|s| s.split_once('('))
        .map_or(frame, |(_, site)| site);
    let position = site.strip_prefix(filename)?.strip_prefix(':')?;
    let (row, column) = position.split_once(':')?;
    let line = row.parse::<usize>().ok()?.checked_sub(1)?;
    let offset = column.parse::<usize>().ok()?.saturating_sub(1);
    let source = std::fs::read_to_string(filename).ok()?;
    let excerpt = source.lines().nth(line)?;
    let indent: String = excerpt
        .encode_utf16()
        .take(offset)
        .map(|ch| if ch == 9 { '\t' } else { ' ' })
        .collect();
    let text = format!(
        "{filename}:{row}\n{excerpt}\n{indent}^\n\n{}",
        message.trim_end()
    );
    #[cfg(feature = "node")]
    return Some(super::diagnostic::report(_ctx, text));
    #[cfg(not(feature = "node"))]
    Some(EngineError::diagnostic(format!(
        "{text}\n\nnanojs v{}",
        env!("CARGO_PKG_VERSION")
    )))
}

fn dispatch_unhandled_rejections(ctx: &Ctx, shared: &Shared) -> Result<(), EngineError> {
    let emit = crate::native::hook(ctx, "unhandledRejection").map_err(|e| caught(ctx, e))?;
    // Reactions added by a listener belong to the next checkpoint.
    let pending = std::mem::take(&mut *shared.unhandled.borrow_mut());
    for item in pending {
        let promise = item.promise.restore(ctx).map_err(js_error)?;
        let Some(reason) = item.reason else {
            if let Some(handled) =
                crate::native::hook(ctx, "rejectionHandled").map_err(|e| caught(ctx, e))?
            {
                #[cfg(feature = "node")]
                let args = (
                    promise,
                    item.handled_stack
                        .map(|stack| stack.restore(ctx))
                        .transpose()
                        .map_err(js_error)?,
                );
                #[cfg(not(feature = "node"))]
                let args = (promise,);
                if let Err(error) = handled.call::<_, ()>(args) {
                    if shared.exiting.get() {
                        return Ok(());
                    }
                    uncaught(ctx, error)?;
                }
            }
            continue;
        };
        let reason = reason.restore(ctx).map_err(js_error)?;
        if let Some(emit) = &emit {
            match emit.call::<_, bool>((reason.clone(), promise)) {
                Ok(true) => continue,
                Ok(false) => {}
                Err(_) if shared.exiting.get() => return Ok(()),
                Err(error) => {
                    uncaught(ctx, error)?;
                    continue;
                }
            }
        }
        #[cfg(feature = "node")]
        if reason.is_error() {
            report_mapped_rejection(ctx, &reason)?;
            if let Some(format) =
                crate::native::hook(ctx, "displayError").map_err(|e| caught(ctx, e))?
            {
                let text = format
                    .call::<_, String>((reason.clone(),))
                    .map_err(|e| caught(ctx, e))?;
                if let Some(diagnostic) = entry_diagnostic(ctx, &shared.entry_display, &text) {
                    return Err(diagnostic);
                }
                return Err(super::diagnostic::report(ctx, text));
            }
        }
        return Err(EngineError::new(format!(
            "Unhandled promise rejection: {}",
            format_thrown(ctx, reason)
        )));
    }
    Ok(())
}

#[cfg(feature = "node")]
fn report_mapped_rejection<'js>(ctx: &Ctx<'js>, reason: &Value<'js>) -> Result<(), EngineError> {
    if reason.is_error() {
        if let Some(mapped) =
            crate::native::hook(ctx, "mappedRejection").map_err(|e| caught(ctx, e))?
        {
            if let Some(text) = mapped
                .call::<_, Option<String>>((reason.clone(),))
                .map_err(|e| caught(ctx, e))?
            {
                return Err(super::diagnostic::report(ctx, text));
            }
        }
    }
    Ok(())
}

fn rejected_entry(ctx: &Ctx, entry: &Promise) -> Result<EntryCheckpoint, EngineError> {
    let _ = entry.result::<Value>();
    let value = ctx.catch();
    #[cfg(feature = "node")]
    let site = super::debug::take_site(ctx)?;
    if dispatch_uncaught(ctx, &value)? {
        return Ok(EntryCheckpoint::Exited);
    }
    #[cfg(feature = "node")]
    report_mapped_rejection(ctx, &value)?;
    #[cfg(feature = "node")]
    if site.is_some() {
        if let Some(error) = super::diagnostic::uncaught(ctx, value.clone(), site)? {
            return Err(error);
        }
    }
    Err(EngineError::new(format!(
        "Uncaught exception while evaluating entry module:\n{}",
        format_thrown(ctx, value)
    )))
}

pub(super) fn drain_microtasks(ctx: &Ctx, shared: &Shared) -> Result<(), EngineError> {
    while !shared.exiting.get() {
        match super::execute_pending_job(ctx) {
            Ok(true) => continue,
            Ok(false) => {
                #[cfg(feature = "node")]
                crate::native::node_vm::release_retired(ctx);
                break;
            }
            Err(_) if shared.exiting.get() => return Ok(()),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}
