use crate::engine::{bytecode, Format};
use rquickjs::{qjs, Ctx, Exception, Result, TypedArray};
use sha2::{Digest, Sha256};

// Never deserialize a user buffer. Reproduce the artifact with this build's compiler.
#[rquickjs::function]
pub(super) fn cached_data<'js>(
    ctx: Ctx<'js>,
    source: String,
    module: bool,
) -> Result<TypedArray<'js, u8>> {
    let bytecode = if module {
        bytecode::compile(&source, Format::Esm)
            .map_err(|error| Exception::throw_message(&ctx, error.message()))?
    } else {
        let compiled = super::raw_eval(&ctx, &source, "<script>", 0, 0, true, qjs::JS_UNDEFINED)?;
        let raw = ctx.as_raw().as_ptr();
        let mut len = 0;
        // JS_WriteObject allocates an independent buffer owned by this context.
        unsafe {
            let data = qjs::JS_WriteObject(
                raw,
                &mut len,
                compiled.as_raw(),
                qjs::JS_WRITE_OBJ_BYTECODE as i32,
            );
            if data.is_null() {
                return Err(rquickjs::Error::Exception);
            }
            let bytes = std::slice::from_raw_parts(data, len as usize).to_vec();
            qjs::js_free(raw, data.cast());
            bytes
        }
    };
    let mut result = Vec::with_capacity(40 + bytecode.len());
    result.extend_from_slice(include_bytes!(concat!(env!("OUT_DIR"), "/engine.id")));
    result.extend_from_slice(&Sha256::digest(source.as_bytes()));
    result.extend_from_slice(&bytecode);
    TypedArray::new(ctx, result)
}
