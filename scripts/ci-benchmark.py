#!/usr/bin/env python3
"""Score repos on CI and test weight. Stdlib only.

  ci-benchmark.py --repos ~/code/a ~/code/b              Markdown scorecard
  ci-benchmark.py --repos . --format json                JSON
  ci-benchmark.py --repos . --ci-stats stats.json        add run data
  ci-benchmark.py --repos . --thresholds mine.json       change the targets

Per repo it measures test lines, test:source ratio, workflow and job counts,
workflows with an `edited` or a `push` trigger, and banned test-bloat counts
(the same numbers as scripts/test-budget.py). Every metric is lower-is-better
and has three marks: `baseline` (where you started), `floor` (the most you
accept) and `stretch` (the target). A metric scores `stretch`, `pass` (at or
under floor) or `fail`.

Safety is a hard fail, not a score: a repo with no pull_request workflow must
have a local check (a justfile or Makefile `check` recipe, or a `check`
package script). Deleting CI without a replacement exits 1.

--ci-stats takes a JSON object keyed by repo folder name, for example
{"my-repo": {"median_seconds": 90, "runs": 40, "failed_runs": 2}}. It is shown
and scored against the median_seconds mark; the script never calls GitHub.

Exit codes: 0 safe, 1 safety fail (or any floor fail with --strict), 2 usage.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from pathlib import Path

DEFAULT_THRESHOLDS = {
    "test_loc": {"baseline": 20000, "floor": 8000, "stretch": 3000},
    "test_source_ratio": {"baseline": 2.0, "floor": 1.0, "stretch": 0.5},
    "workflows": {"baseline": 8, "floor": 3, "stretch": 1},
    "jobs": {"baseline": 20, "floor": 4, "stretch": 1},
    "edited_triggers": {"baseline": 3, "floor": 0, "stretch": 0},
    "push_triggers": {"baseline": 3, "floor": 1, "stretch": 1},
    "banned": {"baseline": 40, "floor": 0, "stretch": 0},
    "median_seconds": {"baseline": 600, "floor": 180, "stretch": 60},
}
LABELS = {
    "test_loc": "test lines",
    "test_source_ratio": "test:source",
    "workflows": "workflows",
    "jobs": "jobs",
    "edited_triggers": "`edited` triggers",
    "push_triggers": "`push` triggers",
    "banned": "banned patterns",
    "median_seconds": "median CI s",
}


def load_budget_tool():
    path = Path(__file__).resolve().with_name("test-budget.py")
    spec = importlib.util.spec_from_file_location("jstack_test_budget", path)
    if spec is None or spec.loader is None:
        raise SystemExit(f"error: cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def _top_level(text: str) -> tuple[list[str], list[str]]:
    """Split a workflow into the lines of its `on:` block and of its `jobs:` block.

    Comments and blank lines are dropped, and CRLF is tolerated."""
    on_lines: list[str] = []
    job_lines: list[str] = []
    section = ""
    for raw in text.replace("\r\n", "\n").splitlines():
        line = re.sub(r"(^|\s)#.*$", "", raw).rstrip()
        if not line.strip():
            continue
        if not line[:1].isspace():
            key = re.match(r"""^["']?([A-Za-z_-]+)["']?\s*:(.*)$""", line)
            section = key.group(1) if key else ""
            if section == "on":
                on_lines.append(key.group(2))
            continue
        if section == "on":
            on_lines.append(line)
        elif section == "jobs":
            job_lines.append(line)
    return on_lines, job_lines


def workflow_facts(text: str) -> dict:
    """Triggers and job count of one workflow file, without a YAML parser."""
    on_lines, job_lines = _top_level(text)
    triggers = "\n".join(on_lines)
    indent = min((len(ln) - len(ln.lstrip()) for ln in job_lines), default=0)
    jobs = sum(1 for ln in job_lines if len(ln) - len(ln.lstrip()) == indent and re.match(r"\s*[A-Za-z0-9_-]+\s*:", ln))
    event_indent = min((len(ln) - len(ln.lstrip()) for ln in on_lines if ln.strip()), default=0)
    pull = re.search(rf"\bpull_request(?:_target)?\b[^\n]*(?:\n[ \t]{{{event_indent + 1},}}[^\n]*)*", triggers)
    return {
        "pull_request": bool(pull),
        "edited": bool(pull and re.search(r"\bedited\b", pull.group(0))),
        "push": bool(
            re.search(rf"(?m)^[ \t]{{{event_indent}}}push\s*:", triggers)
            or re.search(r"(?m)^\s*-\s*push\s*$", triggers)
            or re.search(r"(?m)^\s*(?:\[[^\]]*)?\bpush\b", triggers.splitlines()[0] if triggers else "")
        ),
        "jobs": jobs,
    }


def has_local_check(repo: Path) -> bool:
    for name in ("justfile", "Justfile", ".justfile"):
        path = repo / name
        if path.is_file() and re.search(r"(?m)^check(?:[ \t][^:\n]*)?:", path.read_text(encoding="utf-8", errors="replace")):
            return True
    make = repo / "Makefile"
    if make.is_file() and re.search(r"(?m)^check\s*:", make.read_text(encoding="utf-8", errors="replace")):
        return True
    package = repo / "package.json"
    if package.is_file():
        try:
            return "check" in (json.loads(package.read_text(encoding="utf-8")).get("scripts") or {})
        except (OSError, ValueError, AttributeError):
            return False
    return False


def score(value: float, marks: dict) -> str:
    if value <= marks["stretch"]:
        return "stretch"
    return "pass" if value <= marks["floor"] else "fail"


def analyze(repo: Path, budget_tool, thresholds: dict, stats: dict | None) -> dict:
    measured = budget_tool.measure(repo, "regex")
    flows = []
    folder = repo / ".github" / "workflows"
    if folder.is_dir():
        flows.extend(
            workflow_facts(path.read_text(encoding="utf-8", errors="replace")) for path in sorted([*folder.glob("*.yml"), *folder.glob("*.yaml")])
        )
    metrics: dict[str, float] = {
        "test_loc": measured["test_loc"],
        "test_source_ratio": measured["test_source_ratio"],
        "workflows": len(flows),
        "jobs": sum(f["jobs"] for f in flows),
        "edited_triggers": sum(f["edited"] for f in flows),
        "push_triggers": sum(f["push"] for f in flows),
        "banned": sum(measured["banned_regex"].values()),
    }
    if stats and isinstance(stats.get("median_seconds"), (int, float)):
        metrics["median_seconds"] = stats["median_seconds"]
    scores = {name: score(value, thresholds[name]) for name, value in metrics.items() if name in thresholds}
    safety: list[str] = []
    if not any(f["pull_request"] for f in flows) and not has_local_check(repo):
        safety.append("no pull_request workflow and no local `check` recipe: nothing gates a change")
    return {
        "repo": repo.name,
        "metrics": metrics,
        "scores": scores,
        "banned_detail": measured["banned_regex"],
        "ci_stats": stats or {},
        "safety_failures": safety,
        "lane": "gate" if any(f["pull_request"] for f in flows) else "local",
    }


def merge_thresholds(path: Path | None) -> dict:
    merged = {k: dict(v) for k, v in DEFAULT_THRESHOLDS.items()}
    if path is None:
        return merged
    try:
        custom = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"error: cannot read thresholds {path}: {exc}") from None
    for name, marks in (custom or {}).items():
        if name not in merged or not isinstance(marks, dict):
            raise SystemExit(f"error: unknown threshold {name!r}; use one of {', '.join(merged)}")
        merged[name].update({k: v for k, v in marks.items() if k in ("baseline", "floor", "stretch")})
    return merged


