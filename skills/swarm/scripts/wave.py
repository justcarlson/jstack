#!/usr/bin/env python3
"""Generic swarm wave admission, lease ledger, and deterministic pre-merge gate. Stdlib only.

Commands:
  admit      evaluate pool quota/pace/budget under a file lock and issue a lease ticket
  close      release a seat, reconcile measured vs reserved spend, update circuit breaker
  gate       verify a candidate patch in a pristine detached temp worktree with trusted gates
  status     print active, expired/fenced, and closed leases plus rolling 24h spend
  self-test  run built-in unit and adversarial checks

Exit codes: 0 ok, 2 usage/validation error, 3 admission/gate denied, 4 duplicate tree.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal, InvalidOperation
from pathlib import Path

STATE_SCHEMA = "jstack.wave-state/1"
LEASE_SCHEMA = "jstack.wave-lease/1"
MANIFEST_SCHEMA = "jstack.wave-manifest/1"
MICRO_CENT = Decimal("0.00000001")
CENT = Decimal("0.01")
MC_PER_USD = 100_000_000
MAX_LOG_LINES = 80
MAX_LOG_BYTES = 4096
MAX_PROSE_TOKENS = 400
REQUIRED_RESULT_KEYS = frozenset({
    "id", "task_id", "base_sha", "status", "hypothesis", "cause", "evidence",
    "changed_paths", "invariants", "tradeoffs", "fails_if", "unknowns", "checks",
    "artifact_digest",
})
FORBIDDEN_RESULT_KEYS = frozenset({"test_cmd", "command", "commands", "shell", "argv", "env", "gate_cmds"})
VALID_STATUSES = frozenset({"solved", "partial", "no_fix", "blocked"})
IMMEDIATE_TRIP_ERRORS = frozenset({"401", "402", "403", "429", "400", "lease_mismatch", "spend_overrun"})
HEX40 = re.compile(r"^[0-9a-f]{40}\Z")
DIFF_HEADER_RE = re.compile(r"^diff --git a/(.+?) b/(.+?)\Z")
DIFF_PATH_RE = re.compile(r"^(?:--- a/|(?:\+\+\+) b/|rename from |rename to |copy from |copy to )(.+?)\Z")
MODE_RE = re.compile(r"^(?:new file mode|deleted file mode|old mode|new mode|index .*?) ?(120000|160000)\b")
BINARY_RE = re.compile(r"^(?:GIT binary patch|Binary files )", re.MULTILINE)
DEFAULT_PROTECTED = (".git/**", ".github/**")
CLEAN_PATH = "/usr/local/bin:/usr/bin:/bin"

DEFAULT_POLICY: dict = {
    "max_live_total": 8,
    "max_live_writers": 4,
    "metered": {
        "daily_cap_usd": "2.50",
        "daily_share_ratio": "0.40",
        "run_cap_usd": "0.50",
        "interactive_reserve_usd": "3.00",
        "uncertainty_usd": "0",
        "pace_green_max": "1.05",
        "pace_yellow_max": "1.25",
        "green_seats": 8,
        "yellow_seats": 4,
        "min_elapsed_hours": 24,
        "snapshot_max_age_seconds": 60,
        "default_max_requests": 4,
        "default_lease_ttl_seconds": 900,
        "price_input_per_m": "0.15",
        "price_cached_per_m": "0.0075",
        "price_output_per_m": "0.60",
        "max_input_tokens": 32000,
        "max_output_tokens": 2048,
    },
    "gemini": {
        "cache_path": "~/.t3/caches/antigravity.json",
        "max_age_seconds": 600,
        "window_5h_id": "gemini-5h",
        "window_weekly_id": "gemini-weekly",
        "green_5h_pct": "50",
        "green_weekly_pct": "70",
        "stop_5h_pct": "75",
        "stop_weekly_pct": "80",
        "green_seats": 4,
        "yellow_seats": 2,
    },
    "claude": {
        "supported": False,
        "max_active": 1,
        "max_per_run": 2,
        "max_starts_24h": 4,
    },
}


# Exact arithmetic and time helpers -------------------------------------------


def to_dec(value: object, name: str) -> Decimal:
    if isinstance(value, bool) or value is None:
        raise ValueError(f"{name}: invalid decimal")
    try:
        dec = value if isinstance(value, Decimal) else Decimal(str(value))
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"{name}: invalid decimal") from exc
    if not dec.is_finite():
        raise ValueError(f"{name}: non-finite decimal")
    return dec


def floor_cent(value: Decimal) -> Decimal:
    return value.quantize(CENT, rounding=ROUND_FLOOR)


def ceil_micro_cents(usd: Decimal) -> int:
    q = usd.quantize(MICRO_CENT, rounding=ROUND_CEILING)
    return int(q * MC_PER_USD)


def mc_to_usd_str(mc: int) -> str:
    return f"{(Decimal(mc) / MC_PER_USD):.8f}"


def parse_ts(raw: object, name: str = "timestamp") -> datetime:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"{name}: missing timestamp")
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        raise ValueError(f"{name}: timestamp must include timezone")
    return dt.astimezone(UTC)


def now_utc(raw: str | None = None) -> datetime:
    return parse_ts(raw, "--now") if raw else datetime.now(UTC)


def iso_utc(dt: datetime) -> str:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z")


def deep_merge(base: dict, override: dict) -> dict:
    out = dict(base)
    for key, val in override.items():
        if isinstance(val, dict) and isinstance(out.get(key), dict):
            out[key] = deep_merge(out[key], val)
        else:
            out[key] = val
    return out


def load_policy(path: Path | None, *, uncertainty_usd: str | None = None, allow_claude: bool = False) -> dict:
    policy = json.loads(json.dumps(DEFAULT_POLICY))
    if path is not None:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError("policy must be a JSON object")
        policy = deep_merge(policy, raw)
    if uncertainty_usd is not None:
        policy["metered"]["uncertainty_usd"] = str(to_dec(uncertainty_usd, "--uncertainty-usd"))
    if allow_claude:
        policy["claude"]["supported"] = True
    return policy


# Locked state storage --------------------------------------------------------


def empty_state() -> dict:
    return {
        "schema": STATE_SCHEMA,
        "leases": {},
        "idempotency": {},
        "ledger": [],
        "claude_starts": [],
        "transient_errors": [],
        "circuit_open": False,
        "circuit_reason": None,
        "circuit_opened_at": None,
    }


def _load_state(path: Path) -> dict:
    if not path.is_file():
        return empty_state()
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("schema") != STATE_SCHEMA:
        raise ValueError("state file has unexpected schema")
    return data


def _save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".wave.", suffix=".tmp", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, indent=2, sort_keys=True)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    os.chmod(path, 0o600)


@contextlib.contextmanager
def locked_state(path: Path):
    """Acquire an exclusive sidecar flock so os.replace never breaks mutual exclusion."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        state = _load_state(path)
        yield state
        _save_state(path, state)
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def fence_expired(state: dict, now: datetime) -> list[str]:
    """Fence active leases past expires_at while retaining their full cold reserve."""
    fenced: list[str] = []
    for lid, lease in state["leases"].items():
        if lease.get("status") != "active":
            continue
        if parse_ts(lease["expires_at"], f"lease.{lid}.expires_at") <= now:
            lease["status"] = "expired"
            lease["fenced"] = True
            lease["fenced_at"] = iso_utc(now)
            fenced.append(lid)
    return fenced


def rolling_window(items: list[dict], key: str, now: datetime) -> list[dict]:
    cutoff = now - timedelta(hours=24)
    return [item for item in items if parse_ts(item[key], key) > cutoff]


