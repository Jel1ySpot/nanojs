use super::common::*;

#[cfg(feature = "node")]
#[test]
fn node_fixture_url() {
    run_node_fixture("node-url", include_str!("../fixtures/node-url.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_util() {
    run_node_fixture("node-util", include_str!("../fixtures/node-util.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_events() {
    run_node_fixture("node-events", include_str!("../fixtures/node-events.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_sqlite() {
    run_node_fixture("node-sqlite", include_str!("../fixtures/node-sqlite.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_assert() {
    run_node_fixture("node-assert", include_str!("../fixtures/node-assert.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_querystring() {
    run_node_fixture(
        "node-querystring",
        include_str!("../fixtures/node-querystring.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_perf_hooks() {
    run_node_fixture(
        "node-perf-hooks",
        include_str!("../fixtures/node-perf-hooks.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_console() {
    run_node_fixture("node-console", include_str!("../fixtures/node-console.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_constants() {
    run_node_fixture(
        "node-constants",
        include_str!("../fixtures/node-constants.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_diagnostics_channel() {
    run_node_fixture(
        "node-diagnostics-channel",
        include_str!("../fixtures/node-diagnostics-channel.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto() {
    run_node_fixture("node-crypto", include_str!("../fixtures/node-crypto.mjs"));
}

#[test]
fn std_heap_native_primitive() {
    run_node_fixture("std-heap", include_str!("../fixtures/std-heap.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_v8() {
    run_node_fixture("node-v8", include_str!("../fixtures/node-v8.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream() {
    run_node_fixture("node-stream", include_str!("../fixtures/node-stream.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_gap() {
    run_node_fixture(
        "node-stream-gap",
        include_str!("../fixtures/node-stream-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_stream_compat() {
    run_node_fixture(
        "node-stream-compat",
        include_str!("../fixtures/node-stream-compat.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io", feature = "winter-tc"))]
#[test]
fn node_fixture_readline_util_gap() {
    run_node_fixture(
        "node-readline-util-gap",
        include_str!("../fixtures/node-readline-util-gap.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_dgram() {
    run_node_fixture("node-dgram", include_str!("../fixtures/node-dgram.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_worker_threads() {
    run_node_fixture(
        "node-worker-threads",
        include_str!("../fixtures/node-worker-threads.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_ipc() {
    run_node_fixture(
        "node-child-ipc",
        include_str!("../fixtures/node-child-ipc.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm_modules() {
    run_node_fixture(
        "node-vm-modules",
        include_str!("../fixtures/node-vm-modules.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_zlib_incremental() {
    run_node_fixture(
        "node-zlib-incremental",
        include_str!("../fixtures/node-zlib-incremental.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_crypto_sign_web() {
    run_node_fixture(
        "node-crypto-sign-web",
        include_str!("../fixtures/node-crypto-sign-web.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net() {
    run_node_fixture("node-net", include_str!("../fixtures/node-net.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http() {
    run_node_fixture("node-http", include_str!("../fixtures/node-http.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process() {
    run_node_fixture(
        "node-child-process",
        include_str!("../fixtures/node-child_process.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_data_extra() {
    run_node_fixture(
        "node-data-extra",
        include_str!("../fixtures/node-data-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_buffer_extra() {
    run_node_fixture(
        "node-buffer-extra",
        include_str!("../fixtures/node-buffer-extra.mjs"),
    );
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_vm() {
    run_node_fixture("node-vm", include_str!("../fixtures/node-vm.mjs"));
}

#[cfg(feature = "node")]
#[test]
fn node_fixture_async_hooks() {
    run_node_fixture(
        "node-async-hooks",
        include_str!("../fixtures/node-async_hooks.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_js_extra() {
    run_node_fixture(
        "node-js-extra",
        include_str!("../fixtures/node-js-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_platform_extra() {
    run_node_fixture(
        "node-platform-extra",
        include_str!("../fixtures/node-platform-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_zlib() {
    run_node_fixture("node-zlib", include_str!("../fixtures/node-zlib.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_crypto_extra() {
    run_node_fixture(
        "node-crypto-extra",
        include_str!("../fixtures/node-crypto-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_extra() {
    run_node_fixture(
        "node-http-extra",
        include_str!("../fixtures/node-http-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_agent_upgrade() {
    run_node_fixture(
        "node-http-agent-upgrade",
        include_str!("../fixtures/node-http-agent-upgrade.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_net_extra() {
    run_node_fixture(
        "node-net-extra",
        include_str!("../fixtures/node-net-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_surface_gaps() {
    run_node_fixture(
        "node-surface-gaps",
        include_str!("../fixtures/node-surface-gaps.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_child_process_extra() {
    run_node_fixture(
        "node-child-extra",
        include_str!("../fixtures/node-child-extra.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http_messages() {
    run_node_fixture(
        "node-http-messages",
        include_str!("../fixtures/node-http-messages.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2_controls() {
    run_node_fixture(
        "node-http2-controls",
        include_str!("../fixtures/node-http2-controls.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_http2() {
    run_node_fixture("node-http2", include_str!("../fixtures/node-http2.mjs"));
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_readline() {
    run_node_fixture(
        "node-readline",
        include_str!("../fixtures/node-readline.mjs"),
    );
}

#[cfg(all(feature = "node", feature = "async-io"))]
#[test]
fn node_fixture_tty() {
    run_node_fixture("node-tty", include_str!("../fixtures/node-tty.mjs"));
}
