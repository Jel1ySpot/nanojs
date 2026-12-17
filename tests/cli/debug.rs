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
