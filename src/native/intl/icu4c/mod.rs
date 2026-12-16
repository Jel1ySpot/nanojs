//! Call the system ICU4C bridge with length-delimited UTF-8 strings.
use rquickjs::{Ctx, Exception, Result};
use std::ffi::c_char;

#[cfg(feature = "node")]
pub(super) fn configure_data(options: &crate::engine::Startup) {
    static INITIALIZE: std::sync::Once = std::sync::Once::new();
    INITIALIZE.call_once(|| {
        if let Some(path) = options.env("NODE_ICU_DATA").filter(|p| !p.is_empty()) {
            if let Ok(path) = std::ffi::CString::new(path.as_encoded_bytes()) {
                // SAFETY: ICU copies the path before returning and this runs once before bootstrap.
                unsafe { njs_intl_set_data_directory(path.as_ptr()) };
            }
        }
    });
}

extern "C" {
    #[cfg(feature = "node")]
    fn njs_intl_versions(library: *mut u8, unicode: *mut u8, cldr: *mut u8) -> *const c_char;
    #[cfg(feature = "node")]
    fn njs_intl_set_data_directory(path: *const c_char);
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

#[cfg(feature = "node")]
pub(crate) struct Versions {
    pub icu: String,
    pub unicode: String,
    pub cldr: Option<String>,
    pub tz: Option<String>,
}

#[cfg(feature = "node")]
pub(crate) fn versions() -> &'static Versions {
    fn version([major, minor, patch, build]: [u8; 4]) -> String {
        match (patch, build) {
            (0, 0) => format!("{major}.{minor}"),
            (_, 0) => format!("{major}.{minor}.{patch}"),
            _ => format!("{major}.{minor}.{patch}.{build}"),
        }
    }
    static DATA: std::sync::OnceLock<Versions> = std::sync::OnceLock::new();
    DATA.get_or_init(|| {
        let [mut library, mut unicode, mut cldr] = [[0; 4]; 3];
        // SAFETY: UVersionInfo is four bytes; ICU owns the returned NUL-terminated data version.
        let tz = unsafe {
            let ptr = njs_intl_versions(
                library.as_mut_ptr(),
                unicode.as_mut_ptr(),
                cldr.as_mut_ptr(),
            );
            (!ptr.is_null()).then(|| std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned())
        };
        Versions {
            icu: version(library),
            unicode: version(unicode),
            cldr: (cldr[0] != 0).then(|| version(cldr)),
            tz,
        }
    })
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
