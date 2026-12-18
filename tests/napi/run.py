"""Compile native addons against the public ABI and run Node 24.24.0 tests."""
import argparse
import ast
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[2]
WORK = ROOT / "target" / "napi-tests"
INCLUDE = ROOT / "src/native/napi/include"
WIN = os.name == "nt"


def build(binary, path, sources, defines):
    path.parent.mkdir(parents=True, exist_ok=True)
    if WIN:
        lib = binary.with_suffix(".lib")
        if not lib.exists():
            lib = binary.parent / "deps" / lib.name
        command = [os.getenv("CC", "clang-cl"), "/nologo", "/LD", "/MD", "/DBUILDING_NODE_EXTENSION",
                   f"/I{INCLUDE}", *[f"/D{x}" for x in defines], *sources, str(lib),
                   "/link", f"/OUT:{path}"]
    else:
        link = ["-bundle", "-undefined", "dynamic_lookup"] if sys.platform == "darwin" else ["-shared"]
        command = [os.getenv("CC", "cc"), "-fPIC", *link, f"-I{INCLUDE}",
                   *[f"-D{x}" for x in defines], *sources, "-o", str(path)]
    subprocess.run(command, cwd=path.parent, check=True)


def registration(binary):
    for kind in ["versioned", "unversioned", "legacy"]:
        build(binary, WORK / f"{kind}.node", [str(ROOT / "tests/napi/registration.c")], [kind.upper()])
    source = """
        const assert = require('node:assert/strict');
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


def upstream(binary, suite):
    folder = WORK / "test" / suite
    config = ast.literal_eval((folder / "binding.gyp").read_text())
    for target in config["targets"]:
        name = target["target_name"]
        build(binary, folder / "build/Release" / (name + ".node"),
              [str(folder / s) for s in target["sources"]],
              [*target.get("defines", []), "NODE_GYP_MODULE_NAME=" + name])
    result = subprocess.run([binary, folder / "test.js"], cwd=WORK, timeout=30,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output = result.stdout.decode(errors="replace")
    if result.returncode:
        print(output[:1200], flush=True)
        raise RuntimeError(f"exit {result.returncode}")
    return "skipped" if "1..0 # skip" in output.lower() else "passed"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=ROOT / "target/debug" / ("nanojs.exe" if WIN else "nanojs"))
    parser.add_argument("cases", nargs="*")
    args = parser.parse_args()
    binary = args.binary.resolve()
    WORK.mkdir(exist_ok=True, parents=True)
    registration(binary)
    print("passed registration", flush=True)
    archive = ROOT / "vendor/node/test.tar.xz"
    expected = (ROOT / "tests/node-suite/test.tar.xz.sha256").read_text().strip()
    if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        raise ValueError("Unexpected upstream archive")
    with tarfile.open(archive) as tar:
        for item in tar:
            if item.isfile() and item.name.startswith(("test/node-api/", "test/js-native-api/", "test/common/")):
                tar.extract(item, WORK, filter="data")
    failed = []
    for case in args.cases or [
        "node-api/1_hello_world", "node-api/test_null_init", "node-api/test_module_version_mismatch",
        "js-native-api/2_function_arguments", "js-native-api/3_callbacks", "js-native-api/4_object_factory",
        "js-native-api/5_function_factory", "js-native-api/test_handle_scope",
    ]:
        try:
            status = upstream(binary, case)
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, SyntaxError) as error:
            print("failed", case, error, flush=True)
            failed.append(case)
        else:
            print(status, case, flush=True)
    return int(bool(failed))


if __name__ == "__main__":
    sys.exit(main())
