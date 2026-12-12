"""Tests for scripts/test-budget.py and scripts/ci-benchmark.py."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"


def run(script: str, *args: str):
    return subprocess.run([sys.executable, "-I", str(SCRIPTS / script), *args], capture_output=True, text=True, check=False)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    (tmp_path / "tests").mkdir()
    (tmp_path / "app.py").write_text("a = 1\nb = 2\n")
    (tmp_path / "tests" / "test_app.py").write_text("def test_a():\n    assert 1\n")
    return tmp_path


def test_write_creates_then_only_ratchets_down(repo: Path):
    assert run("test-budget.py", "--repo", str(repo), "--write").returncode == 0
    budget = json.loads((repo / "test-budget.json").read_text())
    assert budget["max_test_loc"] == 2
    (repo / "tests" / "test_app.py").write_text("def test_a():\n    assert 1\n" + "# pad\n" * 9)
    assert run("test-budget.py", "--repo", str(repo)).returncode == 1
    run("test-budget.py", "--repo", str(repo), "--write")
    assert json.loads((repo / "test-budget.json").read_text())["max_test_loc"] == 2


def test_banned_pattern_over_ceiling_fails(repo: Path):
    run("test-budget.py", "--repo", str(repo), "--write")
    (repo / "tests" / "test_app.py").write_text("def test_a():\n    m.assert_called_" + "once()\n")
    proc = run("test-budget.py", "--repo", str(repo), "--engine", "regex")
    assert proc.returncode == 1 and "mock_count_only" in proc.stderr


