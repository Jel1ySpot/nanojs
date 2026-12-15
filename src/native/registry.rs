//! Metadata for JS builtin lookups, independent of builtin initialization.
use rquickjs::{Array, Ctx, Object, Result};

pub(super) fn bindings<'js>(ctx: &Ctx<'js>) -> Result<Object<'js>> {
    let bridge = Object::new(ctx.clone())?;
    bridge.set("isProxy", super::js_is_proxy)?;
    bridge.set("fileUrlToPath", super::js_file_url_to_path)?;

    let catalog = Array::new(ctx.clone())?;
    for (index, spec) in crate::builtins::BUILTINS.iter().enumerate() {
        let entry = Object::new(ctx.clone())?;
        entry.set("id", spec.id)?;
        entry.set("name", spec.name)?;
        entry.set("entry", spec.entry)?;
        entry.set("binding", spec.binding)?;
        entry.set("enabled", spec.enabled())?;
        catalog.set(index, entry)?;
    }
    bridge.set("catalog", catalog)?;
    bridge.set("load", super::js_load_internal)?;
    bridge.set("sync", crate::builtins::facade::js_sync_builtin)?;
    Ok(bridge)
}
