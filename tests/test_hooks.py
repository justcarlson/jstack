"""Black-box tests for hooks/pre-tool-guard.py and hooks/stop-proof-guard.py."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
PRE = ROOT / "hooks" / "pre-tool-guard.py"
_spec = importlib.util.spec_from_file_location("jstack_run_hook_evals", ROOT / "evals" / "run_hook_evals.py")
hook_evals = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hook_evals)


def eval_commands(expect: str) -> list[str]:
    return [c["args"]["command"] for c in hook_evals.load_cases()["cases"] if c["tool"] == "Bash" and c["expect"] == expect]

STOP = ROOT / "hooks" / "stop-proof-guard.py"


def call(script: Path, payload: object, env: dict[str, str] | None = None) -> tuple[int, str]:
    raw = payload if isinstance(payload, str) else json.dumps(payload)
    if script == PRE:
        return hook_evals.run_raw(raw, env)
    proc = subprocess.run([sys.executable, "-S", str(script)], input=raw, capture_output=True, text=True, check=False, env=env, timeout=30)
    return proc.returncode, proc.stdout.strip()


def test_pre_tool_guard_subprocess_smoke():
    for payload, want in ((cc_shell("gh auth token"), "deny"), (ag_shell("echo ok"), "allow")):
        code, out = hook_evals.call(payload, via_subprocess=True)
        assert code == 0 and want in out


def ag(name: str, args: dict) -> dict: return {"toolCall": {"name": name, "args": args}, "hookEventName": "PreToolUse"}
def cc(name: str, args: dict) -> dict: return {"tool_name": name, "tool_input": args, "hook_event_name": "PreToolUse"}
def ag_shell(command: str) -> dict: return ag("run_command", {"command": command})
def cc_shell(command: str) -> dict: return cc("Bash", {"command": command})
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
    inner = data["hookSpecificOutput"]
    assert set(data) == {"hookSpecificOutput"} and set(inner) == {"hookEventName", "permissionDecision", "permissionDecisionReason"}
    assert inner["hookEventName"] == "PreToolUse" and inner["permissionDecision"] == "deny"
    return inner["permissionDecisionReason"]


BLOCKED_COMMANDS = eval_commands("deny")

AUTH_FORMS = ("{}", "sh -c '{}'", "env {}", "sc-remote run host {}", "ssh host {}", "mise x -- {}", "echo x | xargs -I% {}")
BLOCKED_COMMANDS += [f.format(c) for f in AUTH_FORMS for c in ("gh auth token", "gh auth token -h github.com", "gh auth -h github.com token", "gh auth status --show-token", "gh auth status -t", "gh auth status -at", "gh auth status --show-token=true", "gh auth -t status")]

ALLOWED_COMMANDS = ["gh auth status", "gh auth status -h github.com", "gh auth status --show-token=false", "gh auth git-credential", "echo gh auth token", *eval_commands("allow")]


@pytest.mark.parametrize("command", BLOCKED_COMMANDS)
def test_shell_blocks_on_both_contracts(command: str):
    assert denied_ag(ag_shell(command)), command
    assert denied_cc(cc_shell(command)), command


@pytest.mark.parametrize("command", ALLOWED_COMMANDS)
def test_shell_allows_benign_on_both_contracts(command: str):
    assert denied_ag(ag_shell(command)) is None, command
    assert denied_cc(cc_shell(command)) is None, command


def test_input_files_are_unwrapped(tmp_path: Path):
    for text, blocked in (('[{"path":"github.update_repository_ruleset","input":{}}]', True), ('{"body":"gh api -X POST rulesets"}', False)):
        (tmp_path / "in.json").write_text(text)
        for flag in ("--input-file", "--file"):
            assert bool(denied_cc(cc_shell(f"executor call {flag} {tmp_path}/in.json"))) is blocked
            assert bool(denied_cc(cc_shell(f"executor call {flag}={tmp_path}/in.json"))) is blocked
def init_repo(path: Path, branch: str) -> None:
    path.mkdir()
    for args in (["init", "-q", "-b", branch], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"]):
        subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True)
    (path / "f").write_text("x\n")
    subprocess.run(["git", "-C", str(path), "add", "f"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(path), "commit", "-q", "-m", "init"], check=True, capture_output=True)
def test_bare_push_on_main_blocks_and_on_feature_allows(tmp_path: Path):
    repo, payload = tmp_path / "r", cc_shell("git push")
    init_repo(repo, "main")
    payload["cwd"] = str(repo)
    assert denied_cc(payload)
    subprocess.run(["git", "-C", str(repo), "checkout", "-q", "-b", "feat/x"], check=True, capture_output=True)
    assert denied_cc(payload) is None
@pytest.mark.parametrize("raw", ["", "not json", "[]", "null", '{"toolCall": 5}'])
def test_malformed_input_fails_open(raw: str):
    code, out = call(PRE, raw)
    assert code == 0 and (not out or json.loads(out).get("decision") != "deny")
def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout.strip()
def make_repo(tmp_path: Path, branch: str = "feat/x", pack_sha: str | None = "HEAD") -> tuple[Path, str]:
    repo = tmp_path / "work"
    init_repo(repo, branch)
    head = git(repo, "rev-parse", "HEAD")
    if pack_sha is not None:
        (repo / ".proof").mkdir()
        sha = head if pack_sha == "HEAD" else pack_sha
        (repo / ".proof" / "pack.json").write_text(json.dumps({"head_sha": sha, "verified_head_sha": sha}))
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
    ag_out, cc_out = stop_ag(repo), stop_cc(repo)
    assert ag_out["decision"] == "continue" and "proof-pack.py verify" in ag_out["reason"] and head[:12] in ag_out["reason"]
    assert cc_out is not None and cc_out["decision"] == "block" and "proof-pack.py verify" in cc_out["reason"]
@pytest.mark.parametrize(("branch", "pack_sha", "active"), [("feat/x", "HEAD", False), ("feat/x", None, False), ("feat/x", STALE, True), ("main", STALE, False), ("master", STALE, False)])
def test_stop_allows(tmp_path: Path, branch: str, pack_sha: str | None, active: bool):
    repo, _ = make_repo(tmp_path, branch=branch, pack_sha=pack_sha)
    assert stop_ag(repo, active) == {"decision": "allow"} and stop_cc(repo, active) is None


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


# Settle and archive guard ---------------------------------------------------

TOP = "mcp:launch:" + "a1" * 32
CHILD = "thread:delegated-task:command%3Amcp%3Ac47f%3Adelegate-task%3Aepic-1"
WORKER = "mcp:launch:" + "b2" * 32
CONTRACTS = ("claude", "antigravity")


def organize_calls(args: dict) -> dict[str, tuple[str, dict]]:
    """Each call surface that can carry t3_thread_organize: label -> (tool, tool args)."""
    text = json.dumps(args)
    code = f"return await tools.t3code.t3_thread_organize({text});"
    return {
        "mcp-code": ("mcp__t3-code__t3_thread_organize", args), "mcp-omarchy": ("mcp__t3-omarchy__t3_thread_organize", args),
        "mcp-underscore": ("mcp_t3-code_t3_thread_organize", args), "bare": ("t3_thread_organize", args),
        "tool_call": ("mcp__t3-code__tool_call", {"name": "t3_thread_organize", "arguments": args}),
        "tool_call-str": ("mcp_t3-code_tool_call", {"tool": "t3_thread_organize", "arguments": text}),
        "call_mcp_tool": ("call_mcp_tool", {"ToolName": "t3_thread_organize", "Arguments": text}),
        "call_mcp_tool-camel": ("call_mcp_tool", {"toolName": "t3_thread_organize", "arguments": args}),
        "exec-call": ("mcp__executor-v2__call", {"calls": {"path": "tools.t3code.t3_thread_organize", "input": args}}),
        "exec-call-list": ("call", {"calls": [{"path": "tools.gmail.search_threads", "input": {}}, {"path": "t3_thread_organize", "input": args}]}),
        "exec-execute": ("mcp__executor-v2__execute", {"code": code}),
        "bash-acp": ("Bash", {"command": f"acp-mcp-call t3_thread_organize '{text}'"}),
        "bash-node": ("Bash", {"command": f"ELECTRON_RUN_AS_NODE=1 node /x/acp-mcp-call.js t3_thread_organize '{text}'"}),
        "bash-t3": ("Bash", {"command": f"t3 acp-mcp-call t3_thread_organize --input='{text}'"}),
    }


def is_denied(tool: str, tool_args: dict, contract: str, thread: str | None, extra: dict | None = None) -> bool:
    env = {"PATH": "/usr/bin:/bin", **({"T3CODE_THREAD_ID": thread} if thread else {}), **(extra or {})}
    if contract == "claude":
        _, out = call(PRE, cc(tool, tool_args), env=env)
        return bool(out) and json.loads(out)["hookSpecificOutput"]["permissionDecision"] == "deny"
    _, out = call(PRE, ag("run_command" if tool == "Bash" else tool, tool_args), env=env)
    return json.loads(out)["decision"] == "deny"


def denied_surfaces(args: dict, thread: str | None, extra: dict | None = None) -> set[str]:
    return {f"{lbl}/{c}" for lbl, (t, a) in organize_calls(args).items() for c in CONTRACTS if is_denied(t, a, c, thread, extra)}
ENC = TOP.replace(":", "%3A")
DENY = [
    ({"action": "settle"}, TOP), ({"action": "SETTLE", "threadId": ""}, TOP), ({"action": "archive", "threadId": TOP}, TOP),
    ({"action": "settle", "threadId": ENC}, TOP), ({"action": "archive", "threadId": TOP}, ENC), ({"action": "settle", "environmentId": "env-2"}, TOP),
    ({"action": "settle", "threadId": CHILD.replace("%3A", ":")}, CHILD), ({"action": "settle", "threadId": "thread:project:p1"}, "thread:subagent:s1"),
    ({"action": "archive", "threadId": "user-thread-uuid"}, CHILD),
]
ALLOW = [
    ({"action": "settle", "threadId": WORKER}, CHILD, None), ({"action": "archive", "threadId": "mcp:3f2c1d3e-0000-4000-8000-000000000000"}, CHILD, None),
    ({"action": "settle", "threadId": WORKER}, TOP, None), ({"action": "settle", "threadId": TOP, "environmentId": "env-2"}, TOP, None),
    *[({"action": a}, TOP, None) for a in ("pin", "unpin", "unsettle", "snooze", "unsnooze", "mark_unread")],
    ({"action": "settle"}, TOP, {"JSTACK_HUMAN_BREAK_GLASS": "1"}),
]
@pytest.mark.parametrize(("args", "me"), DENY)
def test_settle_denied_on_every_surface_and_contract(args: dict, me: str):
    assert denied_surfaces(args, me) == {f"{label}/{c}" for label in organize_calls(args) for c in CONTRACTS}
@pytest.mark.parametrize(("args", "me", "extra"), ALLOW)
def test_worker_settle_remote_and_other_actions_allowed(args: dict, me: str, extra: dict | None):
    assert denied_surfaces(args, me, extra) == set()
def test_free_text_about_settle_is_never_scanned():
    text = 'Never call t3_thread_organize with action settle: {"action":"settle"}'
    for tool, args in (("Write", {"file_path": "n.md", "content": text}), ("Bash", {"command": f"echo acp-mcp-call t3_thread_organize '{text}'"})):
        assert not is_denied(tool, args, "claude", TOP) and not is_denied(tool, args, "antigravity", TOP)

@pytest.mark.parametrize("case", [
    "none", "env_ok", "xdg_ok", "wrong_coord", "unset_coord", "empty_coord", "expired", "closed", "fenced",
    "bad_model", "bad_opts", "symlink", "mode_644", "council_no_lease", "explicit_overrides",
])
def test_state_file_lease_fallback_both_contracts(tmp_path: Path, case: str):
    target = {"providerInstanceId": "opencode", "model": "venice-gateway/swarm-fast", "options": {"variant": "low"}}
    lease = {"schema": "jstack.wave-lease/1", "lease_id": "l1", "run_id": "r1", "wave_id": "w1", "seat_id": "s1",
             "coordinator_id": TOP, "task_id": "t1", "nonce": "n1", "status": "active", "fenced": False,
             "expires_at": "2099-01-01T00:00:00Z", "target": target}
    state_path = tmp_path / "jstack" / "wave" / "state.json" if case == "xdg_ok" else tmp_path / "state.json"
    state_path.parent.mkdir(parents=True, exist_ok=True)
    mods = {"wrong_coord": {"coordinator_id": WORKER}, "expired": {"expires_at": "2020-01-01T00:00:00Z"},
            "closed": {"status": "closed"}, "fenced": {"fenced": True},
            "bad_model": {"target": {**target, "model": "venice-gateway/swarm-other"}},
            "bad_opts": {"target": {**target, "options": {"variant": "high"}}}}
    state_doc = json.dumps({"schema": "jstack.wave-state/1", "leases": {"l1": {**lease, **mods.get(case, {})}}})
    extra = {"XDG_STATE_HOME": str(tmp_path)} if case == "xdg_ok" else {"JSTACK_WAVE_STATE": str(state_path)}
    if case == "none":
        extra = {"XDG_STATE_HOME": str(tmp_path / "empty")}
    elif case == "symlink":
        real = tmp_path / "real.json"
        real.write_text(state_doc)
        real.chmod(0o600)
        state_path.symlink_to(real)
    elif case == "council_no_lease":
        extra, target = {"XDG_STATE_HOME": str(tmp_path / "empty"), "JSTACK_WAVE_ENFORCE": "1"}, {**target, "model": "venice-gateway/council-model", "options": {"variant": "high"}}
    else:
        state_path.write_text(state_doc)
        state_path.chmod(0o644 if case == "mode_644" else 0o600)
    extra.update({"JSTACK_WAVE_LEASE": str(tmp_path / "missing.json")} if case == "explicit_overrides" else {"T3CODE_THREAD_ID": "   "} if case == "empty_coord" else {})
    for contract in CONTRACTS:
        assert is_denied("mcp__t3-code__delegate_task", {"task": "x", "target": target}, contract, None if case in ("unset_coord", "empty_coord") else TOP, extra) is (case not in ("env_ok", "xdg_ok"))
