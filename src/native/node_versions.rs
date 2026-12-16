//! Build-local dependency metadata for process.versions and crypto.constants.
use rquickjs::{object::Property, Object, Result};
use std::sync::LazyLock;

static BROTLI: LazyLock<String> = LazyLock::new(|| {
    // SAFETY: Brotli returns the linked library version as 8:12:12 bits.
    let version = unsafe { brotlic_sys::BrotliEncoderVersion() };
    format!(
        "{}.{}.{}",
        version >> 24,
        (version >> 12) & 0xfff,
        version & 0xfff
    )
});

pub(super) fn install(runtime: &Object) -> Result<()> {
    let versions = Object::new(runtime.ctx().clone())?;
    let add = |key: &str, value: &str| {
        versions.prop(key, Property::from(value).enumerable().configurable())
    };
    add("node", crate::engine::NODE_COMPATIBILITY_VERSION)?;
    versions.prop(
        "nanojs",
        Property::from(env!("CARGO_PKG_VERSION")).configurable(),
    )?;
    add("brotli", &BROTLI)?;
    #[cfg(not(feature = "icu4x"))]
    let intl = crate::engine::intl::versions();
    #[cfg(not(feature = "icu4x"))]
    {
        if let Some(cldr) = &intl.cldr {
            add("cldr", cldr)?;
        }
        add("icu", &intl.icu)?;
    }
    add("modules", "137")?;
    #[cfg(feature = "async-io")]
    {
        // SAFETY: zero disables the minimum-version check; nghttp2 owns this static string.
        let version =
            unsafe { std::ffi::CStr::from_ptr((*libnghttp2_sys::nghttp2_version(0)).version_str) };
        add("nghttp2", version.to_str().expect("ASCII nghttp2 version"))?;
    }
    let ssl = openssl::version::number() as u32;
    runtime.set("opensslVersionNumber", ssl)?;
    add(
        "openssl",
        &format!("{}.{}.{}", ssl >> 28, (ssl >> 20) & 0xff, (ssl >> 4) & 0xff),
    )?;
    add("sqlite", rusqlite::version())?;
    #[cfg(not(feature = "icu4x"))]
    {
        if let Some(tz) = &intl.tz {
            add("tz", tz)?;
        }
        add("unicode", &intl.unicode)?;
    }
    add("zstd", zstd::zstd_safe::version_string())?;
    runtime.set("versions", versions)
}
