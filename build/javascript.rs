//! Compile on the host with the same patched QuickJS as the target. Module
//! names are virtual paths, so no checkout paths leak into JS stack traces.
use rquickjs::{
    loader::{BuiltinResolver, ImportAttributes, Loader},
    CatchResultExt, Context, Ctx, Module, Runtime, WriteOptions,
};
use std::{collections::BTreeSet, env, fs, path::PathBuf};

#[path = "../src/builtins/catalog.rs"]
mod catalog;

fn files() -> BTreeSet<&'static str> {
    let node = cfg!(feature = "node");
    let web = cfg!(feature = "winter-tc");
    let io = cfg!(feature = "async-io");
    let mut files = BTreeSet::from(["core.js"]);
    if cfg!(feature = "wasm") || (node && io) {
        files.insert("wasm_modules.js");
    }
    if cfg!(feature = "wasm") {
        files.insert("wasm.js");
    }
    if cfg!(feature = "std-api") || web {
        files.insert("codec.js");
    }
    if cfg!(feature = "std-api") {
        files.insert("std_api.js");
    }
    if web {
        files.extend(["wintertc.js", "web_form_data.js"]);
    }
    if web || node {
        files.extend([
            "web_platform.js",
            "webcrypto.js",
            "url.js",
            "blob.js",
            "web_streams.js",
            "intl/index.js",
            "intl/core.js",
            "intl/number.js",
            "intl/date.js",
            "intl/text.js",
            "intl/names.js",
            "intl/duration.js",
            "intl/locale_hooks.js",
        ]);
    }
    if node {
        let mut names = BTreeSet::new();
        for spec in catalog::BUILTINS {
            assert!(names.insert(spec.id), "duplicate builtin {}", spec.name);
            if spec.enabled() {
                files.insert(spec.entry);
            }
        }
        files.extend([
            "registry.js",
            "node/compat_buffer.js",
            "node/compat_module.js",
            "node/compat_helpers.js",
            "node/platform_extra.js",
            "node/fs_copy.js",
            "node/key_object.js",
            "node/crypto_dh_groups.js",
            "node/cipher_list.js",
        ]);
        if io {
            files.insert("node/process_ipc.js");
            files.insert("node/tls_helpers.js");
            if env::var("CARGO_CFG_TARGET_OS").unwrap() == "linux" {
                files.insert("node/fs_watch.js");
            }
        }
    }
    files
}

// One synthetic root lets QuickJS resolve the graph and compile each
// module once. Nothing is evaluated on the build host.
struct Compiler(PathBuf);

impl Loader for Compiler {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js>> {
        // BuiltinResolver only admits paths from the active file set.
        let path = name
            .strip_prefix("njs:internal/")
            .ok_or_else(|| rquickjs::Error::new_loading(name))?;
        let target = self.0.join(format!("{path}.qbc"));
        let loading =
            |err: std::io::Error| rquickjs::Error::new_loading_message(name, err.to_string());
        let source = fs::read(format!("src/js/{path}")).map_err(loading)?;
        let module = Module::declare(ctx.clone(), name, source)?;
        let bytes = module.write(WriteOptions {
            strip_source: true,
            ..Default::default()
        })?;
        fs::create_dir_all(target.parent().unwrap()).map_err(loading)?;
        fs::write(target, bytes).map_err(loading)?;
        Ok(module)
    }
}

pub fn build() {
    println!("cargo:rerun-if-changed=build/javascript.rs");
    println!("cargo:rerun-if-changed=src/builtins/catalog.rs");
    println!("cargo:rerun-if-env-changed=NANOJS_BYTECODE");
    println!("cargo:rustc-check-cfg=cfg(nanojs_bytecode)");
    let compile = match env::var("NANOJS_BYTECODE").as_deref() {
        Ok("1") => true,
        Ok("0") => false,
        Err(_) => env::var("PROFILE").unwrap() == "release",
        _ => panic!("NANOJS_BYTECODE must be 0 or 1"),
    };
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let files = files();
    if compile {
        println!("cargo:rerun-if-changed=src/js");
        println!("cargo:rustc-cfg=nanojs_bytecode");
        let rt = Runtime::new().unwrap();
        let mut resolver = BuiltinResolver::default();
        let mut root = String::new();
        for path in &files {
            resolver.add_module(format!("njs:internal/{path}"));
            root.push_str(&format!("import './{path}';\n"));
        }
        rt.set_loader(resolver, Compiler(out.clone()));
        let context = Context::full(&rt).unwrap();
        context.with(|ctx| {
            Module::declare(ctx.clone(), "njs:internal/index", root)
                .catch(&ctx)
                .unwrap_or_else(|err| panic!("compiling embedded JS: {err}"));
        });
    }
    let mut index = String::from("match name {\n");
    for file in files {
        let data = if compile {
            format!(r#"include_bytes!(concat!(env!("OUT_DIR"), "/{file}.qbc"))"#)
        } else {
            format!(r#"include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/src/js/{file}"))"#)
        };
        index.push_str(&format!("    \"njs:internal/{file}\" => Some({data}),\n"));
    }
    index.push_str("    _ => None,\n}\n");
    fs::write(out.join("internal.rs"), index).unwrap();
}
