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
    inline_crypto: Option<rquickjs::Object<'js>>,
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
    let input = wrap(&source);
    if let Some(crypto) = inline_crypto {
        // Bind outside the CommonJS function, so a script may still declare
        // its own crypto without changing arguments, directives or line offsets.
        let factory = eval_wrapper(&ctx, format!("(crypto => {input})"), &label, options.strict)?;
        return factory.call((crypto,)).map(mark_wrapper);
    }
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

// Traverse static reexports without executing CommonJS during ESM linking.
// Resolve every edge from its own package scope and visit cycles only once.
pub(super) fn export_names(
    ctx: &Ctx,
    filename: &str,
    analysis: crate::cjs_exports::Analysis<'_>,
) -> Result<std::collections::BTreeSet<String>> {
    let mut names: std::collections::BTreeSet<_> =
        analysis.names.into_iter().map(str::to_owned).collect();
    if analysis.reexports.is_empty() {
        return Ok(names);
    }
    #[cfg(feature = "node")]
    if let Some(resolve) = crate::native::hook(ctx, "cjsReexport")? {
        let mut visited = std::collections::HashSet::from([filename.to_owned()]);
        let mut pending: Vec<_> = analysis
            .reexports
            .into_iter()
            .map(|id| (filename.to_owned(), id.to_owned()))
            .collect();
        while let Some((base, id)) = pending.pop() {
            let Some(path) = resolve.call::<_, Option<String>>((base, id))? else {
                continue;
            };
            if !visited.insert(path.clone()) {
                continue;
            }
            if let Some(exports) = super::packages::exports(ctx, &path) {
                names.extend(exports);
                continue;
            }
            // Standalone NJC v1 has no static CommonJS export table.
            if path.ends_with(".njc") {
                continue;
            }
            if let Some(check) = crate::native::hook(ctx, "moduleRead")? {
                check.call::<_, ()>((path.as_str(),))?;
            }
            let source = std::fs::read_to_string(&path)
                .map_err(|e| Error::new_loading_message(&path, e.to_string()))?;
            let next = crate::cjs_exports::scan(&source);
            names.extend(next.names.into_iter().map(str::to_owned));
            pending.extend(
                next.reexports
                    .into_iter()
                    .map(|s| (path.clone(), s.to_owned())),
            );
        }
    }
    Ok(names)
}

#[cfg(feature = "node")]
fn package_target(
    ctx: Ctx,
    map: &serde_json::Value,
    key: String,
    conditions: Vec<String>,
    private: bool,
) -> Result<String> {
    use nanojs_package_json::{resolve_exports, resolve_imports, Target};
    let conditions: Vec<_> = conditions.iter().map(String::as_str).collect();
    let result = if private {
        resolve_imports(map, &key, &conditions)
    } else {
        resolve_exports(map, &key, &conditions).map(Target::Local)
    };
    match result {
        Ok(Target::Local(path)) => Ok(format!("./{path}")),
        Ok(Target::External(s)) => Ok(s),
        Err(error) => {
            let e = rquickjs::Exception::from_message(ctx.clone(), &format!("{error}: {key}"))?;
            e.as_object().set("code", error.code())?;
            Err(e.throw())
        }
    }
}

// Retain the ordered maps on the native function. The JS package cache owns
// its lifetime, including when Module._readPackage is replaced by an embedder.
#[cfg(feature = "node")]
fn parse_package<'js>(ctx: Ctx<'js>, source: String) -> Result<Option<Function<'js>>> {
    let Ok(package) = nanojs_package_json::PackageJson::parse(source.as_bytes()) else {
        return Ok(None);
    };
    let exports = package.exports.unwrap_or_default();
    let imports = package.imports.unwrap_or_default();
    Function::new(
        ctx,
        move |ctx: Ctx<'js>, key: String, conditions: Vec<String>, private: bool| {
            package_target(
                ctx,
                if private { &imports } else { &exports },
                key,
                conditions,
                private,
            )
        },
    )
    .map(Some)
}

/// Loader hooks are private to the embedded CommonJS implementation.
pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<rquickjs::Object<'js>> {
    use super::packages;
    let hooks = rquickjs::Object::new(ctx.clone())?;
    hooks.set(
        "requireNjc",
        Function::new(ctx.clone(), super::bytecode::require)?,
    )?;
    #[cfg(feature = "node")]
    crate::native::compile_cache::install(&hooks)?;
    #[cfg(feature = "node")]
    {
        hooks.set(
            "nanoScope",
            Function::new(ctx.clone(), |text: String| {
                nanojs_package_json::nano_scope(&text)
                    .ok()
                    .map(|value| value.to_string())
            })?,
        )?;
        hooks.set("parsePackage", Function::new(ctx.clone(), parse_package)?)?;
    }
    if ctx.userdata::<packages::Packages>().is_some() {
        hooks.set("packageKind", Function::new(ctx.clone(), packages::kind)?)?;
        hooks.set(
            "packageManifest",
            Function::new(ctx.clone(), packages::manifest)?,
        )?;
        hooks.set(
            "packageResolve",
            Function::new(
                ctx.clone(),
                |ctx: Ctx, base: String, name: String, esm: rquickjs::function::Opt<bool>| {
                    if !matches!(
                        crate::builtins::resolve(&ctx, &name),
                        crate::builtins::Resolution::NotBuiltin
                    ) {
                        return Ok(None);
                    }
                    packages::resolve(&ctx, &base, &name, !esm.0.unwrap_or_default())
                },
            )?,
        )?;
        hooks.set(
            "packageRead",
            Function::new(ctx.clone(), packages::cjs_read)?,
        )?;
    }
    #[cfg(all(feature = "node", feature = "async-io"))]
    hooks.set(
        "loaderNext",
        Function::new(
            ctx.clone(),
            |ctx: Ctx, kind: String, name: String, context: String| {
                let kind = match kind.as_str() {
                    "resolve" => "resolve",
                    "load" => "load",
                    _ => return Err(Error::Unknown),
                };
                super::loader_thread::call(&ctx, kind, &name, &context)
            },
        )?,
    )?;
    #[cfg(all(feature = "node", feature = "async-io"))]
    hooks.set(
        "registerLoader",
        Function::new(ctx.clone(), super::loader_thread::register)?,
    )?;
    hooks.set(
        "requireEsm",
        Function::new(ctx.clone(), super::internal::require_esm)?,
    )?;
    #[cfg(feature = "node")]
    hooks.set(
        "moduleSyntax",
        Function::new(ctx.clone(), |source: String| {
            crate::cjs_exports::scan(&source).module_syntax
        })?,
    )?;
    hooks.set("compile", Function::new(ctx.clone(), compile)?)?;
    Ok(hooks)
}
