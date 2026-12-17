//! Native runtime information exposed as the `nanojs:runtime-info` module.
//!
//! This module intentionally exists as a small, genuinely useful native module
//! built through rquickjs's `#[module]` and `#[function]` macros.

#[rquickjs::module]
pub mod runtime_info {
    use rquickjs::Ctx;

    /// nanojs package version.
    #[rquickjs::function]
    pub fn version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    /// Engine identity.
    #[rquickjs::function]
    pub fn engine() -> String {
        "quickjs".to_string()
    }

    /// Cargo features compiled into this binary, sorted for stable output.
    #[rquickjs::function]
    pub fn features() -> Vec<String> {
        let mut features = Vec::new();
        if cfg!(feature = "async-io") {
            features.push("async-io".to_string());
        }
        if cfg!(feature = "debug") {
            features.push("debug".into());
        }
        if cfg!(feature = "std-api") {
            features.push("std-api".to_string());
        }
        if cfg!(feature = "winter-tc") {
            features.push("winter-tc".to_string());
        }
        if cfg!(feature = "node") {
            features.push("node".to_string());
        }
        if cfg!(feature = "wasm") {
            features.push("wasm".to_string());
        }
        if cfg!(feature = "wasm-simd") {
            features.push("wasm-simd".into());
        }
        if cfg!(nanojs_icu4x) {
            features.push("icu4x".to_string());
        }
        features
    }

    /// The current entry name, if any was installed.
    #[rquickjs::function]
    pub fn entry<'js>(ctx: Ctx<'js>) -> Option<String> {
        ctx.userdata::<crate::native::SharedData>()
            .map(|shared| shared.0.entry_display.clone())
    }
}
