//! A fresh runtime and checkout per upstream Node.js regression test.
#![cfg(all(
    any(windows, target_os = "linux"),
    feature = "node",
    feature = "winter-tc",
    feature = "wasm"
))]

use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const SUPPORT: &[&str] = &[
    "test/common/package.json",
    "test/common/index.js",
    "test/common/index.mjs",
    "test/common/arraystream.js",
    "test/common/child_process.js",
    "test/common/fixtures.js",
    "test/common/gc.js",
    "test/common/repl.js",
    "test/common/tmpdir.js",
    "test/fixtures/a.js",
    "test/fixtures/deep-exit.js",
    "test/fixtures/es-modules/test-esm-comma,.mjs",
    "test/fixtures/es-modules/test-esm-ok.mjs",
    "test/fixtures/path-resolve.js",
    "test/fixtures/process/before-exit.mjs",
    "test/fixtures/process/close.mjs",
    "test/fixtures/process/different-registry-per-thread.mjs",
    "test/fixtures/process/finalization-cleanup.mjs",
    "test/fixtures/process/gc-not-close.mjs",
    "test/fixtures/process/unregister-function.mjs",
    "test/fixtures/process/unregister.mjs",
    "test/fixtures/sqlite/backup-last-request.mjs",
];

// Extract once, then copy only the inputs needed by each test. Keeping the
// bytes in memory lets us drop the extraction directory even on Windows.
fn inputs() -> &'static HashMap<&'static str, Vec<u8>> {
    static INPUTS: OnceLock<HashMap<&str, Vec<u8>>> = OnceLock::new();
    INPUTS.get_or_init(|| {
        let archive = Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor/node/test.tar.xz");
        let digest = Sha256::digest(fs::read(&archive).unwrap());
        assert_eq!(
            format!("{digest:x}"),
            include_str!("node-suite/test.tar.xz.sha256").trim()
        );
        let dir = tempfile::tempdir().unwrap();
        let files = SUPPORT.iter().chain(CASES).copied();
        let output = Command::new("tar")
            .arg("-xJf")
            .arg(archive)
            .current_dir(dir.path())
            .args(files.clone())
            .output()
            .expect("extract Node.js tests with tar");
        assert!(
            output.status.success(),
            "tar: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        files
            .map(|name| (name, fs::read(dir.path().join(name)).unwrap()))
            .collect()
    })
}

fn run_case(name: &str) {
    let inputs = inputs();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    for file in SUPPORT.iter().copied().chain([name]) {
        let path = cwd.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, &inputs[file]).unwrap();
    }

    let mut log = tempfile::tempfile().unwrap();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_nanojs"));
    cmd.current_dir(cwd).env_clear();
    for key in ["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT"] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    for key in ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"] {
        cmd.env(key, cwd);
    }
    let mut child = cmd
        .env(
            "TEST_PARALLEL",
            if name.starts_with("test/parallel/") {
                "1"
            } else {
                "0"
            },
        )
        .arg(cwd.join(name))
        .stdin(Stdio::null())
        .stdout(log.try_clone().unwrap())
        .stderr(log.try_clone().unwrap())
        .spawn()
        .expect("start nanojs");
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if start.elapsed() > Duration::from_secs(30) {
            let _ = child.kill();
            child.wait().unwrap();
            panic!("{name} timed out");
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    log.rewind().unwrap();
    let mut bytes = Vec::new();
    log.read_to_end(&mut bytes).unwrap();
    let output = String::from_utf8_lossy(&bytes);
    let failed_or_skipped = output
        .lines()
        .any(|line| line.starts_with("not ok ") || line.starts_with("1..0") || line == "# pass 0");
    assert!(
        status.success() && !failed_or_skipped,
        "{name} ({status})\n{output}"
    );
}

