//! Embed internal JS and build the ICU-backed Intl bridge.
//!
//! All group backends are compiled together whenever Intl is enabled, so the
//! JavaScript and C++ surfaces are identical in every build. ICU is only
//! probed for builds that expose Intl (`node` or `winter-tc`). The C++ archive
//! is linked before the ICU libraries so static-archive references resolve
//! under `--as-needed`.

#[path = "build/javascript.rs"]
mod javascript;

const GROUPS: &[(&str, &str)] = &[
    ("NUMBER", "src/native/intl/number.cc"),
    ("DATE", "src/native/intl/date.cc"),
    ("TEXT", "src/native/intl/text.cc"),
    ("NAMES", "src/native/intl/names.cc"),
];

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/native/intl");
    engine_fingerprint();
    javascript::build();

    let node = std::env::var_os("CARGO_FEATURE_NODE").is_some();
    let winter = std::env::var_os("CARGO_FEATURE_WINTER_TC").is_some();
    if !node && !winter {
        return;
    }

    let mut config = pkg_config::Config::new();
    config.cargo_metadata(false);
    let mut icu_libraries = Vec::new();
    for name in ["icu-i18n", "icu-uc"] {
        let library = config.probe(name).unwrap_or_else(|error| {
            panic!("nanojs: Intl requires the ICU development package (pkg-config {name}): {error}")
        });
        icu_libraries.push(library);
    }

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .include("src/native/intl")
        .opt_level(1)
        .file("src/native/intl/bridge.cc")
        .file("src/native/intl/locale.cc");
    for library in &icu_libraries {
        for path in &library.include_paths {
            build.include(path);
        }
    }
    for (define, source) in GROUPS {
        build.file(source);
        build.define(&format!("NJS_INTL_HAVE_{define}"), None);
    }
    build.compile("njs_intl_bridge");

    // The archive is emitted above; add ICU afterwards so the linker sees the
    // unresolved backend symbols before the shared ICU libraries.
    let mut seen_paths = std::collections::HashSet::new();
    let mut seen_libs = std::collections::HashSet::new();
    for library in &icu_libraries {
        for path in &library.link_paths {
            if seen_paths.insert(path.clone()) {
                println!("cargo:rustc-link-search=native={}", path.display());
            }
        }
        for framework in &library.frameworks {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
        for path in &library.framework_paths {
            println!("cargo:rustc-link-search=framework={}", path.display());
        }
        for lib in &library.libs {
            if seen_libs.insert(lib.clone()) {
                println!("cargo:rustc-link-lib={lib}");
            }
        }
        for arguments in &library.ld_args {
            for argument in arguments {
                println!("cargo:rustc-link-arg={argument}");
            }
        }
        for file in &library.link_files {
            println!("cargo:rustc-link-arg={}", file.display());
        }
    }

    for variable in [
        "PKG_CONFIG",
        "PKG_CONFIG_PATH",
        "PKG_CONFIG_LIBDIR",
        "PKG_CONFIG_SYSROOT_DIR",
    ] {
        println!("cargo:rerun-if-env-changed={variable}");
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
