#!/usr/bin/env python3
"""Check a repo's tests against test-budget.json. Stdlib only.

The budget caps how much test code a repo carries and bans test-bloat
patterns (see skills/prove/references/test-bar.md). Ceilings only ratchet
down: --write lowers a ceiling to the current value, never raises one.

  test-budget.py                 check the repo in the current folder
  test-budget.py --repo DIR      check another repo
  test-budget.py --write         create test-budget.json, or ratchet it down
  test-budget.py --json          print the measured numbers as JSON
  test-budget.py --budget FILE   use another budget; its "include" and "exclude"
                                 path prefixes pick which files count

Measured: non-blank test lines, non-blank source lines, their ratio, and a
count per banned pattern. A banned count is the regex count. With ast-grep
installed, a pattern that has an ast form is counted both ways and the larger
count wins, so ast-grep can only make the check stricter. --write records that
count; a machine without ast-grep still passes, as its count is never larger.

Exit codes: 0 within budget, 1 over budget, 2 usage or config error.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import subprocess
import sys
from pathlib import Path

BUDGET_FILE = "test-budget.json"
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|spec)/|(^|/)test_[^/]*$|[._-](test|spec)\.[A-Za-z0-9]+$")
SOURCE_SUFFIXES = frozenset(
    {".py", ".sh", ".bash", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".go", ".rs", ".rb", ".java", ".kt", ".swift", ".c", ".cc", ".cpp", ".h", ".lua"}
)
SKIP_DIRS = frozenset({".git", "node_modules", "vendor", ".proof", "dist", "build", "__pycache__", ".venv", "patches"})
# A read of the repo's own files: the receiver of read_text, or the argument of readFileSync,
# is a module-level constant, a repo-root name, or a source path.
ANCHOR = (
    r"(?:\b(?:ROOT|REPO|REPO_ROOT)\b|__file__|__dirname|process\.cwd\(\)|"
    r"[\"'](?:\.?/)?(?:skills|src|lib|scripts|\.github)/)"
)
# id -> regex over test lines, plus an optional ast-grep form: (language, pattern).
BANNED: dict[str, dict] = {
    "source_read": {
        "why": "greps a repo source file's text instead of testing behavior",
        "regex": rf"\b[A-Z][A-Z0-9_]{{1,}}\.read_text\(|{ANCHOR}[^\n]*?\.read_text\(|\breadFileSync\([^)\n]*{ANCHOR}",
    },
    "minimum_floor": {
        "why": "count ratchet: rewards adding tests and blocks deleting dead ones",
        "regex": r"--minimum(?:[ =]+|\s*[\"']\s*,\s*[\"'])\d+",
    },
    "mock_count_only": {
        "why": "asserts a mock was called, not what happened",
        "regex": r"\bassert_called_once\(\)|\.toHaveBeenCalledTimes\(",
        "ast": [
            ("python", "$M.assert_called_once()"),
            ("typescript", "expect($M).toHaveBeenCalledTimes($N)"),
            ("tsx", "expect($M).toHaveBeenCalledTimes($N)"),
            ("javascript", "expect($M).toHaveBeenCalledTimes($N)"),
        ],
    },
}


def repo_files(repo: Path) -> list[str]:
    proc = subprocess.run(["git", "ls-files", "-z"], cwd=repo, capture_output=True, check=False)
    if proc.returncode == 0 and proc.stdout:
        names = [n for n in proc.stdout.decode("utf-8", "replace").split("\0") if n]
    else:
        names = [str(p.relative_to(repo)) for p in repo.rglob("*") if p.is_file()]
    return sorted(n for n in names if not SKIP_DIRS.intersection(Path(n).parts) and (repo / n).is_file())


def is_code(repo: Path, name: str) -> bool:
    suffix = Path(name).suffix
    if suffix:
        return suffix in SOURCE_SUFFIXES
    try:
        with (repo / name).open("rb") as fh:
            return fh.read(2) == b"#!"
    except OSError:
        return False


def read_lines(path: Path) -> list[str]:
    try:
        return path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []


def ast_grep_count(binary: str, repo: Path, files: list[str], spec: list[tuple[str, str]]) -> int | None:
    total = 0
    for lang, pattern in spec:
        proc = subprocess.run(
            [binary, "run", "--pattern", pattern, "--lang", lang, "--json=stream", *files],
            cwd=repo, capture_output=True, text=True, check=False,
        )
        if proc.returncode not in (0, 1):
            return None
        total += sum(1 for line in proc.stdout.splitlines() if line.strip().startswith("{"))
    return total


def in_scope(name: str, include: list[str], exclude: list[str]) -> bool:
    """True when `name` sits under an include prefix (or none are set) and under no exclude prefix."""

    def under(prefix: str) -> bool:
        return name == prefix or name.startswith(prefix.rstrip("/") + "/")

    return (not include or any(under(p) for p in include)) and not any(under(p) for p in exclude)


def measure(repo: Path, engine: str = "auto", include: list[str] | None = None, exclude: list[str] | None = None) -> dict:
    names = [n for n in repo_files(repo) if in_scope(n, include or [], exclude or [])]
    tests, sources = [], []
    for name in names:
        if is_code(repo, name):
            (tests if TEST_PATH.search(name) else sources).append(name)
    test_loc = sum(1 for n in tests for line in read_lines(repo / n) if line.strip())
    source_loc = sum(1 for n in sources for line in read_lines(repo / n) if line.strip())
    binary = shutil.which("ast-grep") if engine in ("auto", "ast-grep") else None
    banned: dict[str, int] = {}
    regex_counts: dict[str, int] = {}
    for key, rule in BANNED.items():
        pattern = re.compile(rule["regex"])
        regex_counts[key] = sum(1 for n in tests for line in read_lines(repo / n) if pattern.search(line))
        count = regex_counts[key]
        if binary and rule.get("ast") and tests:
            found = ast_grep_count(binary, repo, tests, rule["ast"])
            if found is not None:
                count = max(count, found)  # ast-grep may only make the count stricter
        banned[key] = count
    return {
        "test_loc": test_loc,
        "source_loc": source_loc,
        "test_source_ratio": round(test_loc / source_loc, 4) if source_loc else 0.0,
        "banned": banned,
        "banned_regex": regex_counts,
        "engine": "ast-grep+regex" if binary else "regex",
        "test_files": len(tests),
    }


def load_budget(path: Path) -> dict | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"error: cannot read {path.name}: {exc}") from None
    if not isinstance(data, dict):
        raise SystemExit(f"error: {path.name} must hold a JSON object")
    return data


def ceil2(value: float) -> float:
    return math.ceil(value * 100) / 100


def violations(measured: dict, budget: dict) -> list[str]:
    out: list[str] = []
    ratio_cap = budget.get("max_test_source_ratio")
    if ratio_cap is not None and measured["test_source_ratio"] > ratio_cap:
        out.append(f"test:source ratio {measured['test_source_ratio']:.2f} is over the cap {ratio_cap}")
    loc_cap = budget.get("max_test_loc")
    if loc_cap is not None and measured["test_loc"] > loc_cap:
        out.append(f"{measured['test_loc']} test lines is over the cap {loc_cap}")
    caps = budget.get("banned", {})
    for key, rule in BANNED.items():
        cap = caps.get(key, 0)
        if measured["banned"][key] > cap:
            out.append(f"{measured['banned'][key]} x {key} ({rule['why']}) is over the cap {cap}")
    return out


def ratcheted(measured: dict, budget: dict | None) -> dict:
    """The budget with each ceiling lowered to the measured value. Never raised."""
    old = budget or {}
    ratio = ceil2(measured["test_source_ratio"])
    new = {
        "_comment": "Ceilings only ratchet down: delete tests, then run scripts/test-budget.py --write.",
        "max_test_source_ratio": min(ratio, old.get("max_test_source_ratio", ratio)),
        "max_test_loc": min(measured["test_loc"], old.get("max_test_loc", measured["test_loc"])),
        "banned": {},
    }
    for scope in ("include", "exclude"):
        if old.get(scope):
            new[scope] = old[scope]
    for key in BANNED:
        now = measured["banned"][key]
        new["banned"][key] = min(now, old.get("banned", {}).get(key, now))
    return new


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="test-budget.py", description="Check a repo against test-budget.json.")
    parser.add_argument("--repo", type=Path, default=Path("."), help="repo folder (default: .)")
    parser.add_argument("--budget", type=Path, help=f"budget file (default: <repo>/{BUDGET_FILE})")
    parser.add_argument("--write", action="store_true", help="create the budget, or ratchet its ceilings down")
    parser.add_argument("--json", action="store_true", help="print measured numbers as JSON and exit 0")
    parser.add_argument("--engine", choices=("auto", "regex", "ast-grep"), default="auto")
    args = parser.parse_args(argv)
    repo = args.repo.resolve()
    if not repo.is_dir():
        print(f"error: {args.repo} is not a folder", file=sys.stderr)
        return 2
    path = args.budget or repo / BUDGET_FILE
    budget = load_budget(path)
    scope = budget or {}
    measured = measure(repo, args.engine, scope.get("include"), scope.get("exclude"))
    if args.json:
        print(json.dumps(measured, indent=2, sort_keys=True))
        return 0
    if args.write:
        new = ratcheted(measured, budget)
        path.write_text(json.dumps(new, indent=2) + "\n", encoding="utf-8")
        print(f"wrote {path.name}: ratio <= {new['max_test_source_ratio']}, {new['max_test_loc']} test lines, banned {new['banned']}")
        return 0
    if budget is None:
        print(f"error: no {path.name}; run with --write to create one", file=sys.stderr)
        return 2
    problems = violations(measured, budget)
    for problem in problems:
        print(f"over budget: {problem}", file=sys.stderr)
    if problems:
        print("Delete or rewrite the tests; see skills/prove/references/test-bar.md. Never raise a ceiling.", file=sys.stderr)
        return 1
    print(
        f"ok: {measured['test_loc']} test lines, ratio {measured['test_source_ratio']:.2f}, "
        f"banned {sum(measured['banned'].values())} ({measured['engine']})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
