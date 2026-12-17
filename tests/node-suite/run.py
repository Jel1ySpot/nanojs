"""Run upstream Node tests in isolated processes on Linux or Windows."""
import argparse
import hashlib
import threading
import shutil
from contextlib import contextmanager, nullcontext
import json
import os
import re
import shlex
import signal
import subprocess
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUT = ROOT / "target/node-suite"
WINDOWS = os.name == "nt"
BINARY = ROOT / ("target/release/nanojs.exe" if WINDOWS else "target/release/nanojs")
RESULT_DIR = OUT / "windows" if WINDOWS else OUT
ARCHIVES = {
    "test.tar.xz": (HERE / "test.tar.xz.sha256").read_text(encoding="ascii").strip(),
    "support.tar.xz": "da6c26bbde3577f782646713bd0b2e6f858203ed13bee18be31bc5cb20f25bb2",
}
SUPPORT = ("CHANGELOG.md", "benchmark", "deps", "doc", "src", "tools")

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


IMPORT = r'''\b(?:require\s*\(\s*|from\s*|import\s*\(?\s*)['"](?:node:)?'''
V8_FLAGS = (
    r"expose-gc|expose-externalize-string|(?:max|min|initial)-(?:old-space|semi-space|heap)-size|gc-interval|"
    r"stress-compaction|trace-gc|heapsnapshot-near-heap-limit|stack-size|predictable-gc-schedule|"
    r"turbo-fast-api-calls|(?:build-|no-node-)snapshot|snapshot-blob|prof|(?:cpu|heap)-prof|"
    r"jitless|(?:harmony|v8)-\w+(?:-\w+)*|verify-heap|allow-natives-syntax|disable-wasm-trap-handler|"
    r"enable-sharedarraybuffer-per-context|inspect(?:-brk|-wait|-port)?|trace-events-enabled|trace-event-(?:categories|file-pattern)"
).replace("-", "[-_]")
EXCLUSIONS = {
    "private API": re.compile(
        r"--expose[-_]internals\b|\binternalBinding\s*\(|\bprocess\.(?:binding|moduleLoadList|_getActiveHandles|_getActiveRequests|_linkedBinding|_rawDebug|_tickCallback|_fatalException)\b|"
        + IMPORT + r"internal/"),
    "V8-specific": re.compile(
        rf'''--(?:{V8_FLAGS})(?![\w-])|{IMPORT}(?:inspector(?:/promises)?|trace_events)['"]|'''
        rf'''{IMPORT}\.\./common/(?:snapshot|heap)(?:\.js)?['"]|'''
        rf'''(?:\bv8|{IMPORT}v8['"]\s*\))\.(?:startupSnapshot|writeHeapSnapshot|getHeapSnapshot|'''
        r"startCpuProfile|stopCpuProfile|getHeapSpaceStatistics|setFlagsFromString|GCProfiler)\b|"
        rf'''{IMPORT}worker_threads['"][\s\S]*?\.(?:startCpuProfile|startHeapProfile)\s*\('''),
    "legacy API": re.compile(
        r"""['"](?:DeprecationWarning|DEP\d{4})['"]|--(?:pending|throw|trace|no)-deprecation\b|"""
        r"""\bnode-gyp (?:build|rebuild|configure)|['"]binding\.gyp['"]|"""
        rf'''{IMPORT}(?:\.\./)+addons/|'''
        rf'''{IMPORT}(?:_stream_\w+|_http_\w+|sys|domain|constants)['"]|'''
        r"\bSlowBuffer\b|\bassert\.CallTracker\b|\bServerResponse\.prototype\.writeHeader\b|"
        r'''\bassert\.fail\(\s*(?:'[^'\n]*'|"[^"\n]*"|[\w.]+)\s*,'''),
}


def exclusion(source):
    code = re.sub(r'''(?m)('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|//(?!\s*Flags:).*|/\*[\s\S]*?\*/''',
                  lambda match: match[1] or " ", source)
    return next((reason for reason, pattern in EXCLUSIONS.items()
                 if pattern.search(code)), None)


def classify(status, log, *, windows=False):
    if windows and status is not None and (status < 0 or status >= 0x80000000):
        return "failed", f"Windows exit 0x{status & 0xffffffff:08X}"
    if status is None or status < 0:
        return "failed", "timeout" if status is None else f"signal {-status}"
    # A private dependency in one subtest cannot excuse a mixed suite failure.
    if re.search(r"(?m)^not ok \d+ |^# fail [1-9]", log):
        return "failed", "TAP failure"
    skip = re.search(r"(?im)^1\.\.0\s+#\s*skip.*", log)
    if status == 0:
        if skip or re.search(r"(?m)^# pass 0\n# fail 0\n# cancelled 0\n# skipped [1-9]", log):
            return "skipped", skip[0] if skip else "all skipped"
        return "passed", ""
    return "failed", f"exit {status}"


