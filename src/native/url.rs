//! Native URL primitives shared by the WinterTC `URL` globals and `node:url`.
//!
//! The JavaScript classes live in `src/js/url.js`; this module only exposes the
//! WHATWG parsing/serialization operations they need. The `url` crate provides
//! the parser, form encoding, and the quirks-level component setters that match
//! the `URL` interface.

#[cfg(feature = "node")]
use std::path::Path;

use rquickjs::function::Opt;
use rquickjs::{Array, Ctx, Function, Object, Result};
use url::{form_urlencoded, quirks, Url};

/// Install the private URL globals.
pub(crate) fn install<'js>(ctx: &Ctx<'js>) -> Result<()> {
    let globals = ctx.globals();
    globals.set("__njs_url_parse", Function::new(ctx.clone(), js_url_parse)?)?;
    globals.set(
        "__njs_url_update",
        Function::new(ctx.clone(), js_url_update)?,
    )?;
    globals.set(
        "__njs_url_params_parse",
        Function::new(ctx.clone(), js_url_params_parse)?,
    )?;
    globals.set(
        "__njs_url_params_serialize",
        Function::new(ctx.clone(), js_url_params_serialize)?,
    )?;

    #[cfg(feature = "node")]
    {
        globals.set(
            "__njs_url_path_to_file_url",
            Function::new(ctx.clone(), js_url_path_to_file_url)?,
        )?;
        globals.set(
            "__njs_url_file_to_path",
            Function::new(ctx.clone(), js_url_file_to_path)?,
        )?;
        globals.set(
            "__njs_url_domain_to_ascii",
            Function::new(ctx.clone(), js_url_domain_to_ascii)?,
        )?;
        globals.set(
            "__njs_url_domain_to_unicode",
            Function::new(ctx.clone(), js_url_domain_to_unicode)?,
        )?;
    }

    Ok(())
}

#[rquickjs::function]
fn url_parse<'js>(ctx: Ctx<'js>, input: String, base: Opt<Option<String>>) -> Result<Object<'js>> {
    let parsed = match base.0.flatten() {
        Some(base) => Url::parse(&base).and_then(|base| base.join(&input)),
        None => Url::parse(&input),
    };

    match parsed {
        Ok(url) => url_to_object(&ctx, &url),
        Err(_) => {
            let object = Object::new(ctx)?;
            object.set("ok", false)?;
            object.set("input", input)?;
            Ok(object)
        }
    }
}

fn url_to_object<'js>(ctx: &Ctx<'js>, url: &Url) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("ok", true)?;
    object.set("href", quirks::href(url))?;
    object.set("origin", quirks::origin(url))?;
    object.set("protocol", quirks::protocol(url))?;
    object.set("username", quirks::username(url))?;
    object.set("password", quirks::password(url))?;
    object.set("host", quirks::host(url))?;
    object.set("hostname", url.host_str().unwrap_or(""))?;
    object.set(
        "port",
        url.port().map(|port| port.to_string()).unwrap_or_default(),
    )?;
    object.set("pathname", quirks::pathname(url))?;
    object.set("search", quirks::search(url))?;
    object.set("hash", quirks::hash(url))?;
    Ok(object)
}

#[rquickjs::function]
fn url_update(href: String, component: String, value: String) -> String {
    let Ok(mut url) = Url::parse(&href) else {
        return href;
    };

    let applied = match component.as_str() {
        "protocol" => quirks::set_protocol(&mut url, &value).is_ok(),
        "username" => quirks::set_username(&mut url, &value).is_ok(),
        "password" => quirks::set_password(&mut url, &value).is_ok(),
        "host" => quirks::set_host(&mut url, &value).is_ok(),
        "hostname" => quirks::set_hostname(&mut url, &value).is_ok(),
        "port" => quirks::set_port(&mut url, &value).is_ok(),
        "pathname" => {
            quirks::set_pathname(&mut url, &value);
            true
        }
        "search" => {
            quirks::set_search(&mut url, &value);
            true
        }
        "hash" => {
            quirks::set_hash(&mut url, &value);
            true
        }
        _ => false,
    };

    if applied {
        url.into()
    } else {
        href
    }
}

#[rquickjs::function]
fn url_params_parse<'js>(ctx: Ctx<'js>, input: String) -> Result<Array<'js>> {
    let output = Array::new(ctx.clone())?;
    for (index, (name, value)) in form_urlencoded::parse(input.as_bytes()).enumerate() {
        let pair = Array::new(ctx.clone())?;
        pair.set(0, name.as_ref())?;
        pair.set(1, value.as_ref())?;
        output.set(index, pair)?;
    }
    Ok(output)
}