def committed_totals(state: dict, pool: str, run_id: str, now: datetime) -> tuple[int, int]:
    """Return (run_committed_mc, rolling_24h_committed_mc) for one pool."""
    entries = [e for e in state["ledger"] if e.get("pool") == pool]
    run_mc = sum(int(e["amount_mc"]) for e in entries if e.get("run_id") == run_id)
    day_mc = sum(int(e["amount_mc"]) for e in rolling_window(entries, "committed_at", now))
    return run_mc, day_mc


# Pool admission evaluators ---------------------------------------------------


def _metered_pace(snap: dict, now: datetime, remaining: Decimal, cfg: dict) -> tuple[int, str, str]:
    """Return (seat_cap, pace_label, reason). Fails closed to 0 on stale/indeterminate."""
    if snap.get("banked_or_topup"):
        return 0, "indeterminate", "banked or top-up window has indeterminate pace"
    elapsed_pct = to_dec(snap["elapsed_cycle_pct"], "elapsed_cycle_pct") if snap.get("elapsed_cycle_pct") is not None else None
    reset_ts = parse_ts(snap["cycle_reset"], "cycle_reset")
    if snap.get("cycle_start"):
        start_ts = parse_ts(snap["cycle_start"], "cycle_start")
        span = (reset_ts - start_ts).total_seconds()
        elapsed_s = (now - start_ts).total_seconds()
        if span <= 0 or elapsed_s < float(cfg["min_elapsed_hours"]) * 3600:
            return 0, "indeterminate", "cycle elapsed below minimum hours"
        if elapsed_pct is None:
            elapsed_pct = (Decimal(str(elapsed_s)) / Decimal(str(span))) * Decimal("100")
    spent_pct: Decimal | None = None
    if snap.get("net_spent_pct") is not None:
        spent_pct = to_dec(snap["net_spent_pct"], "net_spent_pct")
    elif snap.get("cycle_allocation_usd") is not None:
        alloc = to_dec(snap["cycle_allocation_usd"], "cycle_allocation_usd")
        spent_pct = ((alloc - remaining) / alloc) * Decimal("100") if alloc > 0 else None
    if elapsed_pct is None or elapsed_pct <= 0 or spent_pct is None or spent_pct < 0:
        return 0, "indeterminate", "pace inputs unavailable or invalid"
    pace = spent_pct / elapsed_pct
    if pace <= to_dec(cfg["pace_green_max"], "pace_green_max"):
        return int(cfg["green_seats"]), f"{pace:.4f}", "green"
    if pace <= to_dec(cfg["pace_yellow_max"], "pace_yellow_max"):
        return int(cfg["yellow_seats"]), f"{pace:.4f}", "yellow"
    return 0, f"{pace:.4f}", "pace above yellow limit"


def _compute_cold_reserve_mc(cfg: dict, max_requests: int, cold_override: str | None) -> int:
    if cold_override is not None:
        usd = to_dec(cold_override, "--cold-reserve-usd")
    else:
        in_tok = Decimal(int(cfg["max_input_tokens"]))
        out_tok = Decimal(int(cfg["max_output_tokens"]))
        per_req = (in_tok * to_dec(cfg["price_input_per_m"], "price_input_per_m") + out_tok * to_dec(cfg["price_output_per_m"], "price_output_per_m")) / Decimal("1000000")
        usd = per_req * Decimal(max_requests)
    if usd <= 0:
        raise ValueError("cold reserve must be positive")
    return ceil_micro_cents(usd)


def _read_metered_snapshot(snap_path: Path | None, cfg: dict, now: datetime) -> tuple[dict | None, Decimal, Decimal, str | None]:
    if snap_path is None or not snap_path.is_file():
        return None, Decimal(0), Decimal(0), "missing metered snapshot"
    snap = json.loads(snap_path.read_text(encoding="utf-8"))
    if not isinstance(snap, dict) or snap.get("access_permitted") is False:
        return None, Decimal(0), Decimal(0), "metered access denied or malformed snapshot"
    observed = parse_ts(snap.get("observed_at"), "observed_at")
    age = (now - observed).total_seconds()
    if age < -5 or age > float(cfg["snapshot_max_age_seconds"]):
        return None, Decimal(0), Decimal(0), f"metered snapshot stale ({age:.1f}s)"
    remaining = to_dec(snap["remaining_usd"], "remaining_usd") - to_dec(snap.get("pending_debits_usd", "0"), "pending_debits_usd")
    days_left = Decimal(str((parse_ts(snap["cycle_reset"], "cycle_reset") - now).total_seconds())) / Decimal("86400")
    if remaining <= 0 or days_left <= 0:
        return None, Decimal(0), Decimal(0), "metered balance or cycle window exhausted"
    return snap, remaining, days_left, None


def evaluate_metered(
    state: dict,
    policy: dict,
    snap_path: Path | None,
    run_id: str,
    now: datetime,
    *,
    max_requests: int,
    cold_override: str | None,
) -> tuple[bool, int, dict]:
    """Evaluate metered provider admission. Never spills onto another pool."""
    if state.get("circuit_open"):
        return False, 0, {"reason": f"circuit open: {state.get('circuit_reason')}"}
    cfg = policy["metered"]
    try:
        snap, remaining, days_left, err = _read_metered_snapshot(snap_path, cfg, now)
        if err or snap is None:
            return False, 0, {"reason": err}
        daily_rate = remaining / max(Decimal("1"), days_left)
        b24 = floor_cent(
            max(
                Decimal("0"),
                min(
                    to_dec(cfg["daily_cap_usd"], "daily_cap_usd"),
                    to_dec(cfg["daily_share_ratio"], "daily_share_ratio") * daily_rate,
                    daily_rate - to_dec(cfg["interactive_reserve_usd"], "interactive_reserve_usd") - to_dec(cfg["uncertainty_usd"], "uncertainty_usd"),
                ),
            )
        )
        seat_cap, pace_str, pace_tier = _metered_pace(snap, now, remaining, cfg)
        reserve_mc = _compute_cold_reserve_mc(cfg, max_requests, cold_override)
    except (OSError, ValueError, KeyError) as exc:
        return False, 0, {"reason": f"metered snapshot invalid: {exc}"}

    active_metered = sum(1 for le in state["leases"].values() if le.get("status") == "active" and le.get("pool") == "metered")
    run_committed_mc, day_committed_mc = committed_totals(state, "metered", run_id, now)
    limits = [
        ceil_micro_cents(to_dec(cfg["run_cap_usd"], "run_cap_usd")) - run_committed_mc,
        int(b24 * MC_PER_USD) - day_committed_mc,
        ceil_micro_cents(remaining),
    ]
    if snap.get("key_unreserved_usd") is not None:
        limits.append(ceil_micro_cents(to_dec(snap["key_unreserved_usd"], "key_unreserved_usd")))
    detail = {
        "pace": pace_str, "pace_tier": pace_tier, "seat_cap": seat_cap, "active_metered": active_metered,
        "b24_usd": f"{b24:.2f}", "run_committed_usd": mc_to_usd_str(run_committed_mc),
        "day_committed_usd": mc_to_usd_str(day_committed_mc), "cold_reserve_usd": mc_to_usd_str(reserve_mc),
    }
    deny_reason = (
        pace_tier if seat_cap <= 0
        else f"metered seat cap reached ({active_metered}/{seat_cap})" if active_metered >= seat_cap
        else "cold reserve exceeds remaining run, daily, key, or account budget" if reserve_mc > min(limits)
        else None
    )
    if deny_reason:
        return False, 0, {**detail, "reason": deny_reason}
    return True, reserve_mc, detail