CATEGORIES = {"honest-metadata", "engine-difference", "platform-semantics", "upstream-assumption"}


def output_digests(value):
    return value if isinstance(value, list) else [value]


def valid_digests(value):
    digests = output_digests(value)
    return (bool(digests)
            and all(isinstance(d, str) and re.fullmatch("[0-9a-f]{64}", d) for d in digests)
            and len(set(digests)) == len(digests))


def load_overlays(records):
    index = {}
    if not isinstance(records, list):
        raise ValueError("overlay.json must contain a list")
    for rule in records:
        if not isinstance(rule, dict) or set(rule) != {"file", "platform", "category", "rationale", "verify"}:
            raise ValueError(f"Invalid overlay fields: {rule}")
        name, platform, check = rule["file"], rule["platform"], rule["verify"]
        if (not isinstance(name, str) or not re.fullmatch(
                r"(parallel|sequential|wasi|wasm-allocation)/test-[\w.-]+\.[cm]?js", name)
                or platform not in ("all", "windows", "linux")
                or not isinstance(rule["category"], str) or rule["category"] not in CATEGORIES
                or not isinstance(rule["rationale"], str) or not rule["rationale"].strip()
                or not isinstance(check, dict) or set(check) != {"exit", "contains", "sha256"}
                or type(check["exit"]) is not int or check["exit"] != 1
                or not isinstance(check["contains"], list) or not check["contains"]
                or not all(isinstance(s, str) and s.strip() for s in check["contains"])
                or not valid_digests(check["sha256"])):
            raise ValueError(f"Invalid overlay: {name}")
        for target in (("windows", "linux") if platform == "all" else (platform,)):
            if (target, name) in index:
                raise ValueError(f"Overlapping overlay: {name}")
            index[target, name] = rule
    return index


OVERLAYS = load_overlays(json.loads((HERE / "overlay.json").read_text(encoding="utf-8")))


def normalize_output(output, cwd):
    for path in (str(cwd).replace("\\", "\\\\"), str(cwd), Path(cwd).as_posix()):
        output = output.replace(path, "<cwd>")
    # Embedded line offsets change when unrelated functions are edited.
    # Keep the upstream source location and every function and module name.
    return re.sub(r"((?:node|njs):internal/[\w./-]+\.js):\d+:\d+", r"\1", output)


def verify_overlay(rule, status, output):
    check = rule["verify"]
    return (status == check["exit"]
            and classify(status, output) == ("failed", f"exit {status}")
            and all(s in output for s in check["contains"])
            and hashlib.sha256(output.encode()).hexdigest() in output_digests(check["sha256"]))


_local = threading.local()


@contextmanager
def checkout(path):
    # Keep the real script path below cwd, including after realpath().
    root = path.parents[2]
    if getattr(_local, "suite", None) != path.parent:
        _local.suite = path.parent
        _local.cache = Path(tempfile.mkdtemp(dir=root)) / "test"
        _local.cache.mkdir()
        for child in path.parents[1].iterdir():
            if child == path.parent or child.name in ("common", "fixtures"):
                shutil.copytree(child, _local.cache / child.name, symlinks=True, copy_function=os.link)
            else:
                (_local.cache / child.name).symlink_to(child)
    with tempfile.TemporaryDirectory(dir=root) as cwd:
        tree = Path(cwd) / "test"
        for name in SUPPORT:
            if (root / name).exists():
                (Path(cwd) / name).symlink_to(root / name)
        _local.cache.rename(tree)
        try:
            yield cwd, tree / path.parent.name / path.name
        finally:
            tree.rename(_local.cache)


def address_space_limit(source):
    directive = re.search(r"(?m)^// RLIMIT_AS: ([0-9]+)[ \t]*$", source)
    return int(directive[1]) if directive else 1 << 30


def execute(command, cwd, env, log, memory):
    if WINDOWS:
        import windows
        return windows.execute(command, cwd, env, log, memory)
    command = ["prlimit", "--core=0", f"--as={memory}", "--fsize=2147483648", "--", *command]
    with subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True,
                          stdin=subprocess.DEVNULL, stdout=log, stderr=log) as proc:
        try:
            return proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            return None
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def run(path, binary=BINARY):
    source = path.read_text(encoding="utf-8")
    result = {"file": f"{path.parent.name}/{path.name}", "module": group(path)}
    reason = exclusion(source)
    if reason:
        return dict(result, status="ignored", reason=reason)
    if WINDOWS:
        import windows
        directory = windows.checkout(path, [ROOT / "vendor/node" / name for name in ARCHIVES])
        try:
            return run_in_checkout(directory, binary, result, source)
        except windows.JobTerminationTimeout as error:
            return dict(result, status="failed", reason="timeout", exit=None, output=str(error))
    return run_in_checkout(checkout(path), binary, result, source)


