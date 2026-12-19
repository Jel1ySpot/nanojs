//! ESM resolver and loader.
//!
//! Module identifiers are absolute filesystem paths (or explicit built-in
//! pseudo-URLs). The resolver normalizes every relative/absolute specifier so
//! nested imports, dynamic imports, and cached modules all agree on one stable
//! identity. Node package lookup uses the same filesystem resolver as require.

use std::path::{Component, Path, PathBuf};

use rquickjs::loader::{ImportAttributes, Loader, Resolver};
use rquickjs::{Ctx, Error, Module, Result};

use crate::builtins::Resolution;

// Keep caller-supplied labels out of the engine's module cache and
// private relative-import namespace.
pub(crate) fn script_label<'a>(name: &'a str, kind: &str) -> std::borrow::Cow<'a, str> {
    if name.starts_with("njs:native/")
        || name.starts_with("njs:internal/")
        || name.starts_with("njs:builtin:")
        || name.starts_with("njs:mock:")
    {
        format!("{kind}:{name}").into()
    } else {
        name.into()
    }
}

#[cfg(feature = "node")]
fn loader_hook(
    ctx: &Ctx,
    kind: &'static str,
    name: &str,
    base: &str,
    attributes: Option<&ImportAttributes>,
) -> Result<Option<String>> {
    let hook = crate::native::hook(ctx, "esmHooks")?;
    #[cfg(feature = "async-io")]
    let asynchronous = crate::native::shared(ctx)?.loader.get().is_some();
    #[cfg(not(feature = "async-io"))]
    let asynchronous = false;
    if hook.is_none() && !asynchronous {
        return Ok(None);
    }
    let mut values = std::collections::BTreeMap::new();
    if let Some(attrs) = attributes {
        for key in attrs.keys() {
            let key = key?;
            if let Some(value) = attrs.get(&key)? {
                values.insert(key, value);
            }
        }
    }
    let context = serde_json::json!({"base":base,"importAttributes":values}).to_string();
    if let Some(hook) = hook {
        return hook.call((kind, name, context));
    }
    #[cfg(feature = "async-io")]
    return super::loader_thread::call(ctx, kind, name, &context);
    #[cfg(not(feature = "async-io"))]
    Ok(None)
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NanoResolver;

impl Resolver for NanoResolver {
    fn resolve<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> Result<String> {
        if let Some(id) = super::internal::resolve(base, name)? {
            return Ok(id);
        }
        #[cfg(feature = "node")]
        let resolved =
            if let Some(url) = loader_hook(ctx, "resolve", name, base, _attributes.as_ref())? {
                super::internal::resolve(base, &url)?;
                if url.starts_with("file:") {
                    if let Ok(path) = crate::node_url::to_file_path(&url) {
                        let preserve = ctx
                            .userdata::<super::Startup>()
                            .is_some_and(|s| s.preserve_symlinks);
                        let path = if preserve {
                            path
                        } else {
                            dunce::canonicalize(&path).unwrap_or(path)
                        };
                        file_id(&path, &url)?
                    } else {
                        url
                    }
                } else if url.starts_with("node:") || url == "nanojs:runtime-info" {
                    self.resolve_public(ctx, base, &url)?
                } else {
                    url
                }
            } else {
                self.resolve_public(ctx, base, name)?
            };
        #[cfg(not(feature = "node"))]
        let resolved = self.resolve_public(ctx, base, name)?;
        #[cfg(feature = "node")]
        if ctx
            .userdata::<super::Startup>()
            .is_some_and(|s| s.module_mocks)
        {
            if let Some(resolve) = crate::native::hook(ctx, "mockResolve")? {
                let id = resolved.strip_prefix("njs:builtin:").unwrap_or(&resolved);
                let kind = _attributes
                    .as_ref()
                    .map(ImportAttributes::get_type)
                    .transpose()?
                    .flatten();
                if let Some(url) = resolve.call::<_, Option<String>>((id, kind))? {
                    return Ok(url);
                }
            }
        }
        Ok(resolved)
    }
}
// Plain file modules keep their canonical path as identity (also used by
// require). URL suffixes belong to the module cache, never to filesystem I/O.
#[cfg(feature = "node")]
fn file_id(path: &Path, url: &str) -> Result<String> {
    if let Some(start) = url.find(['?', '#']) {
        let mut id = crate::node_url::from_file_path(path)
            .map_err(|e| Error::new_loading_message(url, e.message()))?;
        id.push_str(&url[start..]);
        Ok(id)
    } else {
        Ok(path.to_string_lossy().into_owned())
    }
}

impl NanoResolver {
    fn resolve_public(&mut self, ctx: &Ctx, base: &str, name: &str) -> Result<String> {
        #[cfg(feature = "node")]
        let base_file = if base.starts_with("file:") {
            crate::node_url::to_file_path(base).ok()
        } else {
            None
        };
        #[cfg(feature = "node")]
        let base = base_file.as_deref().and_then(Path::to_str).unwrap_or(base);
        match crate::builtins::resolve(ctx, name) {
            Resolution::Enabled(canonical) => {
                return Ok(format!("njs:builtin:{canonical}"));
            }
            Resolution::Unknown => {
                let error = rquickjs::Exception::from_message(
                    ctx.clone(),
                    &format!("No such built-in module: {name}"),
                )?;
                error
                    .as_object()
                    .set("code", "ERR_UNKNOWN_BUILTIN_MODULE")?;
                return Err(error.throw());
            }
            Resolution::Unsupported(message) => {
                return Err(Error::new_resolving_message(
                    base,
                    name,
                    format!("{message}: '{name}'"),
                ));
            }
            Resolution::NotBuiltin => {}
        }

        if name == "nanojs:runtime-info" {
            return Ok(name.to_string());
        }
        #[cfg(feature = "node")]
        if name.starts_with("file:")
            || (name.contains(['?', '#', '%'])
                && (name.starts_with("./")
                    || name.starts_with("../")
                    || Path::new(name).is_absolute()
                    || cfg!(windows) && (name.starts_with(".\\") || name.starts_with("..\\"))))
        {
            let url = if name.starts_with("file:") {
                url::Url::parse(name)
            } else if Path::new(name).is_absolute() {
                let i = name.find(['?', '#']).unwrap_or(name.len());
                let mut url = crate::node_url::from_file_path(Path::new(&name[..i]))
                    .map_err(|_| Error::new_resolving(base, name))?;
                url.push_str(&name[i..]);
                url::Url::parse(&url)
            } else {
                let parent =
                    url::Url::from_file_path(base).map_err(|_| Error::new_resolving(base, name))?;
                parent.join(name)
            }
            .map_err(|_| Error::new_resolving(base, name))?;
            let path = crate::node_url::to_file_path(url.as_str())
                .map_err(|e| Error::new_resolving_message(base, name, e.message()))?;
            let resolved =
                match super::packages::resolve(ctx, base, &path.to_string_lossy(), false)? {
                    Some(path) => path,
                    None => self.resolve_path(ctx, base, &path.to_string_lossy())?,
                };
            return file_id(Path::new(&resolved), url.as_str());
        }
        if let Some(path) = super::packages::resolve(ctx, base, name, false)? {
            if path.starts_with("node:") {
                return self.resolve_public(ctx, base, &path);
            }
            return Ok(path);
        }
        #[cfg(not(feature = "node"))]
        if name.starts_with("file://") {
            return Err(Error::new_resolving_message(
                base,
                name,
                "file:// module specifiers are not supported; use a filesystem path".to_string(),
            ));
        }
        #[cfg(feature = "node")]
        if name.starts_with("data:") {
            return Ok(name.to_owned());
        }
        self.resolve_path(ctx, base, name)
    }

    fn resolve_path(&mut self, ctx: &Ctx, base: &str, name: &str) -> Result<String> {
        let is_absolute = Path::new(name).is_absolute();
        if !is_absolute && has_url_scheme(name) {
            return Err(Error::new_resolving_message(
                base,
                name,
                "unsupported non-file module specifier".to_string(),
            ));
        }

        let is_relative = matches!(name, "." | "..")
            || name.starts_with("./")
            || name.starts_with("../")
            || cfg!(windows) && (name.starts_with(".\\") || name.starts_with("..\\"));
        if !is_relative && !is_absolute {
            #[cfg(feature = "node")]
            if Path::new(base).is_absolute() {
                if let Some(resolve) = crate::native::hook(ctx, "packageImport")? {
                    let target: String = resolve.call((name, base))?;
                    if target.starts_with("node:") {
                        return self.resolve_public(ctx, base, &target);
                    }
                    return Ok(target);
                }
            }
            return Err(Error::new_resolving_message(
                base,
                name,
                "bare specifier is not a supported built-in and npm resolution is not provided"
                    .to_string(),
            ));
        }

        let base_path = if base.starts_with("njs:") || base.starts_with("nanojs:") {
            return Err(Error::new_resolving_message(
                base,
                name,
                "relative imports from a built-in module are not supported".to_string(),
            ));
        } else {
            PathBuf::from(base)
        };

        let joined = if is_absolute {
            PathBuf::from(name)
        } else {
            let parent = base_path.parent().unwrap_or_else(|| Path::new("/"));
            parent.join(name)
        };
        let joined = normalize_lexical(&joined);
        #[cfg(feature = "node")]
        if joined.is_dir() {
            if let Some(reject) = crate::native::hook(ctx, "directoryImport")? {
                return reject.call((joined.to_string_lossy().as_ref(), base));
            }
        }

        let preserve = false;
        #[cfg(feature = "node")]
        let preserve = preserve
            || ctx
                .userdata::<super::Startup>()
                .is_some_and(|s| s.preserve_symlinks);
        #[cfg(feature = "node")]
        if !joined.is_file() {
            if let Some(missing) = crate::native::hook(ctx, "missingImport")? {
                return missing.call((joined.to_string_lossy().as_ref(), base));
            }
        }
        match resolve_file(&joined, preserve) {
            Some(path) => Ok(path.to_string_lossy().into_owned()),
            None => Err(Error::new_resolving_message(
                base,
                name,
                format!("module not found: {}", joined.display()),
            )),
        }
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NanoLoader;

impl Loader for NanoLoader {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        attributes: Option<ImportAttributes<'js>>,
    ) -> Result<Module<'js, rquickjs::module::Declared>> {
        #[cfg(feature = "node")]
        if name.starts_with("njs:mock:") {
            let load =
                crate::native::hook(ctx, "mockLoad")?.ok_or_else(|| Error::new_loading(name))?;
            let values: rquickjs::Object = load.call((name,))?;
            let mut source = String::new();
            for (i, key) in values.keys::<String>().enumerate() {
                let key = js_string(&key?);
                source.push_str(&format!(
                    "const v{i}=import.meta.bindings[{key}];export {{v{i} as {key}}};\n"
                ));
            }
            let module = Module::declare(ctx.clone(), name, source)?;
            module.meta()?.set("bindings", values)?;
            return Ok(module);
        }
        if name.starts_with("njs:native/") {
            return Module::declare_def::<super::internal::Native, _>(ctx.clone(), name);
        }
        if name.starts_with("njs:internal/") {
            return super::internal::load(ctx, name);
        }

        #[cfg(feature = "node")]
        if name.starts_with("njs:builtin:") {
            return Module::declare_def::<crate::builtins::facade::Builtin, _>(ctx.clone(), name);
        }

        if name == "nanojs:runtime-info" {
            return Module::declare_def::<crate::info::js_runtime_info, _>(
                ctx.clone(),
                name.to_string(),
            );
        }

        #[cfg(feature = "node")]
        if name.starts_with("data:") {
            let decode =
                crate::native::hook(ctx, "dataModule")?.ok_or_else(|| Error::new_loading(name))?;
            let source: String = decode.call((name,))?;
            let module = Module::declare(ctx.clone(), name, source)?;
            module.meta()?.set("url", name)?;
            return Ok(module);
        }
        #[cfg(feature = "node")]
        let local = if name.starts_with("file:") {
            crate::node_url::to_file_path(name).ok()
        } else {
            None
        };
        #[cfg(feature = "node")]
        let virtual_url = local.is_none() && !Path::new(name).is_absolute() && has_url_scheme(name);
        #[cfg(not(feature = "node"))]
        let virtual_url = false;
        let id = name;
        #[cfg(feature = "node")]
        let name = local.as_deref().and_then(Path::to_str).unwrap_or(id);

        #[cfg(feature = "node")]
        if !virtual_url
            && ctx
                .userdata::<super::Startup>()
                .is_some_and(|s| s.permission)
        {
            if let Some(check) = crate::native::hook(ctx, "moduleRead")? {
                check.call::<_, ()>((name,))?;
            }
        }
        #[cfg(all(feature = "node", feature = "async-io"))]
        if let Some(report) = crate::native::hook(ctx, "reportDependency")? {
            report.call::<_, ()>((name,))?;
        }
        let path = Path::new(name);
        #[cfg(feature = "node")]
        let transformed = if crate::native::hook(ctx, "esmHooks")?.is_some() || {
            #[cfg(feature = "async-io")]
            {
                crate::native::shared(ctx)?.loader.get().is_some()
            }
            #[cfg(not(feature = "async-io"))]
            {
                false
            }
        } {
            let url;
            let href = if local.is_some() || virtual_url {
                id
            } else {
                url = crate::node_url::from_file_path(path)
                    .map_err(|e| Error::new_loading_message(name, e.message()))?;
                &url
            };
            loader_hook(ctx, "load", href, "", attributes.as_ref())?
        } else {
            None
        };
        #[cfg(not(feature = "node"))]
        let transformed: Option<String> = None;
        let (format, source) = match transformed.as_deref() {
            Some(encoded) => match encoded.split_once('\n') {
                Some((fmt, source)) => (Some(fmt), Some(source)),
                None => (Some(encoded), None),
            },
            None => (None, None),
        };
        let disk;
        let text = if let Some(source) = source {
            source
        } else {
            if virtual_url {
                return Err(Error::new_loading(id));
            }
            if let Some(module) = super::packages::load(ctx, id)? {
                return Ok(module);
            }
            disk = std::fs::read_to_string(path).map_err(|e| {
                Error::new_loading_message(name, format!("{}: {e}", path.display()))
            })?;
            disk.as_str()
        };
        let ext = match format {
            Some("module") => Some("mjs"),
            Some("commonjs") => Some("cjs"),
            Some("json") => Some("json"),
            None => path.extension().and_then(|e| e.to_str()),
            _ => return Err(Error::new_loading(id)),
        };
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        if ext == Some("json") {
            let kind = attributes
                .as_ref()
                .map(ImportAttributes::get_type)
                .transpose()?
                .flatten();
            if kind.as_deref() != Some("json") {
                let error = rquickjs::Exception::from_message(
                    ctx.clone(),
                    "JSON imports require type: 'json'",
                )?;
                error
                    .as_object()
                    .set("code", "ERR_IMPORT_ATTRIBUTE_MISSING")?;
                return Err(error.throw());
            }
            let module =
                declare_file_module(ctx, id, "export default import.meta.data;".to_string())?;
            module
                .meta()?
                .set("data", ctx.json_parse(text.as_bytes())?)?;
            return Ok(module);
        }
        if ext == Some("cjs") || (cfg!(feature = "node") && (ext == Some("js") || ext.is_none())) {
            #[cfg(feature = "node")]
            let common =
                ext == Some("cjs") || super::scoped_format(ctx, name, text)? == super::Format::Cjs;
            #[cfg(not(feature = "node"))]
            let common = true;
            if common {
                let analysis = crate::cjs_exports::scan(text);
                let names = super::commonjs::export_names(ctx, name, analysis)?;
                let module = declare_file_module(
                    ctx,
                    id,
                    cjs_facade(name, names.iter().map(String::as_str)),
                )?;
                install_cjs_loader(ctx, &module)?;
                if transformed.is_some() {
                    module.meta()?.set("cjsSource", text)?;
                }
                return Ok(module);
            }
        }
        #[cfg(feature = "node")]
        return declare_source(ctx, id, text.to_string());
        #[cfg(not(feature = "node"))]
        declare_file_module(ctx, name, text.to_string())
    }
}

// Generated facades alone have this metadata. User modules cannot import
// the private loader and CommonJS source runs in its own script wrapper.
pub(super) fn install_cjs_loader<'js>(ctx: &Ctx<'js>, module: &Module<'js>) -> Result<()> {
    let load: rquickjs::Function = super::internal::import(ctx, "core.js")?.get("cjsLoadEntry")?;
    module.meta()?.set("load", load)
}

