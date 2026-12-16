//! Expression entries use the ordinary module loader, bootstrap and job queues.
//! Capture the result in Rust so builds without console or stdio globals can
//! support the same CLI contract.
use super::{caught, internal, loader, Engine, EngineError, Format, RunOutcome, Shared};
use rquickjs::{Coerced, Ctx, Function, Value};
use std::rc::Rc;

impl Engine {
    /// Format the result for display. An explicit exit can leave it absent.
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
                let promise: rquickjs::Promise =
                    ctx.eval("Promise.resolve()").map_err(|e| caught(ctx, e))?;

                #[cfg(not(feature = "node"))]
                let wrapped = format!("module.exports = (\n{expr}\n)");
                #[cfg(feature = "node")]
                let result = if ctx
                    .userdata::<super::Startup>()
                    .is_some_and(|s| s.disable_eval)
                {
                    let scope: Function = ctx.eval("(exports, require, module, __filename, __dirname) => { module.exports = {exports, require, module, __filename, __dirname}; }").map_err(|e| caught(ctx,e))?;
                    execute
                        .call::<_, Value>((scope, filename))
                        .and_then(|bindings| evaluate_script(ctx, bindings, filename, &source))
                } else {
                    let wrapped = format!(
                        "module.exports = eval({})",
                        serde_json::to_string(&source).unwrap()
                    );
                    execute.call::<_, Value>((wrapped, filename))
                };
                #[cfg(not(feature = "node"))]
                let result = execute.call::<_, Value>((wrapped, filename));
                let value = match result {
                    Err(_) if shared.exiting.get() => return Ok(shared.exit_code.get()),
                    other => other.map_err(|e| caught(ctx, e))?,
                };
                #[cfg(feature = "node")]
                {
                    super::jobs::checkpoint(ctx, shared, &promise)?;
                    if !shared.exiting.get() {
                        *output = Some(display_value(ctx, value)?);
                    }
                    return self.drive_entry(ctx, shared, &promise);
                }
                #[cfg(not(feature = "node"))]
                (self.drive_entry(ctx, shared, &promise)?, value)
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
        *output = Some(display_value(ctx, result.1)?);
        Ok(result.0)
    }
}

/// Evaluate a script for its completion value while leaving eval disabled.
/// Bind the CommonJS arguments in a lexical block, including on abrupt exit.
#[cfg(feature = "node")]
fn evaluate_script<'js>(
    ctx: &Ctx<'js>,
    bindings: Value<'js>,
    filename: &str,
    source: &str,
) -> rquickjs::Result<Value<'js>> {
    use rquickjs::qjs;
    let filename = std::ffi::CString::new(filename)?;
    let input =
        format!("{{let {{require,module,exports,__filename,__dirname}} = this;\n{source}\n}}\0");
    // SAFETY: both inputs are NUL terminated. The receiver belongs to this
    // context and remains rooted until QuickJS returns its owned result.
    unsafe {
        let raw = qjs::JS_EvalThis(
            ctx.as_raw().as_ptr(),
            bindings.as_raw(),
            input.as_ptr().cast(),
            (input.len() - 1) as _,
            filename.as_ptr(),
            qjs::JS_EVAL_TYPE_GLOBAL as _,
        );
        if qjs::JS_IsException(raw) {
            return Err(rquickjs::Error::Exception);
        }
        Ok(Value::from_raw(ctx.clone(), raw))
    }
}

fn display_value<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> Result<String, EngineError> {
    #[cfg(feature = "node")]
    if value.is_object()
        || value.is_symbol()
        || value.is_big_int()
        || value
            .as_float()
            .is_some_and(|n| n == 0.0 && n.is_sign_negative())
    {
        let inspect: Function = internal::import(ctx, "node/util.js")
            .and_then(|ns| ns.get::<_, rquickjs::Object>("internal"))
            .and_then(|api| api.get("inspect"))
            .map_err(|e| caught(ctx, e))?;
        return inspect.call((value,)).map_err(|e| caught(ctx, e));
    }
    let Coerced(text): Coerced<String> = value.get().map_err(|e| caught(ctx, e))?;
    Ok(text)
}
