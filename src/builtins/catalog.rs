//! Public names are also the spellings in module.builtinModules. A name
//! starting with node: has no bare alias. Distinct ids can share an ESM
//! implementation and even the same export without sharing a namespace.

pub struct Builtin {
    pub name: &'static str,
    pub id: &'static str,
    pub entry: &'static str,
    pub binding: &'static str,
    pub io: bool,
}

impl Builtin {
    const fn new(name: &'static str, id: &'static str, entry: &'static str) -> Self {
        Self {
            name,
            id,
            entry,
            binding: "default",
            io: false,
        }
    }

    const fn binding(mut self, name: &'static str) -> Self {
        self.binding = name;
        self
    }

    pub const fn enabled(&self) -> bool {
        cfg!(feature = "node") && (!self.io || cfg!(feature = "async-io"))
    }

    const fn io(mut self) -> Self {
        self.io = true;
        self
    }
}

macro_rules! builtin {
    ($name:literal, $file:literal) => {
        Builtin::new($name, concat!("node:", $name), concat!($file, ".js"))
    };
    (prefixed $id:literal, $file:literal) => {
        Builtin::new($id, $id, concat!($file, ".js"))
    };
}

pub const BUILTINS: &[Builtin] = &[
    builtin!("assert", "node/assert"),
    builtin!("assert/strict", "node/assert").binding("strict"),
    builtin!("async_hooks", "node/async_hooks"),
    builtin!("buffer", "node/buffer"),
    builtin!("child_process", "node/child_process").io(),
    builtin!("cluster", "node/cluster").io(),
    builtin!("console", "node/console"),
    builtin!("constants", "node/constants"),
    builtin!("crypto", "node/crypto"),
    builtin!("dgram", "node/dgram").io(),
    builtin!("diagnostics_channel", "node/diagnostics_channel"),
    builtin!("dns", "node/dns").io(),
    builtin!("dns/promises", "node/dns")
        .binding("promises")
        .io(),
    builtin!("domain", "node/domain"),
    builtin!("events", "node/events"),
    builtin!("fs", "node/fs/index"),
    builtin!("fs/promises", "node/fs/index")
        .binding("promises")
        .io(),
    builtin!("http", "node/http").io(),
    builtin!("http2", "node/http2").io(),
    builtin!("https", "node/https").io(),
    builtin!("module", "node/compat_module"),
    builtin!("net", "node/net").io(),
    builtin!("os", "node/os"),
    builtin!("path", "core").binding("path"),
    builtin!("path/posix", "core").binding("path"),
    builtin!("path/win32", "node/path_win32"),
    builtin!("perf_hooks", "node/perf_hooks"),
    builtin!("process", "node/process"),
    builtin!("querystring", "node/querystring"),
    builtin!("readline", "node/readline"),
    builtin!("readline/promises", "node/readline_promises"),
    builtin!("repl", "node/repl/index").io(),
    builtin!(prefixed "node:sqlite", "node/sqlite"),
    builtin!("stream", "node/stream"),
    builtin!("stream/consumers", "node/stream_consumers"),
    builtin!("stream/iter", "node/stream_iter/index"),
    builtin!("stream/promises", "node/stream").binding("promises"),
    builtin!("stream/web", "node/stream_web"),
    builtin!("string_decoder", "node/string_decoder"),
    builtin!(prefixed "node:test", "node/test"),
    builtin!(prefixed "node:test/reporters", "node/test/reporters"),
    builtin!("timers", "node/timer_refs").io(),
    builtin!("timers/promises", "node/timer_refs")
        .binding("promises")
        .io(),
    builtin!("tls", "node/tls").io(),
    builtin!("tty", "node/tty").io(),
    builtin!("url", "node/url"),
    builtin!("util", "node/util"),
    builtin!("util/types", "node/util").binding("types"),
    builtin!("v8", "node/v8"),
    builtin!("vm", "node/vm"),
    #[cfg(feature = "wasm")]
    builtin!("wasi", "node/wasi"),
    builtin!("worker_threads", "node/worker_threads").io(),
    builtin!("zlib", "node/zlib"),
];
