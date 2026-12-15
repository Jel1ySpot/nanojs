"""Benchmark standalone builds of the documented Hono example on Linux."""
import json
import os
import platform
import statistics
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path

bench = Path(__file__).resolve().parent
release = bench.parents[1] / "target/release"
os.environ["NANOJS"] = str(release / "nanojs")
example = (bench.parent / "content/en/examples/hono.mdx").read_text()


def block(language):
    return example.split(f"```{language}\n", 1)[1].split("\n```", 1)[0] + "\n"


def prepare(project):
    (project / "src").mkdir(parents=True)
    (project / "src/server.ts").write_text(block("ts"))


def build(project, command):
    output = project / "hono-api"
    output.unlink(missing_ok=True)
    start = time.perf_counter_ns()
    subprocess.run(command, cwd=project, check=True, stdout=sys.stderr)
    return (time.perf_counter_ns() - start) / 1e6, output.stat().st_size


def version(*command):
    return subprocess.check_output(command, text=True).removeprefix("deno ").split()[0]


with tempfile.TemporaryDirectory() as tmp:
    nano = Path(tmp) / "nano"
    prepare(nano)
    manifest = block("toml")
    (nano / "nano.toml").write_text(manifest)
    subprocess.run([release / "njx", "sync"], cwd=nano, check=True, stdout=sys.stderr)

    shared = Path(tmp) / "bun-deno"
    prepare(shared)
    deps = tomllib.loads(manifest)["dependencies"]
    (shared / "package.json").write_text(json.dumps({"dependencies": deps}))
    subprocess.run(["bun", "install", "--ignore-scripts"], cwd=shared, check=True, stdout=sys.stderr)

    tools = [
        ("nanojs", version(release / "nanojs", bench / "version.mjs"), nano,
         [release / "njx", "build", "src/server.ts", "-o", "hono-api"]),
        ("Bun", version("bun", "--version"), shared,
         ["bun", "build", "--compile", "src/server.ts", "--outfile", "hono-api"]),
        ("Deno", version("deno", "--version"), shared,
         ["deno", "compile", "--allow-net=127.0.0.1:8080", "-o", "hono-api", "src/server.ts"]),
    ]
    runs = []
    for name, tool_version, project, command in tools:
        build(project, command)  # Warm caches and download any compiler assets.
        runs.append({"name": name, "version": tool_version, "samplesMs": []})
    for _ in range(5):
        for row, (_, _, project, command) in zip(runs, tools):
            elapsed, size = build(project, command)
            row["samplesMs"].append(round(elapsed, 2))
            row["bytes"] = size
    for row in runs:
        row["medianMs"] = statistics.median(row["samplesMs"])
    system = f"{platform.system()} {platform.machine()}"
    print(json.dumps({"system": system, "runs": runs}, indent=2))
