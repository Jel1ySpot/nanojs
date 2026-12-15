//! Call the system ICU4C bridge with length-delimited UTF-8 strings.
use rquickjs::{Ctx, Exception, Result};
use std::ffi::c_char;

extern "C" {
    fn njs_intl_call(
        group: *const c_char,
        group_len: usize,
        op: *const c_char,
        op_len: usize,
        args: *const *const c_char,
        arg_lens: *const usize,
        argc: usize,
        out_len: *mut usize,
    ) -> *const c_char;
    fn njs_intl_free(pointer: *const c_char);
}

pub(super) fn call(ctx: Ctx<'_>, group: String, op: String, args: Vec<String>) -> Result<String> {
    if args.iter().any(|s| s.contains('\0')) {
        return Err(Exception::throw_range(&ctx, "Invalid Intl argument"));
    }
    let pointers: Vec<_> = args.iter().map(|s| s.as_ptr().cast()).collect();
    let lengths: Vec<_> = args.iter().map(String::len).collect();
    let mut len = 0;
    // SAFETY: all slices and their backing strings live through the synchronous
    // call. The bridge returns a separate allocation with the reported length.
    let output = unsafe {
        njs_intl_call(
            group.as_ptr().cast(),
            group.len(),
            op.as_ptr().cast(),
            op.len(),
            pointers.as_ptr(),
            lengths.as_ptr(),
            args.len(),
            &mut len,
        )
    };
    if output.is_null() {
        return Err(Exception::throw_internal(
            &ctx,
            "ICU4C response allocation failed",
        ));
    }
    // SAFETY: copy the bridge allocation before freeing it with its own allocator.
    let bytes = unsafe {
        let bytes = std::slice::from_raw_parts(output.cast::<u8>(), len).to_vec();
        njs_intl_free(output);
        bytes
    };
    let text = String::from_utf8(bytes)
        .map_err(|_| Exception::throw_internal(&ctx, "Invalid ICU4C response"))?;
    // Only decode errors here. Successful JSON can include escaped lone
    // surrogates, which must be decoded by QuickJS.
    if text.starts_with(r#"{"$error":"#) {
        let error: serde_json::Value = serde_json::from_str(&text)
            .map_err(|_| Exception::throw_internal(&ctx, "Invalid ICU4C error"))?;
        let detail = &error["$error"];
        let message = detail["message"].as_str().unwrap_or("ICU4C error");
        return Err(match detail["name"].as_str() {
            Some("RangeError") => Exception::throw_range(&ctx, message),
            Some("TypeError") => Exception::throw_type(&ctx, message),
            _ => Exception::throw_message(&ctx, message),
        });
    }
    Ok(text)
}
