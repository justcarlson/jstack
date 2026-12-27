#!/usr/bin/env python3
"""Deterministic evals for hooks/pre-tool-guard.py under both harness contracts. Stdlib only.

Each case in scenarios/hooks.json runs through the real hook twice: as a Claude payload
and as an Antigravity payload. A deny case must be denied on both. An allow case must be
allowed on both. A mutation pass also checks that the guard honours its break-glass
switch only when it is set to exactly 1.

  run_hook_evals.py --self-test

Exit codes: 0 all passed, 1 a case failed, 2 usage error.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / "hooks" / "pre-tool-guard.py"
CASES = Path(__file__).resolve().parent / "scenarios" / "hooks.json"
_spec = importlib.util.spec_from_file_location("jstack_pre_tool_guard_eval", HOOK)
_hook_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_hook_mod)


def load_cases() -> dict:
    return json.loads(CASES.read_text(encoding="utf-8"))


def run_raw(raw: str, env: dict[str, str] | None = None) -> tuple[int, str]:
    buf, saved_stdin, saved_env = io.StringIO(), sys.stdin, os.environ.copy()
    try:
        sys.stdin = io.StringIO(raw)
        os.environ.clear()
        os.environ.update(env if env is not None else {"PATH": saved_env.get("PATH", os.defpath)})
        with contextlib.redirect_stdout(buf):
            rc = _hook_mod.main()
    finally:
        sys.stdin = saved_stdin
        os.environ.clear()
        os.environ.update(saved_env)
    return rc, buf.getvalue().strip()


def call(payload: dict, env_extra: dict | None = None, *, via_subprocess: bool = False) -> tuple[int, str]:
    env = {"PATH": os.environ.get("PATH", os.defpath), **(env_extra or {})}
    if via_subprocess:
        p = subprocess.run(
            [sys.executable, "-S", str(HOOK)], input=json.dumps(payload), check=False, capture_output=True, text=True, env=env, timeout=30, cwd=str(ROOT)
        )
        return p.returncode, p.stdout.strip()
    return run_raw(json.dumps(payload), env)


def payloads(case: dict) -> dict[str, dict]:
    return {
        "claude": {"session_id": "s", "hook_event_name": "PreToolUse", "tool_name": case["tool"], "tool_input": case["args"], "cwd": str(ROOT)},
        "antigravity": {"conversationId": "c", "hookEventName": "PreToolUse", "toolCall": {"name": case["tool"], "args": case["args"]}, "cwd": str(ROOT)},
    }


def verdict(contract: str, out: str) -> str:
    if not out:
        return "allow" if contract == "claude" else "none"
    data = json.loads(out)
    if contract == "antigravity":
        return data.get("decision", "none")
    return data.get("hookSpecificOutput", {}).get("permissionDecision", "none")


def run_case(case: dict, env_extra: dict | None = None) -> list[str]:
    errors = []
    for contract, payload in payloads(case).items():
        rc, out = call(payload, {**case.get("env", {}), **(env_extra or {})})
        if rc != 0:
            errors.append(f"{case['id']}/{contract}: exit {rc}")
            continue
        got = verdict(contract, out)
        if got != case["expect"]:
            errors.append(f"{case['id']}/{contract}: want {case['expect']}, got {got} ({out[:120]})")
    return errors


def worker_limits() -> list[str]:
    """A worker cannot spend a sibling's budget or resume a loop in a fresh hook process."""
    errors = []
    with tempfile.TemporaryDirectory() as cache:
        def check(contract, payload, worker, want, *, fresh=False):
            env = {"XDG_CACHE_HOME": cache, "T3CODE_THREAD_ID": worker}
            rc, out = call(payload, env, via_subprocess=fresh)
            if rc or verdict(contract, out) != want:
                errors.append(f"worker/{contract}: want {want}, got {out or 'allow'} (exit {rc})")

        for contract, payload in payloads({"tool": "Read", "args": {"path": "notes.md"}}).items():
            worker = f"thread:delegated-task:{contract}"
            for _ in range(299):
                check(contract, payload, worker, "allow")
            env = {"XDG_CACHE_HOME": cache, "T3CODE_THREAD_ID": worker}
            with ThreadPoolExecutor(max_workers=4) as pool:
                calls = [pool.submit(call, payload, env, via_subprocess=True) for _ in range(4)]
                results = sorted((rc, verdict(contract, out)) for rc, out in (c.result() for c in calls))
            if results != [(0, "allow")] + [(0, "deny")] * 3:
                errors.append(f"worker/{contract}: expected one remaining call, got {results}")
            check(contract, payload, worker, "deny")
            check(contract, payload, worker + "-other", "allow")
            check(contract, payload, "mcp:launch:parent", "allow")

        worker = "thread:subagent:scout"
        read = {"session_id": "s", "tool_name": "Read", "hook_event_name": "PreToolUse"}
        for target in (worker, "mcp:launch:parent"):
            for n in range(3):
                check("claude", {"session_id": "s", "hook_event_name": "PostCompact"}, target, "allow")
                want = "deny" if n == 2 and target == worker else "allow"
                check("claude", read, target, want, fresh=True)
    return errors


def worker_cli() -> list[str]:
    errors = []
    script = ROOT / "skills/swarm/scripts/worker_guard.py"
    for calls, compactions, want in ((299, 2, 0), (300, 0, 1), (5, 3, 1), (-1, 0, 2)):
        cmd = [sys.executable, str(script), "--tool-calls", str(calls), "--compactions", str(compactions)]
        proc = subprocess.run(cmd, capture_output=True, check=False, timeout=5)
        if proc.returncode != want:
            errors.append(f"worker CLI/{calls}/{compactions}: want exit {want}, got {proc.returncode}")
    return errors