pub(super) fn cjs_facade<'a>(name: &str, names: impl IntoIterator<Item = &'a str>) -> String {
    let mut source = format!(
        "const value=import.meta.load({},import.meta.cjsSource,import.meta.url);export default value;\n",
        js_string(name)
    );
    for (i, key) in names.into_iter().enumerate() {
        source.push_str(&format!(
            "const v{i}=value?.[{key:?}];export {{v{i} as {key}}};\n"
        ));
    }
    source
}

pub(super) fn declare_file_module<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    source: String,
) -> Result<Module<'js, rquickjs::module::Declared>> {
    let module = Module::declare(ctx.clone(), name.to_string(), source)?;
    #[cfg(feature = "node")]
    install_file_meta(ctx, &module, name)?;
    Ok(module)
}

#[cfg(feature = "node")]
pub(super) fn install_file_meta<'js>(
    ctx: &Ctx<'js>,
    module: &Module<'js>,
    name: &str,
) -> Result<()> {
    if !Path::new(name).is_absolute()
        && has_url_scheme(name)
        && (!name.starts_with("file:") || crate::node_url::to_file_path(name).is_err())
    {
        let meta = module.meta()?;
        meta.set("main", false)?;
        return meta.set("url", name);
    }
    let local;
    let (url, name) = if name.starts_with("file:") {
        local = crate::node_url::to_file_path(name)
            .map_err(|e| Error::new_loading_message(name, e.message()))?;
        (
            name.to_owned(),
            local.to_str().ok_or_else(|| Error::new_loading(name))?,
        )
    } else {
        (
            crate::node_url::from_file_path(Path::new(name))
                .map_err(|e| Error::new_loading_message(name, e.message()))?,
            name,
        )
    };
    let meta = module.meta()?;
    meta.set("main", false)?;
    meta.set("url", url.as_str())?;
    meta.set("filename", name)?;
    if let Some(factory) = crate::native::hook(ctx, "metaResolver")? {
        let resolve: rquickjs::Function = factory.call((name, url))?;
        meta.set("resolve", resolve)?;
    }
    if let Some(parent) = Path::new(name).parent() {
        meta.set("dirname", parent.to_string_lossy().as_ref())?;
    }
    Ok(())
}

