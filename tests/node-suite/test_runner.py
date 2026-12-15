import unittest
from pathlib import Path

from report import render, summarize
from run import classify, exclusion, group


class SuiteTests(unittest.TestCase):
    def test_modules(self):
        for filename, module in [
            ("test-http2-server.js", "http2"),
            ("test-child-process-fork.js", "child_process"),
            ("test-event-emitter-once.js", "events"),
            ("test-stream-iter-map.mjs", "stream/iter"),
            ("test-pathological.js", "other"),
            ("wasi/test-return-on-exit.js", "wasi"),
            ("test-worker-message-port-wasm-module.js", "wasm"),
        ]:
            self.assertEqual(group(Path(filename)), module)

    def test_exclusions(self):
        for source, reason in [
            ("require('internal/test/binding')", "private API"),
            ("import x from 'node:internal/fs/utils'", "private API"),
            ("process.binding('fs')", "private API"),
            ("// Flags: --max-old-space-size=64", "V8-specific"),
            ("// Flags: --expose_gc", "V8-specific"),
            ("// Flags: --harmony-shadow-realm", "V8-specific"),
            ("// Flags: --turbo-fast-api-calls", "V8-specific"),
            ("// Flags: --inspect=0", "V8-specific"),
            ("require('node:v8').writeHeapSnapshot()", "V8-specific"),
            ("import('node:inspector/promises')", "V8-specific"),
            ("require('trace_events')", "V8-specific"),
            ("require('../addons/sample/build/Release/binding')", "legacy API"),
            ("common.expectWarning('DeprecationWarning', 'x')", "legacy API"),
            ("require('node:_stream_readable')", "legacy API"),
            ("require('domain')", "legacy API"),
            ("assert.fail(1, 2)", "legacy API"),
            ("assert.fail('one, two')", None),
            ("assert.fail('bad') // SlowBuffer", None),
            ("/* require('sys') */ require('fs').constants", None),
            ("require('node:v8').serialize({})", None),
            ("// Flags: --experimental-stream-iter", None),
            ("// Flags: --permission --allow-inspector", None),
            ("// process.binding('fs')\nrequire('fs')", None),
            ("require('node:v8')", None),
            ("assert.throws(fn, { message: /bad/ })", None),
            ("process.emitWarning('bad')", None),
        ]:
            self.assertEqual(exclusion(source), reason, source)

    def test_result(self):
        frame = "\n    at validateExpected (njs:internal/node/assert.js:29:1)"
        for code, log, expected in [
            (0, "", "passed"),
            (0, "1..0 # Skipped: missing crypto", "skipped"),
            (0, "not ok 1 - failed", "failed"),
            (1, "1..0 # Skipped: missing crypto", "failed"),
            (1, 'The error property "message" does not match' + frame, "failed"),
            (1, 'The error property "code" does not match' + frame, "failed"),
            (1, "at strictEqual (njs:internal/node/assert.js:1)\nat /case.js:1:1", "failed"),
            (1, "Missing expected exception." + frame, "failed"),
            (None, "1..0 # Skipped", "failed"),
            (-9, "Cannot find module 'internal/test/binding'", "failed"),
        ]:
            self.assertEqual(classify(code, log)[0], expected, log)

    def test_report(self):
        rows = [dict(file=str(i), module="fs", status="skipped") for i in range(4910)]
        rows[0].update(status="passed")
        rows[1].update(status="failed")
        rows[2].update(status="ignored", reason="private API")
        rows[3].update(module="tls")
        summary = summarize(rows)
        self.assertEqual(summary["results"][0]["rate"], "50.0%")
        self.assertEqual(summary["results"][2]["rate"], "—")
        report = render(summary)
        self.assertIn("| **Total** | 1 | 1 | 1 | 4907 | 50.0% |", report)
        self.assertIn("| `tls` | 0 | 0 | 0 | 1 | — |", report)
        with self.assertRaises(ValueError):
            summarize(rows[:-1])
        with self.assertRaises(ValueError):
            summarize(rows + rows[:1])
