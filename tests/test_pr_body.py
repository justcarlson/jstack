"""Tests for skills/pr/scripts/check-pr-body.py and its CI wiring."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "skills" / "pr" / "scripts" / "check-pr-body.py"


def lint(body: str, *args: str) -> tuple[int, str]:
    env = {"PR_BODY": body, "PATH": os.environ.get("PATH", "")}
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], env=env, capture_output=True, text=True, check=False)
    return proc.returncode, proc.stdout


VALID = """## Summary

One sentence.

```text
src/
└── thing.py
```

## Evidence

- **Before:** test_x failed
  **After:** test_x passed

## Merge Danger

**Door:** two-way

**Blast Radius:** tiny
"""


def test_body_from_file_and_stdin(tmp_path):
    body = tmp_path / "body.md"
    body.write_text(VALID)
    base = [sys.executable, "-I", str(SCRIPT)]
    assert subprocess.run([*base, str(body)], capture_output=True, check=False).returncode == 0
    assert subprocess.run([*base, "-"], input=VALID.encode(), capture_output=True, check=False).returncode == 0
    assert subprocess.run([*base, str(tmp_path / "nope.md")], capture_output=True, check=False).returncode == 2


def test_new_tests_section_required_only_with_net_test_lines():
    assert lint(VALID, "--require-new-tests", "--test-loc", "0")[0] == 0
    code, out = lint(VALID, "--require-new-tests", "--test-loc", "12")
    assert code == 1
    assert "### New tests" in out
    with_section = VALID + "\n### New tests\n\n- test_x: guards the auth redirect\n"
    assert lint(with_section, "--require-new-tests", "--test-loc", "12")[0] == 0


@pytest.mark.parametrize("door", ["two-way", "Two-way", "one-way"])
def test_valid_body_passes(door):
    code, out = lint(VALID.replace("two-way", door))
    assert code == 0, out


@pytest.mark.parametrize(
    ("body", "message"),
    [
        (VALID.replace("```text\nsrc/\n└── thing.py\n```\n", ""), "Summary needs a visual"),
        ("Hello!\n\n" + VALID, "no preamble"),
        (VALID.replace("## Evidence", "## TMP").replace("## Merge Danger", "## Evidence").replace("## TMP", "## Merge Danger"), "once each and in that order"),
        (VALID.replace("tiny", "tiny\n\n<optional: more>"), "Replace template placeholders"),
    ],
)
def test_malformed_body_fails(body, message):
    code, out = lint(body)
    assert code == 1 and message in out


@pytest.mark.parametrize("label", ["Before", "After"])
def test_empty_evidence_label_fails(label):
    other = "After" if label == "Before" else "Before"
    body = VALID.replace("test_x failed", "") if label == "Before" else VALID.replace("test_x passed", "")
    code, out = lint(body)
    assert code == 1
    assert f"**{label}:**" in out
    assert f"**{other}:**" not in out


SOL = "\nReviewed with sol-loop: {} round{}\n"
TABLE = "\n## Review ledger\n\n| Id | Reviewer | Round | Severity | Decision | Reason |\n| --- | --- | --- | --- | --- | --- |\n"
CLEAN, ROW = "\n## Review ledger\n\nNo findings.\n", "| {} | opus | 1 | {} | {} | {} |\n"


@pytest.mark.parametrize(
    ("tail", "message"),
    [
        ("", None),
        (SOL.format(1, ""), "lacks a ## Review ledger"),
        ("\n## Council review\n\nRounds: 1\n", "lacks a ## Review ledger"),
        ("\n```md\n## Review ledger\n```\n" + SOL.format(1, ""), "lacks a ## Review ledger"),
        (SOL.format(1, "") + CLEAN, None),
        (SOL.format(2, "s") + CLEAN, "Multi-round"),
        ("\n## Council review\n\n| Reviewer | R1 | R2 |\n| --- | --- | --- |\n| claude-opus | 7/10 | 9/10 |\n" + CLEAN, "Multi-round"),
        ("\n## Review ledger\n\nAll good.\n", "needs a Markdown table"),
        (TABLE.replace("## Review ledger", "## Review LEDGER\n\n### Round 1") + ROW.format("S1", "should", "Accepted", ""), "subheading"),
        (TABLE + ROW.format("S1", "should", "Accepted", "fixed in abc123") + ROW.format("R2-1", "P1", "Fixed", "guard added") + ROW.format("CX-1", "should", "Fix later", "ok") + ROW.format("S2", "low", "Declined", "style"), None),
        (TABLE + ROW.format("S1", "nit", "Declined", "style only") + ROW.format("S2", "minor", "Fixed in follow-up", "ticket"), "minor/nit finding must be declined"),
        (TABLE + ROW.format("S1", "minor", "Accepted", "bad"), "minor/nit finding must be declined"),
        (TABLE + ROW.format("S1", "blocker", "Deferred", "later"), "blocker cannot be deferred"),
        (TABLE + ROW.format("S1", "should", "Accepted", ""), "needs a Reason"),
        (TABLE + ROW.format("S1", "should", "Declined", ""), "needs a Reason"),
        (TABLE + ROW.format("S1", "should", "Deferred", "   "), "needs a Reason"),
        (TABLE + ROW.format("S1", "unsure", "Accepted", ""), "Severity"),
        (TABLE + ROW.format("S1", "should", "Maybe", ""), "Decision"),
        (TABLE + ROW.format("Looks great", "should", "Accepted", ""), "not a finding id"),
        (TABLE + "| S1 | opus |\n", "cells"),
        ("\n## Review ledger\n\n| Id | Decision |\n| --- | --- |\n| S1 | Accepted |\n", "missing: severity"),
    ],
)
def test_review_ledger_rules(tail, message):
    code, out = lint(VALID + tail)
    assert code == (0 if message is None else 1) and (message is None or message in out), out
