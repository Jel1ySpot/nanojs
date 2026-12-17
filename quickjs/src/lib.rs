//! Low-level QuickJS bindings shared by nanojs and its bytecode compiler.
pub use rquickjs_sys::*;

/// Hash the engine sources in the same order used for the NJC engine ID.
#[cfg(feature = "compiler")]
pub fn hash_sources(hash: &mut sha2::Sha256) {
    use sha2::Digest;
    macro_rules! source {
        ($name:literal) => {
            include_bytes!(concat!("../", env!("NJS_ENGINE"), "/", $name))
        };
    }
    for bytes in [
        &include_bytes!(concat!("../", env!("NJS_UPSTREAM_BUILD")))[..],
        source!("quickjs.c"),
        source!("njs-debug.h"),
        source!("quickjs.h"),
        source!("quickjs-atom.h"),
        source!("quickjs-opcode.h"),
        source!("builtin-array-fromasync.h"),
        source!("builtin-iterator-zip-keyed.h"),
        source!("builtin-iterator-zip.h"),
    ] {
        hash.update(bytes);
    }
}
