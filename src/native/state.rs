//! Per-engine subsystem state. Release the userdata borrow before calling JS
//! or initializing another subsystem. A runtime owns one main engine context.
use rquickjs::{Ctx, Function, Persistent, Result};
use std::{
    any::{Any, TypeId},
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
};

#[derive(Default)]
pub(crate) struct States(RefCell<HashMap<TypeId, Box<dyn Any>>>);
// Only 'static data can enter the registry. Drop it while the runtime is live.
unsafe impl<'js> rquickjs::JsLifetime<'js> for States {
    type Changed<'to> = Self;
}

pub fn state<T: Default + 'static>(ctx: &Ctx) -> Rc<T> {
    let states = ctx.userdata::<States>().expect("engine states installed");
    let mut states = states.0.borrow_mut();
    states
        .entry(TypeId::of::<T>())
        .or_insert_with(|| Box::new(Rc::new(T::default())))
        .downcast_ref::<Rc<T>>()
        .unwrap()
        .clone()
}

#[cfg(feature = "node")]
pub(super) fn existing<T: 'static>(ctx: &Ctx) -> Option<Rc<T>> {
    let states = ctx.userdata::<States>()?;
    let states = states.0.borrow();
    states
        .get(&TypeId::of::<T>())?
        .downcast_ref::<Rc<T>>()
        .cloned()
}

type Hooks = RefCell<HashMap<String, Persistent<Function<'static>>>>;
pub fn hook<'js>(ctx: &Ctx<'js>, key: &str) -> Result<Option<Function<'js>>> {
    let cb = state::<Hooks>(ctx).borrow().get(key).cloned();
    cb.map(|f| f.restore(ctx)).transpose()
}
#[rquickjs::function]
pub fn set_hook<'js>(ctx: Ctx<'js>, name: String, callback: Function<'js>) {
    state::<Hooks>(&ctx)
        .borrow_mut()
        .insert(name, Persistent::save(&ctx, callback));
}
