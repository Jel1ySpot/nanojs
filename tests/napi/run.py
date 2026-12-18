"""Compile native addons against the public ABI and run Node 24.24.0 tests."""
import argparse
import ast
import hashlib
import os
import json
import shlex
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[2]
WORK = ROOT / "target" / "napi-tests"
INCLUDE = ROOT / "src/native/napi/include"
HEADERS = Path(os.getenv("NODE_INCLUDE_DIR", ROOT / "target/napi/node-v24.24.0/include/node")).resolve()
EXCLUDED = {"node-api/" + name for name in (
    "test_uv_loop", "test_uv_threadpool_size", "test_sea_addon", "test_module_version_mismatch")}
WIN = os.name == "nt"


def build(binary, path, sources, defines):
    path.parent.mkdir(parents=True, exist_ok=True)
    cpp = any(s.endswith(".cc") for s in sources)
    if WIN:
        lib = binary.with_suffix(".lib")
        if not lib.exists():
            lib = binary.parent / "deps" / lib.name
        command = [os.getenv("CC", "clang-cl"), "/nologo", "/LD", "/MD", "/DBUILDING_NODE_EXTENSION",
                   f"/I{INCLUDE}", f"/I{HEADERS}", *(["/std:c++20", "/EHsc"] if cpp else []), *[f"/D{x}" for x in defines], *sources, str(lib),
                   "/link", f"/OUT:{path}"]
    else:
        link = ["-bundle", "-undefined", "dynamic_lookup"] if sys.platform == "darwin" else ["-shared"]
        command = [os.getenv("CXX", "c++") if cpp else os.getenv("CC", "cc"),
                   *(["-std=c++20"] if cpp else []), "-fPIC", *link, f"-I{INCLUDE}", f"-I{HEADERS}",
                   *[f"-D{x}" for x in defines], *sources, "-o", str(path)]
    result = subprocess.run(command, cwd=path.parent, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if result.returncode:
        raise RuntimeError(result.stdout.decode(errors="replace"))


def registration(binary):
    build(binary, WORK / "abi.node", [str(ROOT / "tests/napi/abi.c")], [])
    output = subprocess.check_output([binary, "-e", "require('./abi.node')"], cwd=WORK, timeout=30)
    if output.strip() != b"closed":
        raise RuntimeError(f"Unexpected async close output {output!r}")
    for kind in ["versioned", "unversioned", "legacy"]:
        build(binary, WORK / f"{kind}.node", [str(ROOT / "tests/napi/registration.c")], [kind.upper()])
    source = """
        const assert = require('node:assert/strict');
        assert.equal(process.versions.napi, '10');
        assert.equal(process.config.variables.napi_build_version, process.versions.napi);
        for (const name of ['./versioned', './unversioned', './legacy']) {
            assert.equal(require(name), 42);
            const id = require.resolve(name);
            assert.equal(require.cache[id].loaded, true);
            delete require.cache[id];
            assert.equal(require(name), 42);
            const module = {exports: {}};
            process.dlopen(module, id);
            assert.equal(module.exports, 42);
        }
    """
    subprocess.run([binary, "-e", source], cwd=WORK, check=True)
    for flag, code in [("--no-addons", "ERR_DLOPEN_DISABLED"), ("--permission", "ERR_ACCESS_DENIED")]:
        subprocess.run([binary, flag, "-e", "require('assert').throws(() => "
                        "process.dlopen({exports:{}}, './versioned.node'), {code:'" + code + "'})"],
                       cwd=WORK, check=True)


# The engine-specific GC tuning switches have no equivalent in QuickJS.
V8_FLAGS = {"--gc-interval=100", "--gc-global", "--no-concurrent-array-buffer-sweeping"}


def compile_case(binary, folder):
    config = ast.literal_eval((folder / "binding.gyp").read_text())
    for target in config["targets"]:
        name = target["target_name"]
        build(binary, folder / "build/Release" / (name + ".node"),
              [str(folder / s) for s in target["sources"] if s.endswith((".c", ".cc"))],
              [*target.get("defines", []), "NODE_GYP_MODULE_NAME=" + name])


def run_file(binary, path):
    flags = []
    for line in path.read_text(encoding="utf8").splitlines():
        if line.startswith("// Flags:"):
            flags.extend(shlex.split(line.partition(":")[2]))
    name = path.relative_to(WORK / "test").as_posix()
    args = [binary, *(f for f in flags if f not in V8_FLAGS), path]
    try:
        proc = subprocess.run(args, cwd=WORK, timeout=90, env=dict(os.environ, NODE_SKIP_FLAG_CHECK="1"), stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT)
        code = proc.returncode
        output = proc.stdout
    except subprocess.TimeoutExpired as error:
        code, output = None, error.stdout or b""
    text = output.decode(errors="replace").replace("\r\n", "\n")
    text = normalize_output(text, WORK, binary)
    status, reason = classify(code, text, windows=WIN)
    if code is not None and (code < 0 or code in (132, 133, 134, 139) or WIN and code >= 0x80000000):
        status = "crashed"
    if "JS_FreeRuntime" in text and ("Assertion" in text or "assertion" in text):
        status, reason = "crashed", "QuickJS runtime teardown assertion"
    if code is None:
        status = "timeout"
    rules = [r for r in OVERLAYS if r["file"] == name and r["platform"] == PLATFORM]
    if status == "failed" and any(verify_overlay(rule, code, text) for rule in rules):
        status = "overlay"
    return dict(file=name, flags=flags, status=status, reason=reason, exit=code, output=text)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=ROOT / "target/debug" / ("nanojs.exe" if WIN else "nanojs"))
    parser.add_argument("--jobs", default=4, type=int)
    parser.add_argument("--no-build", action="store_true", help="reuse previously built addons for focused diagnostics")
    parser.add_argument("cases", nargs="*")
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not args.no_build and not (HEADERS / "uv.h").is_file():
        parser.error("Set NODE_INCLUDE_DIR to the Node 24.24.0 include/node directory containing uv.h")
    WORK.mkdir(exist_ok=True, parents=True)
    if not args.no_build:
        registration(binary)
        print("passed registration", flush=True)
    archive = ROOT / "vendor/node/test.tar.xz"
    expected = (ROOT / "tests/node-suite/test.tar.xz.sha256").read_text().strip()
    if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        raise ValueError("Unexpected upstream archive")
    suites = {}
    with tarfile.open(archive) as tar:
        for item in tar:
            if item.isfile() and item.name.startswith(("test/node-api/", "test/js-native-api/", "test/common/")):
                if not args.no_build:
                    tar.extract(item, WORK, filter="data")
                path = Path(item.name)
                if len(path.parts) == 4 and path.suffix == ".js" and path.parts[1] != "common":
                    suites.setdefault("/".join(path.parts[1:3]), []).append(WORK / path)
    if Counter(s.split("/")[0] for s in suites) != {"node-api": 28, "js-native-api": 32}:
        raise ValueError("Unexpected Node 24.24.0 suite")
    cases = args.cases or sorted(suites.keys() - EXCLUDED)
    if args.no_build and not args.cases:
        parser.error("A complete run must rebuild the addons")
    errors = {}
    def compile_one(case):
        try:
            compile_case(binary, suites[case][0].parent)
        except (OSError, RuntimeError, ValueError, SyntaxError) as error:
            errors[case] = str(error)
    if not args.no_build:
        with ThreadPoolExecutor(args.jobs) as pool:
            list(pool.map(compile_one, cases))
    rows = []
    for case in cases:
        if case in errors:
            files = [dict(file=case + "/binding.gyp", status="failed", output=errors[case])]
        else:
            files = [run_file(binary, path) for path in sorted(suites[case])]
        states = {f["status"] for f in files}
        status = ("failed" if states & {"failed", "timeout", "crashed"} else
                  "overlay" if "overlay" in states else "skipped" if "skipped" in states else "passed")
        rows.append(dict(case=case, status=status, files=files))
        print(status, case, ", ".join(f["file"].split("/")[-1] for f in files if f["status"] != "passed"), flush=True)
    report = WORK / ("focused.json" if args.cases else "results.json")
    report.write_text(json.dumps(dict(platform=PLATFORM, binary=str(binary), ignored=sorted(EXCLUDED) if not args.cases else [],
                                      rows=rows), indent=2), encoding="utf8")
    success = True
    for suite, threshold in [("js-native-api", .95), ("node-api", .92), ("total", .94)]:
        counts = Counter(r["status"] for r in rows if suite == "total" or r["case"].startswith(suite + "/"))
        n = counts["passed"] + counts["failed"]
        rate = counts["passed"] / n if n else 0
        print(suite, dict(counts), f"{rate:.1%}" if n else "—")
        if counts["failed"] or not args.cases and (rate < threshold or counts["skipped"]):
            success = False
    files = Counter(f["status"] for r in rows for f in r["files"])
    print("files", dict(files))
    if not args.cases and files["passed"] < .94 * sum(files.values()):
        success = False
    return int(not success)


if __name__ == "__main__":
    sys.path.insert(0, str(ROOT / "tests/node-suite"))
    from run import classify, normalize_output, verify_overlay
    PLATFORM = {"win32":"windows", "darwin":"macos", "linux":"linux"}[sys.platform]
    OVERLAYS = json.loads(Path(__file__).with_name("overlay.json").read_text(encoding="utf8"))
    seen = set()
    for rule in OVERLAYS:
        key = (rule["file"], rule["platform"])
        if (key in seen or not rule["rationale"] or rule["platform"] not in {"windows", "linux", "macos"}
                or rule["category"] not in {"gc-timing", "arraybuffer-limit", "engine-wording", "napi-experimental"}
                or rule["verify"]["exit"] != 1 or not rule["verify"]["contains"]):
            raise ValueError("Invalid overlay " + repr(key))
        seen.add(key)
    sys.exit(main())
