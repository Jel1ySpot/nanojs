//! Embed internal JS and fingerprint the linked engine.

#[cfg(all(not(feature = "icu4x"), any(feature = "node", feature = "winter-tc")))]
#[path = "build/icu4c.rs"]
mod icu4c;
#[path = "build/javascript.rs"]
mod javascript;

fn main() {
    engine_fingerprint();
    javascript::build();
    #[cfg(all(not(feature = "icu4x"), any(feature = "node", feature = "winter-tc")))]
    icu4c::build();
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
    for file in [
        "build.rs",
        "quickjs/quickjs.c",
        "quickjs/quickjs.h",
        "quickjs/quickjs-atom.h",
        "quickjs/quickjs-opcode.h",
        "quickjs/builtin-array-fromasync.h",
        "quickjs/builtin-iterator-zip-keyed.h",
        "quickjs/builtin-iterator-zip.h",
    ] {
        let path = format!("vendor/rquickjs-sys/{file}");
        println!("cargo:rerun-if-changed={path}");
        hash.update(std::fs::read(path).unwrap());
    }
    std::fs::write(
        std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("engine.id"),
        &hash.finalize()[..8],
    )
    .unwrap();
}
