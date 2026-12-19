"""Summarize a complete run and render the platform's reports."""
import hashlib
import json
from collections import Counter, defaultdict

from run import ROOT, OUT, OVERLAYS, FULL_FEATURES, match_overlays

START = "<!-- node-suite:start -->"
END = "<!-- node-suite:end -->"


def summarize(rows, *, platform="windows"):
    overlays = []
    counts = defaultdict(Counter)
    total = Counter()
    seen = set()
    for row in rows:
        name, status = row["file"], row["status"]
        if name in seen or status not in ("passed", "failed", "skipped", "overlay"):
            raise ValueError(row)
        seen.add(name)
        counts[row["module"]][status] += 1
        total[status] += 1
        if status == "overlay" or "overlays" in row:
            matches, covered = match_overlays(
                OVERLAYS.get((platform, name)), row.get("exit"), row.get("output", ""))
            if (not matches or matches != row.get("overlays") or row.get("truncated")
                    or status != ("overlay" if covered else "failed")):
                raise ValueError(f"Unverified overlay: {name}")
            overlays.extend(matches)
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
            "skipped": c["skipped"],
            "overlay": c["overlay"],
            "rate": rate,
        }

    return {
        "files": len(seen),
        "overlays": overlays,
        "results": [result("Total", total), *(result(name, c) for name, c in sorted(counts.items()))],
    }


def render(summary, *, windows=False):
    def line(row):
        name = "**Total**" if row["name"] == "Total" else f'`{row["name"]}`'
        return (f'| {name} | {row["passed"]} | {row["failed"]} | '
                f'{row["skipped"]} | {row["overlay"]} | {row["rate"]} |')

    platform = "Windows x64" if windows else "Linux x64"
    links = ("[Per-file results](results.json) · [Failures](failures.json)" if windows else
             "[Method and local commands](https://jel1yspot.github.io/nanojs/docs/development/#nodejs-test-suite) ·\n"
             "[Per-file results in Actions](https://github.com/Jel1ySpot/nanojs/actions/workflows/node-suite.yml)")
    return "\n".join([
        "## Node.js test results",
        "",
        f'{platform} · nanojs release with `--features full` · {summary["files"]:,} files from',
        "[Node.js v24.24.0](https://github.com/nodejs/node/tree/v24.24.0/test)",
        "in `parallel`, `sequential`, `wasi`, and `wasm-allocation`. Each file counts once. The pass rate is",
        "passed ÷ (passed + failed). A dash means no files contributed to the rate.",
        "",
        "| Module | Passed | Failed | Skipped | Overlay | Pass rate |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        *map(line, summary["results"]),
        "",
        "Every file runs. A file with any unmatched failure counts as failed.",
        "Skipped files reported a skip from the upstream harness. The WASI suite and",
        "Wasm filenames have dedicated groups. Classes and subpaths count toward their parent module.",
        "",
        links,
        "",
        "### Verified divergences",
        "",
        "Each match verifies the exit status, diagnostic excerpts and digest of the normalized",
        "TAP failure or standalone script output. Matches in failed files are included below.",
        "",
        "| File | Test | Platform | Category | Rationale |",
        "| --- | --- | --- | --- | --- |",
        *(f'| `{r["file"]}` | {test_label(r)} | {r["platform"]} | {r["category"]} | {r["rationale"]} |'
          for r in summary["overlays"]),
    ])


def test_label(rule):
    test = rule.get("test")
    return f'{test["number"]}. {test["name"]}'.replace("|", "\\|") if test else "Standalone script"


def verify_build(directory):
    build = json.loads((directory / "build.json").read_text(encoding="utf-8"))
    digest = hashlib.sha256((directory / "results.json").read_bytes()).hexdigest()
    if not FULL_FEATURES.issubset(build["features"]) or build["results_sha256"] != digest:
        raise ValueError("Expected matching results from a full build")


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
    verify_build(OUT)
    summary = summarize(json.loads((OUT / "results.json").read_text(encoding="utf-8")), platform="linux")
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
        verify_build(OUT / "windows")
        windows_report(OUT / "windows")
    else:
        publish_linux()
