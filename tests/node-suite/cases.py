"""Audit individual Linux Node test cases separately from the file report."""
import hashlib
import json
import re
from collections import Counter

from run import HERE, OUT, OVERLAYS, TAP_FOOTER, TAP_HEADER, TAP_POINT, tap_failures

CATEGORIES = {"private API", "V8-specific", "legacy API"}
OUTCOMES = ("passed", "failed", "ignored", "overlay", "skipped", "todo")


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def load_ignores(config):
    """Index the reviewed allowlist. A script and its TAP points cannot overlap."""
    rules = {}
    if set(config) != {"linux"}:
        raise ValueError("Expected Linux case ignores")
    for group in config["linux"]:
        category = group["category"]
        reason = group["rationale"]
        if category not in CATEGORIES or not isinstance(reason, str) or not reason.strip():
            raise ValueError(f"Invalid ignore rationale: {group}")
        fields = set(group) - {"category", "rationale"}
        if fields == {"flag", "files"}:
            flag = group["flag"]
            if not re.fullmatch(r"--[\w-]+", flag) or not group["files"]:
                raise ValueError(f"Invalid launch flag: {flag}")
            names = group["files"]
        elif fields == {"file", "childFlag"}:
            if not re.fullmatch(r"--[\w-]+", group["childFlag"]):
                raise ValueError("Invalid child flag")
            names = [group["file"]]
        elif fields in ({"file", "sha256"}, {"file", "tests"}, {"file", "tests", "prefixSha256"}):
            names = [group["file"]]
        else:
            raise ValueError(f"Invalid ignore fields: {fields}")
        for name in names:
            if not re.fullmatch(r"(parallel|sequential|wasi|wasm-allocation)/test-[\w.-]+\.[cm]?js", name):
                raise ValueError(f"Invalid ignore filename: {name}")
            index = rules.setdefault(name, {})
            existing = OVERLAYS.get(("linux", name), [])
            if "tests" not in group:
                if index or existing:
                    raise ValueError(f"Overlapping script rule: {name}")
                if "sha256" in group and not re.fullmatch("[a-f0-9]{64}", group["sha256"]):
                    raise ValueError(f"Invalid script digest: {name}")
                index[None] = group
                continue
            if (not group["tests"] or None in index or any("test" not in x for x in existing)
                    or not re.fullmatch("[a-f0-9]{64}", group.get("prefixSha256", digest("")))):
                raise ValueError(f"Invalid TAP ignore: {name}")
            for test in group["tests"]:
                number = test["number"]
                if (set(test) != {"number", "name", "sha256"}
                        or type(number) is not int or number < 1 or number in index
                        or any(x["test"]["number"] == number for x in existing)
                        or not test["name"].strip() or test["name"].splitlines() != [test["name"]]
                        or not re.fullmatch("[a-f0-9]{64}", test["sha256"])):
                    raise ValueError(f"Invalid or overlapping TAP point: {name} {number}")
                index[number] = (group, test)
    return rules


IGNORES = load_ignores(json.loads((HERE / "ignore.json").read_text(encoding="utf-8")))


def tap_counts(output, status, exit_code):
    """Check the reporter's plan, point numbers and totals, excluding suite rollups."""
    prefix, marker, body = output.partition(TAP_HEADER)
    footer = TAP_FOOTER.search(body)
    if not marker or TAP_HEADER in body or not footer or TAP_FOOTER.search(body, footer.end()):
        return None
    plan, tests, suites, passed, failed, cancelled, skipped, todo = map(int, footer.groups())
    points = list(TAP_POINT.finditer(body, 0, footer.start()))
    negative = [p for p in points if p[1] == "not ok"]
    # Suite rollups follow the failed children and have no diagnostic block.
    diagnostics = sum(body.startswith("  ---\n", p.end()) for p in negative)
    if (not tests or plan != tests + suites or len(points) != plan
            or tests != passed + failed + cancelled + skipped + todo
            or any(p[2] != str(i) for i, p in enumerate(points, 1))
            or diagnostics != failed or len(negative) - diagnostics > suites
            or exit_code not in (0, 1) or cancelled
            or (status in ("failed", "overlay")) != bool(failed)
            or (failed and exit_code != 1)):
        return None
    counts = Counter(passed=passed, failed=failed, skipped=skipped, todo=todo)
    return counts, prefix, marker + body


def script_ignore(rule, row, output):
    if "flag" in rule or "childFlag" in rule:
        flag = rule.get("flag") or rule["childFlag"]
        if row["exit"] != 9 or output != f"<binary>: bad option: {flag}\n":
            return False
        return "childFlag" in rule or any(arg.partition("=")[0] == flag for arg in row.get("flags", []))
    return row["exit"] == 1 and digest(output) == rule["sha256"]


def count_file(row, rules):
    """Apply only exact failure matches. The caller has already verified overlays."""
    output, status = row.get("case_output", row.get("output", "")), row["status"]
    counts = Counter({status: 1})
    ignored = []
    kind = "script"
    if (row.get("truncated") and "case_output" not in row) or row.get("omitted_flags"):
        return kind, counts, ignored
    tap = tap_counts(output, status, row["exit"])
    if tap:
        kind = "TAP"
        counts, prefix, body = tap
        matches = row.get("overlays", [])
        counts["failed"] -= len(matches)
        counts["overlay"] = len(matches)
        if rules and status == "failed":
            blocks = tap_failures(body, for_cases=True)
            for (number, title), block in blocks.items():
                if number not in rules or "\n  errors: " in block:
                    continue
                group, test = rules[number]
                if (test["name"] == title and digest(block) == test["sha256"]
                        and digest(prefix) == group.get("prefixSha256", digest(""))):
                    ignored.append(dict(number=number, name=title, category=group["category"]))
    elif (status == "failed" and None in rules and "TAP version " not in output
          and not TAP_POINT.search(output)
          and script_ignore(rules[None], row, output)):
        ignored.append(dict(category=rules[None]["category"]))
    counts["failed"] -= len(ignored)
    counts["ignored"] += len(ignored)
    if counts["failed"] < 0:
        raise ValueError(f"Double-counted case: {row['file']}")
    return kind, counts, ignored


def case_report(rows):
    missing = IGNORES.keys() - {r["file"] for r in rows}
    if missing:
        raise ValueError(f"Case ignores outside the vendored suite: {sorted(missing)}")
    results = []
    total = Counter()
    categories = Counter()
    for row in rows:
        name = row["file"]
        kind, counts, ignored = count_file(row, IGNORES.get(name, {}))
        total.update(counts)
        categories.update(item["category"] for item in ignored)
        results.append(dict(file=name, kind=kind, counts={key: counts[key] for key in OUTCOMES},
                            ignores=ignored))
    summary = {key: total[key] for key in OUTCOMES}
    summary.update(total=sum(total.values()), categories=dict(categories))
    return summary, results


def audit(directory):
    from report import summarize

    rows = json.loads((directory / "results.json").read_text(encoding="utf-8"))
    if any("exit" not in row for row in rows):
        raise ValueError("Re-run the full Linux suite to capture case diagnostics")
    summarize(rows, platform="linux")  # Verify the file outcomes and overlays first.
    summary, details = case_report(rows)
    (directory / "case-results.json").write_text(json.dumps(details, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    audit(OUT)
