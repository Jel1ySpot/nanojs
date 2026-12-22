//! Synchronous NJC compilation for the standard API.
use crate::njc::{self, ModuleFormat};
use clap::ValueEnum;
use rquickjs::{Ctx, Exception, Result, TypedArray};
use std::path::Path;

#[rquickjs::function]
pub fn compile<'js>(
    ctx: Ctx<'js>,
    input: String,
    format: String,
    file: bool,
) -> Result<TypedArray<'js, u8>> {
    let format = ModuleFormat::from_str(&format, false)
        .map_err(|_| Exception::throw_type(&ctx, "expected format auto, esm or cjs"))?
        .explicit();
    let error = |message: String| Exception::throw_message(&ctx, &message);
    let bytes = if file {
        let check = super::hook(&ctx, "moduleRead")?;
        let read = |path: &Path| {
            let path = path
                .to_str()
                .ok_or_else(|| Exception::throw_type(&ctx, "invalid UTF-8 path"))?;
            if let Some(check) = &check {
                check.call::<_, ()>((path,))?;
            }
            super::fs::read_file(path).map_err(|e| super::fs::throw(&ctx, e))
        };
        njc::compile_file(Path::new(&input), format, read, error)?
    } else {
        njc::compile(input.as_bytes(), format).map_err(error)?
    };
    TypedArray::new(ctx, bytes)
}
