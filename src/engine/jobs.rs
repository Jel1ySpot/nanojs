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
    while !shared.exiting.get() {
        drain_jobs(ctx, shared)?;
        if shared.exiting.get() || shared.unhandled.borrow().is_empty() {
            break;
        }
        if entry.state() == PromiseState::Rejected {
            return Err(entry_rejection(ctx, entry));
        }
        dispatch_unhandled_rejections(ctx, shared)?;
    }
    if shared.exiting.get() {
        return Ok(EntryCheckpoint::Exited);
    }
    match entry.state() {
        PromiseState::Rejected => Err(entry_rejection(ctx, entry)),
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
    emit.call::<_, ()>(("beforeExit", shared.exit_code.get()))
        .map_err(|error| caught(ctx, error))?;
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
    emit.call::<_, ()>(("exit", shared.exit_code.get()))
        .map_err(|error| caught(ctx, error))?;
    Ok(Some(shared.exit_code.get()))
}

fn drain_jobs(ctx: &Ctx, shared: &Shared) -> Result<(), EngineError> {
    loop {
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
    if let Some(emit) = crate::native::hook(ctx, "uncaughtException").map_err(|e| caught(ctx, e))? {
        if emit
            .call::<_, bool>((value.clone(),))
            .map_err(|e| caught(ctx, e))?
        {
            return Ok(());
        }
    }
    let error = caught(ctx, ctx.throw(value));
    let shared = crate::native::shared(ctx).map_err(js_error)?;
    if let Some(diagnostic) = entry_diagnostic(&shared.entry_display, error.message()) {
        return Err(EngineError::new(diagnostic));
    }
    Err(error)
}

fn entry_diagnostic(filename: &str, message: &str) -> Option<String> {
    let frame = message.lines().find(|line| line.starts_with("    at "))?;
    let position = frame
        .strip_suffix(')')?
        .split_once('(')?
        .1
        .strip_prefix(filename)?
        .strip_prefix(':')?;
    let (row, column) = position.split_once(':')?;
    let line = row.parse::<usize>().ok()?.checked_sub(1)?;
    let offset = column.parse::<usize>().ok()?.saturating_sub(1);
    let source = std::fs::read_to_string(filename).ok()?;
    let excerpt = source.lines().nth(line)?;
    let column = offset.min(excerpt.len());
    Some(format!(
        "{filename}:{row}\n{excerpt}\n{:column$}^\n\n{}\n\nnanojs v{}",
        "",
        message.trim_end(),
        env!("CARGO_PKG_VERSION")
    ))
}

fn dispatch_unhandled_rejections(ctx: &Ctx, shared: &Shared) -> Result<(), EngineError> {
    let emit = crate::native::hook(ctx, "unhandledRejection").map_err(|e| caught(ctx, e))?;
    // No RefCell borrow across JS calls, including error formatting. A listener
    // can attach a handler to another pending rejection or enqueue more jobs.
    let pending = std::mem::take(&mut *shared.unhandled.borrow_mut());
    for item in pending {
        let reason = item.reason.restore(ctx).map_err(js_error)?;
        let promise = item.promise.restore(ctx).map_err(js_error)?;
        if let Some(emit) = &emit {
            match emit.call::<_, bool>((reason.clone(), promise)) {
                Ok(true) => continue,
                Ok(false) => {}
                Err(_) if shared.exiting.get() => return Ok(()),
                Err(error) => return Err(caught(ctx, error)),
            }
        }
        return Err(EngineError::new(format!(
            "Unhandled promise rejection: {}",
            format_thrown(ctx, reason)
        )));
    }
    Ok(())
}

fn entry_rejection(ctx: &Ctx, entry: &Promise) -> EngineError {
    let _ = entry.result::<Value>();
    let value = ctx.catch();
    EngineError::new(format!(
        "Uncaught exception while evaluating entry module:\n{}",
        format_thrown(ctx, value)
    ))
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
