"""Summarize a complete run and render the platform's reports."""
import json
from collections import Counter, defaultdict

from run import ROOT, OUT, EXCLUSIONS, OVERLAYS, verify_overlay

START = "<!-- node-suite:start -->"
END = "<!-- node-suite:end -->"


def summarize(rows, *, platform="windows"):
    overlays = []
    counts = defaultdict(Counter)
    reasons = Counter()
    total = Counter()
    seen = set()
    for row in rows:
        name, status = row["file"], row["status"]
        if name in seen or status not in ("passed", "failed", "ignored", "skipped", "overlay"):
            raise ValueError(row)
        seen.add(name)
        counts[row["module"]][status] += 1
        total[status] += 1
        if status == "ignored":
            if row["reason"] not in EXCLUSIONS:
                raise ValueError(row)
            reasons[row["reason"]] += 1
        if status == "overlay":
            rule = OVERLAYS.get((platform, name))
            if (not rule or any(row.get(k) != v for k, v in rule.items())
                    or not verify_overlay(rule, row["exit"], row["output"])):
                raise ValueError(f"Unverified overlay: {name}")
            overlays.append(rule)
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
            "overlay": c["overlay"],
            "rate": rate,
        }

    return {
        "files": len(seen),
        "overlays": overlays,
        "results": [result("Total", total), *(result(name, c) for name, c in sorted(counts.items()))],
        "reasons": ", ".join(f"{reason} ({n})" for reason, n in sorted(reasons.items())),
    }


def render(summary, *, windows=False):
    def line(row):
        name = "**Total**" if row["name"] == "Total" else f'`{row["name"]}`'
        return (f'| {name} | {row["passed"]} | {row["failed"]} | '
                f'{row["ignored"]} | {row["skipped"]} | {row["overlay"]} | {row["rate"]} |')

    platform = "Windows x64" if windows else "Linux x64"
    links = ("[Per-file results](results.json) · [Failures](failures.json)" if windows else
             "[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·\n"
             "[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/node-suite.yml)")
    return "\n".join([
        "## Node.js test results",
        "",
        f'{platform} · nanojs release with default features · {summary["files"]:,} files from',
        "[Node.js v24.24.0](https://github.com/nodejs/node/tree/v24.24.0/test)",
        "in `parallel`, `sequential`, `wasi`, and `wasm-allocation`. Each file counts once. The pass rate is",
        "passed ÷ (passed + failed). A dash means no files contributed to the rate.",
        "",
        "| Module | Passed | Failed | Ignored | Skipped | Overlay | Pass rate |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        *map(line, summary["results"]),
        "",
        f'Ignored files by first matching reason — {summary["reasons"]}.',
        "Skipped files reported a skip from the upstream harness. The WASI suite and",
        "Wasm filenames have dedicated groups. Other groups follow filename prefixes.",
        "",
        links,
        "",
        "### Verified divergences",
        "",
        "Each match requires the recorded exit status, diagnostic excerpts and full normalized output digest.",
        "",
        "| File | Platform | Category | Rationale |",
        "| --- | --- | --- | --- |",
        *(f'| `{r["file"]}` | {r["platform"]} | {r["category"]} | {r["rationale"]} |'
          for r in summary["overlays"]),
    ])


def windows_report(directory):
    rows = json.loads((directory / "results.json").read_text(encoding="utf-8"))
    summary = summarize(rows)
    checks = [row for row in rows if ("windows", row["file"]) in OVERLAYS]
    (directory / "overlay-report.json").write_text(json.dumps(checks, indent=2) + "\n", encoding="utf-8")
    failures = [row for row in rows if row["status"] == "failed"]
    (directory / "failures.json").write_text(json.dumps(failures, indent=2) + "\n", encoding="utf-8")
    (directory / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    (directory / "summary.md").write_text(render(summary, windows=True) + "\n", encoding="utf-8")
    print(summary["results"][0])


def publish_linux():
    summary = summarize(json.loads((OUT / "results.json").read_text()), platform="linux")
    report = render(summary)
    readme = ROOT / "README.md"
    before, rest = readme.read_text().split(START)
    _, after = rest.split(END)
    readme.write_text(f"{before}{START}\n{report}\n{END}{after}")
    (ROOT / "docs/node-suite.json").write_text(json.dumps(summary, indent=2) + "\n")
    (OUT / "summary.md").write_text(report + "\n")


if __name__ == "__main__":
    from run import WINDOWS
    if WINDOWS:
        windows_report(OUT / "windows")
    else:
        publish_linux()
