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
        if env is not None:
            os.environ.clear()
            os.environ.update(env)
        with contextlib.redirect_stdout(buf):
            rc = _hook_mod.main()
    finally:
        sys.stdin = saved_stdin
        os.environ.clear()
        os.environ.update(saved_env)
    return rc, buf.getvalue().strip()


def call(payload: dict, env_extra: dict | None = None, *, via_subprocess: bool = False) -> tuple[int, str]:
    env = {k: v for k, v in os.environ.items() if k not in ("JSTACK_HUMAN_BREAK_GLASS", "JSTACK_ALLOWED_GLOBS", "T3CODE_THREAD_ID")}
    env.update(env_extra or {})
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
    return errors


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
    print(f"ok: {len(data['cases'])} cases x 2 contracts, break-glass honoured only for exactly 1")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