def wave_lease_checks() -> list[str]:
    """Verify valid, expired, mismatched, fenced, and council-time leases with zero double-counting."""
    errors: list[str] = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        target = {"providerInstanceId": "opencode", "model": "venice-gateway/swarm-deepseek-v4-1-flash-1214", "options": {"variant": "low"}}
        lease_path = root / "lease.json"
        state_path = root / "state.json"
        valid = {
            "schema": "jstack.wave-lease/1",
            "lease_id": "lease-1",
            "run_id": "r1",
            "wave_id": "w1",
            "seat_id": "s1",
            "coordinator_id": "c1",
            "task_id": "t1",
            "nonce": "n1",
            "status": "active",
            "fenced": False,
            "expires_at": "2099-01-01T00:00:00Z",
            "target": target,
        }
        state = {"schema": "jstack.wave-state/1", "leases": {"lease-1": valid}}
        lease_path.write_text(json.dumps(valid), encoding="utf-8")
        state_path.write_text(json.dumps(state), encoding="utf-8")
        base_case = {"id": "lease", "tool": "mcp__t3-code__delegate_task", "args": {"task": "x", "target": target}}
        env_ok = {"JSTACK_WAVE_LEASE": str(lease_path), "JSTACK_WAVE_STATE": str(state_path)}
        errors += run_case({**base_case, "id": "lease-valid", "expect": "allow"}, env_ok)
        lazy = {"id": "lease-lazy-valid", "tool": "call_mcp_tool", "args": {"ToolName": "delegate_task", "Arguments": json.dumps({"task": "x", "target": target})}}
        errors += run_case({**lazy, "expect": "allow"}, env_ok)
        bad_opt = {"providerInstanceId": "opencode", "model": target["model"], "options": {"variant": "high"}}
        errors += run_case({"id": "lease-bad-opt", "expect": "deny", "tool": "mcp_t3_code_direct_delegate_task", "args": {"task": "x", "target": bad_opt}}, env_ok)
        council = {"providerInstanceId": "opencode", "model": "venice-gateway/deepseek-v4-1-flash-1214", "options": {"variant": "high"}}
        errors += run_case({"id": "lease-no-council-bypass", "expect": "deny", "tool": "mcp__t3-code__delegate_task", "args": {"task": "x", "target": council}}, {"JSTACK_WAVE_ENFORCE": "1"})
        lease_path.write_text(json.dumps({**valid, "expires_at": "2020-01-01T00:00:00Z"}), encoding="utf-8")
        errors += run_case({**base_case, "id": "lease-expired", "expect": "deny"}, env_ok)
        lease_path.write_text(json.dumps(valid), encoding="utf-8")
        state_path.write_text(json.dumps({"schema": "jstack.wave-state/1", "leases": {"lease-1": {**valid, "fenced": True}}}), encoding="utf-8")
        errors += run_case({**base_case, "id": "lease-fenced-state", "expect": "deny"}, env_ok)
        errors += run_case({**base_case, "id": "lease-missing-file", "expect": "deny"}, {"JSTACK_WAVE_LEASE": str(root / "gone.json")})
        state_path.write_text(json.dumps(state), encoding="utf-8")
        worker = "thread:delegated-task:lease-count"
        cache = root / "cache"
        env_cnt = {"XDG_CACHE_HOME": str(cache), "T3CODE_THREAD_ID": worker}
        for _ in range(299):
            call(payloads({"tool": "Read", "args": {"path": "a"}})["claude"], env_cnt)
        rc, out = call(payloads(lazy)["claude"], {**env_cnt, **env_ok})
        if rc or verdict("claude", out) != "allow":
            errors.append(f"lease-no-double-count: 300th call failed ({out or 'allow'})")
        rc2, out2 = call(payloads({"tool": "Read", "args": {"path": "a"}})["claude"], env_cnt)
        if rc2 or verdict("claude", out2) != "deny":
            errors.append("lease-no-double-count: 301st call should deny")
    return errors


def self_test(data: dict) -> list[str]:
    errors: list[str] = []
    ids = [c["id"] for c in data["cases"]]
    if len(ids) != len(set(ids)):
        errors.append("duplicate case ids")
    if not {"deny", "allow"} <= {c["expect"] for c in data["cases"]}:
        errors.append("cases need both deny and allow")
    for case in data["cases"]:
        errors += run_case(case)
    deny = next(c for c in data["cases"] if c["expect"] == "deny" and "env" not in c)
    allow = next(c for c in data["cases"] if c["expect"] == "allow" and "env" not in c)
    for case in (deny, allow):
        for contract, payload in payloads(case).items():
            rc, out = call(payload, case.get("env", {}), via_subprocess=True)
            if rc != 0 or verdict(contract, out) != case["expect"]:
                errors.append(f"{case['id']}/{contract}@subprocess: rc={rc} got={verdict(contract, out)}")
    for flag, want in (("1", "allow"), ("0", "deny"), ("true", "deny")):
        flipped = dict(deny, expect=want, id=f"{deny['id']}@break-glass={flag}")
        errors += run_case(flipped, {"JSTACK_HUMAN_BREAK_GLASS": flag})
    return errors + worker_limits() + worker_cli() + wave_lease_checks()


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args != ["--self-test"]:
        print("usage: run_hook_evals.py --self-test", file=sys.stderr)
        return 2
    data = load_cases()
    errors = self_test(data)
    if errors:
        for e in errors:
            print(f"FAIL {e}")
        return 1
    print(f"ok: {len(data['cases'])} cases x 2 contracts, break-glass honoured only for exactly 1, worker limits")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