def _extract_window_pct(windows: object, window_id: str, now: datetime) -> Decimal:
    match: dict | None = None
    if isinstance(windows, list):
        match = next((w for w in windows if isinstance(w, dict) and w.get("id") == window_id), None)
    elif isinstance(windows, dict) and isinstance(windows.get(window_id), dict):
        match = windows[window_id]
    if match is None:
        raise ValueError(f"missing window {window_id}")
    reset_raw = match.get("resetAt") or match.get("resetsAt")
    if reset_raw is not None and parse_ts(reset_raw, f"{window_id}.resetAt") <= now:
        raise ValueError(f"window {window_id} reset pending")
    raw_pct = next((match[k] for k in ("usedPercent", "used_percent", "usedPct") if k in match), None)
    pct = to_dec(raw_pct, f"{window_id}.usedPercent")
    if pct < 0 or pct > 100:
        raise ValueError(f"{window_id}.usedPercent out of range")
    return pct


def evaluate_gemini(state: dict, policy: dict, cache_override: Path | None, now: datetime) -> tuple[bool, int, dict]:
    """Select exact gemini-5h and gemini-weekly windows from cache, ignoring 3p-*."""
    cfg = policy["gemini"]
    cache_path = cache_override if cache_override is not None else Path(str(cfg["cache_path"])).expanduser()
    if not cache_path.is_file():
        return False, 0, {"reason": "missing antigravity cache"}
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        limits = data.get("usageLimits") if isinstance(data, dict) else None
        if not isinstance(limits, dict):
            return False, 0, {"reason": "missing usageLimits in cache"}
        if limits.get("overagesEnabled") or limits.get("overages_enabled"):
            return False, 0, {"reason": "overages enabled; refusing automatic gemini seats"}
        checked = parse_ts(limits.get("checkedAt"), "usageLimits.checkedAt")
        age = (now - checked).total_seconds()
        if age < -5 or age > float(cfg["max_age_seconds"]):
            return False, 0, {"reason": f"antigravity cache stale ({age:.1f}s)"}
        u5h = _extract_window_pct(limits.get("windows"), cfg["window_5h_id"], now)
        uwk = _extract_window_pct(limits.get("windows"), cfg["window_weekly_id"], now)
    except (OSError, ValueError, KeyError) as exc:
        return False, 0, {"reason": f"antigravity cache invalid: {exc}"}

    if u5h >= to_dec(cfg["stop_5h_pct"], "stop_5h_pct") or uwk >= to_dec(cfg["stop_weekly_pct"], "stop_weekly_pct"):
        seat_cap = 0
    elif u5h >= to_dec(cfg["green_5h_pct"], "green_5h_pct") or uwk >= to_dec(cfg["green_weekly_pct"], "green_weekly_pct"):
        seat_cap = int(cfg["yellow_seats"])
    else:
        seat_cap = int(cfg["green_seats"])
    active = sum(1 for le in state["leases"].values() if le.get("status") == "active" and le.get("pool") == "gemini")
    detail = {"used_5h_pct": str(u5h), "used_weekly_pct": str(uwk), "seat_cap": seat_cap, "active_gemini": active}
    if seat_cap <= 0:
        return False, 0, {**detail, "reason": "gemini quota threshold reached"}
    if active >= seat_cap:
        return False, 0, {**detail, "reason": f"gemini seat cap reached ({active}/{seat_cap})"}
    return True, 0, detail


def evaluate_claude(state: dict, policy: dict, run_id: str, now: datetime) -> tuple[bool, int, dict]:
    """Enforce static Claude caps; disabled unless explicitly configured."""
    cfg = policy["claude"]
    if not cfg.get("supported"):
        return False, 0, {"reason": "claude quota cache unsupported; set policy.claude.supported or --allow-claude"}
    active = sum(1 for le in state["leases"].values() if le.get("status") == "active" and le.get("pool") == "claude")
    run_starts = sum(1 for s in state["claude_starts"] if s.get("run_id") == run_id)
    day_starts = len(rolling_window(state["claude_starts"], "started_at", now))
    detail = {"active_claude": active, "run_starts": run_starts, "day_starts": day_starts}
    if active >= int(cfg["max_active"]):
        return False, 0, {**detail, "reason": f"claude active cap reached ({active}/{cfg['max_active']})"}
    if run_starts >= int(cfg["max_per_run"]):
        return False, 0, {**detail, "reason": f"claude per-run cap reached ({run_starts}/{cfg['max_per_run']})"}
    if day_starts >= int(cfg["max_starts_24h"]):
        return False, 0, {**detail, "reason": f"claude 24h start cap reached ({day_starts}/{cfg['max_starts_24h']})"}
    return True, 0, detail


# admit / close / status commands ---------------------------------------------


def _atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".ticket.", suffix=".tmp", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, sort_keys=True)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    os.chmod(path, 0o600)


def _check_idempotency(state: dict, key: str, sig: dict) -> tuple[dict | None, str | None]:
    record = state["idempotency"].get(key)
    if record is None:
        return None, None
    if record.get("sig") != sig:
        return None, "idempotency key reused with different request parameters"
    return state["leases"][record["lease_id"]], None


def _lane_denial(active_leases: list[dict], policy: dict, args: argparse.Namespace) -> str | None:
    if len(active_leases) >= int(policy["max_live_total"]):
        return "max_live_total reached"
    if args.kind != "writer":
        return None
    if args.isolation != "worktree":
        return "writers require worktree isolation"
    if args.pool == "metered":
        return "metered writers are disallowed"
    if sum(1 for le in active_leases if le.get("kind") == "writer") >= int(policy["max_live_writers"]):
        return "max_live_writers reached"
    return None


def _admit_pool(state: dict, policy: dict, args: argparse.Namespace, now: datetime, max_req: int) -> tuple[bool, int, dict]:
    if args.pool == "metered":
        return evaluate_metered(
            state, policy, args.metered_snapshot, args.run_id, now, max_requests=max_req, cold_override=args.cold_reserve_usd
        )
    if args.pool == "gemini":
        return evaluate_gemini(state, policy, args.antigravity_cache, now)
    return evaluate_claude(state, policy, args.run_id, now)


def _record_lease(state: dict, args: argparse.Namespace, target: dict, sig: dict, now: datetime, ttl: int, max_req: int, reserve_mc: int) -> dict:
    lease_id = f"lease-{secrets.token_hex(8)}"
    lease = {
        "schema": LEASE_SCHEMA, "lease_id": lease_id, "run_id": args.run_id, "wave_id": args.wave_id,
        "seat_id": args.seat_id or f"seat-{len(state['leases']) + 1}", "coordinator_id": args.coordinator_id,
        "task_id": args.task_id, "pool": args.pool, "kind": args.kind, "target": target,
        "isolation": args.isolation, "max_requests": max_req, "cold_reserve_usd": mc_to_usd_str(reserve_mc),
        "cold_reserve_micro_cents": reserve_mc, "issued_at": iso_utc(now),
        "expires_at": iso_utc(now + timedelta(seconds=ttl)), "nonce": secrets.token_hex(12),
        "idempotency_key": args.idempotency_key, "status": "active", "fenced": False,
    }
    state["leases"][lease_id] = lease
    if args.idempotency_key:
        state["idempotency"][args.idempotency_key] = {"lease_id": lease_id, "sig": sig}
    if args.pool == "metered":
        state["ledger"].append({
            "lease_id": lease_id, "run_id": args.run_id, "pool": "metered",
            "committed_at": lease["issued_at"], "amount_mc": reserve_mc, "settled": False,
        })
    elif args.pool == "claude":
        state["claude_starts"].append({"lease_id": lease_id, "run_id": args.run_id, "started_at": lease["issued_at"]})
    return lease


