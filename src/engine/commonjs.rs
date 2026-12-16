//! Compile CommonJS as a named script, preserving the source's strictness
//! and distinguishing module frames from eval and Function constructors.
use rquickjs::{context::EvalOptions, qjs, Ctx, Error, Function, Result, Value};
use std::ffi::CString;

const PREFIX: &str = "(function(exports, require, module, __filename, __dirname){";
pub(super) const WRAPPED_SCRIPT: u32 = 1 << 28;

pub(super) fn wrap(source: &str) -> String {
    let mut input = String::from(PREFIX);
    input.push('\n');
    if let Some(rest) = source.strip_prefix("#!") {
        input.push_str("//");
        input.push_str(rest);
    } else {
        input.push_str(source);
    }
    input.push_str("\n})");
    input
}

pub(super) fn mark_wrapper(wrapper: Function<'_>) -> Function<'_> {
    extern "C" {
        fn njs_mark_cjs_wrapper(value: qjs::JSValue);
    }
    // SAFETY: the wrapper remains live for the duration of the call.
    unsafe { njs_mark_cjs_wrapper(wrapper.as_raw()) };
    wrapper
}

fn eval_wrapper<'js>(
    ctx: &Ctx<'js>,
    mut input: String,
    filename: &str,
    strict: bool,
) -> Result<Function<'js>> {
    let name = CString::new(filename)?;
    input.push('\0');
    let mut flags = qjs::JS_EVAL_TYPE_GLOBAL | WRAPPED_SCRIPT;
    if strict {
        flags |= qjs::JS_EVAL_FLAG_STRICT;
    }
    // SAFETY: both strings are NUL-terminated and live through evaluation.
    unsafe {
        let result = qjs::JS_Eval(
            ctx.as_raw().as_ptr(),
            input.as_ptr().cast(),
            (input.len() - 1) as _,
            name.as_ptr(),
            flags as _,
        );
        if qjs::JS_IsException(result) {
            return Err(Error::Exception);
        }
        Value::from_raw(ctx.clone(), result)
            .into_function()
            .ok_or(Error::Unknown)
    }
}

pub(super) fn compile<'js>(
    ctx: Ctx<'js>,
    source: String,
    filename: String,
    wrapped: Option<String>,
) -> Result<Function<'js>> {
    let mut options = EvalOptions::default();
    options.strict = false;
    #[cfg(feature = "node")]
    if ctx
        .userdata::<super::Startup>()
        .is_some_and(|s| s.use_strict)
    {
        options.strict = true;
    }
    let label = super::loader::script_label(&filename, "cjs");
    if let Some(source) = wrapped {
        options.filename = Some(label.into_owned());
        return ctx.eval_with_options(source, options);
    }
    #[cfg(feature = "node")]
    if ctx
        .userdata::<super::Startup>()
        .is_some_and(|o| o.inline_builtins)
        && filename == super::super::native::shared(&ctx)?.entry_display
    {
        let strict = options.strict;
        let mut wrapped = wrap(&source);
        if strict {
            wrapped.insert_str(PREFIX.len(), "\"use strict\";");
        }
        let wrapper=format!("(function(load){{with({{__proto__:null,get crypto(){{return load('crypto')}},set crypto(value){{Object.defineProperty(this,'crypto',{{value,writable:true,configurable:true}})}}}}){{return {};}}}})",wrapped);
        let factory = eval_wrapper(&ctx, wrapper, &label, false)?;
        let registry = super::internal::import(&ctx, "registry.js")?;
        let load: Function = registry.get("getBuiltinModule")?;
        return factory.call((load,));
    }
    let input = wrap(&source);
    #[cfg(feature = "node")]
    if let Some(profile) = crate::native::compile_cache::begin(&ctx, &filename, "CommonJS", &source)
    {
        return profile
            .compile(|| eval_wrapper(&ctx, input, &label, options.strict))
            .map(mark_wrapper);
    }
    eval_wrapper(&ctx, input, &label, options.strict).map(mark_wrapper)
}

pub(super) fn exports(source: &str) -> (bool, std::collections::BTreeSet<&str>) {
    let result = crate::cjs_exports::scan(source);
    (result.common, result.names)
}

/// Loader hooks are private to the embedded CommonJS implementation.
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<rquickjs::Object<'js>> {
    use super::packages;
    let hooks = rquickjs::Object::new(ctx.clone())?;
    #[cfg(feature = "node")]
    crate::native::compile_cache::install(&hooks)?;
    if ctx.userdata::<packages::Packages>().is_some() {
        hooks.set(
            "packageResolve",
            Function::new(ctx.clone(), |ctx: Ctx, base: String, name: String| {
                if !matches!(
                    crate::builtins::resolve(&ctx, &name),
                    crate::builtins::Resolution::NotBuiltin
                ) {
                    return Ok(None);
                }
                packages::resolve(&ctx, &base, &name, true)
            })?,
        )?;
        hooks.set(
            "packageRead",
            Function::new(ctx.clone(), packages::cjs_read)?,
        )?;
    }
    hooks.set(
        "requireEsm",
        Function::new(ctx.clone(), super::internal::require_esm)?,
    )?;
    hooks.set("compile", Function::new(ctx.clone(), compile)?)?;
    Ok(hooks)
}
