#!/usr/bin/env python3
"""Check one worker's cumulative usage before its next call. Exit 0 to proceed, 1 to stop, 2 for invalid input."""

from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path

MAX_CALLS = 300
MAX_COMPACTIONS = 2


def stop_reason(calls: int, compactions: int) -> str | None:
    if calls >= MAX_CALLS or compactions > MAX_COMPACTIONS:
        return f"Worker limit reached ({calls} tool calls, {compactions} compactions). Stop and report partial results and remaining work."
    return None


def record(worker: str, *, compacted: bool) -> str | None:
    """Reserve one call or record a completed compaction. Only event bytes survive a context reset."""
    import fcntl

    cache = Path(os.environ.get("XDG_CACHE_HOME", ""))
    if not cache.is_absolute():
        cache = Path(os.environ.get("HOME", "")) / ".cache"
    if not cache.is_absolute():
        return None
    folder = cache / "jstack" / "worker-guard"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / hashlib.sha256(worker.encode()).hexdigest()
    fd = os.open(path, os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+b", buffering=0) as history:
        fcntl.flock(fd, fcntl.LOCK_EX)
        events = history.read(MAX_CALLS + MAX_COMPACTIONS + 1)
        reason = stop_reason(events.count(b"T"), events.count(b"C"))
        if not reason:
            history.write(b"C" if compacted else b"T")
        return reason


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tool-calls", type=int, required=True)
    parser.add_argument("--compactions", type=int, required=True)
    args = parser.parse_args()
    if min(args.tool_calls, args.compactions) < 0:
        parser.error("counts must be nonnegative")
    reason = stop_reason(args.tool_calls, args.compactions)
    print(reason or "Within worker limits.")
    return int(reason is not None)


if __name__ == "__main__":
    raise SystemExit(main())