#[cfg(feature = "node")]
fn declare_source<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    source: String,
) -> Result<Module<'js, rquickjs::module::Declared>> {
    if let Some(load) = crate::native::hook(ctx, "cacheSourceMap")? {
        let metadata = if source.contains("sourceMappingURL") {
            source.as_str()
        } else {
            ""
        };
        load.call::<_, ()>((metadata, name))?;
    }
    if let Some(profile) = crate::native::compile_cache::begin(ctx, name, "ESM", &source) {
        return profile.compile(|| declare_file_module(ctx, name, source));
    }
    declare_file_module(ctx, name, source)
}

#[cfg(feature = "node")]
pub(crate) fn evaluate_file_module<'js>(
    ctx: &Ctx<'js>,
    name: &str,
    source: String,
) -> Result<rquickjs::Promise<'js>> {
    let module = declare_source(ctx, name, source)?;
    let run = crate::native::hook(ctx, "runModule")?.ok_or(Error::Unknown)?;
    let meta = module.meta()?;
    let evaluate = rquickjs::Function::new(
        ctx.clone(),
        rquickjs::function::OnceFn::new(move || module.eval().map(|(_, promise)| promise)),
    )?;
    run.call((meta, evaluate))
}

fn has_url_scheme(name: &str) -> bool {
    let Some((scheme, _)) = name.split_once(':') else {
        return false;
    };
    !scheme.is_empty()
        && scheme
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
}

fn resolve_file(path: &Path, preserve: bool) -> Option<PathBuf> {
    let canonical = |path: &Path| {
        if preserve {
            path.to_owned()
        } else {
            dunce::canonicalize(path).unwrap_or_else(|_| path.to_owned())
        }
    };
    if path.is_file() {
        return Some(canonical(path));
    }
    if path.is_dir() {
        for index in ["index.mjs", "index.js", "index.cjs"] {
            let candidate = path.join(index);
            if candidate.is_file() {
                return Some(canonical(&candidate));
            }
        }
        return None;
    }

    if path.extension().is_none() {
        for ext in ["mjs", "js", "cjs"] {
            let candidate = path.with_extension(ext);
            if candidate.is_file() {
                return Some(canonical(&candidate));
            }
        }
    }
    None
}

pub(super) fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub(super) fn js_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if ch.is_control() => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", ch as u32);
            }
            ch => out.push(ch),
        }
    }
    out.push('"');
    out
}
