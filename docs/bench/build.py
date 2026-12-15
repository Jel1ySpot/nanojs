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
    npm = Path(tmp) / "npm"
    prepare(npm)
    deps = tomllib.loads(block("toml"))["dependencies"]
    (npm / "package.json").write_text(json.dumps({"dependencies": deps}))
    subprocess.run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"],
                   cwd=npm, check=True, stdout=sys.stderr)

    # Resolve the adapter's Hono peer to the same version as the application.
    prepare(nano)
    (nano / "nano.toml").write_text(
        block("toml") + '\n[replace]\n"npm:hono" = { path = "../npm/node_modules/hono" }\n'
    )
    subprocess.run([release / "njx", "sync"], cwd=nano, check=True, stdout=sys.stderr)

    tools = [
        ("nanojs", version(release / "nanojs", bench / "version.mjs"), nano,
         [release / "njx", "build", "src/server.ts", "-o", "hono-api"]),
        ("Bun", version("bun", "--version"), npm,
         ["bun", "build", "--compile", "src/server.ts", "--outfile", "hono-api"]),
        ("Deno", version("deno", "--version"), npm,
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
