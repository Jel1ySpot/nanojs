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
    println!(
        "cargo:include={}",
        std::env::current_dir().unwrap().join(engine).display()
    );
    println!("cargo:rustc-env=NJS_ENGINE={engine}");
    println!("cargo:rustc-env=NJS_UPSTREAM_BUILD={upstream}");
    // The patched translation unit must precede the upstream static archive.
    // rquickjs-sys supplies the ABI bindings, regexp, unicode, and dtoa.
    let mut build = cc::Build::new();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        build.define("WIN32_LEAN_AND_MEAN", None).std("c11");
        if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
            // cl's dispatch frame consumes several KiB per JS call. Keep
            // the MSVC ABI and the native stack reserve, and honor cc-rs
            // toolchain overrides for cross builds.
            if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64") {
                let target = std::env::var("TARGET").unwrap();
                let prefix = if std::env::var("HOST").as_ref() == Ok(&target) {
                    "HOST_CC"
                } else {
                    "TARGET_CC"
                };
                let keys = [
                    format!("CC_{target}"),
                    format!("CC_{}", target.replace('-', "_")),
                    prefix.to_owned(),
                    "CC".to_owned(),
                ];
                for key in &keys {
                    println!("cargo:rerun-if-env-changed={key}");
                }
                println!("cargo:rerun-if-env-changed=LIBCLANG_PATH");
                if !keys.iter().any(|k| std::env::var_os(k).is_some()) {
                    let compiler = std::env::var_os("LIBCLANG_PATH")
                        .map(std::path::PathBuf::from)
                        .map(|dir| dir.join("clang-cl.exe"))
                        .filter(|exe| exe.is_file())
                        .unwrap_or_else(|| "clang-cl".into());
                    build.compiler(compiler);
                }
            }
            build.flag("/utf-8");
            let compiler = build.get_compiler();
            if compiler
                .path()
                .file_stem()
                .is_some_and(|s| s.eq_ignore_ascii_case("clang-cl"))
            {
                build.flag("-Wno-unused-parameter");
            } else {
                build.flag("/experimental:c11atomics");
            }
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
    if cfg!(feature = "nanojs-debug") {
        build.define("CONFIG_NANOJS_DEBUG", "1");
    }
    build.cargo_metadata(false).compile("nanojs_quickjs");
    println!("cargo:rerun-if-changed={engine}");
    println!(
        "cargo:rustc-link-search=native={}",
        std::env::var("OUT_DIR").unwrap()
    );
    println!("cargo:rustc-link-lib=static:+whole-archive=nanojs_quickjs");
}
