"""Render both published copies from one complete, per-file run."""
import json
from collections import Counter, defaultdict

from run import ROOT, OUT

START = "<!-- node-suite:start -->"
END = "<!-- node-suite:end -->"


def summarize(rows):
    counts = defaultdict(Counter)
    reasons = Counter()
    total = Counter()
    seen = set()
    for row in rows:
        name, status = row["file"], row["status"]
        if name in seen or status not in ("passed", "failed", "ignored", "skipped"):
            raise ValueError(row)
        seen.add(name)
        counts[row["module"]][status] += 1
        total[status] += 1
        if status == "ignored":
            reasons[row["reason"]] += 1
    if len(seen) != 4910 or not total["passed"]:
        raise ValueError(f"Unexpected v24.24.0 run: {total}")

    def result(name, c):
        tested = c["passed"] + c["failed"]
        rate = f'{c["passed"] / tested:.1%}' if tested else "—"
        if c["failed"] and rate == "100.0%":
            rate = f'{c["passed"] / tested:.2%}'
        return {
            "name": name,
            "passed": c["passed"],
            "failed": c["failed"],
            "ignored": c["ignored"],
            "skipped": c["skipped"],
            "rate": rate,
        }

    return {
        "files": len(seen),
        "results": [result("Total", total), *(result(name, c) for name, c in sorted(counts.items()))],
        "reasons": ", ".join(f"{reason} ({n})" for reason, n in sorted(reasons.items())),
    }


def render(summary):
    def line(row):
        name = "**Total**" if row["name"] == "Total" else f'`{row["name"]}`'
        return (f'| {name} | {row["passed"]} | {row["failed"]} | '
                f'{row["ignored"]} | {row["skipped"]} | {row["rate"]} |')

    return "\n".join([
        "## Node.js test results",
        "",
        f'Linux x64 · nanojs release with default features · {summary["files"]:,} files from',
        "[Node.js v24.24.0](https://github.com/nodejs/node/tree/v24.24.0/test)",
        "in `parallel`, `sequential`, `wasi`, and `wasm-allocation`. Each file counts once. The pass rate is",
        "passed ÷ (passed + failed). A dash means no files contributed to the rate.",
        "",
        "| Module | Passed | Failed | Ignored | Skipped | Pass rate |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        *map(line, summary["results"]),
        "",
        f'Ignored files by first matching reason — {summary["reasons"]}.',
        "Skipped files reported a skip from the upstream harness. The WASI suite and",
        "Wasm filenames have dedicated groups. Other groups follow filename prefixes.",
        "",
        "[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·",
        "[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/node-suite.yml)",
    ])


if __name__ == "__main__":
    summary = summarize(json.loads((OUT / "results.json").read_text()))
    report = render(summary)
    readme = ROOT / "README.md"
    before, rest = readme.read_text().split(START)
    _, after = rest.split(END)
    readme.write_text(f"{before}{START}\n{report}\n{END}{after}")
    (ROOT / "docs/node-suite.json").write_text(json.dumps(summary, indent=2) + "\n")
    (OUT / "summary.md").write_text(report + "\n")