def markdown(results: list[dict], thresholds: dict) -> str:
    cols = [c for c in LABELS if any(c in r["metrics"] for r in results)]
    lines = [
        "### CI scorecard",
        "",
        "| Repo | Lane | " + " | ".join(LABELS[c] for c in cols) + " | Safety |",
        "| --- | --- | " + " | ".join("---" for _ in cols) + " | --- |",
    ]
    for r in results:
        cells = []
        for c in cols:
            value = r["metrics"].get(c)
            cells.append("-" if value is None else f"{value:g} ({r['scores'][c]})")
        safety = "FAIL: " + "; ".join(r["safety_failures"]) if r["safety_failures"] else "ok"
        lines.append(f"| {r['repo']} | {r['lane']} | " + " | ".join(cells) + f" | {safety} |")
    lines += ["", "Marks (lower is better): " + "; ".join(
        f"{LABELS[c]} stretch {thresholds[c]['stretch']:g} / floor {thresholds[c]['floor']:g} / baseline {thresholds[c]['baseline']:g}"
        for c in cols
    )]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ci-benchmark.py", description="Score repos on CI and test weight.")
    parser.add_argument("--repos", nargs="+", type=Path, required=True, help="repo folders to score")
    parser.add_argument("--ci-stats", type=Path, help="JSON of run stats keyed by repo folder name")
    parser.add_argument("--thresholds", type=Path, help="JSON overriding baseline, floor and stretch marks")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    parser.add_argument("--strict", action="store_true", help="also exit 1 when any metric is over its floor")
    args = parser.parse_args(argv)
    thresholds = merge_thresholds(args.thresholds)
    stats: dict = {}
    if args.ci_stats:
        try:
            stats = json.loads(args.ci_stats.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            print(f"error: cannot read {args.ci_stats}: {exc}", file=sys.stderr)
            return 2
    budget_tool = load_budget_tool()
    results = []
    for repo in args.repos:
        repo = repo.resolve()
        if not repo.is_dir():
            print(f"error: {repo} is not a folder", file=sys.stderr)
            return 2
        results.append(analyze(repo, budget_tool, thresholds, stats.get(repo.name)))
    if args.format == "json":
        print(json.dumps({"thresholds": thresholds, "repos": results}, indent=2, sort_keys=True))
    else:
        sys.stdout.write(markdown(results, thresholds))
    unsafe = any(r["safety_failures"] for r in results)
    over = args.strict and any(s == "fail" for r in results for s in r["scores"].values())
    return 1 if unsafe or over else 0


if __name__ == "__main__":
    sys.exit(main())
