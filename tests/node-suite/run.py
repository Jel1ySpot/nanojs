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
import tomllib
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
NANOJS_VERSION = tomllib.loads((ROOT / "Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
OUT = ROOT / "target/node-suite"
WINDOWS = os.name == "nt"
BINARY = ROOT / ("target/release/nanojs.exe" if WINDOWS else "target/release/nanojs")
RESULT_DIR = OUT / "windows" if WINDOWS else OUT
FULL_FEATURES = {"async-io", "std-api", "winter-tc", "node", "wasm", "wasm-simd", "debug", "icu4x"}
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


def feature(path):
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


def group(path):
    # Keep subpath filters available while reporting each file under its parent.
    return feature(path).partition("/")[0]


def classify(status, log, *, windows=False):
    if windows and status is not None and (status < 0 or status >= 0x80000000):
        return "failed", f"Windows exit 0x{status & 0xffffffff:08X}"
    if status is None or status < 0:
        return "failed", "timeout" if status is None else f"signal {-status}"
    # A private dependency in one subtest cannot excuse a mixed suite failure.
    if re.search(r"(?m)^not ok \d+ |^# (?:fail|cancelled) [1-9]", log):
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
    fields = {"file", "platform", "category", "rationale", "verify"}
    if not isinstance(records, list):
        raise ValueError("overlay.json must contain a list")
    for rule in records:
        if not isinstance(rule, dict) or set(rule) not in (fields, fields | {"test"}):
            raise ValueError(f"Invalid overlay fields: {rule}")
        name, platform, check = rule["file"], rule["platform"], rule["verify"]
        test = rule.get("test")
        if "test" in rule and (
                not isinstance(test, dict) or set(test) != {"number", "name"}
                or type(test["number"]) is not int or test["number"] < 1
                or not isinstance(test["name"], str) or not test["name"].strip()
                or test["name"].splitlines() != [test["name"]]):
            raise ValueError(f"Invalid TAP test: {name}")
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
            rules = index.setdefault((target, name), [])
            if any(not test or "test" not in other or other["test"]["number"] == test["number"]
                   for other in rules):
                raise ValueError(f"Overlapping overlay: {name}")
            rules.append(rule)
    return index


OVERLAYS = load_overlays(json.loads((HERE / "overlay.json").read_text(encoding="utf-8")))


def normalize_output(output, cwd, binary=None):
    for value, token in ((binary, "<binary>"), (cwd, "<cwd>")):
        if value:
            escaped = str(value).replace("\\", "\\\\")
            paths = (escaped.replace("\\", "\\\\"), escaped, str(value), Path(value).as_posix())
            # Windows stack frames can use the filesystem's original path casing.
            for path in dict.fromkeys(paths):
                output = re.sub(re.escape(path), token, output, flags=re.I if WINDOWS else 0)
    # Only replace PID fields in structured diagnostics. Keep distinct children
    # distinct, including when a child also emits a warning.
    children = {}

    def child_id(match):
        index = children.setdefault(match[0], len(children) + 1)
        return f"<pid{index}>"

    output = re.sub(
        r"(?m)(?<=^\[process )[1-9]\d*(?=\]: (?:--- std(?:out|err) ---$|status = ))"
        r"|(?<=^  pid: )[1-9]\d*(?=,\n  output: \[\n)"
        r"|(?<=\(node:)[1-9]\d*(?=\) (?:\[\w+\] )?\w*Warning: )",
        child_id, output)
    # Embedded line offsets change when unrelated functions are edited.
    # Keep the upstream source location and every function and module name.
    return re.sub(r"((?:node|njs):internal/[\w./-]+\.js):\d+:\d+", r"\1", output)


# Exception footers and REPL greetings can be quoted inside child output.
VERSION_FIELD = re.compile(r"(?:\b|(?<=\\n))nanojs v([0-9][0-9A-Za-z.+-]*?)(?=\.?(?:\\+n|\n|\Z))")


def digest(text):
    # Keep the byte representation of the reviewed hashes across releases.
    # Check every version first so a stale binary cannot match the baseline.
    if any(m[1] != NANOJS_VERSION for m in VERSION_FIELD.finditer(text)):
        return None
    canonical = VERSION_FIELD.sub("nanojs v0.1.0", text)
    return hashlib.sha256(canonical.encode()).hexdigest()


def matches_output(rule, status, output):
    check = rule["verify"]
    return (status == check["exit"]
            and all(s.replace("<nanojs-version>", NANOJS_VERSION) in output for s in check["contains"])
            and digest(output) in output_digests(check["sha256"]))


def verify_overlay(rule, status, output):
    return ("test" not in rule and "TAP version " not in output
            and classify(status, output) == ("failed", f"exit {status}")
            and matches_output(rule, status, output))


TAP_HEADER = "TAP version 13\n"
TAP_FOOTER = re.compile(
    r"(?m)^1\.\.(\d+)\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n"
    r"# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n"
    r"# duration_ms \d+\.\d+\n")
TAP_POINT = re.compile(r"(?m)^(not ok|ok) (\d+) - (.*)\n")


def tap_failures(output, *, for_cases=False):
    """Read only the complete, flat TAP emitted by nanojs's node:test reporter."""
    footer = TAP_FOOTER.search(output)
    if not footer or footer.end() != len(output) or not output.startswith(TAP_HEADER):
        return {}
    plan, tests, suites, passed, failed, cancelled, skipped, todo = map(int, footer.groups())
    if cancelled or not failed or plan != tests + suites or tests != passed + failed + skipped + todo:
        return {}
    body = output[len(TAP_HEADER):footer.start()]
    points = list(TAP_POINT.finditer(body))
    if len(points) != plan or not points or points[0].start():
        return {}
    failures = {}
    rollups = skips = todos = 0
    for i, point in enumerate(points):
        if point[2] != str(i + 1) or (not point[3] and not for_cases):
            return {}
        end = points[i + 1].start() if i + 1 < plan else len(body)
        detail = body[point.end():end]
        if point[1] == "ok":
            if point[3].endswith(" # SKIP") and not detail:
                skips += 1
            elif point[3].endswith(" # TODO") and not detail:
                todos += 1
            elif not re.fullmatch(r"  ---\n  duration_ms: \d+\.\d+\n  \.\.\.\n", detail):
                return {}
        elif not detail:
            # Failed suites follow their children and have no diagnostic block.
            if not failures:
                return {}
            rollups += 1
        elif re.fullmatch(r'  ---\n  message: .+\n(?:  code: .+\n)?  stack: \|-\n'
                          r'(?:    .*\n)+(?:  errors: (?:[2-9]|[1-9]\d+)\n)?  \.\.\.\n', detail):
            # The reporter prints only the first error. Never match these blocks.
            if "\n  errors: " in detail and not for_cases:
                return {}
            failures[i + 1, point[3]] = body[point.start():end]
        else:
            return {}
    if rollups > suites or len(failures) != failed or (skips, todos) != (skipped, todo):
        return {}
    return failures


def match_overlays(rules, status, output):
    """Return verified rules and whether they account for every failure."""
    if status != 1 or not rules:
        return [], False
    if "test" not in rules[0]:
        return (rules, True) if verify_overlay(rules[0], status, output) else ([], False)
    failures = tap_failures(output)
    matches = []
    for rule in rules:
        test = rule["test"]
        block = failures.get((test["number"], test["name"]))
        if block and matches_output(rule, status, block):
            matches.append(rule)
    return matches, bool(matches) and len(matches) == len(failures)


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
        limit = 65536
        raw = log.read(limit + 1)
        output = raw[:limit].decode(errors="replace").replace("\r\n", "\n")
        if not WINDOWS and len(raw) > limit and TAP_HEADER.encode() in raw:
            # Extra evidence for the independent case audit only. File scoring
            # and overlay verification always see the original 64 KiB window.
            case_limit = 1024 * 1024
            extended = raw + log.read(case_limit + 1 - len(raw))
            if len(extended) <= case_limit:
                text = extended.decode(errors="replace").replace("\r\n", "\n")
                result["case_output"] = normalize_output(text, cwd, binary)
    state, reason = classify(status, output, windows=WINDOWS)
    if state == "passed" and enabled != flags:
        state, reason = "failed", "unsupported flag: --experimental-quic"
    if state == "failed" or not WINDOWS:
        result["exit"] = status
    if not WINDOWS and status == 9:
        result["flags"] = flags
    if state == "failed" or (not WINDOWS and TAP_HEADER in output):
        rules = OVERLAYS.get(("windows" if WINDOWS else "linux", result["file"]))
        normalized = normalize_output(output, cwd, binary)
        result["output"] = output if WINDOWS else normalized
        if len(raw) > limit:
            result["truncated"] = True
        if enabled != flags:
            result["omitted_flags"] = [flag for flag in flags if flag not in enabled]
        if state == "failed" and rules and len(raw) <= limit and enabled == flags:
            matches, covered = match_overlays(rules, status, normalized)
            if matches:
                result.update(overlays=matches, output=normalized)
            if covered:
                state, reason = "overlay", "verified divergence"
    return dict(result, status=state, reason=reason)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("filter", nargs="?", help="module name or test filename substring")
    parser.add_argument("--check", type=Path, metavar="BINARY",
                        help="test this binary and exit nonzero on failures, keeping reports intact")
    parser.add_argument("--results-dir", type=Path,
                        help="output directory for a full run, including Windows checkpoints")
    args = parser.parse_args()
    binary = (args.check or BINARY).resolve(strict=True)
    runner = partial(run, binary=binary)
    output = args.results_dir if args.check else args.results_dir or RESULT_DIR
    if args.filter:
        output = None
    if output:
        output.mkdir(parents=True, exist_ok=True)
    if output and not args.check:
        build = json.loads(subprocess.check_output([binary, "--compiler-info"]))
        if not FULL_FEATURES.issubset(build["features"]):
            parser.error("build the report binary with cargo build --release --locked --features full")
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
                files = [p for p in files if args.filter in (group(p), feature(p))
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
        raw = (json.dumps(results, indent=2) + "\n").encode()
        (output / "results.json").write_bytes(raw)
    if output and not args.check:
        build["results_sha256"] = hashlib.sha256(raw).hexdigest()
        (output / "build.json").write_text(json.dumps(build, indent=2) + "\n", encoding="utf-8")
    if args.check:
        failures = [row for row in results if row["status"] == "failed"]
        print(json.dumps(failures, indent=2))
        passed = sum(row["status"] == "passed" for row in results)
        skipped = sum(row["status"] == "skipped" for row in results)
        matched = sum(row["status"] == "overlay" for row in results)
        cases = sum(len(row.get("overlays", [])) for row in results)
        print(f"{len(results)} files, {passed} passed, {len(failures)} failed, {skipped} skipped, "
              f"{matched} overlay files ({cases} verified matches across all files)")
        raise SystemExit(int(bool(failures) or not passed))
    if args.filter:
        print(json.dumps(results, indent=2))
        raise SystemExit(int(any(r["status"] == "failed" for r in results)))


if __name__ == "__main__":
    main()
