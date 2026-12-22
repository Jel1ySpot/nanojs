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

    pub fn enabled(&self) -> bool {
        if self.id.starts_with("nanojs:") {
            cfg!(feature = "std-api")
        } else {
            cfg!(feature = "node") && (!self.io || cfg!(feature = "async-io"))
        }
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
    Builtin::new("nanojs", "nanojs:std", "std_api.js"),
    builtin!("assert", "node/assert"),
    builtin!("assert/strict", "node/assert").binding("strict"),
    builtin!("async_hooks", "node/async_hooks"),
    builtin!("buffer", "node/buffer"),
    builtin!("child_process", "node/child_process").io(),
    builtin!("cluster", "node/cluster").io(),
    builtin!("console", "node/console"),
    builtin!("constants", "node/constants"),
    builtin!("crypto", "node/crypto/index"),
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
    builtin!("_http_agent", "node/http").binding("agent").io(),
    builtin!("_http_client", "node/http").binding("client").io(),
    builtin!("_http_incoming", "node/http")
        .binding("incoming")
        .io(),
    builtin!("_http_outgoing", "node/http")
        .binding("outgoing")
        .io(),
    builtin!("_http_server", "node/http").binding("server").io(),
    builtin!("_http_common", "node/http/common").io(),
    builtin!("http2", "node/http2").io(),
    builtin!("https", "node/https").io(),
    builtin!("inspector", "node/inspector/index"),
    builtin!("inspector/promises", "node/inspector/index").binding("promises"),
    builtin!("module", "node/compat_module"),
    builtin!("net", "node/net/index").io(),
    builtin!("os", "node/os"),
    builtin!("path", "core").binding("path"),
    builtin!("path/posix", "core").binding("posixPath"),
    builtin!("path/win32", "node/path_win32"),
    builtin!("perf_hooks", "node/perf_hooks"),
    builtin!("process", "node/process"),
    builtin!("punycode", "node/punycode"),
    builtin!("querystring", "node/querystring"),
    builtin!("readline", "node/readline/index"),
    builtin!("readline/promises", "node/readline/promises"),
    builtin!("repl", "node/repl/index").io(),
    builtin!(prefixed "node:sea", "node/sea"),
    builtin!(prefixed "node:sqlite", "node/sqlite"),
    builtin!("_stream_readable", "node/stream/index").binding("Readable"),
    builtin!("_stream_writable", "node/stream/index").binding("Writable"),
    builtin!("_stream_duplex", "node/stream/index").binding("Duplex"),
    builtin!("_stream_transform", "node/stream/index").binding("Transform"),
    builtin!("_stream_passthrough", "node/stream/index").binding("PassThrough"),
    builtin!("stream", "node/stream/index"),
    builtin!("stream/consumers", "node/stream/consumers"),
    builtin!("stream/iter", "node/stream_iter/index"),
    builtin!("stream/promises", "node/stream/index").binding("promises"),
    builtin!("stream/web", "node/stream_web"),
    builtin!("string_decoder", "node/string_decoder"),
    builtin!("sys", "node/sys"),
    builtin!(prefixed "node:test", "node/test"),
    builtin!(prefixed "node:test/reporters", "node/test/reporters"),
    builtin!("timers", "node/timer_refs").io(),
    builtin!("timers/promises", "node/timer_refs")
        .binding("promises")
        .io(),
    builtin!("tls", "node/tls").io(),
    builtin!("_tls_common", "node/tls/common").io(),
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
    builtin!("zlib/iter", "node/zlib/iter"),
];
