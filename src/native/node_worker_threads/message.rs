use super::{Transfer, Workers};
use crate::native::{fs::handles, state};
use crate::native::{node_net::blocklist::Rules, shared_buffer::Backing};
use rquickjs::Class;
use rquickjs::{Array, Ctx, Exception, FromJs, IntoJs, Object, Result, Value};
use std::sync::Arc;

#[derive(Clone)]
pub(super) enum SharedValue {
    Buffer(Backing),
    BlockList(Rules),
}
impl SharedValue {
    pub(super) fn capture<'js>(ctx: &Ctx<'js>, value: Value<'js>) -> Result<Self> {
        if let Some(rules) = value.as_object().and_then(|o| o.as_class::<Rules>()) {
            return Ok(Self::BlockList(rules.borrow().clone()));
        }
        Backing::capture(ctx, value).map(Self::Buffer)
    }
    pub(super) fn attach<'js>(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        match self {
            Self::Buffer(backing) => backing.attach(ctx),
            Self::BlockList(rules) => Ok(Class::instance(ctx.clone(), rules)?.into_value()),
        }
    }
}
#[derive(Clone)]
pub(super) struct Payload {
    graph: Arc<str>,
    buffers: Vec<SharedValue>,
}

impl<'js> FromJs<'js> for Payload {
    fn from_js(ctx: &Ctx<'js>, value: Value<'js>) -> Result<Self> {
        let data = Object::from_js(ctx, value)?;
        let buffers: Vec<Value> = data.get("buffers")?;
        Ok(Self {
            graph: data.get::<_, String>("graph")?.into(),
            buffers: buffers
                .into_iter()
                .map(|v| SharedValue::capture(ctx, v))
                .collect::<Result<_>>()?,
        })
    }
}
impl<'js> IntoJs<'js> for Payload {
    fn into_js(self, ctx: &Ctx<'js>) -> Result<Value<'js>> {
        let result = Object::new(ctx.clone())?;
        result.set("graph", self.graph.as_ref())?;
        let buffers = Array::new(ctx.clone())?;
        for (i, backing) in self.buffers.into_iter().enumerate() {
            buffers.set(i, backing.attach(ctx)?)?;
        }
        result.set("buffers", buffers)?;
        Ok(result.into_value())
    }
}

#[rquickjs::function]
pub(super) fn stage_files(ctx: Ctx<'_>, descriptors: Vec<u32>) -> Result<Vec<u64>> {
    let owner = state::<Workers>(&ctx);
    let files = descriptors
        .into_iter()
        .map(|fd| {
            handles::duplicate(fd)
                .map_err(|_| Exception::throw_type(&ctx, "Invalid file descriptor"))
        })
        .collect::<Result<Vec<_>>>()?;
    let mut stage = owner.transfer_stage.borrow_mut();
    Ok(files
        .into_iter()
        .map(|file| {
            let id = super::next(&owner.group().ports);
            stage.push((id, Transfer::File(file)));
            id
        })
        .collect())
}
#[rquickjs::function]
pub(super) fn take_file(ctx: Ctx<'_>, token: u64, discard: bool) -> Result<Option<f64>> {
    let Some(Transfer::File(file)) = state::<Workers>(&ctx)
        .received_ports
        .borrow_mut()
        .remove(&token)
    else {
        return Err(Exception::throw_type(&ctx, "Missing transferred file"));
    };
    if discard {
        return Ok(None);
    }
    handles::register(&ctx, "", file).map(Some)
}
