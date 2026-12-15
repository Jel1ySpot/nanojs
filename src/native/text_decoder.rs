use encoding_rs::{CoderResult, DecoderResult, Encoding};
use rquickjs::{Ctx, Function, Object, Result, TypedArray};
use std::cell::RefCell;

#[rquickjs::function]
pub(super) fn decoder<'js>(
    ctx: Ctx<'js>,
    label: String,
    fatal: bool,
    ignore_bom: bool,
) -> Result<Option<Object<'js>>> {
    let Some(encoding) = Encoding::for_label_no_replacement(label.as_bytes()) else {
        return Ok(None);
    };
    let create = move || {
        if ignore_bom {
            encoding.new_decoder_without_bom_handling()
        } else {
            encoding.new_decoder_with_bom_removal()
        }
    };
    let state = RefCell::new(create());
    let object = Object::new(ctx.clone())?;
    object.set("encoding", encoding.name().to_ascii_lowercase())?;
    object.set(
        "decode",
        Function::new(
            ctx,
            move |data: TypedArray<'js, u8>, stream: bool| -> Option<String> {
                // SAFETY: decoding runs synchronously without re-entering QuickJS.
                let bytes = unsafe { data.as_bytes() }.unwrap_or_default();
                let mut decoder = state.borrow_mut();
                let mut text = String::with_capacity(decoder.max_utf8_buffer_length(bytes.len())?);
                let valid = if fatal {
                    let (status, _) =
                        decoder.decode_to_string_without_replacement(bytes, &mut text, !stream);
                    matches!(status, DecoderResult::InputEmpty)
                } else {
                    let (status, _, _) = decoder.decode_to_string(bytes, &mut text, !stream);
                    matches!(status, CoderResult::InputEmpty)
                };
                if !stream || !valid {
                    *decoder = create();
                }
                valid.then_some(text)
            },
        )?,
    )?;
    Ok(Some(object))
}
