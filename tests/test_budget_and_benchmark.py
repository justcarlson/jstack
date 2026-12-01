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


def test_benchmark_flags_edited_triggers_and_unsafe_zero_ci(repo: Path, tmp_path: Path):
    flows = repo / ".github" / "workflows"
    flows.mkdir(parents=True)
    (flows / "ci.yml").write_text("on:\n  pull_request:\n    types: [opened, edited]\njobs:\n  ci-ok:\n    runs-on: x\n")
    # An `edited` type on another event must not count.
    (flows / "bots.yml").write_text("on:\r\n  issues:\r\n    types: [edited]\r\n")
    proc = run("ci-benchmark.py", "--repos", str(repo), "--format", "json")
    row = json.loads(proc.stdout)["repos"][0]
    assert proc.returncode == 0
    assert row["metrics"]["edited_triggers"] == 1 and row["metrics"]["jobs"] == 1 and row["scores"]["edited_triggers"] == "fail"
    (flows / "ci.yml").unlink()
    (flows / "bots.yml").unlink()
    unsafe = run("ci-benchmark.py", "--repos", str(repo))
    assert unsafe.returncode == 1 and "nothing gates a change" in unsafe.stdout
    # A recipe that only starts with "check" is not the check recipe.
    (repo / "justfile").write_text("check-format:\n    ruff format\n")
    assert run("ci-benchmark.py", "--repos", str(repo)).returncode == 1
    (repo / "justfile").write_text("check *args:\n    pytest\n")
    assert run("ci-benchmark.py", "--repos", str(repo)).returncode == 0
