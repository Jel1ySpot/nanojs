"""Run upstream Node tests in isolated processes on Linux."""
import argparse
import hashlib
import json
import os
import re
import signal
import subprocess
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUT = ROOT / "target/node-suite"
BINARY = ROOT / "target/release/nanojs"

IGNORE = json.loads((HERE / "ignore.json").read_text())

# Prefer the longest feature prefix, e.g. async-hooks before async.
GROUPS = """
assert async-hooks buffer child-process cluster console constants crypto dgram
diagnostics-channel dns domain events fs http http2 https inspector module net
os path perf-hooks process querystring quic readline repl sqlite stream
string-decoder test timers tls trace-events tty url util v8 vm wasi wasm worker-threads zlib
"""
PREFIX = {name: name.replace("-", "_") for name in GROUPS.split()}
PREFIX.update({
    "event": "events", "whatwg-events": "events", "async-wrap": "async_hooks",
    "diagnostic-channel": "diagnostics_channel", "compile-cache": "module",
    "fastutf8stream": "fs", "filehandle": "fs", "permission": "process",
    "webstream": "stream/web", "whatwg-webstreams": "stream/web",
    "whatwg-transformstream": "stream/web", "whatwg-writablestream": "stream/web",
    "whatwg-readablestream": "stream/web", "whatwg-readablebytestream": "stream/web",
    "whatwg-encoding": "util", "readable": "stream", "stream-iter": "stream/iter",
    "worker": "worker_threads", "runner": "test", "require": "module",
    "esm": "module", "cjs": "module", "async-local-storage": "async_hooks",
    "async-resource": "async_hooks", "performance": "perf_hooks",
    "stream2": "stream", "stream3": "stream", "webstreams": "stream/web",
    "whatwg-url": "url", "webcrypto": "crypto", "next-tick": "process",
    "stdin": "process", "stdout": "process", "stderr": "process",
    "eventtarget": "events", "debugger": "inspector",
})


def group(path):
    if path.parent.name == "wasi":
        return "wasi"
    if "wasm" in path.stem.split("-"):
        return "wasm"
    parts = path.stem.removeprefix("test-").split("-")
    while parts:
        key = "-".join(parts)
        if key in PREFIX:
            return PREFIX[key]
        parts.pop()
    return "other"


EXCLUSIONS = {
    "private API": r"""--expose[-_]internals|(?:require\s*\(\s*|from\s*|import\s*\(?\s*)['"](?:node:)?internal/|\binternalBinding\s*\(|\bprocess\.(?:binding|moduleLoadList|_linkedBinding|_[a-zA-Z]\w*)\b""",
    "V8 memory flag": r"--(?:expose[-_]gc|(?:max|min|initial)[-_](?:old[-_]space|semi[-_]space|heap)[-_]size|gc[-_]interval|stress[-_]compaction|trace[-_]gc|heapsnapshot[-_]near[-_]heap[-_]limit|stack[-_]size)\b",
    "node-gyp": r"\bnode-gyp (?:build|rebuild|configure)|binding\.gyp|/addons/",
    "deprecation": r"\bDeprecationWarning\b|\bDEP\d{4}\b|--(?:pending|throw|trace|no)-deprecation",
}


def exclusion(source):
    code = re.sub(r"(?m)^\s*//(?!\s*Flags:).*", "", source)
    return next((reason for reason, pattern in EXCLUSIONS.items()
                 if re.search(pattern, code)), None)


