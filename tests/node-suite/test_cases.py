import json
import unittest
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import cases
import report
import run
from run import tap_failures


FILE = "parallel/test-probe.js"
LAUNCH = dict(category="private API", files=[FILE], flag="--expose-internals",
              rationale="The launch requires Node's private modules.")
FIRST = ("not ok 1 - repeated\n  ---\n  message: \"private\"\n"
         "  stack: |-\n    at test.js:1\n  ...\n")
SECOND = FIRST.replace("not ok 1", "not ok 2").replace("private", "public")
TAP = ("TAP version 13\n" + FIRST + SECOND + "ok 3 - \n  ---\n  duration_ms: 0.100\n  ...\n"
       "ok 4 - skip # SKIP\nok 5 - future # TODO\nnot ok 6 - suite\n1..6\n"
       "# tests 5\n# suites 1\n# pass 1\n# fail 2\n# cancelled 0\n# skipped 1\n"
       "# todo 1\n# duration_ms 0.700\n")
RULE = dict(category="private API", file=FILE, rationale="Private fixture",
            tests=[dict(number=1, name="repeated", sha256=cases.digest(FIRST))])


def count(config, output, code=1, **fields):
    row = dict(file=FILE, status="failed", output=output, exit=code, **fields)
    rules = cases.load_ignores({"linux": [config]})
    return cases.count_file(row, rules[FILE])