def _parse_admit_inputs(args: argparse.Namespace) -> tuple[dict, dict, datetime, int, int]:
    options = json.loads(args.options)
    if not isinstance(options, dict):
        raise ValueError("--options must be a JSON object")
    policy = load_policy(args.policy, uncertainty_usd=args.uncertainty_usd, allow_claude=args.allow_claude)
    now = now_utc(args.now)
    ttl = int(args.ttl_seconds if args.ttl_seconds is not None else policy["metered"]["default_lease_ttl_seconds"])
    max_req = int(args.max_requests if args.max_requests is not None else policy["metered"]["default_max_requests"])
    if ttl <= 0 or max_req <= 0:
        raise ValueError("--ttl-seconds and --max-requests must be positive")
    return options, policy, now, ttl, max_req


def _admit_locked(state: dict, args: argparse.Namespace, policy: dict, target: dict, sig: dict, now: datetime, ttl: int, max_req: int) -> tuple[int, dict]:
    fenced = fence_expired(state, now)
    if args.idempotency_key:
        existing, err = _check_idempotency(state, args.idempotency_key, sig)
        if err:
            return 2, {"ok": False, "error": err}
        if existing is not None:
            return 0, {"ok": True, "idempotent_replay": True, "fenced": fenced, "lease": existing}
    active = [le for le in state["leases"].values() if le.get("status") == "active"]
    if reason := _lane_denial(active, policy, args):
        return 3, {"ok": False, "reason": reason, "fenced": fenced}
    ok, reserve_mc, detail = _admit_pool(state, policy, args, now, max_req)
    if not ok:
        return 3, {"ok": False, "pool": args.pool, "fenced": fenced, **detail}
    lease = _record_lease(state, args, target, sig, now, ttl, max_req, reserve_mc)
    return 0, {"ok": True, "pool": args.pool, "fenced": fenced, "lease": lease, **detail}