def classify(status, log, path, source):
    if status is None or status < 0:
        return "failed", "timeout" if status is None else f"signal {-status}"
    skip = re.search(r"(?im)^1\.\.0\s+#\s*skip.*", log)
    if status == 0:
        if re.search(r"(?m)^not ok \d+ |^# fail [1-9]", log):
            return "failed", "TAP failure"
        if skip or re.search(r"(?m)^# pass 0\n# fail 0\n# cancelled 0\n# skipped [1-9]", log):
            return "skipped", skip[0] if skip else "all skipped"
        return "passed", ""
    if re.search(r"""Cannot find module ['"](?:node:)?internal/""", log):
        return "ignored", "private API"
    if ("at validateExpected (njs:internal/node/assert.js:" in log and
            re.search(r'The error (?:property "message"|message ".*") does not match', log)):
        return "ignored", "error wording"
    # Only a comparison of the message itself qualifies. Other fields, including
    # error codes and exception types, are behavioral failures.
    if re.search(r"at (?:strictEqual|match) \(njs:internal/node/assert\.js:", log):
        frame = re.search(re.escape(str(path)) + r":(\d+):", log)
        if frame:
            line = source.splitlines()[int(frame[1]) - 1]
            if re.search(r"assert\.(?:strictEqual|match)\(\w+\.message,", line):
                return "ignored", "error wording"
    return "failed", f"exit {status}"


def run(path):
    source = path.read_text()
    result = {"file": f"{path.parent.name}/{path.name}", "module": group(path)}
    reason = IGNORE.get(result["file"]) or exclusion(source)
    if reason:
        return dict(result, status="ignored", reason=reason)
    with tempfile.TemporaryDirectory(dir=path.parents[2]) as cwd, tempfile.TemporaryFile() as log:
        env = dict(PATH=os.environ["PATH"], HOME=cwd, TMPDIR=cwd, NODE_TEST_DIR=cwd,
                   NODE_TEST_KNOWN_GLOBALS="0", NODE_SKIP_FLAG_CHECK="1", LANG="C.UTF-8")
        for values in re.findall(r"(?m)^// Env: (.+)", source):
            env.update(pair.split("=", 1) for pair in values.split())
        command = ["prlimit", "--core=0", "--as=1073741824", "--fsize=16777216",
                   "--", BINARY, path]
        with subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True,
                              stdin=subprocess.DEVNULL, stdout=log, stderr=log) as proc:
            try:
                status = proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                status = None
            finally:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        log.seek(0)
        output = log.read(16384).decode(errors="replace")
    state, reason = classify(status, output, path, source)
    # nanojs has no Node CLI flag parser. Never credit a pass that requires flags.
    flags = re.search(r"(?m)^// Flags: (.+)", source)
    if state == "passed" and flags:
        state, reason = "failed", "unsupported flags: " + flags[1]
    if state == "failed":
        result["output"] = output[:2000]
    return dict(result, status=state, reason=reason)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("filter", nargs="?", help="module name or test filename substring")
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        bundle = ROOT / "vendor/node/test.tar.xz"
        if hashlib.sha256(bundle.read_bytes()).hexdigest() != (
            "dba35f9d7369b44b5cdb3698445ed2bda93ad560badf91b827184600f11a4748"
        ):
            raise ValueError("Unexpected Node.js test archive")
        with tarfile.open(bundle) as archive:
            archive.extractall(work, filter="data")
        results = []
        for suite, jobs in [("parallel", 8), ("sequential", 1), ("wasi", 1), ("wasm-allocation", 1)]:
            files = sorted((Path(work) / "test" / suite).glob("test-*.*js"))
            if not files:
                raise RuntimeError(f"empty suite: {suite}")
            if args.filter:
                files = [p for p in files if args.filter == group(p)
                         or args.filter in p.name and args.filter.startswith("test-")]
            with ThreadPoolExecutor(jobs) as pool:
                for index, row in enumerate(pool.map(run, files)):
                    results.append(row)
                    if not args.filter and index % 250 == 0:
                        print(suite, index, len(files), flush=True)
    if args.filter:
        if not results:
            parser.error("no matching tests")
        print(json.dumps(results, indent=2))
        raise SystemExit(int(any(r["status"] == "failed" for r in results)))
    if IGNORE.keys() - {r["file"] for r in results}:
        raise ValueError("Stale test in ignore.json")
    (OUT / "results.json").write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    main()