def run_in_checkout(directory, binary, result, source):
    with directory as (cwd, path), tempfile.TemporaryFile() as log:
        (Path(cwd) / "lib").mkdir()
        env = dict(PATH=os.environ["PATH"], HOME=cwd, TMPDIR=cwd,
                   NODE_SKIP_FLAG_CHECK="1", LANG="C.UTF-8",
                   MALLOC_ARENA_MAX="2")
        for values in re.findall(r"(?m)^// Env: (.+)", source):
            env.update(pair.split("=", 1) for pair in values.split())
        env["TEST_PARALLEL"] = "1" if path.parent.name in ("parallel", "wasi") else "0"
        flags = [flag for line in re.findall(r"(?m)^// Flags: (.+)", source)
                 for flag in shlex.split(line)]
        # Let upstream's hasQuic guard run on builds without QUIC support.
        enabled = [flag for flag in flags if flag != "--experimental-quic"]
        status = execute([binary, *enabled, path], cwd, env, log, address_space_limit(source))
        log.seek(0)
        limit = 65536 if WINDOWS else 16384
        raw = log.read(limit + 1)
        output = raw[:limit].decode(errors="replace").replace("\r\n", "\n")
    state, reason = classify(status, output, windows=WINDOWS)
    if state == "passed" and enabled != flags:
        state, reason = "failed", "unsupported flag: --experimental-quic"
    if state == "failed":
        rule = OVERLAYS.get(("windows" if WINDOWS else "linux", result["file"]))
        result["exit"] = status
        result["output"] = output
        if rule and len(raw) <= limit and enabled == flags:
            normalized = normalize_output(output, cwd)
            if verify_overlay(rule, status, normalized):
                state, reason = "overlay", rule["rationale"]
                result.update(rule, output=normalized)
    return dict(result, status=state, reason=reason)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("filter", nargs="?", help="module name or test filename substring")
    parser.add_argument("--check", type=Path, metavar="BINARY",
                        help="test this binary and exit nonzero on failures, keeping reports intact")
    parser.add_argument("--results-dir", type=Path,
                        help="output directory for a full run, including Windows checkpoints")
    args = parser.parse_args()
    runner = partial(run, binary=(args.check or BINARY).resolve(strict=True))
    output = args.results_dir if args.check else args.results_dir or RESULT_DIR
    if args.filter:
        output = None
    if output:
        output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        for name, digest in ARCHIVES.items():
            bundle = ROOT / "vendor/node" / name
            with bundle.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                    raise ValueError(f"Unexpected Node.js archive: {name}")
            if WINDOWS:
                import windows
                windows.extract(bundle, work)
            else:
                with tarfile.open(bundle) as archive:
                    archive.extractall(work, filter="data")
        results = []
        progress = output / "progress.jsonl" if WINDOWS and output else None
        if progress:
            progress.write_text("", encoding="utf-8")
        for suite, jobs in [("parallel", 8), ("sequential", 1), ("wasi", 1), ("wasm-allocation", 1)]:
            files = sorted((Path(work) / "test" / suite).glob("test-*.*js"))
            if not files:
                raise RuntimeError(f"empty suite: {suite}")
            if args.filter:
                files = [p for p in files if args.filter == group(p)
                         or args.filter in p.name and args.filter.startswith("test-")]
            # Reuse one checkout across all sequential suites on Windows.
            with (nullcontext() if WINDOWS and jobs == 1 else ThreadPoolExecutor(jobs)) as pool:
                rows = pool.map(runner, files) if pool else map(runner, files)
                for index, row in enumerate(rows):
                    results.append(row)
                    if progress:
                        with progress.open("a", encoding="utf-8") as stream:
                            stream.write(json.dumps(row) + "\n")
                    if not args.filter and index % 250 == 0:
                        print(suite, index, len(files), flush=True)
    if not results:
        parser.error("no matching tests")
    if not args.filter:
        unknown = {name for _, name in OVERLAYS} - {r["file"] for r in results if "file" in r}
        if unknown and ARCHIVES:
            raise ValueError(f"Overlays outside the vendored suite: {sorted(unknown)}")
    if output:
        (output / "results.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    if args.check:
        failures = [row for row in results if row["status"] == "failed"]
        print(json.dumps(failures, indent=2))
        passed = sum(row["status"] == "passed" for row in results)
        matched = sum(row["status"] == "overlay" for row in results)
        print(f"{len(results)} files, {passed} passed, {len(failures)} failed, {matched} overlay")
        raise SystemExit(int(bool(failures) or not passed))
    if args.filter:
        print(json.dumps(results, indent=2))
        raise SystemExit(int(any(r["status"] == "failed" for r in results)))


if __name__ == "__main__":
    main()
