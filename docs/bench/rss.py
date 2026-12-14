"""Run from the repository root on Linux with a default release build."""
import json
import platform
import statistics
import subprocess
import time
from pathlib import Path

root = Path(__file__).resolve().parent
runtimes = {"nanojs": "./target/release/nanojs", "Bun": "bun", "Node.js": "node"}


def sample(binary, script):
    with subprocess.Popen([binary, script], stdout=subprocess.DEVNULL) as child:
        try:
            time.sleep(3)
            if child.poll() is not None:
                raise RuntimeError(f"{binary} exited early on {script}")
            status = Path(f"/proc/{child.pid}/status").read_text()
            return int(status.split("VmRSS:")[1].split()[0])
        finally:
            child.terminate()


results = {"system": f"{platform.system()} {platform.machine()}", "runs": []}
for name, binary in runtimes.items():
    if name == "nanojs":
        version = subprocess.check_output([binary, root / "version.mjs"], text=True)
    else:
        version = subprocess.check_output([binary, "--version"], text=True)
    row = {"name": name, "version": version.strip().lstrip("v")}
    for test in ("timer", "monitor"):
        samples = [sample(binary, root / f"{test}.mjs") for _ in range(5)]
        row[test] = round(statistics.median(samples) / 1024, 1)
    results["runs"].append(row)
print(json.dumps(results, indent=2))
