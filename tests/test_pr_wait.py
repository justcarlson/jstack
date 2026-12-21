"""Tests for the patched pr-wait behaviors (patches 06, 07, 08)."""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "skills" / "babysit-pr" / "scripts" / "pr-wait"


@pytest.fixture
def prw(tmp_path, monkeypatch):
    """Load pr-wait as a module, with state in tmp_path and no real sleeping."""
    monkeypatch.setattr(sys, "dont_write_bytecode", True)
    loader = importlib.machinery.SourceFileLoader("pr_wait_under_test", str(SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    monkeypatch.setattr(module, "STATE_DIR", tmp_path)
    monkeypatch.setattr(module.time, "sleep", lambda _seconds: None)
    return module


def make_watcher(prw, gating_seen=False):
    watcher = prw.Watcher("o/r", 7, "ready", 5)
    watcher.state["gating_seen"] = gating_seen
    watcher.required = {"ci"}
    return watcher


def stub_poll_inputs(prw, watcher, monkeypatch, *, merge_state="CLEAN", reviews=None, comments=None, threads=None, check_bucket="pass"):
    pr = {"state": "OPEN", "url": "https://github.com/o/r/pull/7", "headRefOid": "a" * 40, "baseRefName": "main", "mergeStateStatus": merge_state, "author": {"login": "me"}, "viewer": "me", "baseRef": {"target": {"oid": "b" * 40}}, "comments": {"nodes": list(comments or [])}, "reviews": {"nodes": list(reviews or [])}, "reviewThreads": {"nodes": list(threads or [])}}
    checks = {"ci": {"name": "ci", "bucket": check_bucket, "link": "https://x/ci", "description": ""}}
    monkeypatch.setattr(watcher, "fetch_pr", lambda: pr)
    monkeypatch.setattr(watcher, "fetch_checks", lambda: checks)
    monkeypatch.setattr(watcher, "behind", lambda *_args: "")


# --- patch 06: a gh call that times out is a transient failure -------------


def test_timeout_retries_then_succeeds(prw, monkeypatch):
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(kwargs["timeout"])
        if len(calls) == 1:
            raise subprocess.TimeoutExpired(cmd, kwargs["timeout"])
        return subprocess.CompletedProcess(cmd, 0, "ok", "")

    monkeypatch.setattr(prw.subprocess, "run", fake_run)
    assert prw.gh(["api", "x"]).stdout == "ok"
    assert calls == [120, 120]


def test_repeated_timeouts_raise_transient_error(prw, monkeypatch):
    monkeypatch.setattr(prw.subprocess, "run", lambda cmd, **kw: (_ for _ in ()).throw(subprocess.TimeoutExpired(cmd, kw["timeout"])))
    with pytest.raises(prw.GhError) as caught:
        prw.gh(["api", "x"])
    assert caught.value.transient is True and prw.GH_TIMEOUT_SECONDS == 120


def test_required_checks_reraises_transient_error(prw, monkeypatch):
    monkeypatch.setattr(prw, "gh_lines", lambda _a: (_ for _ in ()).throw(prw.GhError("HTTP 502 Bad Gateway", True)))
    with pytest.raises(prw.GhError) as caught:
        prw.required_checks("o/r", "main")
    assert caught.value.transient is True


@pytest.mark.parametrize("msg", ["HTTP 404 Not Found", "HTTP 403 Forbidden"])
def test_required_checks_skips_non_transient_errors(prw, monkeypatch, msg):
    monkeypatch.setattr(prw, "gh_lines", lambda _a: (_ for _ in ()).throw(prw.GhError(msg, False)))
    assert prw.required_checks("o/r", "main") == set()


# --- patch 07: a failed first baseline must not save empty state -----------


def test_failed_baseline_does_not_save_state(prw, monkeypatch):
    watcher = make_watcher(prw)
    assert watcher.baseline is True
    monkeypatch.setattr(watcher, "poll", lambda: (_ for _ in ()).throw(prw.GhError("HTTP 502", True)))
    with pytest.raises(SystemExit) as caught:
        watcher.run()
    assert caught.value.code == 1 and not watcher.path.exists()


def test_recorded_baseline_saves_state(prw, monkeypatch):
    watcher = make_watcher(prw)
    assert watcher.baseline is True
    stub_poll_inputs(prw, watcher, monkeypatch, merge_state="DIRTY")
    with pytest.raises(SystemExit) as caught:
        watcher.poll()
    assert caught.value.code == 1 and watcher.recorded is True and watcher.path.exists()


# --- patch 08: --until ready with and without a gating bot -----------------


def test_ready_finishes_when_no_gating_bot_ever_reviewed(prw, monkeypatch, capsys):
    watcher = make_watcher(prw, gating_seen=False)
    stub_poll_inputs(prw, watcher, monkeypatch)
    watcher.poll()  # first poll: checks not yet stable
    with pytest.raises(SystemExit) as caught:
        watcher.poll()
    out = capsys.readouterr().out
    assert caught.value.code == 0 and "ready on aaaaaaa" in out and "no Codex, Greptile, or Macroscope on this PR" in out


def codex_node(status, sha="a" * 40, unresolved=False, cid="c1", ts="2026-01-01T00:00:10Z", review=False):
    payload = f'{{"code_review":{{"status":"{status}","commit_sha":"{sha}","has_unresolved_findings":{str(unresolved).lower()}}}}}'
    node = {"id": cid, "url": f"https://github.com/o/r/pull/7#{cid}", "author": {"login": "chatgpt-codex-connector", "__typename": "Bot"}, "body": f"Codex review\n<!-- codex-review-state:v1 {payload} -->"}
    return {**node, "state": "COMMENTED", "submittedAt": ts, "commit": {"oid": sha}} if review else {**node, "updatedAt": ts}


def run_cli_with_recorded_gh(tmp_path, pr_payload, checks_payload):
    """Black-box CLI test with recorded gh responses; exits after two polls unless pr-wait exits first."""
    state, pr_file, chk_file, shim = tmp_path / "calls.txt", tmp_path / "pr.json", tmp_path / "checks.json", tmp_path / "gh"
    pr_file.write_text(json.dumps({"data": {"viewer": {"login": "me"}, "repository": {"pullRequest": pr_payload}}}))
    chk_file.write_text(json.dumps(checks_payload))
    shim.write_text(f"#!{sys.executable}\nimport pathlib, sys\na = sys.argv[1:]\nif a[:2] == ['pr', 'view']: print('{{\"number\":7}}')\nelif a[:2] == ['api', 'graphql']:\n    c = pathlib.Path({str(state)!r}); n = int(c.read_text()) if c.exists() else 0; c.write_text(str(n + 1))\n    if n >= 2: print('stopped after 2 polls', file=sys.stderr); sys.exit(1)\n    print(pathlib.Path({str(pr_file)!r}).read_text())\nelif a[:2] == ['pr', 'checks']: print(pathlib.Path({str(chk_file)!r}).read_text())\nelif a[:2] == ['api', 'repos/o/r/rules/branches/main']: print('ci-ok')\nelif a[:2] == ['api', 'repos/o/r/compare/' + 'b'*40 + '...' + 'a'*40]: print('0')\n")
    shim.chmod(shim.stat().st_mode | stat.S_IEXEC)
    env = {**os.environ, "HOME": str(tmp_path), "PATH": f"{tmp_path}{os.pathsep}{os.environ.get('PATH', '')}"}
    runner = "import runpy, sys, time; time.sleep = lambda _s: None; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')"
    return subprocess.run([sys.executable, "-c", runner, str(SCRIPT), "7", "--repo", "o/r", "--until", "ready"], env=env, capture_output=True, text=True, timeout=20, check=False)


def codex_thread(resolved=False, tid="t1", login="chatgpt-codex-connector"):
    return {"isResolved": resolved, "path": "a.py", "line": 1, "comments": {"nodes": [{"id": tid, "url": f"https://github.com/o/r/pull/7#{tid}", "body": "bug", "author": {"login": login, "__typename": "Bot"}}]}}


@pytest.mark.parametrize(("comments", "reviews", "threads", "expected_code", "needle"), [
        ([codex_node("in_progress")], [], [], 1, "stopped after 2 polls"),
        ([codex_node("completed", sha="0" * 40)], [], [], 1, "comment '@codex review' to re-run"),
        ([codex_node("completed", unresolved=False)], [], [], 0, "ready on aaaaaaa"),
        ([codex_node("completed", unresolved=True)], [], [], 1, "blocked by codex unresolved findings"),
        ([codex_node("completed", unresolved=True)], [], [codex_thread(resolved=True)], 0, "ready on aaaaaaa"),
        ([codex_node("completed", unresolved=True)], [], [codex_thread(resolved=True, tid="t1"), codex_thread(resolved=False, tid="t2")], 1, "blocked by 1 unresolved threads"),
        ([codex_node("completed", unresolved=True)], [], [codex_thread(resolved=True, login="alice")], 1, "blocked by codex unresolved findings"),
        ([codex_node("completed", unresolved=False)], [], [codex_thread(resolved=False)], 1, "blocked by 1 unresolved threads"),
        ([codex_node("in_progress", cid="c2", ts="2026-01-01T00:05:00Z")], [codex_node("completed", cid="r1", ts="2026-01-01T00:01:00Z", review=True)], [], 1, "stopped after 2 polls"),
        ([codex_node("completed", unresolved=False, cid="c2", ts="2026-01-01T00:05:00Z")], [codex_node("completed", unresolved=True, cid="r1", ts="2026-01-01T00:01:00Z", review=True)], [], 0, "ready on aaaaaaa"),
])
def test_codex_review_states_via_cli(tmp_path, comments, reviews, threads, expected_code, needle):
    pr = {"state": "OPEN", "url": "https://github.com/o/r/pull/7", "headRefOid": "a" * 40, "baseRefName": "main", "mergeStateStatus": "CLEAN", "author": {"login": "me"}, "baseRef": {"target": {"oid": "b" * 40}}, "comments": {"nodes": comments}, "reviews": {"nodes": reviews}, "reviewThreads": {"nodes": threads}}
    checks = [{"name": "ci-ok", "bucket": "pass", "link": "https://x/ci", "description": ""}, {"name": "codex-lint", "bucket": "pass", "link": "https://x/l", "description": ""}]
    proc = run_cli_with_recorded_gh(tmp_path, pr, checks)
    assert proc.returncode == expected_code and needle in proc.stdout, proc.stdout + proc.stderr


def test_ready_keeps_waiting_when_gating_bot_was_seen(prw, monkeypatch, capsys):
    watcher = make_watcher(prw, gating_seen=False)
    prior_review = {"id": "r1", "author": {"login": "greptile-apps"}, "state": "COMMENTED", "commit": {"oid": "0" * 40}, "body": "earlier review", "url": "https://github.com/o/r/pull/7#pullrequestreview-1"}
    stub_poll_inputs(prw, watcher, monkeypatch, reviews=[prior_review])
    watcher.poll()
    assert watcher.state["gating_seen"] is True
    watcher.poll()
    assert "ready on" not in capsys.readouterr().out


# --- 0-CI repos: no required checks and no pull_request workflow -----------


def zero_ci_watcher(prw, monkeypatch, *, no_ci, checks=None):
    watcher = prw.Watcher("o/r", 7, "ready", 5, allow_no_ci=no_ci)
    watcher.required = None
    monkeypatch.setattr(prw, "required_checks", lambda *_args: set())
    stub_poll_inputs(prw, watcher, monkeypatch)
    monkeypatch.setattr(watcher, "fetch_checks", lambda: checks or {})
    return watcher


def test_zero_ci_repo_finishes_after_two_stable_polls(prw, monkeypatch, capsys):
    watcher = zero_ci_watcher(prw, monkeypatch, no_ci=True)
    watcher.poll()  # first poll: snapshot not yet stable
    with pytest.raises(SystemExit) as caught:
        watcher.poll()
    assert caught.value.code == 0 and "ready on aaaaaaa" in capsys.readouterr().out


def test_repo_with_pr_workflows_keeps_waiting_for_checks(prw, monkeypatch, capsys):
    watcher = zero_ci_watcher(prw, monkeypatch, no_ci=False)
    monkeypatch.setattr(prw, "has_pr_workflows", lambda _repo: True)
    watcher.poll()
    watcher.poll()
    assert watcher.no_ci is False and "ready on" not in capsys.readouterr().out


def test_unknown_workflow_state_keeps_the_guard(prw, monkeypatch, capsys):
    watcher = zero_ci_watcher(prw, monkeypatch, no_ci=False)
    monkeypatch.setattr(prw, "has_pr_workflows", lambda _repo: None)
    watcher.poll()
    watcher.poll()
    assert watcher.no_ci is False and "ready on" not in capsys.readouterr().out


def test_has_pr_workflows_reads_triggers(prw, monkeypatch):
    files = {".github/workflows/a.yml": "on:\n  push:\n    branches: [main]\n", ".github/workflows/b.yml": "# pull_request is off\non: workflow_dispatch\n", ".github/workflows/d.yml": "on:\n  push:\n    branches: [main]\nconcurrency:\n  group: ${{ github.event_name == 'pull_request' }}\njobs:\n  x:\n    if: github.event_name == 'pull_request'\n", "dynamic/dependabot": "unused"}
    monkeypatch.setattr(prw, "gh_lines", lambda _a: list(files))
    monkeypatch.setattr(prw, "gh", lambda args, allow=(0,): subprocess.CompletedProcess(args, 0, files[args[-1].split("contents/")[1]], ""))
    assert prw.has_pr_workflows("o/r") is False
    files[".github/workflows/c.yml"] = "on:\n  pull_request:\n    types: [opened]\n"
    assert prw.has_pr_workflows("o/r") is True and prw.runs_on_pull_request("on: [push, pull_request]\n") is True


def test_has_pr_workflows_api_error_is_unknown(prw, monkeypatch):
    monkeypatch.setattr(prw, "gh_lines", lambda _a: (_ for _ in ()).throw(prw.GhError("HTTP 403", False)))
    assert prw.has_pr_workflows("o/r") is None
