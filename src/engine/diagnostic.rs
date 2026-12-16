use super::{caught, js_error, EngineError, Startup};
use rquickjs::{qjs, Ctx, Error, Value};

pub(super) struct Site {
    file: String,
    line: i32,
    column: i32,
    excerpt: Option<String>,
}

pub(super) fn take_site(ctx: &Ctx) -> Result<Option<Site>, EngineError> {
    extern "C" {
        fn njs_take_throw_site(
            ctx: *mut qjs::JSContext,
            line: *mut i32,
            column: *mut i32,
            excerpt: *mut qjs::JSValue,
        ) -> qjs::JSValue;
    }
    let (mut line, mut column) = (0, 0);
    // SAFETY: the context owns the pending site. Its returned string is an owned value.
    let (value, excerpt) = unsafe {
        let mut excerpt = qjs::JS_UNDEFINED;
        let raw = njs_take_throw_site(ctx.as_raw().as_ptr(), &mut line, &mut column, &mut excerpt);
        let excerpt = Value::from_raw(ctx.clone(), excerpt);
        if qjs::JS_IsException(raw) {
            return Err(caught(ctx, Error::Exception));
        }
        (Value::from_raw(ctx.clone(), raw), excerpt)
    };
    let Some(file) = value.as_string() else {
        return Ok(None);
    };
    Ok(Some(Site {
        file: file.to_string().map_err(js_error)?,
        line,
        column,
        excerpt: excerpt
            .as_string()
            .map(|s| s.to_string())
            .transpose()
            .map_err(js_error)?,
    }))
}

pub(super) fn uncaught<'js>(
    ctx: &Ctx<'js>,
    value: Value<'js>,
    site: Option<Site>,
) -> Result<Option<EngineError>, EngineError> {
    let startup = ctx.userdata::<Startup>();
    let trace = startup
        .as_ref()
        .is_some_and(|s| s.diagnostics.trace_uncaught);
    let footer = !startup
        .as_ref()
        .is_some_and(|s| s.diagnostics.no_extra_info_on_fatal_exception);
    let shared = crate::native::shared(ctx).map_err(js_error)?;
    let inline = startup.as_ref().is_some_and(|s| s.inline_builtins);
    let is_error = value.is_error();
    let value_is_primitive = !value.is_object();
    let mut hint = false;
    let diagnostic = if is_error {
        match crate::native::hook(ctx, "errorDiagnostic").map_err(|e| caught(ctx, e))? {
            Some(get) => get
                .call::<_, Option<rquickjs::Object>>((value.clone(),))
                .map_err(|e| caught(ctx, e))?,
            None => None,
        }
    } else {
        None
    };
    if is_error && site.is_none() && diagnostic.is_none() && !trace && footer {
        return Ok(None);
    }
    let has_excerpt = diagnostic
        .as_ref()
        .map(|d| d.get::<_, bool>("hasExcerpt"))
        .transpose()
        .map_err(js_error)?
        .unwrap_or(false);
    let description = if let Some(diagnostic) = diagnostic {
        diagnostic.get("text").map_err(js_error)?
    } else if is_error {
        if let Some(format) =
            crate::native::hook(ctx, "displayError").map_err(|e| caught(ctx, e))?
        {
            format
                .call::<_, String>((value,))
                .map_err(|e| caught(ctx, e))?
        } else {
            super::format_thrown(ctx, value)
        }
    } else {
        let Some(inspect) =
            crate::native::hook(ctx, "inspectThrown").map_err(|e| caught(ctx, e))?
        else {
            return Ok(None);
        };
        let inspected: rquickjs::Object = inspect.call((value,)).map_err(|e| caught(ctx, e))?;
        hint = inspected.get("hint").map_err(js_error)?;
        inspected.get("text").map_err(js_error)?
    };
    let mut text = String::new();
    let mut location = None;
    if let Some(site) = site {
        let is_entry = site.file == shared.entry_display;
        let builtin = site
            .file
            .strip_prefix(super::specifier::INTERNAL)
            .and_then(|path| {
                crate::builtins::BUILTINS
                    .iter()
                    .find(|spec| spec.entry == path && spec.enabled())
            });
        let name = if let Some(spec) = builtin {
            spec.id
        } else if inline && is_entry {
            "[eval]"
        } else if site.excerpt.is_some() && site.file == "<input>" {
            "<anonymous_script>"
        } else {
            &site.file
        };
        location = Some(format!("{name}:{}:{}", site.line, site.column));
        if site.line > 0 && site.column > 0 && !has_excerpt && builtin.is_none() {
            if let Some(mapped) =
                crate::native::hook(ctx, "mappedExcerpt").map_err(|e| caught(ctx, e))?
            {
                if let Some(excerpt) = mapped
                    .call::<_, Option<String>>((site.file.as_str(), site.line, site.column))
                    .map_err(|e| caught(ctx, e))?
                {
                    text = excerpt;
                    if is_error {
                        text.push('\n');
                    }
                }
            }
        }
        if !has_excerpt && text.is_empty() && site.line > 0 {
            let source: Option<std::borrow::Cow<'_, str>> = if !is_entry || site.excerpt.is_some() {
                None
            } else if inline {
                startup
                    .as_ref()
                    .and_then(|s| s.inline_source.as_ref())
                    .map(|s| std::borrow::Cow::Borrowed(s.as_str()))
            } else {
                std::fs::read_to_string(&site.file)
                    .ok()
                    .map(std::borrow::Cow::Owned)
            };
            if let Some(line) = site.excerpt.as_deref().or_else(|| {
                source
                    .as_deref()
                    .and_then(|s| s.lines().nth(site.line as usize - 1))
            }) {
                let indent: String = line
                    .encode_utf16()
                    .take(site.column.saturating_sub(1) as usize)
                    .map(|c| if c == 9 { '\t' } else { ' ' })
                    .collect();
                text = format!("{name}:{}\n{line}\n{indent}^\n", site.line);
                if is_error {
                    text.push('\n');
                }
            }
        }
    }
    if is_error {
        text.push_str(description.trim_end());
    } else {
        if !text.is_empty() {
            if inline && !value_is_primitive {
                text.push('\n');
            } else {
                text.insert(0, '\n');
            }
        }
        text.push_str(&description);
        if !trace && hint {
            let program = std::path::Path::new(&shared.argv[0])
                .file_name()
                .unwrap_or_default()
                .to_string_lossy();
            text.push_str(&format!(
                "\n(Use `{program} --trace-uncaught ...` to show where the exception was thrown)"
            ));
        }
    }
    if trace {
        if let Some(site) = location {
            text.push_str(&format!("\nThrown at:\n    at {site}"));
        } else if let Some(stack) = description.lines().find(|s| s.starts_with("    at ")) {
            text.push_str("\nThrown at:\n");
            text.push_str(stack);
        }
    }
    Ok(Some(report(ctx, text)))
}

pub(super) fn report(ctx: &Ctx, mut text: String) -> EngineError {
    if !ctx
        .userdata::<Startup>()
        .is_some_and(|s| s.diagnostics.no_extra_info_on_fatal_exception)
    {
        text.push_str("\n\nnanojs v");
        text.push_str(env!("CARGO_PKG_VERSION"));
    }
    EngineError::diagnostic(text)
}
