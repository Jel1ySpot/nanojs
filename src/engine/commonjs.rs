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

#[path = "cjs_exports.rs"]
mod analysis;

pub(super) fn exports(source: &str) -> (bool, std::collections::BTreeSet<&str>) {
    let result = analysis::scan(source);
    (result.common, result.names)
}