class CaseTests(unittest.TestCase):
    def test_file_score_is_independent_of_case_ignores(self):
        rows = [dict(file=str(i), module="fs", status="passed", exit=0) for i in range(4910)]
        rows[0].update(file=FILE, status="failed", exit=1, output=TAP)
        original = report.summarize(rows, platform="linux")
        rules = cases.load_ignores({"linux": [RULE]})
        with patch("cases.IGNORES", rules):
            summary, _ = cases.case_report(rows)
        self.assertEqual(summary["ignored"], 1)
        self.assertEqual(report.summarize(rows, platform="linux"), original)
        self.assertEqual(original["results"][0]["failed"], 1)
        self.assertNotIn("cases", original)

    def test_extended_tap_only_used_in_audit(self):
        prefix = "TAP version 13\nok 1 - " + "a" * 65536 + "\n  ---\n  duration_ms: 0.100\n  ...\n"
        text = (prefix + SECOND + "1..2\n# tests 2\n# suites 0\n# pass 1\n# fail 1\n"
                "# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 0.500\n")

        def execute(command, cwd, env, log, memory):
            log.write(text.encode())
            return 1

        with TemporaryDirectory() as cwd, patch("run.WINDOWS", False), patch("run.execute", execute):
            result = run.run_in_checkout(nullcontext((cwd, Path(cwd) / FILE)), run.BINARY,
                                         dict(file=FILE, module="fs"), "")
        self.assertTrue(result["truncated"])
        self.assertEqual(result["output"], text[:65536])
        self.assertEqual(result["reason"], "exit 1")
        self.assertEqual(cases.count_file(result, {})[1]["passed"], 1)
        self.assertEqual(result["status"], "failed")

    def test_report_requires_matching_full_build(self):
        with TemporaryDirectory() as cwd:
            directory = Path(cwd)
            results = directory / "results.json"
            results.write_bytes(b"[]")
            manifest = directory / "build.json"
            info = dict(features=sorted(run.FULL_FEATURES), results_sha256=cases.digest("[]"))
            manifest.write_text(json.dumps(info))
            report.verify_build(directory)
            for feature in ("debug", "icu4x", "wasm-simd"):
                manifest.write_text(json.dumps(dict(info, features=sorted(run.FULL_FEATURES - {feature}))))
                with self.assertRaises(ValueError):
                    report.verify_build(directory)
            manifest.write_text(json.dumps(info))
            results.write_bytes(b"[{}]")
            with self.assertRaises(ValueError):
                report.verify_build(directory)

    def test_launch_requires_declared_option_and_exact_diagnostic(self):
        output = "<binary>: bad option: --expose-internals\n"
        flags = ["--expose-internals"]
        self.assertEqual(count(LAUNCH, output, 9, flags=flags)[1]["ignored"], 1)
        for code in (None, -9, 0, 1, 7):
            self.assertEqual(count(LAUNCH, output, code, flags=flags)[1]["failed"], 1)
        for extra in (dict(flags=[]), dict(flags=["--expose-internals-extra"]),
                      dict(flags=flags, truncated=True), dict(flags=flags, omitted_flags=["--experimental-quic"])):
            self.assertEqual(count(LAUNCH, output, 9, **extra)[1]["failed"], 1)
        for other in (output + "error\n", output.replace("expose-internals", "test")):
            self.assertEqual(count(LAUNCH, other, 9, flags=flags)[1]["failed"], 1)

    def test_same_title_separate_points_and_suite_rollup(self):
        kind, counts, ignored = count(RULE, TAP)
        self.assertEqual(kind, "TAP")
        self.assertEqual(counts, dict(passed=1, failed=1, ignored=1, skipped=1, todo=1, overlay=0))
        self.assertEqual([r["number"] for r in ignored], [1])
        self.assertEqual(count(RULE, TAP, overlays=[dict(test=dict(number=2))])[1]["overlay"], 1)
        for changed in (TAP.replace("private", "unexpected"), TAP.replace("1 - repeated", "1 - new"),
                        TAP.replace(FIRST, FIRST.replace("  ...", "  errors: 2\n  ...")),
                        "noise\n" + TAP, TAP + "other failure\n", TAP[:-30], TAP.replace("# cancelled 0", "# cancelled 1"),
                        TAP.replace("ok 3", "ok 4"), TAP.replace("# tests 5", "# tests 6")):
            self.assertEqual(count(RULE, changed)[2], [])
        for code in (0, -6, None, 9):
            self.assertEqual(count(RULE, TAP, code)[2], [])
        self.assertEqual(count(RULE, TAP, truncated=True)[2], [])

    def test_prefix_and_multiple_errors(self):
        prefix = "child diagnostic\n"
        rule = dict(RULE, prefixSha256=cases.digest(prefix))
        self.assertEqual(count(rule, prefix + TAP)[1]["ignored"], 1)
        self.assertEqual(count(rule, "different\n" + TAP)[2], [])
        multi = TAP.replace(SECOND, SECOND.replace("  ...", "  errors: 2\n  ..."))
        self.assertEqual(tap_failures(multi), {})
        self.assertEqual(count(RULE, multi)[1]["failed"], 1)
        self.assertEqual(count(RULE, multi)[1]["ignored"], 1)

    def test_script_does_not_hide_tap_or_another_diagnostic(self):
        rule = dict(file=FILE, category="V8-specific", rationale="V8 fixture", sha256=cases.digest("exact\n"))
        self.assertEqual(count(rule, "exact\n")[1]["ignored"], 1)
        for output in ("unexpected\n", "exact\nmore\n", TAP):
            self.assertFalse(count(rule, output)[2])

    def test_script_digest_tracks_the_build_version(self):
        original = "private API\nnanojs v1.2.3\n"
        with patch("run.NANOJS_VERSION", "1.2.3"):
            rule = dict(file=FILE, category="private API", rationale="Private fixture",
                        sha256=cases.digest(original))
        with patch("run.NANOJS_VERSION", "1.2.4"):
            updated = original.replace("1.2.3", "1.2.4")
            self.assertEqual(count(rule, updated)[1]["ignored"], 1)
            self.assertEqual(count(rule, original)[1]["failed"], 1)
            self.assertEqual(count(rule, updated + "extra\n")[1]["failed"], 1)

    def test_reject_broad_overlapping_or_unsupported_rules(self):
        for rules in ([LAUNCH, LAUNCH], [LAUNCH, RULE], [RULE, RULE], [RULE, LAUNCH],
                      [dict(RULE, file="parallel/test-*.js")], [dict(RULE, category="timeout")],
                      [dict(RULE, file="parallel/test-runner-mocking.js",
                            tests=[dict(RULE["tests"][0], number=22)])],
                      [dict(RULE, tests=[dict(RULE["tests"][0], number=0)])]):
            with self.assertRaises(ValueError):
                cases.load_ignores({"linux": rules})