macro_rules! node_tests {
    ($($(#[$attr:meta])* $id:ident => $file:literal,)+) => {
        const CASES: &[&str] = &[$($file,)+];
        $(
            $(#[$attr])*
            #[test]
            fn $id() {
                run_case($file);
            }
        )+
    };
}

node_tests! {
    #[ignore = "ESM resolution keeps percent escapes in relative imports"]
    test_esm_encoded_path => "test/es-module/test-esm-encoded-path.mjs",
    test_esm_path_posix => "test/es-module/test-esm-path-posix.mjs",
    test_esm_path_win32 => "test/es-module/test-esm-path-win32.mjs",
    test_aborted_util => "test/parallel/test-aborted-util.js",
    // common.mustNotCall captures its call site with util.getCallSites.
    #[cfg(feature = "debug")]
    test_abortsignal_any => "test/parallel/test-abortsignal-any.mjs",
    test_abortsignal_any_source_gc => "test/parallel/test-abortsignal-any-source-gc.mjs",
    test_child_process_env => "test/parallel/test-child-process-env.js",
    test_child_process_spawn_args => "test/parallel/test-child-process-spawn-args.mjs",
    test_child_process_spawnsync_args => "test/parallel/test-child-process-spawnsync-args.js",
    test_child_process_spawnsync_env => "test/parallel/test-child-process-spawnsync-env.js",
    test_child_process_spawnsync_maxbuf => "test/parallel/test-child-process-spawnsync-maxbuf.js",
    // The upstream common.mustNotCall helper requires util.getCallSites.
    #[cfg(feature = "debug")]
    test_diagnostics_channel_web_locks => "test/parallel/test-diagnostics-channel-web-locks.js",
    #[cfg(target_os = "linux")]
    test_fs_mkdir_mode_mask => "test/parallel/test-fs-mkdir-mode-mask.js",
    #[cfg(target_os = "linux")]
    test_fs_mkdir_recursive_enoent => "test/parallel/test-fs-mkdir-recursive-enoent.js",
    test_fs_mkdir_rmdir => "test/parallel/test-fs-mkdir-rmdir.js",
    test_fs_mkdir => "test/parallel/test-fs-mkdir.js",
    test_fs_mkdtemp => "test/parallel/test-fs-mkdtemp.js",
    test_fs_realpath_buffer_encoding => "test/parallel/test-fs-realpath-buffer-encoding.js",
    test_fs_stream_windows_handle => "test/parallel/test-fs-stream-windows-handle.js",
    test_fs_whatwg_url => "test/parallel/test-fs-whatwg-url.js",
    #[cfg(windows)]
    test_module_subpath_import_long_path => "test/parallel/test-module-subpath-import-long-path.js",
    test_os_constants_signals => "test/parallel/test-os-constants-signals.js",
    test_os_eol => "test/parallel/test-os-eol.js",
    test_path_basename => "test/parallel/test-path-basename.js",
    test_path_dirname => "test/parallel/test-path-dirname.js",
    test_path_extname => "test/parallel/test-path-extname.js",
    test_path_glob => "test/parallel/test-path-glob.js",
    test_path_isabsolute => "test/parallel/test-path-isabsolute.js",
    test_path_join => "test/parallel/test-path-join.js",
    test_path_makelong => "test/parallel/test-path-makelong.js",
    test_path_normalize => "test/parallel/test-path-normalize.js",
    test_path_parse_format => "test/parallel/test-path-parse-format.js",
    test_path_posix_exists => "test/parallel/test-path-posix-exists.js",
    #[cfg(windows)]
    test_path_posix_relative_on_windows => "test/parallel/test-path-posix-relative-on-windows.js",
    test_path_relative => "test/parallel/test-path-relative.js",
    test_path_resolve => "test/parallel/test-path-resolve.js",
    test_path_win32_exists => "test/parallel/test-path-win32-exists.js",
    #[cfg(windows)]
    test_path_win32_normalize_device_names => "test/parallel/test-path-win32-normalize-device-names.js",
    test_path_zero_length_strings => "test/parallel/test-path-zero-length-strings.js",
    test_process_env_delete => "test/parallel/test-process-env-delete.js",
    #[cfg(windows)]
    test_process_env_windows_error_reset => "test/parallel/test-process-env-windows-error-reset.js",
    test_process_env => "test/parallel/test-process-env.js",
    test_process_exec_argv => "test/parallel/test-process-exec-argv.js",
    test_process_finalization => "test/parallel/test-process-finalization.mjs",
    test_repl_custom_eval => "test/parallel/test-repl-custom-eval.js",
    test_source_map_invalid_url => "test/parallel/test-source-map-invalid-url.js",
    test_sqlite_backup => "test/parallel/test-sqlite-backup.mjs",
    test_sqlite_statement_sync => "test/parallel/test-sqlite-statement-sync.js",
    test_sqlite_udf_close => "test/parallel/test-sqlite-udf-close.js",
    test_stream_set_default_hwm => "test/parallel/test-stream-set-default-hwm.js",
    test_trace_exit_stack_limit => "test/parallel/test-trace-exit-stack-limit.js",
    test_url_fileurltopath => "test/parallel/test-url-fileurltopath.js",
    test_url_invalid_file_url_path_input => "test/parallel/test-url-invalid-file-url-path-input.js",
    test_url_pathtofileurl => "test/parallel/test-url-pathtofileurl.js",
    test_web_locks => "test/parallel/test-web-locks.js",
}

fn full_suite(python: &str) {
    let status = Command::new(python)
        .args(["tests/node-suite/run.py", "--check"])
        .arg(env!("CARGO_BIN_EXE_nanojs"))
        .status()
        .expect("run upstream Node.js suite");
    assert!(status.success(), "Node.js suite failed ({status})");
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "full upstream suite requires a disposable Linux environment, Python 3.12+ and prlimit"]
fn linux_full_suite() {
    full_suite("python3");
}

#[cfg(windows)]
#[test]
#[ignore = "full upstream suite requires a disposable Windows environment, Python 3.12+ and pywin32"]
fn windows_full_suite() {
    full_suite("python");
}
