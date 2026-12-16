use crate::engine::Startup;
use rquickjs::{function::Opt, Ctx, Exception, Function, Object, Result};

pub(crate) fn log(operation: &str, key: Option<&str>, native: bool) {
    if let Some(key) = key {
        eprintln!("[--trace-env] {operation} {key:?}");
    } else {
        eprintln!("[--trace-env] enumerate environment variables");
    }
    if native {
        eprintln!(
            "\n----- Native stack trace -----\n\n{}",
            std::backtrace::Backtrace::force_capture()
        );
    }
}

pub(super) fn install<'js>(
    ctx: &Ctx<'js>,
    runtime: &Object<'js>,
    options: &Startup,
    flags: &mut Vec<String>,
) -> Result<()> {
    let js = options.diagnostics.trace_env_js_stack;
    let native = options.diagnostics.trace_env_native_stack;
    for (enabled, flag) in [
        (options.diagnostics.trace_env, "--trace-env"),
        (js, "--trace-env-js-stack"),
        (native, "--trace-env-native-stack"),
    ] {
        if enabled {
            flags.push(flag.to_owned());
        }
    }
    runtime.set(
        "traceEnv",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx, operation: String, key: Opt<String>| -> Result<()> {
                log(&operation, key.0.as_deref(), native);
                if js {
                    let error = Exception::from_message(ctx.clone(), "")?;
                    if let Some(stack) = error.stack() {
                        eprintln!("\n----- JavaScript stack trace -----\n\n{stack}");
                    }
                }
                Ok(())
            },
        )?,
    )
}
