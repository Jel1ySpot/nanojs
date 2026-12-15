//! Low-level QuickJS bindings shared by nanojs and its bytecode compiler.
pub use rquickjs_sys::*;

/// Hash the engine sources in the same order used for the NJC engine ID.
#[cfg(feature = "compiler")]
pub fn hash_sources(hash: &mut sha2::Sha256) {
    use sha2::Digest;
    for bytes in [
        &include_bytes!("../upstream-build.rs")[..],
        include_bytes!("../engine/quickjs.c"),
        include_bytes!("../engine/quickjs.h"),
        include_bytes!("../engine/quickjs-atom.h"),
        include_bytes!("../engine/quickjs-opcode.h"),
        include_bytes!("../engine/builtin-array-fromasync.h"),
        include_bytes!("../engine/builtin-iterator-zip-keyed.h"),
        include_bytes!("../engine/builtin-iterator-zip.h"),
    ] {
        hash.update(bytes);
    }
}
