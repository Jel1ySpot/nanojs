#[cfg(feature = "debug")]
#[test]
fn native_snapshot_is_owned_and_bounded() {
    use nanojs::engine::debug::capture;
    use rquickjs::{Context, Ctx, Function, Runtime};
    let rt = Runtime::new().unwrap();
    let context = Context::full(&rt).unwrap();
    context.with(|ctx| {
        assert!(capture(&ctx, 8).unwrap().is_empty());
        let read = Function::new(ctx.clone(), |ctx: Ctx| -> rquickjs::Result<()> {
            assert!(capture(&ctx, 0)?.is_empty());
            let frames = capture(&ctx, 2)?;
            assert_eq!(frames.len(), 2);
            assert_eq!(frames[0].function_name.as_deref(), Some("Inner"));
            assert!(frames[0].is_constructor);
            assert_eq!(frames[1].function_name.as_deref(), Some("outer"));
            assert_eq!(frames[0].line, 2);
            assert!(frames[0].column > 0);
            Ok(())
        })
        .unwrap();
        ctx.globals().set("capture", read).unwrap();
        ctx.eval::<(), _>("function outer(){new Inner()}\nfunction Inner(){capture()}\nouter()")
            .unwrap();
        assert!(capture(&ctx, 8).unwrap().is_empty());
    });
}

#[cfg(feature = "debug")]
#[test]
fn native_locals_are_detached_and_scoped_to_the_callback() {
    use nanojs::engine::debug::{locals, Locals, SlotValue};
    use rquickjs::{Context, Ctx, Function, Runtime};
    use std::{cell::RefCell, rc::Rc};
    let rt = Runtime::new().unwrap();
    let context = Context::full(&rt).unwrap();
    let saved = Rc::new(RefCell::new(Vec::new()));
    context.with(|ctx| {
        let saved = saved.clone();
        let read = Function::new(ctx.clone(), move |ctx: Ctx| -> rquickjs::Result<()> {
            assert_eq!(locals(&ctx, u32::MAX)?, Locals::NoFrame);
            saved
                .borrow_mut()
                .push((locals(&ctx, 0)?, locals(&ctx, 1)?));
            Ok(())
        })
        .unwrap();
        ctx.globals().set("read", read).unwrap();
        ctx.eval::<(), _>(
            r#"
        let hits = 0;
        function outer(parent) {
            function inner(arg, missing) {
                let n = 41, big = 123456789123456789n, sym = Symbol();
                const obj = new Proxy({}, {get(){ hits++; throw 1; }});
                const fn = () => { hits++ };
                debugger;
                read();
                let later = true;
                n++;
                read();
            }
            inner("text");
        }
        outer(null);
        if (hits) throw Error("observable local read");
        "#,
        )
        .unwrap();
        assert_eq!(locals(&ctx, 0).unwrap(), Locals::NoFrame);
    });
    drop(context);
    drop(rt);
    let saved = saved.borrow();
    assert_eq!(saved.len(), 2);
    let Locals::Slots(parent) = &saved[0].1 else {
        panic!("missing parent")
    };
    assert!(parent
        .iter()
        .any(|s| s.name == "parent" && s.argument && s.value == SlotValue::Null));
    for (i, (slots, _)) in saved.iter().enumerate() {
        let Locals::Slots(slots) = slots else {
            panic!("missing slots")
        };
        let slot = |name: &str| slots.iter().find(|s| s.name == name).unwrap();
        assert!(slot("arg").argument);
        assert_eq!(slot("arg").value, SlotValue::String("text".into()));
        assert_eq!(slot("missing").value, SlotValue::Undefined);
        assert_eq!(slot("n").value, SlotValue::Number(41.0 + i as f64));
        assert_eq!(
            slot("later").value,
            if i == 0 {
                SlotValue::Uninitialized
            } else {
                SlotValue::Boolean(true)
            }
        );
        assert_eq!(
            slot("big").value,
            SlotValue::BigInt("123456789123456789".into())
        );
        assert_eq!(slot("sym").value, SlotValue::Symbol);
        assert_eq!(slot("obj").value, SlotValue::Object);
        assert_eq!(slot("fn").value, SlotValue::Function);
    }
}
