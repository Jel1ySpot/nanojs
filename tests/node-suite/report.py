"""Render both published copies from one complete, per-file run."""
import json
from collections import Counter, defaultdict

from run import ROOT, OUT

START = "<!-- node-suite:start -->"
END = "<!-- node-suite:end -->"


def render(rows):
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
    if len(seen) != 4746 or not total["passed"]:
        raise ValueError(f"Unexpected v24.22.3 run: {total}")

    def line(name, c):
        tested = c["passed"] + c["failed"]
        rate = f'{c["passed"] / tested:.1%}' if tested else "—"
        return (f'| {name} | {c["passed"]} | {c["failed"]} | '
                f'{c["ignored"]} | {c["skipped"]} | {rate} |')

    detail = ", ".join(f"{reason} ({n})" for reason, n in sorted(reasons.items()))
    return "\n".join([
        "## Node.js test results",
        "",
        f"Linux x64 · nanojs release with default features · {len(seen):,} files from",
        "[Node.js v24.22.3](https://github.com/nodejs/node/tree/v24.22.3/test)",
        "in `parallel` and `sequential`. Each file counts once. The pass rate is",
        "passed ÷ (passed + failed). A dash means no files contributed to the rate.",
        "",
        "| Module | Passed | Failed | Ignored | Skipped | Pass rate |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        line("**Total**", total),
        *(line(f"`{name}`", c) for name, c in sorted(counts.items())),
        "",
        f"Ignored files by first matching reason — {detail}.",
        "Skipped files reported a skip from the upstream harness. Module names",
        "follow filename prefixes. `other` covers the remaining tests.",
        "",
        "[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·",
        "[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/docs.yml)",
    ])


if __name__ == "__main__":
    report = render(json.loads((OUT / "results.json").read_text()))
    readme = ROOT / "README.md"
    before, rest = readme.read_text().split(START)
    _, after = rest.split(END)
    readme.write_text(f"{before}{START}\n{report}\n{END}{after}")
    (ROOT / "docs/node-suite.md").write_text(report.replace("## ", "# ", 1) + "\n")
    (OUT / "summary.md").write_text(report + "\n")
