import hashlib
import io
import json
import os
import sys
import unittest
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile
from unittest.mock import patch

from report import render, summarize, windows_report
from run import load_overlays, verify_overlay, address_space_limit, checkout, classify, group, main


class SuiteTests(unittest.TestCase):
    def test_cargo_check_uses_requested_binary_and_preserves_report(self):
        with TemporaryDirectory() as work:
            root = Path(work)
            binary = root / "custom-runtime"
            binary.touch()
            report = root / "results.json"
            report.write_text("existing report")
            for suite in ("parallel", "sequential", "wasi", "wasm-allocation"):
                entry = root / "test" / suite / "test-probe.js"
                entry.parent.mkdir(parents=True)
                entry.touch()

            for state, expected in [("passed", 0), ("failed", 1), ("skipped", 1)]:
                with (self.subTest(state=state),
                      patch("sys.argv", ["run.py", "--check", str(binary)]),
                      patch("run.RESULT_DIR", root), patch("run.ARCHIVES", {}),
                      patch("run.tempfile.TemporaryDirectory") as temp,
                      patch("run.run", return_value={"status": state}) as execute,
                      redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as exit_code):
                    temp.return_value.__enter__.return_value = work
                    main()
                self.assertEqual(exit_code.exception.code, expected)
                self.assertEqual(execute.call_count, 4)
                for call in execute.call_args_list:
                    self.assertEqual(call.kwargs["binary"], binary.resolve())
                self.assertEqual(report.read_text(), "existing report")

    def test_modules(self):
        for filename, module in [
            ("test-http2-server.js", "http2"),
            ("test-child-process-fork.js", "child_process"),
            ("test-event-emitter-once.js", "events"),
            ("test-stream-iter-map.mjs", "stream"),
            ("test-whatwg-readablestream-pipe.js", "stream"),
            ("test-webstreams-adapters.js", "stream"),
            ("test-filehandle-read.js", "fs"),
            ("test-async-local-storage-context.js", "async_hooks"),
            ("test-pathological.js", "other"),
            ("wasi/test-return-on-exit.js", "wasi"),
            ("test-worker-message-port-wasm-module.js", "wasm"),
        ]:
            self.assertEqual(group(Path(filename)), module)

    def test_memory_limits(self):
        self.assertEqual(address_space_limit("// RLIMIT_AS: 21474836480\n'use strict';"), 20 << 30)
        self.assertEqual(address_space_limit("// Flags: --use-strict\n// RLIMIT_AS: 3221225472"), 3 << 30)
        self.assertEqual(address_space_limit("const text = '// RLIMIT_AS: 0';"), 1 << 30)

    @unittest.skipIf(os.name == "nt", "Linux checkout uses symbolic links")
    def test_checkout_layout(self):
        with TemporaryDirectory() as root:
            path = Path(root) / "test/parallel/test-entry.js"
            path.parent.mkdir(parents=True)
            path.write_text("require('../common')")
            (path.parents[1] / "common").mkdir()
            fixture = path.parents[1] / "fixtures" / "entry.js"
            fixture.parent.mkdir()
            fixture.write_text("require('../common')")
            manual = Path(root) / "doc/node.1"
            manual.parent.mkdir()
            manual.write_text("manual")
            for _ in range(2):
                with checkout(path) as (cwd, entry):
                    self.assertEqual((entry.parent / "../../doc/node.1").read_text(), "manual")
                    self.assertEqual(entry.resolve().relative_to(cwd), Path("test/parallel/test-entry.js"))
                    self.assertTrue((entry.parents[1] / "common").is_dir())
                    child = (entry.parents[1] / "fixtures" / "entry.js").resolve()
                    self.assertEqual(child.parent.parent, entry.parents[1])
                    self.assertEqual((child.parent / "../common").resolve(), entry.parents[1] / "common")
                    self.assertFalse((Path(cwd) / "created").exists())
                    (Path(cwd) / "created").touch()

    @unittest.skipUnless(os.name == "nt", "requires Windows Job Objects")
    def test_windows_job(self):
        from windows import execute
        with TemporaryDirectory() as cwd, TemporaryFile() as log:
            code = "import os; print(os.environ['TEMP'], end='')"
            status = execute([sys.executable, "-X", "utf8", "-c", code], cwd, {}, log, 1 << 30)
            self.assertEqual(status, 0)
            log.seek(0)
            self.assertEqual(log.read().decode(), cwd)
            cmd = [sys.executable, "-c", "import time; time.sleep(60)"]
            self.assertIsNone(execute(cmd, cwd, {}, log, 1 << 30, timeout=1))

    @unittest.skipUnless(os.name == "nt", "requires Windows checkout")
    def test_windows_checkout(self):
        import windows

        def extract(bundle, cache):
            (cache / "test/parallel").mkdir(parents=True)
            (cache / "test/parallel/test-entry.js").write_text("require('../common')")
            (cache / "doc").mkdir()
            (cache / "doc/node.1").write_text("manual")

        with TemporaryDirectory() as root, patch("windows.extract", side_effect=extract) as unpack:
            path = Path(root) / "test/parallel/test-entry.js"
            for _ in range(2):
                with windows.checkout(path, ["test.tar.xz"]) as (cwd, entry):
                    self.assertEqual(entry.read_text(), "require('../common')")
                    self.assertEqual((entry.parents[2] / "doc/node.1").read_text(), "manual")
                    scratch = entry.parents[1] / ".tmp.0"
                    self.assertFalse(scratch.exists())
                    scratch.mkdir()
            unpack.assert_called_once()

    @unittest.skipUnless(os.name == "nt", "Windows directory sharing")
    def test_busy_checkout_is_retired(self):
        import windows
        from contextlib import redirect_stderr

        with TemporaryDirectory() as root, redirect_stderr(io.StringIO()) as log:
            locked = PermissionError("directory busy")
            locked.winerror = 32
            with patch("windows.shutil.rmtree", side_effect=locked):
                with windows.work_directory(root) as first:
                    pass
            self.assertIn(first, log.getvalue())
            with windows.work_directory(root) as second:
                self.assertNotEqual(first, second)
            denied = PermissionError("directory access denied")
            denied.winerror = 5
            with patch("windows.shutil.rmtree", side_effect=denied), self.assertRaises(PermissionError):
                with windows.work_directory(root):
                    pass

    @unittest.skipUnless(os.name == "nt", "requires Windows checkout")
    def test_job_cleanup_timeout_is_a_failure_and_retires_checkout(self):
        import run
        import windows

        def extract(bundle, cache):
            (cache / "test/parallel").mkdir(parents=True)
            (cache / "test/parallel/test-entry.js").write_text("1")

        with TemporaryDirectory() as root, patch("windows.extract", side_effect=extract) as unpack:
            path = Path(root) / "test/parallel/test-entry.js"
            path.parent.mkdir(parents=True)
            path.write_text("1")
            error = windows.JobTerminationTimeout("process still exiting")
            with patch("run.ARCHIVES", {"fixture": ""}), patch("windows.execute", side_effect=[error, 0]):
                row = run.run(path)
                self.assertEqual((row["status"], row["reason"], row["exit"]), ("failed", "timeout", None))
                self.assertEqual(row["output"], str(error))
                self.assertEqual(run.run(path)["status"], "passed")
            self.assertEqual(unpack.call_count, 2)

    def test_every_source_runs(self):
        import run
        with TemporaryDirectory() as work:
            path = Path(work) / "test/parallel/test-mixed.js"
            path.parent.mkdir(parents=True)
            source = ("// Flags: --expose-gc\nrequire('domain'); process.binding('fs');\n"
                      "require('node:test')('public', () => {});\n")
            path.write_text(source, encoding="utf8")
            with (patch("run.WINDOWS", False),
                  patch("run.checkout", return_value=nullcontext((work, path))),
                  patch("run.execute", return_value=0) as execute):
                self.assertEqual(run.run(path)["status"], "passed")
                self.assertEqual(execute.call_args.args[0], [run.BINARY, "--expose-gc", path])
                self.assertEqual(path.read_text(), source)

    @unittest.skipUnless(os.name == "nt", "Windows read-only scratch cleanup")
    def test_readonly_scratch(self):
        import windows
        with TemporaryDirectory() as root:
            with windows.work_directory(root) as cwd:
                db = Path(cwd) / "backup.db"
                db.touch()
                db.chmod(0o444)
            self.assertFalse(Path(cwd).exists())

    def test_windows_tap_paths(self):
        import run
        cwd = r"C:\Temp\suite"
        binary = r"D:\build\nanojs.exe"
        for depth in (1, 2, 4):
            log = (cwd.upper() + " " + binary.lower()).replace("\\", "\\" * depth)
            with patch("run.WINDOWS", True):
                self.assertEqual(run.normalize_output(log, cwd, binary), "<cwd> <binary>")
        with patch("run.WINDOWS", False):
            self.assertEqual(run.normalize_output("/TMP/test", "/tmp"), "/TMP/test")

    def test_child_diagnostic_identity(self):
        import run
        raw = ("[process 819]: --- stderr ---\n(node:819) Warning: no coverage\n"
               "/opt/njs: bad option: --prof\n[process 819]: --- stdout ---\n"
               "[process 819]: status = 9, signal = null\n"
               "{\n  pid: 901,\n  output: [\n    'pid: 819'\n  ]\n}\n")
        expected = run.normalize_output(raw, "/work", "/opt/njs")
        self.assertEqual(expected.count("<pid1>"), 4)
        self.assertEqual(expected.count("<pid2>"), 1)
        self.assertIn("'pid: 819'", expected)
        self.assertIn("<binary>: bad option: --prof", expected)
        changed = raw.replace("819", "864").replace("'pid: 864'", "'pid: 819'")
        self.assertEqual(run.normalize_output(changed, "/work", "/opt/njs"), expected)
        for other in (raw.replace("status = 9", "status = 1"), raw.replace("--prof", "--help"),
                      raw.replace("node:819", "node:901"), raw + "extra diagnostic\n"):
            self.assertNotEqual(run.normalize_output(other, "/work", "/opt/njs"), expected)

    def test_release_independent_diagnostics(self):
        import run
        template = ("Welcome to nanojs v{0}.\\n"
                    "expected Node.js v24.24.0\n"
                    "child: error\\\\n\\\\nnanojs v{1}\\\\n\nnanojs v{0}\n")
        baseline = template.format("0.1.0", "0.1.0")
        rule = dict(verify=dict(exit=1, contains=["Welcome to nanojs v<nanojs-version>."],
                                sha256=hashlib.sha256(baseline.encode()).hexdigest()))
        for version in (run.NANOJS_VERSION, "1.2.30-rc.1+build.42"):
            with self.subTest(version=version), patch("run.NANOJS_VERSION", version):
                output = template.format(version, version)
                self.assertTrue(verify_overlay(rule, 1, output))
                self.assertFalse(verify_overlay(rule, 1, output.replace("24.24.0", "24.24.1")))
                self.assertFalse(verify_overlay(rule, 1, output + "extra\n"))
                self.assertFalse(verify_overlay(rule, 1, template.format(version, "9.9.9")))
        with patch("run.NANOJS_VERSION", "1.2.3"):
            self.assertFalse(verify_overlay(rule, 1, template.format("1.2.3", "0.1.0")))

    def test_targeted_overlays(self):
        import run
        first = ('not ok 1 - same title\n  ---\n  message: "private flag"\n'
                 '  stack: |-\n    at test.js:1\n  ...\n')
        second = first.replace("1 -", "2 -").replace("private flag", "public regression")
        passed = "ok 2 - same title\n  ---\n  duration_ms: 0.021\n  ...\n"
        footer = ("not ok 3 - group\n1..3\n# tests 2\n# suites 1\n# pass 1\n# fail 1\n"
                  "# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.200\n")
        output = "TAP version 13\n" + first + passed + footer
        mixed = output.replace(passed, second).replace("# pass 1\n# fail 1", "# pass 0\n# fail 2")
        rule = dict(file="parallel/test-mixed.js", platform="all", category="upstream-assumption",
                    rationale="Child requires private flag", test=dict(number=1, name="same title"),
                    verify=dict(exit=1, contains=["private flag"], sha256=hashlib.sha256(first.encode()).hexdigest()))
        rules = load_overlays([rule])
        self.assertEqual(run.match_overlays([rule], 1, output), ([rule], True))
        self.assertEqual(run.match_overlays([rule], 1, mixed), ([rule], False))
        for log in (output[:-10], output + "uncaught\n", output.replace("private flag", "other"),
                    output.replace("same title", "different"), output.replace("1..3", "1..2"),
                    output.replace("# cancelled 0", "# cancelled 1"), output.replace("2 -", "1 -"),
                    output.replace("  ...\n", "  errors: 2\n  ...\n"), output.replace("# fail 1", "# fail 2"),
                    output.replace(passed, "not ok 2 - public\n")):
            self.assertEqual(run.match_overlays([rule], 1, log), ([], False))
        for code in (0, None, 2, -9, 0xC0000005):
            self.assertEqual(run.match_overlays([rule], code, output), ([], False))
        for test in (None, {}, dict(name="x", number=True), dict(name="", number=1),
                     dict(name="x\n", number=1)):
            with self.assertRaises(ValueError):
                load_overlays([dict(rule, test=test)])
        standalone = {k: v for k, v in rule.items() if k != "test"}
        standalone["verify"] = dict(rule["verify"], sha256=hashlib.sha256(output.encode()).hexdigest())
        self.assertEqual(run.match_overlays([standalone], 1, output), ([], False))
        with self.assertRaises(ValueError):
            load_overlays([rule, standalone])
        with self.assertRaises(ValueError):
            load_overlays([rule, dict(rule, platform="windows")])
        other = dict(rule, test=dict(number=2, name="same title"),
                     verify=dict(exit=1, contains=["public regression"],
                                 sha256=hashlib.sha256(second.encode()).hexdigest()))
        both = load_overlays([rule, other])
        self.assertEqual(run.match_overlays(both["linux", rule["file"]], 1, mixed), ([rule, other], True))

        def execute(command, cwd, env, log, memory):
            log.write(mixed.encode())
            return 1

        with TemporaryDirectory() as cwd, patch("run.OVERLAYS", rules), patch("run.execute", execute):
            entry = Path(cwd) / rule["file"]
            row = run.run_in_checkout(nullcontext((cwd, entry)), run.BINARY,
                                      dict(file=rule["file"], module="fs"), "")
            self.assertEqual(row["status"], "failed")
            self.assertEqual(row["overlays"], [rule])
        rows = [row] + [dict(file=str(i), module="fs", status="passed") for i in range(4909)]
        with patch("report.OVERLAYS", rules):
            summary = summarize(rows)
            self.assertEqual(summary["overlays"], [rule])
            self.assertEqual(summary["results"][0]["failed"], 1)
            self.assertIn("1. same title", render(summary))
            row["truncated"] = True
            with self.assertRaises(ValueError):
                summarize(rows)
            del row["truncated"]
            row["status"] = "overlay"
            with self.assertRaises(ValueError):
                summarize(rows)

    def test_overlay(self):
        output = "actual: nanojs\nexpected: node"
        rule = dict(file="parallel/test-probe.js", platform="windows", category="honest-metadata",
                    rationale="nanojs reports its own name",
                    verify=dict(exit=1, contains=["actual: nanojs"], sha256=hashlib.sha256(output.encode()).hexdigest()))
        rules = load_overlays([rule])
        self.assertNotIn(("linux", rule["file"]), rules)
        for invalid in [dict(file="parallel/test-*.js"), dict(platform="win32"), dict(category="bug"),
                        dict(rationale=" "), dict(verify={}), dict(verify=dict(rule["verify"], exit=0))]:
            with self.assertRaises(ValueError):
                load_overlays([{**rule, **invalid}])
        with self.assertRaises(ValueError):
            load_overlays([rule, dict(rule, platform="all")])
        self.assertTrue(verify_overlay(rule, 1, output))
        other = output + " (second call)"
        hashes = [rule["verify"]["sha256"], hashlib.sha256(other.encode()).hexdigest()]
        variant = dict(rule, verify=dict(rule["verify"], sha256=hashes))
        load_overlays([variant])
        for log in (output, other):
            self.assertTrue(verify_overlay(variant, 1, log))
            self.assertFalse(verify_overlay(variant, 1, log + " unexpected"))
        for bad in ([], hashes * 2, ["*"], [None], {}):
            with self.assertRaises(ValueError):
                load_overlays([dict(rule, verify=dict(rule["verify"], sha256=bad))])
        for code in (None, -9, 0, 2, 0xC0000005):
            self.assertFalse(verify_overlay(rule, code, output))
        for extra in ("TypeError", "not ok 1", "panic"):
            self.assertFalse(verify_overlay(rule, 1, output + "\n" + extra))
        rows = [dict(file=str(i), module="fs", status="passed") for i in range(4910)]
        rows[0].update(file=rule["file"], overlays=[rule], status="overlay", exit=1, output=output)
        with patch("report.OVERLAYS", rules):
            summary = summarize(rows)
            self.assertEqual(summary["results"][0]["passed"], 4909)
            self.assertEqual(summary["overlays"], [rule])
            self.assertIn(rule["rationale"], render(summary))
            rows[0]["output"] += "other"
            with self.assertRaises(ValueError):
                summarize(rows)

    def test_result(self):
        self.assertEqual(classify(-1073741571, "", windows=True), ("failed", "Windows exit 0xC00000FD"))
        self.assertEqual(classify(-9, ""), ("failed", "signal 9"))
        frame = "\n    at validateExpected (njs:internal/node/assert.js:29:1)"
        for code, log, expected in [
            (0, "", "passed"),
            (0, "1..0 # Skipped: missing crypto", "skipped"),
            (0, "not ok 1 - failed", "failed"),
            (0, "# cancelled 1", "failed"),
            (1, "not ok 1 - public\nnot ok 2 - Cannot find module 'internal/errors'", "failed"),
            (1, "Cannot find module 'internal/errors'\n# fail 2", "failed"),
            (1, "Cannot find module 'internal/test/binding'", "failed"),
            (1, "1..0 # Skipped: missing crypto", "failed"),
            (1, 'The error property "message" does not match' + frame, "failed"),
            (1, 'The error property "code" does not match' + frame, "failed"),
            (1, "at strictEqual (njs:internal/node/assert.js:1)\nat /case.js:1:1", "failed"),
            (1, "Missing expected exception." + frame, "failed"),
            (None, "1..0 # Skipped", "failed"),
            (-9, "Cannot find module 'internal/test/binding'", "failed"),
        ]:
            self.assertEqual(classify(code, log)[0], expected, log)

    def test_single_failure_remains_visible_in_rate(self):
        rows = [dict(file=str(i), module="fs", status="passed") for i in range(4910)]
        rows[0]["status"] = "failed"
        self.assertEqual(summarize(rows)["results"][0]["rate"], "99.98%")
        rows[0]["status"] = "passed"
        self.assertEqual(summarize(rows)["results"][0]["rate"], "100.0%")

    def test_report(self):
        rows = [dict(file=str(i), module="fs", status="skipped") for i in range(4910)]
        rows[0].update(status="passed")
        rows[1].update(status="failed")
        rows[2].update(status="ignored", reason="private API")
        with self.assertRaises(ValueError):
            summarize(rows)
        rows[2].update(status="skipped")
        rows[3].update(module="tls")
        summary = summarize(rows)
        self.assertEqual(summary["results"][0]["rate"], "50.0%")
        self.assertEqual(summary["results"][2]["rate"], "—")
        report = render(summary)
        self.assertIn("| **Total** | 1 | 1 | 4908 | 0 | 50.0% |", report)
        with TemporaryDirectory() as work, redirect_stdout(io.StringIO()):
            directory = Path(work)
            (directory / "results.json").write_text(json.dumps(rows))
            windows_report(directory)
            markdown = (directory / "summary.md").read_text(encoding="utf-8")
            self.assertIn("Windows x64", markdown)
            self.assertNotIn("Linux x64", markdown)
            self.assertEqual(json.loads((directory / "failures.json").read_text()), [rows[1]])
            self.assertEqual(json.loads((directory / "summary.json").read_text()), summary)
        self.assertIn("| `tls` | 0 | 0 | 1 | 0 | — |", report)
        with self.assertRaises(ValueError):
            summarize(rows[:-1])
        with self.assertRaises(ValueError):
            summarize(rows + rows[:1])
