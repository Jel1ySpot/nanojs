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
