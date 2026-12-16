fn main() {
    // The patched translation unit must precede the upstream static archive.
    // rquickjs-sys supplies the ABI bindings, regexp, unicode, and dtoa.
    let mut build = cc::Build::new();
    build
        .file("engine/quickjs.c")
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
    println!("cargo:rerun-if-changed=engine");
    println!(
        "cargo:rustc-link-search=native={}",
        std::env::var("OUT_DIR").unwrap()
    );
    println!("cargo:rustc-link-lib=static:+whole-archive=nanojs_quickjs");
}
