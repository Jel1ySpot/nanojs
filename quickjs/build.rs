fn main() {
    // Git for Windows can check symlinks out as plain text. Published crates
    // contain the engine itself, while checkouts also have the vendor tree.
    let engine = if std::path::Path::new("engine/quickjs.c").is_file() {
        "engine"
    } else {
        "../vendor/rquickjs-sys/quickjs"
    };
    let upstream = if engine == "engine" {
        "upstream-build.rs"
    } else {
        "../vendor/rquickjs-sys/build.rs"
    };
    println!("cargo:rustc-env=NJS_ENGINE={engine}");
    println!("cargo:rustc-env=NJS_UPSTREAM_BUILD={upstream}");
    // The patched translation unit must precede the upstream static archive.
    // rquickjs-sys supplies the ABI bindings, regexp, unicode, and dtoa.
    let mut build = cc::Build::new();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        build.define("WIN32_LEAN_AND_MEAN", None).std("c11");
        if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
            build.flag("/experimental:c11atomics").flag("/utf-8");
        }
    }
    build
        .file(format!("{engine}/quickjs.c"))
        .define("_GNU_SOURCE", None)
        .extra_warnings(false)
        .flag_if_supported("-Wno-implicit-const-int-float-conversion");
    // Both -O0 and GCC -O3 grow the dispatch frame enough to cut JS recursion depth.
    if matches!(std::env::var("OPT_LEVEL").as_deref(), Ok("0" | "3")) {
        build.opt_level(2);
    }
    build.define("NJS_NO_DUMPS", None);
    if cfg!(feature = "nanojs-heap") {
        build.define("CONFIG_NANOJS_HEAP", "1");
    }
    build.cargo_metadata(false).compile("nanojs_quickjs");
    println!("cargo:rerun-if-changed={engine}");
    println!(
        "cargo:rustc-link-search=native={}",
        std::env::var("OUT_DIR").unwrap()
    );
    println!("cargo:rustc-link-lib=static:+whole-archive=nanojs_quickjs");
}
