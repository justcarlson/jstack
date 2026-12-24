#!/usr/bin/env python3
"""Check a PR body against the pr skill. Stdlib only.

Usage:
  check-pr-body.py BODY.md          read the body from a file
  check-pr-body.py -                read it from stdin
  PR_BODY="..." check-pr-body.py    read it from the environment

Checks: `## Summary` (with a visual), `## Evidence` (filled **Before:** and
**After:**), `## Merge Danger` (**Door:** and **Blast Radius:**), each once and
in that order, no template placeholders. With --require-new-tests, a diff that
adds net test lines also needs a `### New tests` section. A body that cites a
sol-loop or council review needs a `## Review ledger` table (Id, Severity,
Decision, Reason — non-empty Reason on every row), or `No findings.` after a
single round; low-risk PRs that skip local model review may omit the section.
Text only unless --require-new-tests runs git diff.

Exit codes: 0 ok, 1 body failed, 2 usage error. Errors print as GitHub
`::error` annotations, which also read fine in a terminal.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys

TEMPLATE_URL = "https://github.com/mattpocock/skills/blob/main/skills/engineering/pr/SKILL.md"
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|spec)/|(^|/)test_[^/]*$|[._-](test|spec)\.[A-Za-z0-9]+$")
PLACEHOLDERS = re.compile(
    r"<(?:diagram, diff-sketch, or tree|screenshot/output/[^>]*|one-way or two-way|one-word description|optional:[^>]*)>"
)
# Review ledger vocabulary, as in telemetry's github.py plus the bots' own severities.
FINDING_ID = re.compile(r"^[A-Za-z]{0,3}-?\d{1,4}(?:[.-]\d{1,3})?$")
SEVERITIES = frozenset({"blocker", "major", "should", "minor", "nit"})
SEVERITY_WORDS = {
    "critical": "blocker", "p0": "blocker", "high": "major", "p1": "major", "important": "major",
    "medium": "should", "p2": "should", "low": "minor",
}
DECISION_WORDS = {
    "accept": "accepted", "accepted": "accepted", "fixed": "accepted", "fix": "accepted", "done": "accepted",
    "applied": "accepted", "taken": "accepted",
    "decline": "declined", "declined": "declined", "rejected": "declined", "reject": "declined",
    "wontfix": "declined", "wont_fix": "declined", "won_t_fix": "declined", "disagree": "declined", "dropped": "declined",
    "defer": "deferred", "deferred": "deferred", "later": "deferred", "follow_up": "deferred", "followup": "deferred",
}
DEFER = re.compile(r"(^|_)(later|defer|deferred|followup|follow_up)(_|$)")
SOL_LOOP = re.compile(r"^Reviewed with sol-loop:\s*(\d{1,3}) rounds?\b", re.M)


def check(body: str, require_new_tests: bool = False, net_test_loc: int = 0) -> list[str]:
    body = body.replace("\r\n", "\n")
    errors: list[str] = []
    # Headings inside fenced blocks do not count.
    text = re.sub(r"(?ms)^ {0,3}(```|~~~).*?^ {0,3}\1[^\n]*$", lambda m: re.sub(r"(?m)^#", " ", m.group(0)), body)
    headings = re.findall(r"(?m)^## +(.+?)\s*$", text)
    wanted = ["Summary", "Evidence", "Merge Danger"]
    if [h for h in headings if h in wanted] != wanted:
        errors.append("Use the headings ## Summary, ## Evidence, ## Merge Danger, once each and in that order.")
    if not body.lstrip().startswith("## Summary"):
        errors.append("Start the body at ## Summary, with no preamble.")

    def section(name: str) -> str:
        match = re.search(rf"(?ms)^## +{re.escape(name)}\s*$(.*?)(?=^## |\Z)", text)
        return match.group(1) if match else ""

    summary = section("Summary")
    if not re.search(r"(?m)^ {0,3}(```|~~~)", summary) and "![" not in summary:
        errors.append("Summary needs a visual: a fenced diagram, tree, diff, or code block.")
    evidence = section("Evidence")
    for label in ("Before", "After"):
        # Content may follow on the same line or below, up to the next label.
        match = re.search(rf"(?s)\*\*{label}:\*\*(.*?)(?=\*\*(?:Before|After):\*\*|\Z)", evidence)
        if not match or not match.group(1).strip():
            errors.append(f"Evidence needs a filled **{label}:** line.")
    danger = section("Merge Danger")
    if not re.search(r"\*\*Door:\*\* *(one|two)-way\b", danger, re.I):
        errors.append("Merge Danger needs **Door:** one-way or two-way.")
    if not re.search(r"\*\*Blast Radius:\*\* *\S", danger):
        errors.append("Merge Danger needs a filled **Blast Radius:** line.")
    placeholders = PLACEHOLDERS.findall(body)
    if placeholders:
        errors.append("Replace template placeholders: " + ", ".join(sorted(set(placeholders))))
    if require_new_tests and net_test_loc > 0:
        tests = re.search(r"(?ms)^### +New tests\s*$(.*?)(?=^#{1,3} |\Z)", text)
        if not tests or not tests.group(1).strip():
            errors.append(f"The diff adds {net_test_loc} net test lines: add a filled ### New tests section naming the invariant each one guards.")
    return errors + ledger_errors(body)


# ---- Review ledger -----------------------------------------------------------
# Parsing mirrors telemetry's github.py (section, table, word, named, decided) so a
# body that passes here is read the same way when the PR is ingested.


def sections(body: str) -> tuple[dict[str, list[str]], set[str]]:
    """Lines under each `## heading` (lowercase key), skipping code fences, plus the
    headings that hold a deeper heading. Any `#`..`######` line ends a section."""
    found: dict[str, list[str]] = {}
    deep: set[str] = set()
    current, fenced = None, False
    for line in body.splitlines():
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
            continue
        if fenced:
            continue
        if re.match(r"^#{1,6}\s", line):
            match = re.match(r"^##\s+(.+?)\s*$", line)
            if match:
                current = match.group(1).lower()
                found.setdefault(current, [])
            else:
                if current and re.match(r"^#{3,6}\s", line):
                    deep.add(current)
                current = None
            continue
        if current is not None:
            found[current].append(line)
    return found, deep


def table(lines: list[str]) -> tuple[list[str], list[list[str]]]:
    """The first Markdown table in `lines` as (header cells, rows of cells)."""
    rows: list[list[str]] = []
    for line in lines:
        line = line.strip()
        if line.startswith("|"):
            cells = [c.strip() for c in line.strip("|").split("|")]
            if not all(re.match(r"^:?-{2,}:?$", c) for c in cells):
                rows.append(cells)
        elif rows:
            break
    return (rows[0], rows[1:]) if rows else ([], [])


def word(cell: str) -> str:
    """The leading word or phrase of a table cell as a snake_case token."""
    head = re.split(r"[:;(,.—–]| - ", cell.strip().strip("*_`"), maxsplit=1)[0]
    return re.sub(r"[^a-z0-9]+", "_", head.lower()).strip("_")


def named(token: str, words: dict[str, str], allowed: frozenset[str] = frozenset()) -> str:
    """The value the first one to three words of `token` name, or "other"."""
    parts = token.split("_")
    for size in range(min(len(parts), 3), 0, -1):
        head = "_".join(parts[:size])
        if head in words:
            return words[head]
        if head in allowed:
            return head
    return "other"


def decided(token: str) -> str:
    """A defer word anywhere wins: `fixed in follow-up` is deferred."""
    return "deferred" if DEFER.search(token) else named(token, DECISION_WORDS)


def council_rounds(lines: list[str]) -> int:
    for line in lines:
        match = re.match(r"^Rounds:\s*(\d{1,3})\b", line.strip())
        if match:
            return min(int(match.group(1)), 255)
    scored = [i for cells in table(lines)[1] for i, c in enumerate(cells[1:], 1) if re.match(r"^\d{1,2}(?:\.\d{1,2})?\s*/\s*10$", c)]
    return min(max(scored, default=0), 255)


def review_rounds(body: str, found: dict[str, list[str]]) -> int:
    sol = SOL_LOOP.search(body)
    rounds = min(int(sol.group(1)), 255) if sol else 0
    if "council review" in found:
        rounds = max(rounds, council_rounds(found["council review"]))
    return rounds


def untabled_errors(lines: list[str], rounds: int) -> list[str]:
    """A ledger with no table passes only as 'No findings.' after a single round."""
    if rounds > 1:
        return ["Multi-round review cannot use 'No findings.' — log all rounds' findings in ## Review ledger."]
    if any(re.fullmatch(r"\s*no findings\.?\s*", line, re.I) for line in lines):
        return []
    return ["## Review ledger needs a Markdown table or 'No findings.' (single-round clean approval only)."]


def ledger_table(body: str) -> tuple[list[str], list[list[str]], list[str]]:
    """(column names, rows, errors) of the review ledger; rows are checked only when errors is empty."""
    found, deep = sections(body)
    lines = found.get("review ledger")
    if lines is None:
        cited = SOL_LOOP.search(body) or "council review" in found
        return [], [], ["Body cites a review (sol-loop/council) but lacks a ## Review ledger section."] if cited else []
    if "review ledger" in deep:
        return [], [], ["## Review ledger must not hold a ### subheading: the table is read only up to the next heading."]
    header, rows = table(lines)
    if not header:
        return [], [], untabled_errors(lines, review_rounds(body, found))
    names = [word(h) for h in header]
    missing = [n for n in ("id", "severity", "decision", "reason") if n not in names]
    if missing:
        return names, [], [f"## Review ledger table needs the columns Id, Severity, Decision and Reason; missing: {', '.join(missing)}."]
    if not rows:
        return names, [], ["## Review ledger table has no rows; use 'No findings.' for a single-round clean approval."]
    return names, rows, []


def row_errors(number: int, cells: list[str], names: list[str]) -> list[str]:
    if len(cells) < len(names):
        return [f"Review ledger row {number} has {len(cells)} cells but the header has {len(names)}."]
    cell = dict(zip(names, cells, strict=False))
    fid = cell["id"].strip("*_` ")
    if not FINDING_ID.match(fid):
        return [f"Review ledger row {number}: Id {fid!r} is not a finding id such as S1, F2 or R2-1."]
    severity = named(word(cell["severity"]), SEVERITY_WORDS, SEVERITIES)
    decision = decided(word(cell["decision"]))
    errors: list[str] = []
    if severity == "other":
        errors.append(f"Review ledger row {fid}: Severity {cell['severity']!r} is not blocker, major, should, minor or nit.")
    if decision == "other":
        errors.append(f"Review ledger row {fid}: Decision {cell['decision']!r} is not accepted, declined or deferred.")
    if severity in ("minor", "nit") and decision != "declined":
        errors.append(f"Review ledger row {fid}: a minor/nit finding must be declined, not {decision}; reclassify a verified bug to should/blocker.")
    if severity == "blocker" and decision == "deferred":
        errors.append(f"Review ledger row {fid}: a blocker cannot be deferred; accept it or decline it with a reason.")
    if decision in ("accepted", "declined", "deferred") and not cell.get("reason", "").strip("*_`- "):
        errors.append(f"Review ledger row {fid}: a {decision} finding needs a Reason.")
    return errors


def ledger_errors(body: str) -> list[str]:
    names, rows, errors = ledger_table(body)
    return errors or [e for number, cells in enumerate(rows, 1) for e in row_errors(number, cells, names)]


def net_test_lines(base: str) -> int:
    """Net added lines in test files for `git diff base...HEAD`. 0 when git cannot say."""
    try:
        proc = subprocess.run(
            ["git", "diff", "--numstat", "--no-renames", f"{base}...HEAD"], capture_output=True, text=True, timeout=30, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return 0
    if proc.returncode != 0:
        return 0
    total = 0
    for line in proc.stdout.splitlines():
        added, removed, path = ([*line.split("\t", 2), "", "", ""])[:3]
        if added.isdigit() and removed.isdigit() and TEST_PATH.search(path):
            total += int(added) - int(removed)
    return max(total, 0)


def read_body(source: str | None) -> str | None:
    if source == "-":
        return sys.stdin.read()
    if source:
        try:
            with open(source, encoding="utf-8") as fh:
                return fh.read()
        except OSError as exc:
            print(f"error: cannot read {source}: {exc.strerror}", file=sys.stderr)
            return None
    return os.environ.get("PR_BODY") or ""


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="check-pr-body.py", description="Check a PR body against the pr skill.")
    parser.add_argument("body", nargs="?", help="body file, or - for stdin (default: $PR_BODY)")
    parser.add_argument("--require-new-tests", action="store_true", help="need ### New tests when the diff adds net test lines")
    parser.add_argument("--base", default="origin/main", help="base ref for the test line count (default: origin/main)")
    parser.add_argument("--test-loc", type=int, help="net test lines, instead of reading git")
    args = parser.parse_args(argv)
    body = read_body(args.body)
    if body is None:
        return 2
    loc = args.test_loc if args.test_loc is not None else (net_test_lines(args.base) if args.require_new_tests else 0)
    errors = check(body, args.require_new_tests, loc)
    for error in errors:
        print(f"::error title=PR body::{error}")
    if errors:
        print(f"Template: {TEMPLATE_URL}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
