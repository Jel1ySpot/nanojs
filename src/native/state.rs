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
    #[cfg(feature = "node")]
    if name == "multipleResolves" {
        extern "C" {
            fn njs_set_multiple_resolves(
                ctx: *mut rquickjs::qjs::JSContext,
                hook: rquickjs::qjs::JSValue,
            );
        }
        // QuickJS retains the callback until this realm is destroyed.
        unsafe { njs_set_multiple_resolves(ctx.as_raw().as_ptr(), callback.as_raw()) };
        return;
    }
    #[cfg(feature = "node")]
    if name == "defaultPrepare" {
        extern "C" {
            fn njs_set_default_prepare(
                ctx: *mut rquickjs::qjs::JSContext,
                hook: rquickjs::qjs::JSValue,
            );
        }
        // SAFETY: the owning context retains the callback to distinguish custom formatters.
        unsafe { njs_set_default_prepare(ctx.as_raw().as_ptr(), callback.as_raw()) };
        return;
    }
    #[cfg(feature = "node")]
    if name == "evalSource" {
        extern "C" {
            fn njs_set_eval_source(
                ctx: *mut rquickjs::qjs::JSContext,
                hook: rquickjs::qjs::JSValue,
            );
        }
        // SAFETY: the context holds and traces its own reference to the hook.
        unsafe { njs_set_eval_source(ctx.as_raw().as_ptr(), callback.as_raw()) };
        return;
    }
    #[cfg(feature = "node")]
    if name == "moduleImport" {
        extern "C" {
            fn njs_set_import_hook(
                ctx: *mut rquickjs::qjs::JSContext,
                hook: rquickjs::qjs::JSValue,
            );
        }
        // QuickJS retains and traces the callback on this context.
        unsafe {
            njs_set_import_hook(ctx.as_raw().as_ptr(), callback.as_raw());
        }
        return;
    }
    state::<Hooks>(&ctx)
        .borrow_mut()
        .insert(name, Persistent::save(&ctx, callback));
}