def cmd_admit(args: argparse.Namespace) -> int:
    try:
        options, policy, now, ttl, max_req = _parse_admit_inputs(args)
    except (OSError, ValueError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 2
    target = {"providerInstanceId": args.provider, "model": args.model, "options": options}
    sig = {
        "pool": args.pool, "kind": args.kind, "run_id": args.run_id, "wave_id": args.wave_id,
        "coordinator_id": args.coordinator_id, "task_id": args.task_id,
        "target": target, "isolation": args.isolation, "max_requests": max_req,
    }
    with locked_state(args.state) as state:
        code, payload = _admit_locked(state, args, policy, target, sig, now, ttl, max_req)
    if code == 0 and args.ticket_out:
        _atomic_write_json(args.ticket_out, payload["lease"])
    print(json.dumps(payload))
    return code


def _update_circuit_breaker(state: dict, error_class: str | None, now: datetime) -> None:
    if not error_class:
        return
    if error_class in IMMEDIATE_TRIP_ERRORS:
        state["circuit_open"] = True
        state["circuit_reason"] = error_class
        state["circuit_opened_at"] = iso_utc(now)
    elif error_class == "transient":
        cutoff = now - timedelta(seconds=30)
        recent = [t for t in state["transient_errors"] if parse_ts(t, "transient") > cutoff]
        recent.append(iso_utc(now))
        state["transient_errors"] = recent
        if len(recent) >= 3:
            state["circuit_open"] = True
            state["circuit_reason"] = "3_transient_in_30s"
            state["circuit_opened_at"] = iso_utc(now)


def cmd_close(args: argparse.Namespace) -> int:
    try:
        now = now_utc(args.now)
        measured_mc = None
        if args.measured_usd is not None:
            measured = to_dec(args.measured_usd, "--measured-usd")
            if measured < 0:
                raise ValueError("--measured-usd cannot be negative")
            measured_mc = ceil_micro_cents(measured)
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 2

    with locked_state(args.state) as state:
        fenced = fence_expired(state, now)
        lease = state["leases"].get(args.lease_id)
        if lease is None:
            print(json.dumps({"ok": False, "error": f"unknown lease {args.lease_id}"}))
            return 2
        if lease.get("status") in ("closed", "failed", "timeout", "cancelled"):
            print(json.dumps({"ok": True, "already_closed": True, "fenced": fenced, "lease": lease}))
            return 0

        cold_mc = int(lease["cold_reserve_micro_cents"])
        # Never refund timeouts or unknown usage on trust: retain cold ceiling when omitted.
        settled_mc = cold_mc if measured_mc is None else measured_mc
        lease["status"] = args.status
        lease["fenced"] = True
        lease["closed_at"] = iso_utc(now)
        lease["settled_micro_cents"] = settled_mc
        lease["settled_usd"] = mc_to_usd_str(settled_mc)
        for entry in state["ledger"]:
            if entry.get("lease_id") == args.lease_id:
                entry["amount_mc"] = settled_mc
                entry["settled"] = True
        if measured_mc is not None and measured_mc > cold_mc:
            _update_circuit_breaker(state, "spend_overrun", now)
        _update_circuit_breaker(state, args.error_class, now)
    print(json.dumps({
        "ok": True, "fenced": fenced, "lease": lease,
        "retained_cold_ceiling": measured_mc is None and cold_mc > 0,
        "circuit_open": state["circuit_open"],
    }))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    now = now_utc(args.now)
    with locked_state(args.state) as state:
        fenced = fence_expired(state, now)
        counts: dict[str, int] = {}
        for lease in state["leases"].values():
            st = str(lease.get("status"))
            counts[st] = counts.get(st, 0) + 1
        entries = [e for e in state["ledger"] if e.get("pool") == "metered"]
        day_mc = sum(int(e["amount_mc"]) for e in rolling_window(entries, "committed_at", now))
        claude_24h = len(rolling_window(state["claude_starts"], "started_at", now))
    print(json.dumps({
        "ok": True,
        "fenced": fenced,
        "counts": counts,
        "metered_24h_committed_usd": mc_to_usd_str(day_mc),
        "claude_24h_starts": claude_24h,
        "circuit_open": state["circuit_open"],
        "circuit_reason": state["circuit_reason"],
    }))
    return 0


# Deterministic pre-merge gate ------------------------------------------------


def glob_regex(glob: str) -> re.Pattern[str]:
    out, i = "", 0
    while i < len(glob):
        if glob.startswith("**/", i):
            out += "(?:.*/)?"
            i += 3
        elif glob.startswith("/**", i) and i + 3 == len(glob):
            out += "(?:/.*)?"
            i += 3
        elif glob.startswith("**", i):
            out += ".*"
            i += 2
        elif glob[i] == "*":
            out += "[^/]*"
            i += 1
        elif glob[i] == "?":
            out += "[^/]"
            i += 1
        else:
            out += re.escape(glob[i])
            i += 1
    return re.compile(out + r"\Z", re.DOTALL)


def normalize_rel_path(raw: str) -> str:
    if "\x00" in raw or "\\" in raw or raw.startswith("/"):
        raise ValueError(f"illegal path {raw!r}")
    parts = raw.split("/")
    if any(p in ("", "..") for p in parts) or parts[0] == ".git":
        raise ValueError(f"illegal path {raw!r}")
    return "/".join(parts)


def check_path_policy(path: str, allowlist: list[str], protected: list[str]) -> str | None:
    try:
        rel = normalize_rel_path(path)
    except ValueError as exc:
        return str(exc)
    if any(glob_regex(g).match(rel) for g in protected):
        return f"protected path: {rel}"
    if not any(glob_regex(g).match(rel) for g in allowlist):
        return f"path outside allowlist: {rel}"
    return None


def parse_patch(patch_text: str) -> tuple[list[str], int, list[str]]:
    """Return (paths, changed_lines, errors) from a unified diff."""
    paths: list[str] = []
    errors: list[str] = []
    if BINARY_RE.search(patch_text):
        errors.append("binary patches are not allowed")
    changed = 0
    for line in patch_text.splitlines():
        if line.startswith('diff --git "'):
            errors.append("quoted diff paths are not allowed")
        elif MODE_RE.match(line):
            errors.append("symlink or submodule mode changes are not allowed")
        elif m := DIFF_HEADER_RE.match(line):
            paths.extend([m.group(1), m.group(2)])
        elif m := DIFF_PATH_RE.match(line):
            candidate = m.group(1)
            if candidate != "/dev/null":
                paths.append(candidate)
        elif (line.startswith("+") and not line.startswith("+++ ")) or (line.startswith("-") and not line.startswith("--- ")):
            changed += 1
    unique = list(dict.fromkeys(paths))
    return unique, changed, errors


def compute_artifact_digest(candidate_dir: Path) -> str:
    h = hashlib.sha256()
    patch = candidate_dir / "patch.diff"
    h.update(b"patch\0" + patch.read_bytes())
    log = candidate_dir / "test.log"
    if log.is_file():
        h.update(b"\0log\0" + log.read_bytes())
    return h.hexdigest()


def verify_lease_for_gate(lease_file: Path, manifest: dict, state_path: Path | None, now: datetime) -> str | None:
    try:
        lease = json.loads(lease_file.read_text(encoding="utf-8"))
        exp = parse_ts(lease.get("expires_at"), "expires_at") if isinstance(lease, dict) else None
    except (OSError, ValueError) as exc:
        return f"lease unreadable or expired: {exc}"
    if not isinstance(lease, dict) or lease.get("schema") != LEASE_SCHEMA:
        return "invalid lease schema"
    if lease.get("status") != "active" or lease.get("fenced") or exp is None or exp <= now:
        return "lease is not active or expired"
    if lease.get("run_id") != manifest["run_id"] or lease.get("task_id") != manifest["task_id"]:
        return "lease run_id or task_id mismatch"
    if state_path is None:
        return None
    try:
        with locked_state(state_path) as state:
            fence_expired(state, now)
            stored = state["leases"].get(lease.get("lease_id"))
    except (OSError, ValueError) as exc:
        return f"state unreadable: {exc}"
    if not stored or stored.get("status") != "active" or stored.get("fenced") or stored.get("nonce") != lease.get("nonce"):
        return "lease not active in state ledger"
    return None


def _validate_manifest(manifest: object) -> list[str]:
    if not isinstance(manifest, dict) or manifest.get("schema") != MANIFEST_SCHEMA:
        return ["manifest schema must be jstack.wave-manifest/1"]
    errors = [
        f"manifest.{key} is required"
        for key in ("run_id", "task_id", "base_sha")
        if not isinstance(manifest.get(key), str) or not manifest[key].strip()
    ]
    if isinstance(manifest.get("base_sha"), str) and not HEX40.match(manifest["base_sha"]):
        errors.append("manifest.base_sha must be a 40-char lowercase hex commit")
    if not isinstance(manifest.get("path_allowlist"), list) or not manifest["path_allowlist"]:
        errors.append("manifest.path_allowlist must be a non-empty list")
    gates = manifest.get("gates")
    gate_ids = manifest.get("gate_ids")
    if not isinstance(gates, dict) or not isinstance(gate_ids, list):
        errors.append("manifest.gates and manifest.gate_ids are required")
        return errors
    for gid in gate_ids:
        spec = gates.get(gid)
        if not isinstance(spec, dict) or not isinstance(spec.get("argv"), list) or not spec["argv"]:
            errors.append(f"manifest.gates.{gid}: missing argv list")
        elif not all(isinstance(a, str) and a for a in spec["argv"]):
            errors.append(f"manifest.gates.{gid}: argv must hold non-empty strings")
    return errors


def _check_result_fields(manifest: dict, result: dict, cand_dir: Path) -> list[str]:
    errors: list[str] = []
    bad_keys = sorted(FORBIDDEN_RESULT_KEYS & set(result))
    if bad_keys:
        errors.append(f"result.json contains forbidden command fields: {', '.join(bad_keys)}")
    missing = sorted(REQUIRED_RESULT_KEYS - set(result))
    if missing:
        errors.append(f"result.json missing keys: {', '.join(missing)}")
    if result.get("task_id") != manifest["task_id"] or result.get("base_sha") != manifest["base_sha"]:
        errors.append("result.json task_id or base_sha mismatch")
    if result.get("status") not in VALID_STATUSES:
        errors.append("result.json status is invalid")
    prose_chars = sum(len(str(result.get(k, ""))) for k in ("hypothesis", "cause"))
    if prose_chars // 4 > int(manifest.get("max_prose_tokens", MAX_PROSE_TOKENS)):
        errors.append("result.json prose exceeds token cap")
    log_path = cand_dir / "test.log"
    if log_path.is_file():
        log_bytes = log_path.read_bytes()
        if len(log_bytes) > MAX_LOG_BYTES or len(log_bytes.splitlines()) > MAX_LOG_LINES:
            errors.append("test.log exceeds 80 lines / 4 KiB cap")
    if result.get("artifact_digest") != compute_artifact_digest(cand_dir):
        errors.append("artifact_digest mismatch")
    return errors


def _validate_candidate(manifest: dict, cand_dir: Path) -> tuple[dict | None, str | None, list[str], list[str]]:
    res_path, patch_path = cand_dir / "result.json", cand_dir / "patch.diff"
    if not res_path.is_file() or not patch_path.is_file():
        return None, None, [], ["candidate requires result.json and patch.diff"]
    try:
        result = json.loads(res_path.read_text(encoding="utf-8"))
        patch_bytes = patch_path.read_bytes()
        patch_text = patch_bytes.decode("utf-8")
    except (OSError, ValueError) as exc:
        return None, None, [], [f"unreadable candidate artifact: {exc}"]
    if not isinstance(result, dict):
        return None, None, [], ["result.json must be an object"]
    errors = _check_result_fields(manifest, result, cand_dir)
    if len(patch_bytes) > int(manifest.get("max_patch_bytes", 65536)):
        errors.append("patch.diff exceeds max_patch_bytes")
    paths, changed_lines, parse_errors = parse_patch(patch_text)
    errors.extend(parse_errors)
    if len(paths) > int(manifest.get("max_files", 8)):
        errors.append(f"patch touches {len(paths)} files > max_files")
    if changed_lines > int(manifest.get("max_changed_lines", 300)):
        errors.append(f"patch changes {changed_lines} lines > max_changed_lines")
    allowlist = list(manifest["path_allowlist"])
    protected = list(DEFAULT_PROTECTED) + list(manifest.get("protected_paths") or [])
    declared = result.get("changed_paths") if isinstance(result.get("changed_paths"), list) else []
    errors.extend(
        err for path in dict.fromkeys([*paths, *map(str, declared)]) if (err := check_path_policy(path, allowlist, protected))
    )
    undeclared = sorted(set(paths) - set(map(str, declared)))
    if undeclared:
        errors.append(f"undeclared patch paths: {', '.join(undeclared)}")
    return result, patch_text, paths, errors


def _truncate_log(text: str) -> str:
    lines = text.splitlines()[:MAX_LOG_LINES]
    joined = "\n".join(lines).encode("utf-8")[:MAX_LOG_BYTES]
    return joined.decode("utf-8", errors="ignore")


def _run_trusted_gate(argv: list[str], cwd: Path, scratch: Path, timeout_s: float) -> dict:
    clean_env = {
        "PATH": CLEAN_PATH,
        "HOME": str(scratch),
        "TMPDIR": str(scratch),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "PYTHONDONTWRITEBYTECODE": "1",
        "NO_COLOR": "1",
    }
    proc = subprocess.Popen(
        argv, cwd=cwd, env=clean_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, start_new_session=True,
    )
    try:
        out, _ = proc.communicate(timeout=timeout_s)
        rc = proc.returncode
    except subprocess.TimeoutExpired:
        with contextlib.suppress(OSError):
            os.killpg(proc.pid, signal.SIGKILL)
        out, _ = proc.communicate()
        return {"exit_code": 124, "timed_out": True, "output": _truncate_log(out or "")}
    return {"exit_code": rc, "timed_out": False, "output": _truncate_log(out or "")}


def _check_dedup_tree(seen_path: Path | None, tree_sha: str) -> bool:
    """Return True if tree_sha was already recorded; otherwise record it atomically."""
    if seen_path is None:
        return False
    seen_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = seen_path.with_name(seen_path.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        seen = json.loads(seen_path.read_text(encoding="utf-8")) if seen_path.is_file() else []
        if not isinstance(seen, list):
            seen = []
        if tree_sha in seen:
            return True
        seen.append(tree_sha)
        _atomic_write_json_raw(seen_path, seen)
        return False
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _atomic_write_json_raw(path: Path, data: object) -> None:
    fd, tmp = tempfile.mkstemp(prefix=".seen.", suffix=".tmp", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _verify_staged_tree(wt: Path, allowlist: list[str], protected: list[str]) -> list[str]:
    errors: list[str] = []
    staged = subprocess.run(["git", "-C", str(wt), "diff", "--cached", "--raw", "--no-renames", "-z"], capture_output=True, text=True, check=False)
    for rec in staged.stdout.split("\0"):
        if rec.startswith(":"):
            parts = rec.split()
            if len(parts) >= 2 and parts[1] in ("120000", "160000"):
                errors.append(f"staged forbidden mode {parts[1]}")
    names = subprocess.run(["git", "-C", str(wt), "diff", "--cached", "--name-only", "--no-renames", "-z"], capture_output=True, text=True, check=False)
    errors.extend(f"post-apply {err}" for path in filter(None, names.stdout.split("\0")) if (err := check_path_policy(path, allowlist, protected)))
    return errors


def _apply_and_run_gates(repo: Path, manifest: dict, patch_text: str, seen_trees: Path | None) -> tuple[int, dict]:
    base_sha = manifest["base_sha"]
    allowlist = list(manifest["path_allowlist"])
    protected = list(DEFAULT_PROTECTED) + list(manifest.get("protected_paths") or [])
    with tempfile.TemporaryDirectory(prefix="jstack-wave-gate-") as tmp:
        tmp_path = Path(tmp)
        wt = tmp_path / "wt"
        scratch = tmp_path / "scratch"
        scratch.mkdir(mode=0o700)
        add = subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(wt), base_sha], capture_output=True, text=True, check=False)
        if add.returncode != 0:
            return 3, {"ok": False, "errors": [f"cannot checkout base_sha: {add.stderr.strip()}"]}
        try:
            patch_file = tmp_path / "candidate.patch"
            patch_file.write_text(patch_text, encoding="utf-8")
            chk = subprocess.run(["git", "-C", str(wt), "apply", "--check", "-p1", str(patch_file)], capture_output=True, text=True, check=False)
            if chk.returncode != 0:
                return 3, {"ok": False, "errors": [f"git apply --check failed: {chk.stderr.strip()}"]}
            app = subprocess.run(["git", "-C", str(wt), "apply", "-p1", "--index", str(patch_file)], capture_output=True, text=True, check=False)
            if app.returncode != 0:
                return 3, {"ok": False, "errors": [f"git apply failed: {app.stderr.strip()}"]}
            post_errors = _verify_staged_tree(wt, allowlist, protected)
            if post_errors:
                return 3, {"ok": False, "errors": post_errors}
            tree = subprocess.run(["git", "-C", str(wt), "write-tree"], capture_output=True, text=True, check=True).stdout.strip()
            if _check_dedup_tree(seen_trees, tree):
                return 4, {"ok": False, "duplicate": True, "reason": "duplicate_tree", "tree_sha": tree}
            results: dict[str, dict] = {}
            failed = False
            for gid in manifest["gate_ids"]:
                spec = manifest["gates"][gid]
                timeout_s = float(spec.get("timeout_seconds", 60))
                res = _run_trusted_gate(list(spec["argv"]), wt, scratch, timeout_s)
                results[gid] = res
                if res["exit_code"] != 0:
                    failed = True
            return (3 if failed else 0), {"ok": not failed, "tree_sha": tree, "gates": results}
        finally:
            subprocess.run(["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)], capture_output=True, check=False)


def cmd_gate(args: argparse.Namespace) -> int:
    try:
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        now = now_utc(args.now)
    except (OSError, ValueError) as exc:
        print(json.dumps({"ok": False, "errors": [str(exc)]}))
        return 2
    m_errors = _validate_manifest(manifest)
    if m_errors:
        print(json.dumps({"ok": False, "errors": m_errors}))
        return 2
    if args.lease_file is not None and (lease_err := verify_lease_for_gate(args.lease_file, manifest, args.state, now)):
        print(json.dumps({"ok": False, "errors": [lease_err]}))
        return 3
    _result, patch_text, _paths, c_errors = _validate_candidate(manifest, args.candidate)
    if c_errors or patch_text is None:
        print(json.dumps({"ok": False, "errors": c_errors}))
        return 3
    code, payload = _apply_and_run_gates(args.repo, manifest, patch_text, args.seen_trees)
    print(json.dumps(payload))
    return code


# Self-test -------------------------------------------------------------------


def _run_cli(argv: list[str]) -> tuple[int, dict]:
    import io

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = main(argv)
    return rc, json.loads(buf.getvalue())


def _selftest_pools(tmp: Path, state: Path, snap: Path, snap_green: dict, base_admit: list[str], now: str, expect) -> None:
    gem = tmp / "antigravity.json"
    gem_data = {
        "usageLimits": {
            "checkedAt": "2026-12-27T19:20:00Z",
            "windows": [
                {"id": "3p-5h", "usedPercent": 99}, {"id": "3p-weekly", "usedPercent": 99},
                {"id": "gemini-5h", "usedPercent": 10, "resetAt": "2026-12-27T23:00:00Z"},
                {"id": "gemini-weekly", "usedPercent": 20, "resetAt": "2027-01-02T23:00:00Z"},
            ],
        }
    }
    gem.write_text(json.dumps(gem_data))
    gem_args = [
        "admit", "--state", str(state), "--run-id", "rg", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "tg", "--pool", "gemini", "--provider", "antigravity", "--model", "gemini-fast",
        "--now", now, "--antigravity-cache", str(gem),
    ]
    rc_gem, out_gem = _run_cli(gem_args)
    expect("gemini ignores 3p and grants 4", rc_gem == 0 and out_gem["seat_cap"] == 4)
    expect("gemini writer needs worktree", _run_cli([*gem_args, "--kind", "writer", "--isolation", "shared"])[0] == 3)
    gem_data["usageLimits"]["windows"][2]["usedPercent"] = 55
    gem.write_text(json.dumps(gem_data))
    expect("gemini 5h>=50 grants 2", _run_cli(gem_args)[1]["seat_cap"] == 2)
    gem_data["usageLimits"]["windows"][2]["usedPercent"] = 75
    gem.write_text(json.dumps(gem_data))
    expect("gemini 5h>=75 denied", _run_cli(gem_args)[0] == 3)
    gem_data["usageLimits"]["checkedAt"] = "2026-12-27T19:10:00Z"
    gem_data["usageLimits"]["windows"][2]["usedPercent"] = 10
    gem.write_text(json.dumps(gem_data))
    expect("gemini stale >10m denied", _run_cli(gem_args)[0] == 3)
    cl_args = [
        "admit", "--state", str(state), "--run-id", "rc1", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "tc", "--pool", "claude", "--provider", "claudeAgent", "--model", "claude-model", "--now", now,
    ]
    expect("claude default denied", _run_cli(cl_args)[0] == 3)
    rc_c1, out_c1 = _run_cli([*cl_args, "--allow-claude"])
    expect("claude 1st allowed", rc_c1 == 0)
    expect("claude 2nd active denied", _run_cli([*cl_args, "--allow-claude"])[0] == 3)
    _run_cli(["close", "--state", str(state), "--lease-id", out_c1["lease"]["lease_id"], "--now", now])
    rc_c2, out_c2 = _run_cli([*cl_args, "--allow-claude"])
    expect("claude 2nd in run allowed", rc_c2 == 0)
    _run_cli(["close", "--state", str(state), "--lease-id", out_c2["lease"]["lease_id"], "--now", now])
    expect("claude 3rd in run denied", _run_cli([*cl_args, "--allow-claude"])[0] == 3)
    snap.write_text(json.dumps(snap_green))
    state2 = tmp / "race.json"
    race_base = [
        sys.executable, str(Path(__file__).resolve()), "admit", "--state", str(state2), "--run-id", "rr",
        "--wave-id", "w1", "--coordinator-id", "c1", "--provider", "opencode", "--model", "venice-gateway/swarm-model",
        "--options", '{"variant":"low"}', "--now", now, "--metered-snapshot", str(snap), "--pool", "metered",
    ]
    with ThreadPoolExecutor(max_workers=6) as pool:
        codes = sorted(pool.map(lambda i: subprocess.run([*race_base, "--task-id", f"t{i}", "--cold-reserve-usd", "0.20"], capture_output=True, check=False).returncode, range(6)))
    expect("concurrent admit caps at run $0.50 (2 ok)", codes == [0, 0, 3, 3, 3, 3])
    rc_e, out_e = _run_cli([*base_admit, "--pool", "metered", "--run-id", "re", "--ttl-seconds", "10", "--cold-reserve-usd", "0.05"])
    rc_st2, out_st2 = _run_cli(["status", "--state", str(state), "--now", "2026-12-27T19:25:10Z"])
    expect("expired lease fenced on status", rc_e == 0 and rc_st2 == 0 and out_e["lease"]["lease_id"] in out_st2["fenced"])
    state3 = tmp / "transient.json"
    t_args = [*base_admit[:1], "--state", str(state3), *base_admit[3:], "--pool", "metered", "--run-id", "rt"]
    for i in range(3):
        _, lt = _run_cli([*t_args, "--task-id", f"tr{i}"])
        _run_cli(["close", "--state", str(state3), "--lease-id", lt["lease"]["lease_id"], "--error-class", "transient", "--now", now])
    expect("3 transient errors open circuit", _run_cli([*t_args, "--task-id", "after-tr"])[0] == 3)
    lid_r = next(iter(_load_state(state2)["leases"]))
    _run_cli(["close", "--state", str(state2), "--lease-id", lid_r, "--error-class", "402", "--now", now])
    expect("402 opens circuit", _run_cli([*base_admit[:1], "--state", str(state2), *base_admit[3:], "--pool", "metered", "--run-id", "rr", "--task-id", "after402"])[0] == 3)


def _selftest_admit_close(tmp: Path) -> list[str]:
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    state, snap = tmp / "state.json", tmp / "metered.json"
    now = "2026-12-27T19:24:54Z"
    snap_data = {
        "observed_at": "2026-12-27T19:24:30Z", "remaining_usd": "114.06", "cycle_allocation_usd": "225.00",
        "net_spent_pct": "49.31", "elapsed_cycle_pct": "44.38", "cycle_reset": "2027-01-14T01:15:00Z", "access_permitted": True,
    }
    snap.write_text(json.dumps(snap_data))
    base_admit = [
        "admit", "--state", str(state), "--run-id", "r1", "--wave-id", "w1", "--coordinator-id", "c1", "--task-id", "t1",
        "--provider", "opencode", "--model", "venice-gateway/swarm-model", "--options", '{"variant":"low"}',
        "--now", now, "--metered-snapshot", str(snap),
    ]
    rc, out = _run_cli([*base_admit, "--pool", "metered", "--uncertainty-usd", "3.00", "--idempotency-key", "k1"])
    expect("admit U=3 B24=0.61", rc == 0 and out["b24_usd"] == "0.61" and out["seat_cap"] == 4 and out["cold_reserve_usd"] == "0.02411520")
    lid = out["lease"]["lease_id"]
    rc_rep, out_rep = _run_cli([*base_admit, "--pool", "metered", "--uncertainty-usd", "3.00", "--idempotency-key", "k1"])
    expect("idempotent replay same lease", rc_rep == 0 and out_rep["idempotent_replay"] and out_rep["lease"]["lease_id"] == lid)
    expect("idempotency mismatch rejected", _run_cli([*base_admit, "--pool", "metered", "--task-id", "other", "--idempotency-key", "k1"])[0] == 2)
    rc_cl, out_cl = _run_cli(["close", "--state", str(state), "--lease-id", lid, "--status", "timeout", "--now", "2026-12-28T01:00:00Z"])
    expect("close timeout retains cold reserve", rc_cl == 0 and out_cl["retained_cold_ceiling"] and out_cl["lease"]["settled_usd"] == "0.02411520")
    rc_st, out_st = _run_cli(["status", "--state", str(state), "--now", "2026-12-28T01:00:00Z"])
    expect("rolling 24h crosses UTC midnight", rc_st == 0 and out_st["metered_24h_committed_usd"] == "0.02411520")
    snap_green = {**snap_data, "net_spent_pct": "40.00", "elapsed_cycle_pct": "40.00"}
    snap.write_text(json.dumps(snap_green))
    rc_g, out_g = _run_cli([*base_admit, "--pool", "metered", "--run-id", "r2"])
    expect("admit U=0 B24=2.50 green=8", rc_g == 0 and out_g["b24_usd"] == "2.50" and out_g["seat_cap"] == 8)
    expect("run cap rejects overshoot", _run_cli([*base_admit, "--pool", "metered", "--run-id", "r2", "--cold-reserve-usd", "0.49"])[0] == 3)
    snap.write_text(json.dumps({**snap_green, "observed_at": "2026-12-27T19:23:00Z"}))
    expect("stale snapshot denied", _run_cli([*base_admit, "--pool", "metered"])[0] == 3)
    snap.write_text(json.dumps({**snap_green, "net_spent_pct": "60.00"}))
    expect("high pace denied", _run_cli([*base_admit, "--pool", "metered"])[0] == 3)
    snap.write_text(json.dumps({**snap_green, "elapsed_cycle_pct": "0"}))
    expect("indeterminate pace denied", _run_cli([*base_admit, "--pool", "metered"])[0] == 3)
    expect("metered writer denied", _run_cli([*base_admit, "--pool", "metered", "--kind", "writer", "--isolation", "worktree"])[0] == 3)
    _selftest_pools(tmp, state, snap, snap_green, base_admit, now, expect)
    return failed


def _selftest_gate(tmp: Path) -> list[str]:
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    repo = tmp / "repo"
    (repo / "src").mkdir(parents=True)
    for cmd in (["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"]):
        subprocess.run(["git", "-C", str(repo), *cmd], check=True)
    (repo / "src" / "app.py").write_text("VALUE = 1\n")
    subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "init"], check=True)
    base_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    (repo / "src" / "app.py").write_text("VALUE = 2\n")
    good_patch = subprocess.run(["git", "-C", str(repo), "diff"], capture_output=True, text=True, check=True).stdout
    (repo / "src" / "app.py").write_text("VALUE = 1\n")

    manifest = {
        "schema": MANIFEST_SCHEMA, "run_id": "r1", "task_id": "t1", "base_sha": base_sha,
        "path_allowlist": ["src/**"], "protected_paths": ["hooks/**", "tests/**", "ci/**"],
        "gates": {"check": {"argv": [sys.executable, "-c", "import os; assert os.environ.get('FAKE_SECRET') is None; import src.app as a; assert a.VALUE == 2"], "timeout_seconds": 10}},
        "gate_ids": ["check"],
    }
    mpath = tmp / "manifest.json"
    mpath.write_text(json.dumps(manifest))

    def make_cand(name: str, patch: str, overrides: dict | None = None) -> Path:
        cdir = tmp / name
        cdir.mkdir(parents=True, exist_ok=True)
        (cdir / "patch.diff").write_text(patch)
        res = {
            "id": name, "task_id": "t1", "base_sha": base_sha, "status": "solved",
            "hypothesis": "bump", "cause": "old val", "evidence": [], "changed_paths": ["src/app.py"],
            "invariants": [], "tradeoffs": [], "fails_if": [], "unknowns": [], "checks": [],
            "artifact_digest": compute_artifact_digest(cdir),
        }
        if overrides:
            res.update(overrides)
        (cdir / "result.json").write_text(json.dumps(res))
        return cdir

    seen = tmp / "seen.json"
    os.environ["FAKE_SECRET"] = "must-not-leak"
    try:
        good = make_cand("good", good_patch)
        rc, out = _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(good), "--seen-trees", str(seen)])
        expect("gate accepts clean candidate & strips env", rc == 0 and out["ok"])
        rc_dup, out_dup = _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(good), "--seen-trees", str(seen)])
        expect("gate deduplicates exact tree", rc_dup == 4 and out_dup["duplicate"])
        # Untrusted test_cmd rejected
        bad_cmd = make_cand("bad_cmd", good_patch, {"test_cmd": "echo pwn"})
        expect("gate rejects test_cmd", _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(bad_cmd)])[0] == 3)
        # Digest mismatch rejected
        bad_dig = make_cand("bad_dig", good_patch, {"artifact_digest": "0" * 64})
        expect("gate rejects bad digest", _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(bad_dig)])[0] == 3)
        # Stale base rejected
        bad_base = make_cand("bad_base", good_patch, {"base_sha": "0" * 40})
        expect("gate rejects stale base", _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(bad_base)])[0] == 3)
        # Path escape, symlink, protected path rejected
        esc_patch = good_patch.replace("src/app.py", "../evil.py")
        expect("gate rejects path traversal", _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(make_cand("esc", esc_patch, {"changed_paths": ["../evil.py"]}))])[0] == 3)
        sym_patch = "diff --git a/src/link b/src/link\nnew file mode 120000\nindex 0000000..1111111\n--- /dev/null\n+++ b/src/link\n@@ -0,0 +1 @@\n+/etc/passwd\n"
        expect("gate rejects symlink patch", _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(make_cand("sym", sym_patch, {"changed_paths": ["src/link"]}))])[0] == 3)
        prot_patch = good_patch.replace("src/app.py", "hooks/evil.py")
        expect("gate rejects protected path", _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(make_cand("prot", prot_patch, {"changed_paths": ["hooks/evil.py"]}))])[0] == 3)
        # Expired lease rejected
        exp_lease = tmp / "exp.json"
        exp_lease.write_text(json.dumps({
            "schema": LEASE_SCHEMA, "lease_id": "l1", "run_id": "r1", "task_id": "t1",
            "status": "active", "fenced": False, "nonce": "n1", "expires_at": "2026-01-01T00:00:00Z",
        }))
        expect("gate rejects expired lease", _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(good), "--lease-file", str(exp_lease), "--now", "2026-12-27T00:00:00Z"])[0] == 3)
        # Timeout kills hanging gate cleanly
        t_manifest = {**manifest, "gates": {"hang": {"argv": [sys.executable, "-c", "import time; time.sleep(5)"], "timeout_seconds": 0.2}}, "gate_ids": ["hang"]}
        tm_path = tmp / "t-manifest.json"
        tm_path.write_text(json.dumps(t_manifest))
        rc_to, out_to = _run_cli(["gate", "--repo", str(repo), "--manifest", str(tm_path), "--candidate", str(good)])
        expect("gate times out hanging command", rc_to == 3 and out_to["gates"]["hang"]["timed_out"])
    finally:
        os.environ.pop("FAKE_SECRET", None)
    return failed


