use rquickjs::{Ctx, Exception, Object, Result};
use url::Url;

pub(crate) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let http = Object::new(ctx.clone())?;
    http.set("parseUrl", js_parse_url)?;
    Ok(http)
}
#[rquickjs::function]
pub fn parse_url<'js>(ctx: Ctx<'js>, value: String) -> Result<Object<'js>> {
    let url = Url::parse(&value)
        .map_err(|error| Exception::throw_type(&ctx, &format!("Invalid URL: {error}")))?;
    let object = Object::new(ctx.clone())?;
    let protocol = format!("{}:", url.scheme());
    let hostname = url.host_str().unwrap_or("").to_string();
    let port = url.port_or_known_default().unwrap_or(0);
    let mut path = url.path().to_string();
    if path.is_empty() {
        path.push('/');
    }
    if let Some(query) = url.query() {
        path.push('?');
        path.push_str(query);
    }
    object.set("protocol", protocol)?;
    object.set("hostname", hostname)?;
    object.set("port", port as f64)?;
    object.set("path", path)?;
    if !url.username().is_empty() {
        let mut auth = url.username().to_string();
        if let Some(password) = url.password() {
            auth.push(':');
            auth.push_str(password);
        }
        object.set("auth", auth)?;
    }
    Ok(object)
}
