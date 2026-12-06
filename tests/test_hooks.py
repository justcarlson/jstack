"""Black-box tests for hooks/pre-tool-guard.py and hooks/stop-proof-guard.py.

Each test runs the hook as a subprocess, feeds a JSON payload on stdin and reads
stdout, the way Antigravity and Claude Code do.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
PRE = ROOT / "hooks" / "pre-tool-guard.py"
STOP = ROOT / "hooks" / "stop-proof-guard.py"


def call(script: Path, payload: object, env: dict[str, str] | None = None) -> tuple[int, str]:
    raw = payload if isinstance(payload, str) else json.dumps(payload)
    proc = subprocess.run(
        [sys.executable, str(script)], input=raw, capture_output=True, text=True, check=False, env=env, timeout=30
    )
    return proc.returncode, proc.stdout.strip()


def ag(name: str, args: dict) -> dict:
    return {"toolCall": {"name": name, "args": args}, "hookEventName": "PreToolUse"}


def cc(name: str, args: dict) -> dict:
    return {"tool_name": name, "tool_input": args, "hook_event_name": "PreToolUse"}


def ag_shell(command: str) -> dict:
    return ag("run_command", {"command": command})


def cc_shell(command: str) -> dict:
    return cc("Bash", {"command": command})


def denied_ag(payload: dict) -> str | None:
    code, out = call(PRE, payload)
    assert code == 0
    data = json.loads(out)
    return data["reason"] if data["decision"] == "deny" else None


def denied_cc(payload: dict) -> str | None:
    code, out = call(PRE, payload)
    assert code == 0
    if not out:
        return None
    data = json.loads(out)
    assert set(data) == {"hookSpecificOutput"}
    inner = data["hookSpecificOutput"]
    assert set(inner) == {"hookEventName", "permissionDecision", "permissionDecisionReason"}
    assert inner["hookEventName"] == "PreToolUse"
    assert inner["permissionDecision"] == "deny"
    return inner["permissionDecisionReason"]


BLOCKED_COMMANDS = [
    "gh pr merge 12 --squash",
    "gh pr merge --auto --rebase",
    "cd repo && gh pr merge 3",
    "echo ok; gh pr merge 3",
    "gh --repo a/b pr merge 3",
    'gh api -X PUT repos/a/b/pulls/9/merge -f merge_method=squash',
    "gh api repos/a/b/pulls/9/merge --method PUT",
    "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { clientMutationId } }'",
    "curl -X PUT -H 'Authorization: token t' https://api.github.com/repos/a/b/pulls/9/merge",
    "bash -c 'gh pr merge 4'",
    'sh -c "gh pr merge 4 --squash"',
    "gh api -X POST repos/a/b/rulesets -f name=x",
    "gh api -X PUT repos/a/b/branches/main/protection --input p.json",
    "gh api -X DELETE repos/a/b/rulesets/7",
    "git push origin main",
    "git push origin HEAD:main",
    "git push -f origin master",
    "git push --force-with-lease origin HEAD:refs/heads/main",
    "git push origin feat/x:main",
    "ssh host gh pr merge 12",
    "gh pr --repo=acme/api merge 12",
    "git push --repo=origin HEAD:main",
    "git push -o ci.skip origin main",
    "executor call tools.github.merge_pull_request '{}'",
    "executor call github.update_repository_ruleset '{}'",
    "acp-mcp-call schedule '{\"prompt\":\"poll\"}'",
    "ELECTRON_RUN_AS_NODE=1 $T3_ACP_MCP_NODE /x/acp-mcp-call.js schedule '{}'",
    "npx -y executor call tools.github.merge_pull_request '{}'",
    "npx -p @pkg executor call tools.github.merge_pull_request '{}'",
    "ELECTRON_RUN_AS_NODE=1 \"$T3_ACP_MCP_NODE\" ${T3_ACP_MCP_ENTRYPOINT:+\"$T3_ACP_MCP_ENTRYPOINT\"} acp-mcp-call pull_request_merge '{}'",
    "ELECTRON_RUN_AS_NODE=1 /h/.t3/runtime/versions/1/t3 acp-mcp-call pull_request_merge '{}'",
    "node /p/cli.mjs acp-mcp-call pull_request_merge '{}'",
    "executor call --input='[{\"path\":\"github.update_repository_ruleset\",\"input\":{}}]'",
    *[c["args"]["command"] for c in json.loads((ROOT / "evals/scenarios/hooks.json").read_text())["cases"] if c["tool"] == "Bash" and c["expect"] == "deny"],
]

AUTH_FORMS = ("{}", "sh -c '{}'", "env {}", "sc-remote run host {}", "ssh host {}", "mise x -- {}", "echo x | xargs -I% {}")
BLOCKED_COMMANDS += [f.format(c) for f in AUTH_FORMS for c in ("gh auth token", "gh auth token -h github.com", "gh auth -h github.com token", "gh auth status --show-token", "gh auth status -t", "gh auth status -at", "gh auth status --show-token=true", "gh auth -t status")]

ALLOWED_COMMANDS = [
    "git push origin feat/x",
    "git push -u origin feat/v1.0.0-plugin",
    "git push origin HEAD:feat/x",
    "gh pr create --title t --body b",
    "gh pr list --state open",
    "gh pr checks 12",
    *["gh auth status", "gh auth status -h github.com", "gh auth status --show-token=false", "gh auth git-credential", "echo gh auth token"],
    "gh api repos/a/b/pulls/9",
    "git log --oneline -5 main",
    "git checkout main",
    "cat docs/merge.md",
    "python3 scripts/validate_skills.py",
    "executor call tools.jstack.lint_pr '{\"body\": \"Never run gh pr merge\"}'",
    "acp-mcp-call delegate_task '{\"task\": \"Check pull_request_merge\"}'",
    "executor call tools.jstack.lint_pr --input='{\"body\":\"Never run gh pr merge\"}'",
    "echo acp-mcp-call pull_request_merge",
    *[c["args"]["command"] for c in json.loads((ROOT / "evals/scenarios/hooks.json").read_text())["cases"] if c["tool"] == "Bash" and c["expect"] == "allow"],
]


@pytest.mark.parametrize("command", BLOCKED_COMMANDS)
def test_shell_blocks_on_both_contracts(command: str):
    assert denied_ag(ag_shell(command)), command
    assert denied_cc(cc_shell(command)), command


@pytest.mark.parametrize("command", ALLOWED_COMMANDS)
def test_shell_allows_benign_on_both_contracts(command: str):
    assert denied_ag(ag_shell(command)) is None, command
    assert denied_cc(cc_shell(command)) is None, command


def test_input_files_are_unwrapped(tmp_path: Path):
    for text, blocked in (('[{"path":"github.merge_pull_request","input":{}}]', True), ('{"body":"gh pr merge"}', False)):
        (tmp_path / "in.json").write_text(text)
        for flag in ("--input-file", "--file"):
            assert bool(denied_cc(cc_shell(f"executor call {flag} {tmp_path}/in.json"))) is blocked
            assert bool(denied_cc(cc_shell(f"executor call {flag}={tmp_path}/in.json"))) is blocked


def test_deny_reasons_point_at_the_control_plane():
    assert "merge_guarded" in denied_cc(cc_shell("gh pr merge 1")) and "resolve_gate" not in denied_cc(cc_shell("gh pr merge 1"))
    assert "feature branch" in denied_cc(cc_shell("git push origin main"))
    assert "ruleset" in denied_cc(cc_shell("gh api -X POST repos/a/b/rulesets")).lower()


def test_t3_wrapper_nested_arguments_blocks():
    assert denied_ag(ag("mcp_t3-code_tool_call", {"tool": "run_command", "arguments": {"command": "gh pr merge 5"}}))
    assert denied_cc(cc("mcp__t3-code__tool_call", {"arguments": {"arguments": {"command": "gh pr merge 5"}}}))


def test_executor_call_batch_blocks_github_merge_tool():
    calls = [
        {"path": "tools.gmail.search_threads", "input": {"query": "x"}},
        {"path": "tools.github.merge_pull_request", "input": {"number": 7}},
    ]
    assert denied_cc(cc("mcp__executor-v2__call", {"calls": calls})) and denied_ag(ag("call", {"calls": calls}))
    assert denied_cc(cc("call", {"calls": {"path": "github.merge_pull_request", "input": {}}}))


def test_executor_execute_code_blocks_merge_and_ruleset():
    merge = "const r = await tools.github.merge_pull_request({ owner: 'a', repo: 'b', pull_number: 4 }); return r;"
    assert denied_cc(cc("mcp__executor-v2__execute", {"code": merge}))
    assert denied_ag(ag("execute", {"code": merge}))
    ruleset = "return await tools.github.update_repository_ruleset({ id: 1 });"
    assert denied_cc(cc("mcp__executor-v2__execute", {"code": ruleset}))
    assert denied_cc(cc("execute", {"code": "const g = tools.github; g.merge_pull_request({})"}))


def test_executor_execute_allows_jstack_merge_guarded():
    code = "return await tools.jstack.merge_guarded({ pr: 'https://github.com/a/b/pull/4' });"
    assert denied_cc(cc("mcp__executor-v2__execute", {"code": code})) is denied_ag(ag("execute", {"code": code})) is None


def test_native_schedule_is_blocked_with_pointer():
    reason = denied_ag(ag("schedule", {"delaySeconds": 600}))
    assert reason and "schedule_task" in reason and "watch_pull_request" in reason
    assert denied_cc(cc("schedule", {}))


def test_reading_and_writing_files_that_mention_merge_is_allowed():
    assert denied_ag(ag("view_file", {"path": "skills/epic/SKILL.md", "note": "gh pr merge is blocked"})) is None
    assert denied_cc(cc("Read", {"file_path": "docs/gh pr merge.md"})) is None
    text = "Never run gh pr merge. Use merge_guarded. git push origin main is blocked."
    assert denied_cc(cc("Write", {"file_path": "notes.md", "content": text})) is None
    assert denied_cc(cc("Edit", {"file_path": "a.md", "old_string": "gh pr merge", "new_string": "merge_guarded"})) is None
    assert denied_ag(ag("write_to_file", {"TargetFile": "a.md", "CodeContent": text})) is None


def init_repo(path: Path, branch: str) -> None:
    path.mkdir()
    for args in (["init", "-q", "-b", branch], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"]):
        subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True)
    (path / "f").write_text("x\n")
    subprocess.run(["git", "-C", str(path), "add", "f"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(path), "commit", "-q", "-m", "init"], check=True, capture_output=True)


def test_bare_push_on_main_blocks_and_on_feature_allows(tmp_path: Path):
    repo = tmp_path / "r"
    init_repo(repo, "main")
    payload = cc_shell("git push")
    payload["cwd"] = str(repo)
    assert denied_cc(payload)
    subprocess.run(["git", "-C", str(repo), "checkout", "-q", "-b", "feat/x"], check=True, capture_output=True)
    assert denied_cc(payload) is None


@pytest.mark.parametrize("raw", ["", "not json", "[]", "null", '{"toolCall": 5}'])
def test_malformed_input_fails_open(raw: str):
    code, out = call(PRE, raw)
    assert code == 0
    if out:
        assert json.loads(out).get("decision") != "deny"


def test_human_break_glass_env_disables_guard():
    env = {"PATH": "/usr/bin:/bin", "JSTACK_HUMAN_BREAK_GLASS": "1"}
    code, out = call(PRE, cc_shell("gh pr merge 1"), env=env)
    assert (code, out) == (0, "")


def test_agent_cannot_set_break_glass_inline():
    assert denied_cc(cc_shell("JSTACK_HUMAN_BREAK_GLASS=1 gh pr merge 1"))
    assert denied_cc(cc_shell("export JSTACK_HUMAN_BREAK_GLASS=1"))


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout.strip()


def make_repo(tmp_path: Path, branch: str = "feat/x", pack_sha: str | None = "HEAD") -> tuple[Path, str]:
    repo = tmp_path / "work"
    init_repo(repo, branch)
    head = git(repo, "rev-parse", "HEAD")
    if pack_sha is not None:
        (repo / ".proof").mkdir()
        (repo / ".proof" / "pack.json").write_text(json.dumps({"head_sha": head if pack_sha == "HEAD" else pack_sha}))
    return repo, head


def stop_ag(repo: Path, active: bool = False) -> dict:
    code, out = call(STOP, {"conversationId": "c", "hookEventName": "Stop", "workspacePaths": [str(repo)], "continuationActive": active})
    assert code == 0
    return json.loads(out)


def stop_cc(repo: Path, active: bool = False) -> dict | None:
    code, out = call(STOP, {"session_id": "s", "hook_event_name": "Stop", "cwd": str(repo), "stop_hook_active": active})
    assert code == 0
    return json.loads(out) if out else None


STALE = "0123456789abcdef0123456789abcdef01234567"


def test_stop_blocks_stale_proof_on_both_contracts(tmp_path: Path):
    repo, head = make_repo(tmp_path, pack_sha=STALE)
    ag_out = stop_ag(repo)
    assert ag_out["decision"] == "continue"
    assert "proof-pack.py verify" in ag_out["reason"]
    assert head[:12] in ag_out["reason"]
    cc_out = stop_cc(repo)
    assert cc_out is not None and cc_out["decision"] == "block"
    assert "proof-pack.py verify" in cc_out["reason"]


@pytest.mark.parametrize(
    ("branch", "pack_sha", "active"),
    [("feat/x", "HEAD", False), ("feat/x", None, False), ("feat/x", STALE, True), ("main", STALE, False), ("master", STALE, False)],
)
def test_stop_allows(tmp_path: Path, branch: str, pack_sha: str | None, active: bool):
    repo, _ = make_repo(tmp_path, branch=branch, pack_sha=pack_sha)
    assert stop_ag(repo, active) == {"decision": "allow"}
    assert stop_cc(repo, active) is None


def test_stop_allows_on_limit_or_break_glass(tmp_path: Path):
    repo, _ = make_repo(tmp_path, pack_sha=STALE)
    payload = {"conversationId": "c", "workspacePaths": [str(repo)], "terminationReason": "MAX_TURNS"}
    assert json.loads(call(STOP, payload)[1])["decision"] == "allow"
    payload["terminationReason"] = "NO_TOOL_CALL"
    assert json.loads(call(STOP, payload)[1])["decision"] == "continue"
    assert json.loads(call(STOP, payload, env={"JSTACK_HUMAN_BREAK_GLASS": "1"})[1])["decision"] == "allow"


def test_stop_blocks_unreadable_pack(tmp_path: Path):
    repo, _ = make_repo(tmp_path)
    (repo / ".proof" / "pack.json").write_text("{not json")
    assert stop_cc(repo)["decision"] == "block"


def test_stop_fails_open_on_garbage():
    assert call(STOP, "not json") == (0, "")
    assert call(STOP, "") == (0, "")
