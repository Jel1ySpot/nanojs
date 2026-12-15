//! Expression entries use the ordinary module loader, bootstrap and job queues.
//! Capture the result in Rust so builds without console or stdio globals can
//! support the same CLI contract.
use super::{caught, internal, loader, Engine, EngineError, Format, RunOutcome, Shared};
use rquickjs::{Coerced, Ctx, Function, Value};
use std::rc::Rc;

impl Engine {
    /// Evaluate the entry as one expression, returning its JavaScript string
    /// representation. An explicit process exit can leave the value absent.
    pub fn evaluate(self) -> Result<(RunOutcome, Option<String>), EngineError> {
        let mut output = None;
        let outcome = self.run_entry(None, Some(&mut output))?;
        Ok((outcome, output))
    }

    pub(super) fn expression(
        &self,
        ctx: &Ctx,
        shared: &Rc<Shared>,
        output: &mut Option<String>,
    ) -> Result<i32, EngineError> {
        let source = self.entry_source()?;
        let expr = source.trim_end().trim_end_matches(';');
        let filename = shared.entry_display.as_str();
        let result = match self.options.format {
            Format::Cjs => {
                let execute: Function = internal::import(ctx, "core.js")
                    .and_then(|ns| ns.get("cjsExecuteEntry"))
                    .map_err(|e| caught(ctx, e))?;
                let result =
                    execute.call::<_, Value>((format!("module.exports = (\n{expr}\n)"), filename));
                let value = match result {
                    Err(_) if shared.exiting.get() => return Ok(shared.exit_code.get()),
                    other => other.map_err(|e| caught(ctx, e))?,
                };
                let promise = ctx.eval("Promise.resolve()");
                let code = self.finish_entry(ctx, shared, promise)?;
                (code, value)
            }
            Format::Esm => {
                let (module, promise) = loader::declare_file_module(
                    ctx,
                    filename,
                    format!("export default (\n{expr}\n)"),
                )
                .and_then(|m| m.eval())
                .map_err(|e| caught(ctx, e))?;
                let code = self.finish_entry(ctx, shared, Ok(promise))?;
                if shared.exiting.get() {
                    return Ok(code);
                }
                (
                    code,
                    module
                        .get::<_, Value>("default")
                        .map_err(|e| caught(ctx, e))?,
                )
            }
        };
        let Coerced(text): Coerced<String> = result.1.get().map_err(|e| caught(ctx, e))?;
        *output = Some(text);
        Ok(result.0)
    }
}
