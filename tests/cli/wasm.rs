use super::common::*;

#[test]
fn wasm_profile() {
    let dir = TempDir::new("wasm");
    let entry = dir.write(
        "entry.mjs",
        if cfg!(feature = "wasm") {
            include_str!("../wasm.mjs")
        } else {
            "if ('WebAssembly' in globalThis) throw Error('wasm enabled');"
        },
    );
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}

#[cfg(feature = "node")]
#[test]
fn wasi_feature_gate() {
    let dir = TempDir::new("wasi");
    let source = if cfg!(feature = "wasm") {
        include_str!("../wasi.mjs")
    } else {
        r#"
        import { isBuiltin, builtinModules } from "node:module";
        if (isBuiltin("wasi") || isBuiltin("node:wasi") || builtinModules.includes("wasi")
            || process.getBuiltinModule("node:wasi") !== undefined) throw Error("wasi exposed");
        try {
            await import("node:wasi");
            throw Error("unexpected import");
        } catch (e) {
            if (e.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw e;
        }
        "#
    };
    let entry = dir.write("entry.mjs", source);
    let output = run(&entry);
    assert!(output.status.success(), "{}", stderr(&output));
}
