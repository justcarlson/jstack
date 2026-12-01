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
    proc = subprocess.run(
        [sys.executable, "-I", str(SCRIPT), *args],
        env={"PR_BODY": body, "PATH": os.environ.get("PATH", "")},
        capture_output=True,
        text=True,
        check=False,
    )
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


def test_valid_body_passes():
    code, out = lint(VALID)
    assert code == 0, out


def test_two_way_door_passes_and_one_way_passes():
    assert lint(VALID.replace("two-way", "Two-way"))[0] == 0
    assert lint(VALID.replace("two-way", "one-way"))[0] == 0


def test_missing_visual_fails():
    body = VALID.replace("```text\nsrc/\n└── thing.py\n```\n", "")
    code, out = lint(body)
    assert code == 1
    assert "Summary needs a visual" in out


def test_preamble_fails():
    code, out = lint("Hello!\n\n" + VALID)
    assert code == 1
    assert "no preamble" in out


def test_wrong_heading_order_fails():
    body = VALID.replace("## Evidence", "## TMP").replace("## Merge Danger", "## Evidence").replace("## TMP", "## Merge Danger")
    code, out = lint(body)
    assert code == 1
    assert "once each and in that order" in out


def test_placeholder_fails():
    code, out = lint(VALID.replace("tiny", "tiny\n\n<optional: more>"))
    assert code == 1
    assert "Replace template placeholders" in out


@pytest.mark.parametrize("label", ["Before", "After"])
def test_empty_evidence_label_fails(label):
    other = "After" if label == "Before" else "Before"
    body = VALID.replace("test_x failed", "") if label == "Before" else VALID.replace("test_x passed", "")
    code, out = lint(body)
    assert code == 1
    assert f"**{label}:**" in out
    assert f"**{other}:**" not in out
