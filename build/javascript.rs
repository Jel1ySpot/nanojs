//! Compile on the host with the same patched QuickJS as the target. Module
//! names are virtual paths, so no checkout paths leak into JS stack traces.
use rquickjs::{
    loader::{ImportAttributes, Loader, Resolver},
    CatchResultExt, Context, Ctx, Module, Runtime, WriteOptions,
};
use std::{cell::RefCell, collections::BTreeSet, env, fs, path::PathBuf, rc::Rc};

#[path = "../src/builtins/catalog.rs"]
mod catalog;
#[path = "../src/engine/specifier.rs"]
mod specifier;

// Roots entered from Rust. QuickJS follows all static imports, including
// multiline imports and re-exports, without evaluating any application code.
fn entries() -> BTreeSet<&'static str> {
    let mut files = BTreeSet::from(["core.js"]);
    if cfg!(feature = "wasm") {
        files.insert("wasm.js");
    }
    if cfg!(feature = "std-api") {
        files.insert("std_api.js");
        if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
            files.insert("node/path_win32.js");
        }
    }
    if cfg!(feature = "winter-tc") {
        files.insert("wintertc.js");
        if !cfg!(feature = "node") {
            files.insert("websocket_winter.js");
        }
    }
    if cfg!(any(feature = "winter-tc", feature = "node")) {
        files.extend([
            "web_platform.js",
            "streams/web.js",
            "webcrypto.js",
            "structured_clone.js",
            "intl/index.js",
        ]);
    }
    if cfg!(feature = "node") {
        files.extend([
            "node/bootstrap.js",
            "node/internal/binding.js",
            "node/module/loader.js",
            "node/stack_trace.js",
            "node/freeze.js",
            "node/fs/utf8_stream.js",
            "node/vm/shadow_realm.js",
            "node/webstorage.js",
            "node/stream/duplexify.js",
            "node/stream/web_adapter.js",
        ]);
        if cfg!(feature = "async-io") {
            files.insert("node/bootstrap_io.js");
            if cfg!(feature = "winter-tc") {
                files.insert("node/http/event_source.js");
            }
        }
        let mut names = BTreeSet::new();
        for spec in catalog::BUILTINS {
            assert!(names.insert(spec.id), "duplicate builtin {}", spec.name);
            if spec.enabled() {
                files.insert(spec.entry);
            }
        }
    }
    files
}

struct Relative;
impl Resolver for Relative {
    fn resolve<'js>(
        &mut self,
        _: &Ctx<'js>,
        base: &str,
        name: &str,
        _: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        specifier::resolve(base, name).ok_or_else(|| rquickjs::Error::new_resolving(base, name))
    }
}

// One synthetic root lets QuickJS resolve the graph and compile each
// module once. Nothing is evaluated on the build host.
struct Compiler {
    out: Option<PathBuf>,
    files: Rc<RefCell<BTreeSet<String>>>,
}

impl Loader for Compiler {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js>> {
        if name.starts_with("njs:native/") {
            // Native modules have a single default export supplied at runtime.
            return Module::declare(ctx.clone(), name, "export default undefined;");
        }
        let path = name
            .strip_prefix("njs:internal/")
            .ok_or_else(|| rquickjs::Error::new_loading(name))?;
        self.files.borrow_mut().insert(path.to_owned());
        let loading =
            |err: std::io::Error| rquickjs::Error::new_loading_message(name, err.to_string());
        let source = fs::read(format!("src/js/{path}")).map_err(loading)?;
        let module = Module::declare(ctx.clone(), name, source)?;
        let Some(out) = &self.out else {
            return Ok(module);
        };
        let target = out.join(format!("{path}.qbc"));
        let bytes = module.write(WriteOptions {
            strip_source: !catalog::BUILTINS
                .iter()
                .any(|spec| spec.entry == path && spec.enabled()),
            ..Default::default()
        })?;
        fs::create_dir_all(target.parent().unwrap()).map_err(loading)?;
        fs::write(target, bytes).map_err(loading)?;
        Ok(module)
    }
}

pub fn build() {
    println!("cargo:rerun-if-changed=build/javascript.rs");
    println!("cargo:rerun-if-changed=src/engine/specifier.rs");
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
    let files = Rc::new(RefCell::new(BTreeSet::new()));
    println!("cargo:rerun-if-changed=src/js");
    if compile {
        println!("cargo:rustc-cfg=nanojs_bytecode");
    }
    {
        let rt = Runtime::new().unwrap();

        let mut root = String::new();
        for path in entries() {
            root.push_str(&format!("import './{path}';\n"));
        }
        rt.set_loader(
            Relative,
            Compiler {
                out: compile.then(|| out.clone()),
                files: files.clone(),
            },
        );
        let context = Context::full(&rt).unwrap();
        context.with(|ctx| {
            Module::declare(ctx.clone(), "njs:internal/index", root)
                .catch(&ctx)
                .unwrap_or_else(|err| panic!("compiling embedded JS: {err}"));
        });
    }
    let mut index = String::from("match name {\n");
    for file in files.borrow().iter() {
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
