//! Compile CommonJS as a named script, preserving the source's strictness
//! and distinguishing module frames from eval and Function constructors.
use rquickjs::{context::EvalOptions, Ctx, Function, Result};

pub(super) fn wrap(source: &str) -> String {
    let mut input = String::from("(function(exports, require, module, __filename, __dirname){");
    if let Some(rest) = source.strip_prefix("#!") {
        input.push_str("//");
        input.push_str(rest);
    } else {
        input.push_str(source);
    }
    input.push_str("\n})");
    input
}

pub(super) fn compile<'js>(
    ctx: Ctx<'js>,
    source: String,
    filename: String,
) -> Result<Function<'js>> {
    let mut options = EvalOptions::default();
    options.strict = false;
    options.filename = Some(super::loader::script_label(&filename, "cjs").into_owned());
    ctx.eval_with_options(wrap(&source), options)
}

pub(super) fn exports(source: &str) -> (bool, std::collections::BTreeSet<&str>) {
    let result = crate::cjs_exports::scan(source);
    (result.common, result.names)
}

/// Loader hooks are private to the embedded CommonJS implementation.
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<rquickjs::Object<'js>> {
    use super::packages;
    let hooks = rquickjs::Object::new(ctx.clone())?;
    if ctx.userdata::<packages::Packages>().is_some() {
        hooks.set(
            "packageResolve",
            Function::new(ctx.clone(), |ctx: Ctx, base: String, name: String| {
                if !matches!(
                    crate::builtins::resolve(&name),
                    crate::builtins::Resolution::NotBuiltin
                ) {
                    return Ok(None);
                }
                packages::resolve(&ctx, &base, &name, true)
            })?,
        )?;
        hooks.set(
            "packageDebugName",
            Function::new(ctx.clone(), |ctx: Ctx, name: String| {
                ctx.userdata::<packages::Packages>()
                    .map(|p| p.debug_name(&name))
            })?,
        )?;
        hooks.set(
            "packageRead",
            Function::new(ctx.clone(), packages::cjs_read)?,
        )?;
    }
    hooks.set("compile", Function::new(ctx.clone(), compile)?)?;
    Ok(hooks)
}