def cmd_self_test(_args: argparse.Namespace) -> int:
    with tempfile.TemporaryDirectory(prefix="jstack-wave-test-") as raw:
        tmp = Path(raw)
        failed = _selftest_admit_close(tmp) + _selftest_gate(tmp)
    for name in failed:
        print(f"FAIL: {name}", file=sys.stderr)
    if failed:
        return 1
    print("ok: wave admit, close, reconciliation, race lock, quota gates, and deterministic gate")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="wave.py", description="Wave admission, lease ledger, and deterministic gate.")
    sub = p.add_subparsers(dest="command", required=True)

    a = sub.add_parser("admit", help="admit one worker seat and emit a lease ticket")
    a.add_argument("--state", type=Path, required=True)
    a.add_argument("--policy", type=Path)
    a.add_argument("--pool", choices=("metered", "gemini", "claude"), required=True)
    a.add_argument("--kind", choices=("reader", "writer", "judge"), default="reader")
    a.add_argument("--isolation", choices=("shared", "worktree"), default="shared")
    a.add_argument("--run-id", required=True)
    a.add_argument("--wave-id", required=True)
    a.add_argument("--seat-id")
    a.add_argument("--coordinator-id", required=True)
    a.add_argument("--task-id", required=True)
    a.add_argument("--provider", required=True)
    a.add_argument("--model", required=True)
    a.add_argument("--options", default="{}")
    a.add_argument("--max-requests", type=int)
    a.add_argument("--ttl-seconds", type=int)
    a.add_argument("--cold-reserve-usd")
    a.add_argument("--uncertainty-usd")
    a.add_argument("--metered-snapshot", type=Path)
    a.add_argument("--antigravity-cache", type=Path)
    a.add_argument("--allow-claude", action="store_true")
    a.add_argument("--idempotency-key")
    a.add_argument("--ticket-out", type=Path)
    a.add_argument("--now")
    a.set_defaults(func=cmd_admit)

    c = sub.add_parser("close", help="release a seat and reconcile spend")
    c.add_argument("--state", type=Path, required=True)
    c.add_argument("--lease-id", required=True)
    c.add_argument("--measured-usd")
    c.add_argument("--status", choices=("closed", "failed", "timeout", "cancelled"), default="closed")
    c.add_argument("--error-class", choices=(*sorted(IMMEDIATE_TRIP_ERRORS), "transient"))
    c.add_argument("--now")
    c.set_defaults(func=cmd_close)

    g = sub.add_parser("gate", help="run deterministic pre-merge verification on one candidate")
    g.add_argument("--repo", type=Path, default=Path("."))
    g.add_argument("--manifest", type=Path, required=True)
    g.add_argument("--candidate", type=Path, required=True)
    g.add_argument("--lease-file", type=Path)
    g.add_argument("--state", type=Path)
    g.add_argument("--seen-trees", type=Path)
    g.add_argument("--now")
    g.set_defaults(func=cmd_gate)

    s = sub.add_parser("status", help="print wave lease and rolling 24h spend status")
    s.add_argument("--state", type=Path, required=True)
    s.add_argument("--now")
    s.set_defaults(func=cmd_status)

    t = sub.add_parser("self-test", help="run built-in checks")
    t.set_defaults(func=cmd_self_test)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
