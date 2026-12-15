//! Build the C++ bridge only for Intl builds using system ICU4C.
pub fn build() {
    const DIR: &str = "src/native/intl/icu4c";
    println!("cargo:rerun-if-changed={DIR}");
    let libraries = ["icu-i18n", "icu-uc"].map(|package| {
        pkg_config::Config::new()
            .atleast_version("75")
            .statik(false)
            .cargo_metadata(false)
            .probe(package)
            .unwrap_or_else(|err| {
                panic!("Intl requires ICU4C 75+ development files ({package}) or --features icu4x: {err}")
            })
    });
    let mut build = cc::Build::new();
    build.cpp(true).std("c++17");
    for library in &libraries {
        build.includes(&library.include_paths);
    }
    for group in ["bridge", "locale", "number", "date", "text", "names"] {
        build.file(format!("{DIR}/{group}.cc"));
    }
    build.compile("njs_intl_bridge");
    // Emit dynamic ICU dependencies after the bridge for --as-needed linkers.
    for path in libraries.iter().flat_map(|lib| &lib.link_paths) {
        println!("cargo:rustc-link-search=native={}", path.display());
    }
    for lib in libraries.iter().flat_map(|lib| &lib.libs) {
        println!("cargo:rustc-link-lib=dylib={lib}");
    }
}
