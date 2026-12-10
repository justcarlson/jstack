#!/usr/bin/env python3
"""jstack Stop guard for Antigravity and Claude Code. Stdlib only.

Blocks the agent from stopping on a feature branch whose proof packet is
stale. It allows the stop when:

- a Stop hook already kept the agent going this turn (`continuationActive` or
  `stop_hook_active`), so the guard never loops;
- the working folder is not a git repo, is on `main` or `master`, or has a
  detached HEAD;
- there is no `.proof/pack.json`.

Otherwise it compares `head_sha` in the packet with `git rev-parse HEAD`. A
mismatch means the proof is stale: the guard blocks the stop and says to run
`proof-pack.py verify` again on the current HEAD.

Contracts:
- Antigravity (camelCase): output `{"decision": "continue", "reason": ...}` to
  block the stop and `{"decision": "allow"}` to let it happen.
- Claude Code (snake_case): output `{"decision": "block", "reason": ...}` to
  block the stop. An allow prints nothing.

Any internal error fails open.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

DEFAULT_BRANCHES = frozenset({"main", "master"})
ANTIGRAVITY_KEYS = ("conversationId", "hookEventName", "workspacePaths", "continuationActive", "terminationReason", "executionNum")


def git(cwd: str, *args: str) -> str | None:
    try:
        out = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, check=False, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() if out.returncode == 0 else None


def workdir(payload: dict) -> str:
    cwd = payload.get("cwd")
    if isinstance(cwd, str) and cwd:
        return cwd
    paths = payload.get("workspacePaths")
    if isinstance(paths, list) and paths and isinstance(paths[0], str):
        return paths[0]
    return os.getcwd()


def same_commit(recorded: str, head: str) -> bool:
    recorded = recorded.strip().lower()
    return len(recorded) >= 7 and (head == recorded or head.startswith(recorded))


def exempt(payload: dict) -> bool:
    """True when the guard must not block: it already ran, the human broke glass, or the turn ended abnormally."""
    if payload.get("continuationActive") is True or payload.get("stop_hook_active") is True:
        return True
    if os.environ.get("JSTACK_HUMAN_BREAK_GLASS") == "1":
        return True
    ended = payload.get("terminationReason")
    # A turn that ended on a limit, an error or a user stop would be trapped by a block.
    return isinstance(ended, str) and bool(ended) and ended != "NO_TOOL_CALL"


def feature_packet(cwd: str) -> tuple[Path, str] | None:
    """(packet path, HEAD sha) on a feature branch with a proof packet; None otherwise."""
    top = git(cwd, "rev-parse", "--show-toplevel")
    if not top:
        return None
    branch = git(cwd, "rev-parse", "--abbrev-ref", "HEAD")
    if not branch or branch == "HEAD" or branch in DEFAULT_BRANCHES:
        return None
    pack = Path(top) / ".proof" / "pack.json"
    if not pack.is_file():
        return None
    head = git(cwd, "rev-parse", "HEAD")
    return (pack, head) if head else None


def check(payload: dict) -> str | None:
    """Reason to block the stop, or None to allow it."""
    found = None if exempt(payload) else feature_packet(workdir(payload))
    if not found:
        return None
    pack, head = found
    try:
        data = json.loads(pack.read_text(encoding="utf-8"))
        recorded = data.get("head_sha") if isinstance(data, dict) else None
    except (OSError, ValueError):
        recorded = None
    if isinstance(recorded, str) and same_commit(recorded, head):
        return None
    shown = recorded[:12] if isinstance(recorded, str) and recorded else "none"
    return (
        f"The proof packet at .proof/pack.json is stale: it records head {shown}, but HEAD is {head[:12]}. "
        "Run `proof-pack.py verify` on the current HEAD, then stop."
    )


def emit(antigravity: bool, reason: str | None) -> None:
    if antigravity:
        print(json.dumps({"decision": "continue", "reason": reason} if reason else {"decision": "allow"}))
    elif reason:
        print(json.dumps({"decision": "block", "reason": reason}))


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            return 0
        antigravity = "stop_hook_active" not in payload and any(k in payload for k in ANTIGRAVITY_KEYS)
        reason = check(payload)
    except Exception:
        return 0
    emit(antigravity, reason)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
