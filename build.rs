//! Embed internal JS and fingerprint the linked engine.

#[cfg(all(not(feature = "icu4x"), any(feature = "node", feature = "winter-tc")))]
#[path = "build/icu4c.rs"]
mod icu4c;
#[path = "build/javascript.rs"]
mod javascript;

fn main() {
    println!("cargo:rustc-check-cfg=cfg(nanojs_cert_comp)");
    if std::env::var("DEP_OPENSSL_VERSION_NUMBER")
        .ok()
        .and_then(|v| u64::from_str_radix(&v, 16).ok())
        .is_some_and(|v| v >= 0x3020_0000)
    {
        println!("cargo:rustc-cfg=nanojs_cert_comp");
    }
    #[cfg(feature = "node")]
    build_napi();
    engine_fingerprint();
    javascript::build();
    let windows = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
    println!("cargo:rustc-check-cfg=cfg(nanojs_icu4x)");
    if cfg!(feature = "icu4x") || windows && cfg!(any(feature = "node", feature = "winter-tc")) {
        println!("cargo:rustc-cfg=nanojs_icu4x");
    }
    if windows && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bin=nanojs=/STACK:8388608");
    }
    #[cfg(all(not(feature = "icu4x"), any(feature = "node", feature = "winter-tc")))]
    if !windows {
        icu4c::build();
    }
}

#[cfg(feature = "node")]
fn build_napi() {
    let target = "24.24.0";
    let napi = "10";
    println!("cargo:rustc-env=NJS_NAPI_VERSION={napi}");
    println!("cargo:rustc-env=NJS_NODE_COMPAT={target}");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    let mut build = cc::Build::new();
    for (field, value) in ["NJS_NODE_MAJOR", "NJS_NODE_MINOR", "NJS_NODE_PATCH"]
        .into_iter()
        .zip(target.split('.'))
    {
        build.define(field, value);
    }
    build.define("NAPI_VERSION", napi);
    if cfg!(feature = "async-io") {
        build.define("NJS_ASYNC_IO", None);
    }
    build
        .cpp(true)
        .std("c++17")
        .file("src/native/napi/addon.cc")
        .include(std::env::var_os("DEP_NANOJS_QUICKJS_INCLUDE").unwrap())
        .include("src/native/napi/include");
    if os == "windows" {
        build.flag_if_supported("/EHsc").flag_if_supported("/utf-8");
    } else {
        let export = if os == "macos" {
            "-Wl,-export_dynamic"
        } else {
            "-Wl,--export-dynamic"
        };
        println!("cargo:rustc-link-arg-bin=nanojs={export}");
    }
    println!("cargo:rerun-if-changed=src/native/napi");
    build.compile("nanojs_napi");
}

// Include local engine patches even when the upstream version stays fixed.
fn engine_fingerprint() {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for key in [
        "TARGET",
        "CARGO_CFG_TARGET_ENDIAN",
        "CARGO_CFG_TARGET_POINTER_WIDTH",
    ] {
        hash.update(std::env::var(key).unwrap());
        hash.update([0]);
    }
    hash.update([cfg!(feature = "std-api") as u8]);
    rquickjs_sys::hash_sources(&mut hash);
    std::fs::write(
        std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("engine.id"),
        &hash.finalize()[..8],
    )
    .unwrap();
}