#[rquickjs::function]
fn url_params_serialize(pairs: Array<'_>) -> Result<String> {
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    for index in 0..pairs.len() {
        let pair: Array = pairs.get(index)?;
        let name: String = pair.get(0)?;
        let value: String = pair.get(1)?;
        serializer.append_pair(&name, &value);
    }
    Ok(serializer.finish())
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn url_path_to_file_url<'js>(ctx: Ctx<'js>, path: String) -> Result<Object<'js>> {
    if path.contains('\0') {
        return failure(
            &ctx,
            "ERR_INVALID_ARG_VALUE",
            "The argument 'path' must be a string without null bytes",
        );
    }

    let absolute = if path.is_empty() {
        std::env::current_dir()
    } else {
        std::path::absolute(Path::new(&path))
    };
    let absolute = match absolute {
        Ok(absolute) => absolute,
        Err(_) => {
            return failure(
                &ctx,
                "ERR_INVALID_ARG_VALUE",
                "The argument 'path' is not a valid path",
            )
        }
    };

    let mut href = match crate::node_url::from_file_path(&absolute) {
        Ok(href) => href,
        Err(_) => {
            return failure(
                &ctx,
                "ERR_INVALID_ARG_VALUE",
                "The argument 'path' could not be converted to a file URL",
            )
        }
    };

    if path.ends_with(std::path::MAIN_SEPARATOR) && !href.ends_with('/') {
        href.push('/');
    }

    let object = Object::new(ctx)?;
    object.set("ok", true)?;
    object.set("href", href)?;
    Ok(object)
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn url_file_to_path<'js>(ctx: Ctx<'js>, href: String) -> Result<Object<'js>> {
    let url = match Url::parse(&href) {
        Ok(url) => url,
        Err(_) => {
            return failure(&ctx, "ERR_INVALID_URL", "Invalid URL");
        }
    };

    if url.scheme() != "file" {
        return failure(
            &ctx,
            "ERR_INVALID_URL_SCHEME",
            "The URL must be of scheme file",
        );
    }

    match url.host() {
        None | Some(url::Host::Domain("localhost")) => {}
        Some(_) => {
            return failure(
                &ctx,
                "ERR_INVALID_FILE_URL_HOST",
                "File URL host must be \"localhost\" or empty on linux",
            )
        }
    }

    if has_encoded_separator(url.path()) {
        return failure(
            &ctx,
            "ERR_INVALID_FILE_URL_PATH",
            "File URL path must not include encoded / characters",
        );
    }

    let path = match url.to_file_path() {
        Ok(path) => path,
        Err(()) => {
            return failure(
                &ctx,
                "ERR_INVALID_FILE_URL_PATH",
                "File URL path must be an absolute path",
            )
        }
    };

    let path = match path.to_str() {
        Some(path) => path,
        None => {
            return failure(
                &ctx,
                "ERR_INVALID_FILE_URL_PATH",
                "File URL path must be valid UTF-8",
            )
        }
    };

    let object = Object::new(ctx)?;
    object.set("ok", true)?;
    object.set("path", path)?;
    Ok(object)
}

#[cfg(feature = "node")]
fn has_encoded_separator(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.windows(3).any(|window| {
        window[0] == b'%'
            && (window[1].eq_ignore_ascii_case(&b'2') && window[2].eq_ignore_ascii_case(&b'f')
                || window[1].eq_ignore_ascii_case(&b'5') && window[2].eq_ignore_ascii_case(&b'c'))
    })
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn url_domain_to_ascii(input: String) -> String {
    match url::Host::parse(&input) {
        Ok(url::Host::Domain(domain)) => idna::domain_to_ascii(&domain).unwrap_or_default(),
        Ok(url::Host::Ipv4(address)) => address.to_string(),
        Ok(url::Host::Ipv6(address)) => format!("[{address}]"),
        Err(_) => String::new(),
    }
}

#[cfg(feature = "node")]
#[rquickjs::function]
fn url_domain_to_unicode(input: String) -> String {
    match url::Host::parse(&input) {
        Ok(url::Host::Domain(domain)) => idna::domain_to_unicode(&domain).0,
        Ok(url::Host::Ipv4(address)) => address.to_string(),
        Ok(url::Host::Ipv6(address)) => format!("[{address}]"),
        Err(_) => String::new(),
    }
}

#[cfg(feature = "node")]
fn failure<'js>(ctx: &Ctx<'js>, code: &str, message: &str) -> Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set("ok", false)?;
    object.set("code", code)?;
    object.set("message", message)?;
    Ok(object)
}
