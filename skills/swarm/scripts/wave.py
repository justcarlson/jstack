#!/usr/bin/env python3
"""Generic swarm wave admission, lease ledger, and deterministic pre-merge gate. Stdlib only.

Commands:
  profiles   print loop admission profile presets as JSON
  admit      evaluate pool quota/pace/budget under a file lock and issue a lease ticket
  close      release a seat, reconcile measured vs reserved spend, update circuit breaker
  gate       verify a candidate patch in a pristine detached temp worktree with trusted gates
  select     gate multiple candidates, collapse duplicate trees, and emit merge-model routing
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
import random
import re
import secrets
import signal
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal, InvalidOperation
from fractions import Fraction
from pathlib import Path

STATE_SCHEMA = "jstack.wave-state/1"
LEASE_SCHEMA = "jstack.wave-lease/1"
MANIFEST_SCHEMA = "jstack.wave-manifest/1"
POOLS = ("metered", "gemini", "claude")
MICRO_CENT = Decimal("0.00000001")
MC_PER_USD = 100_000_000
MAX_LOG_LINES = 80
MAX_LOG_BYTES = 4096
MAX_PROSE_TOKENS = 400
MAX_PACKET_TOKENS = 4000
MAX_TOTAL_PACKET_TOKENS = 22000
LOOP_PROFILES: dict[str, dict] = {
    "epic-scout": {
        "lane": "A", "kind": "reader", "isolation": "shared",
        "max_requests": 4, "ttl_seconds": 900,
        "allowed_pools": ("gemini", "metered"), "merge_model": "fresh_synthesis",
    },
    "epic-code": {
        "lane": "B", "kind": "writer", "isolation": "worktree",
        "max_requests": 12, "ttl_seconds": 1800,
        "allowed_pools": ("gemini", "claude"), "max_writers": 4,
        "merge_model": "separate_code_judge",
    },
    "hill-climb-scout": {
        "lane": "A", "kind": "reader", "isolation": "shared",
        "max_requests": 4, "ttl_seconds": 900,
        "allowed_pools": ("gemini", "metered"),
    },
    "hill-climb-rung": {
        "lane": "B", "kind": "writer", "isolation": "worktree",
        "max_requests": 12, "ttl_seconds": 1800,
        "allowed_pools": ("gemini", "claude"), "max_writers": 4,
        "merge_model": "separate_code_judge",
    },
    "audit-scour": {
        "lane": "A", "kind": "reader", "isolation": "shared",
        "max_requests": 4, "ttl_seconds": 900,
        "allowed_pools": ("gemini", "metered"),
    },
    "refutation": {
        "lane": "A", "kind": "judge", "isolation": "shared",
        "max_requests": 6, "ttl_seconds": 900,
        "allowed_pools": ("gemini", "claude"), "default_to_real": False,
    },
    "hard-bug-bon": {
        "lane": "B", "kind": "writer", "isolation": "worktree",
        "max_requests": 12, "ttl_seconds": 1800,
        "allowed_pools": ("gemini", "claude"), "max_writers": 4,
        "merge_model": "separate_code_judge",
    },
}
REQUIRED_RESULT_KEYS = frozenset({
    "id", "task_id", "base_sha", "status", "hypothesis", "cause", "evidence",
    "changed_paths", "invariants", "tradeoffs", "fails_if", "unknowns", "checks",
    "artifact_digest",
})
RESULT_LIST_FIELDS = ("changed_paths", "invariants", "tradeoffs", "fails_if", "unknowns", "evidence", "checks")
RESULT_STR_FIELDS = ("hypothesis", "cause")
PACKET_META_FIELDS = ("tradeoffs", "unknowns", "fails_if", "invariants", "hypothesis", "cause", "changed_paths")
FORBIDDEN_RESULT_KEYS = frozenset({"test_cmd", "command", "commands", "shell", "argv", "env", "gate_cmds"})
VALID_STATUSES = frozenset({"solved", "partial", "no_fix", "blocked"})
IMMEDIATE_TRIP_ERRORS = frozenset({"401", "402", "403", "429", "400", "lease_mismatch", "spend_overrun"})
HEX40 = re.compile(r"^[0-9a-f]{40}\Z")
HEX_TREE = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
DIFF_PREFIX_PAIRS = (("a/", "b/"), ("i/", "w/"), ("c/", "w/"), ("c/", "i/"), ("o/", "w/"), ("o/", "i/"))
HEADER_TS_RE = re.compile(r"^(?:--- [aico]/|\+\+\+ [bwi]/)(.+)\Z")
HEADER_COPY_RE = re.compile(r"^(?:rename from |rename to |copy from |copy to )(.+)\Z")
QUOTED_HEADER_PREFIXES = ('diff --git "', '--- "', '+++ "', 'rename from "', 'rename to "', 'copy from "', 'copy to "')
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


def floor_micro_cents(usd: Decimal) -> int:
    q = usd.quantize(MICRO_CENT, rounding=ROUND_FLOOR)
    return int(q * MC_PER_USD)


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


def _default_breaker() -> dict:
    return {"circuit_open": False, "circuit_reason": None, "circuit_opened_at": None, "transient_errors": []}


def _pool_breaker(state: dict, pool: str) -> dict:
    breakers = state.get("breakers")
    if not isinstance(breakers, dict):
        breakers = {p: _default_breaker() for p in POOLS}
        if state.get("circuit_open") or state.get("transient_errors"):
            breakers["metered"] = {
                "circuit_open": bool(state.get("circuit_open")),
                "circuit_reason": state.get("circuit_reason"),
                "circuit_opened_at": state.get("circuit_opened_at"),
                "transient_errors": list(state.get("transient_errors") or []),
            }
        state["breakers"] = breakers
    if pool not in breakers or not isinstance(breakers[pool], dict):
        breakers[pool] = _default_breaker()
    return breakers[pool]


def empty_state() -> dict:
    return {
        "schema": STATE_SCHEMA,
        "leases": {},
        "idempotency": {},
        "ledger": [],
        "claude_starts": [],
        "breakers": {pool: _default_breaker() for pool in POOLS},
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


def _rolling_or_unsettled(entries: list[dict], now: datetime) -> list[dict]:
    cutoff = now - timedelta(hours=24)
    return [e for e in entries if not e.get("settled") or parse_ts(e["committed_at"], "committed_at") > cutoff]


def committed_totals(state: dict, pool: str, run_id: str, now: datetime) -> tuple[int, int]:
    """Return (run_committed_mc, rolling_24h_plus_unreconciled_mc) for one pool."""
    entries = [e for e in state["ledger"] if e.get("pool") == pool]
    run_mc = sum(int(e["amount_mc"]) for e in entries if e.get("run_id") == run_id)
    day_mc = sum(int(e["amount_mc"]) for e in _rolling_or_unsettled(entries, now))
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


def _read_metered_snapshot(snap_path: Path | None, cfg: dict, now: datetime) -> tuple[dict | None, Decimal, int, str | None]:
    if snap_path is None or not snap_path.is_file():
        return None, Decimal(0), 0, "missing metered snapshot"
    snap = json.loads(snap_path.read_text(encoding="utf-8"))
    if not isinstance(snap, dict) or snap.get("access_permitted") is False:
        return None, Decimal(0), 0, "metered access denied or malformed snapshot"
    observed = parse_ts(snap.get("observed_at"), "observed_at")
    if observed > now:
        return None, Decimal(0), 0, f"snapshot_in_future ({(observed - now).total_seconds():.1f}s ahead)"
    age = (now - observed).total_seconds()
    if age > float(cfg["snapshot_max_age_seconds"]):
        return None, Decimal(0), 0, f"metered snapshot stale ({age:.1f}s)"
    remaining = to_dec(snap["remaining_usd"], "remaining_usd") - to_dec(snap.get("pending_debits_usd", "0"), "pending_debits_usd")
    rem_delta = parse_ts(snap["cycle_reset"], "cycle_reset") - now
    rem_us = (rem_delta.days * 86_400 + rem_delta.seconds) * 1_000_000 + rem_delta.microseconds
    if remaining <= 0 or rem_us <= 0:
        return None, Decimal(0), 0, "metered balance or cycle window exhausted"
    return snap, remaining, rem_us, None


def _compute_b24(remaining: Decimal, rem_us: int, cfg: dict) -> Decimal:
    day_us = 86_400 * 1_000_000
    daily_rate = Fraction(remaining) * Fraction(day_us, max(day_us, rem_us))
    b24_exact = max(
        Fraction(0),
        min(
            Fraction(to_dec(cfg["daily_cap_usd"], "daily_cap_usd")),
            Fraction(to_dec(cfg["daily_share_ratio"], "daily_share_ratio")) * daily_rate,
            daily_rate
            - Fraction(to_dec(cfg["interactive_reserve_usd"], "interactive_reserve_usd"))
            - Fraction(to_dec(cfg["uncertainty_usd"], "uncertainty_usd")),
        ),
    )
    return Decimal((b24_exact.numerator * 100) // b24_exact.denominator) / Decimal(100)


def _snapshot_deduction_mc(state: dict, pool: str, observed: datetime) -> tuple[int, int]:
    """Return (unreconciled_mc, snapshot_deduction_mc) against a snapshot observed at `observed`.

    Deducts all unreconciled reservations plus any settled charge whose issued_at or
    reconciled_at/closed_at is >= observed (or missing), or whose admitted
    snapshot_observed_at is >= observed, so spend not guaranteed to be reflected in
    the snapshot is never double-spent.
    """
    leases = state.get("leases", {})
    unreconciled_mc = 0
    post_snapshot_settled_mc = 0
    for entry in state["ledger"]:
        if entry.get("pool") != pool:
            continue
        amount = int(entry["amount_mc"])
        if not entry.get("settled"):
            unreconciled_mc += amount
            continue
        issued_raw = entry.get("issued_at") or entry.get("committed_at")
        reconciled_raw = entry.get("reconciled_at") or entry.get("closed_at")
        snap_obs_raw = entry.get("snapshot_observed_at")
        lease = leases.get(entry.get("lease_id"))
        if isinstance(lease, dict):
            if reconciled_raw is None:
                reconciled_raw = lease.get("closed_at")
            if snap_obs_raw is None:
                snap_obs_raw = lease.get("snapshot_observed_at")
        if (
            issued_raw is None
            or reconciled_raw is None
            or parse_ts(reconciled_raw, "reconciled_at") >= observed
            or parse_ts(issued_raw, "issued_at") >= observed
            or (snap_obs_raw is not None and observed <= parse_ts(snap_obs_raw, "snapshot_observed_at"))
        ):
            post_snapshot_settled_mc += amount
    return unreconciled_mc, unreconciled_mc + post_snapshot_settled_mc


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
    br = _pool_breaker(state, "metered")
    if br["circuit_open"]:
        return False, 0, {"reason": f"circuit open (metered): {br['circuit_reason']}"}
    cfg = policy["metered"]
    try:
        snap, remaining, rem_us, err = _read_metered_snapshot(snap_path, cfg, now)
        if err or snap is None:
            return False, 0, {"reason": err}
        observed = parse_ts(snap["observed_at"], "observed_at")
        b24 = _compute_b24(remaining, rem_us, cfg)
        seat_cap, pace_str, pace_tier = _metered_pace(snap, now, remaining, cfg)
        reserve_mc = _compute_cold_reserve_mc(cfg, max_requests, cold_override)
        unreconciled_mc, snapshot_deduction_mc = _snapshot_deduction_mc(state, "metered", observed)
    except (OSError, ValueError, KeyError) as exc:
        return False, 0, {"reason": f"metered snapshot invalid: {exc}"}

    active_metered = sum(1 for le in state["leases"].values() if le.get("status") == "active" and le.get("pool") == "metered")
    run_committed_mc, day_committed_mc = committed_totals(state, "metered", run_id, now)
    limits = [
        ceil_micro_cents(to_dec(cfg["run_cap_usd"], "run_cap_usd")) - run_committed_mc,
        int(b24 * MC_PER_USD) - day_committed_mc,
        floor_micro_cents(remaining) - snapshot_deduction_mc,
    ]
    if snap.get("key_unreserved_usd") is not None:
        limits.append(floor_micro_cents(to_dec(snap["key_unreserved_usd"], "key_unreserved_usd")) - snapshot_deduction_mc)
    detail = {
        "pace": pace_str, "pace_tier": pace_tier, "seat_cap": seat_cap, "active_metered": active_metered,
        "b24_usd": f"{b24:.2f}", "run_committed_usd": mc_to_usd_str(run_committed_mc),
        "day_committed_usd": mc_to_usd_str(day_committed_mc), "unreconciled_usd": mc_to_usd_str(unreconciled_mc),
        "snapshot_deduction_usd": mc_to_usd_str(snapshot_deduction_mc), "cold_reserve_usd": mc_to_usd_str(reserve_mc),
        "snapshot_observed_at": iso_utc(observed),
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
    br = _pool_breaker(state, "gemini")
    if br["circuit_open"]:
        return False, 0, {"reason": f"circuit open (gemini): {br['circuit_reason']}"}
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
    reason = (
        "gemini quota threshold reached" if seat_cap <= 0
        else f"gemini seat cap reached ({active}/{seat_cap})" if active >= seat_cap
        else None
    )
    if reason:
        return False, 0, {**detail, "reason": reason}
    return True, 0, detail


def evaluate_claude(state: dict, policy: dict, run_id: str, now: datetime) -> tuple[bool, int, dict]:
    """Enforce static Claude caps; disabled unless explicitly configured."""
    br = _pool_breaker(state, "claude")
    if br["circuit_open"]:
        return False, 0, {"reason": f"circuit open (claude): {br['circuit_reason']}"}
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


def _check_idempotency(state: dict, key: str, sig: dict) -> tuple[dict | None, int, str | None]:
    record = state["idempotency"].get(key)
    if record is None:
        return None, 0, None
    if record.get("sig") != sig:
        return None, 2, "idempotency key reused with different request parameters"
    lease = state["leases"].get(record.get("lease_id"))
    if not lease or lease.get("status") != "active" or lease.get("fenced"):
        status = lease.get("status") if lease else "missing"
        return None, 3, f"idempotency key refers to inactive lease ({status})"
    return lease, 0, None


def default_state_path() -> Path:
    if raw := os.environ.get("JSTACK_WAVE_STATE", "").strip():
        return Path(raw)
    if xdg := os.environ.get("XDG_STATE_HOME", "").strip():
        return Path(xdg) / "jstack" / "wave" / "state.json"
    return Path.home() / ".local" / "state" / "jstack" / "wave" / "state.json"


def _resolve_state_path(raw: Path | None) -> Path:
    return raw if raw is not None else default_state_path()


def _resolve_select_state_path(raw: Path | None) -> Path | None:
    if raw is not None:
        return raw
    if os.environ.get("JSTACK_WAVE_STATE", "").strip():
        return default_state_path()
    cand = default_state_path()
    return cand if cand.is_file() else None


def cmd_profiles(_args: argparse.Namespace) -> int:
    print(json.dumps({"ok": True, "profiles": LOOP_PROFILES}, indent=2, sort_keys=True))
    return 0


def _lane_denial(active_leases: list[dict], policy: dict, args: argparse.Namespace) -> str | None:
    if len(active_leases) >= int(policy["max_live_total"]):
        return "max_live_total reached"
    if args.kind != "writer":
        return None
    if args.isolation != "worktree":
        return "writers require worktree isolation"
    if args.pool == "metered":
        return "metered writers are disallowed"
    writer_cap = int(policy["max_live_writers"])
    if args.profile and (prof_cap := LOOP_PROFILES[args.profile].get("max_writers")) is not None:
        writer_cap = min(writer_cap, int(prof_cap))
    if sum(1 for le in active_leases if le.get("kind") == "writer") >= writer_cap:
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


def _record_lease(
    state: dict,
    args: argparse.Namespace,
    target: dict,
    sig: dict,
    now: datetime,
    ttl: int,
    max_req: int,
    reserve_mc: int,
    snapshot_observed_at: str | None = None,
) -> dict:
    lease_id = f"lease-{secrets.token_hex(8)}"
    lane = LOOP_PROFILES[args.profile]["lane"] if args.profile else None
    lease = {
        "schema": LEASE_SCHEMA, "lease_id": lease_id, "run_id": args.run_id, "wave_id": args.wave_id,
        "seat_id": args.seat_id or f"seat-{len(state['leases']) + 1}", "coordinator_id": args.coordinator_id,
        "task_id": args.task_id, "pool": args.pool, "kind": args.kind, "profile": args.profile, "lane": lane,
        "target": target, "isolation": args.isolation, "max_requests": max_req, "cold_reserve_usd": mc_to_usd_str(reserve_mc),
        "cold_reserve_micro_cents": reserve_mc, "issued_at": iso_utc(now),
        "expires_at": iso_utc(now + timedelta(seconds=ttl)), "nonce": secrets.token_hex(12),
        "idempotency_key": args.idempotency_key, "status": "active", "fenced": False,
    }
    if snapshot_observed_at is not None:
        lease["snapshot_observed_at"] = snapshot_observed_at
    state["leases"][lease_id] = lease
    if args.idempotency_key:
        state["idempotency"][args.idempotency_key] = {"lease_id": lease_id, "sig": sig}
    if args.pool == "metered":
        entry = {
            "lease_id": lease_id, "run_id": args.run_id, "pool": "metered",
            "committed_at": lease["issued_at"], "issued_at": lease["issued_at"],
            "amount_mc": reserve_mc, "settled": False,
        }
        if snapshot_observed_at is not None:
            entry["snapshot_observed_at"] = snapshot_observed_at
        state["ledger"].append(entry)
    elif args.pool == "claude":
        state["claude_starts"].append({"lease_id": lease_id, "run_id": args.run_id, "started_at": lease["issued_at"]})
    return lease


def _resolve_profile_defaults(args: argparse.Namespace, policy: dict) -> tuple[str | None, int, int]:
    profile = LOOP_PROFILES.get(args.profile) if args.profile else None
    if profile is not None:
        if args.kind is not None and args.kind != profile["kind"]:
            raise ValueError(f"--kind {args.kind} conflicts with profile {args.profile} ({profile['kind']})")
        if args.isolation is not None and args.isolation != profile["isolation"]:
            raise ValueError(f"--isolation {args.isolation} conflicts with profile {args.profile} ({profile['isolation']})")
        args.kind = profile["kind"]
        args.isolation = profile["isolation"]
        ttl = int(args.ttl_seconds if args.ttl_seconds is not None else profile["ttl_seconds"])
        max_req = int(args.max_requests if args.max_requests is not None else profile["max_requests"])
        return profile["lane"], ttl, max_req
    args.kind = args.kind or "reader"
    args.isolation = args.isolation or "shared"
    ttl = int(args.ttl_seconds if args.ttl_seconds is not None else policy["metered"]["default_lease_ttl_seconds"])
    max_req = int(args.max_requests if args.max_requests is not None else policy["metered"]["default_max_requests"])
    return None, ttl, max_req


def _parse_admit_inputs(args: argparse.Namespace) -> tuple[dict, dict, int, int, dict]:
    coordinator_id = (args.coordinator_id if args.coordinator_id is not None else os.environ.get("T3CODE_THREAD_ID", "")).strip()
    if not coordinator_id:
        raise ValueError("--coordinator-id or T3CODE_THREAD_ID is required")
    args.coordinator_id = coordinator_id
    options = json.loads(args.options)
    if not isinstance(options, dict):
        raise ValueError("--options must be a JSON object")
    policy = load_policy(args.policy, uncertainty_usd=args.uncertainty_usd, allow_claude=args.allow_claude)
    if args.now is not None:
        parse_ts(args.now, "--now")
    lane, ttl, max_req = _resolve_profile_defaults(args, policy)
    if ttl <= 0 or max_req <= 0:
        raise ValueError("--ttl-seconds and --max-requests must be positive")
    target = {"providerInstanceId": args.provider, "model": args.model, "options": options}
    if args.cold_reserve_usd is not None:
        cold_norm = mc_to_usd_str(_compute_cold_reserve_mc(policy["metered"], max_req, args.cold_reserve_usd))
    elif args.pool == "metered":
        cold_norm = mc_to_usd_str(_compute_cold_reserve_mc(policy["metered"], max_req, None))
    else:
        cold_norm = None
    unc_norm = f"{to_dec(policy['metered']['uncertainty_usd'], 'uncertainty_usd'):.8f}" if args.pool == "metered" else None
    sig = {
        "pool": args.pool, "kind": args.kind, "run_id": args.run_id, "wave_id": args.wave_id,
        "seat_id": args.seat_id, "coordinator_id": args.coordinator_id, "task_id": args.task_id,
        "target": target, "isolation": args.isolation, "ttl_seconds": ttl, "max_requests": max_req,
        "cold_reserve_usd": cold_norm, "uncertainty_usd": unc_norm,
    }
    if args.profile is not None:
        sig["profile"] = args.profile
        sig["lane"] = lane
    return target, policy, ttl, max_req, sig


def _admit_locked(state: dict, args: argparse.Namespace, policy: dict, target: dict, sig: dict, now: datetime, ttl: int, max_req: int) -> tuple[int, dict]:
    fenced = fence_expired(state, now)
    if args.idempotency_key:
        existing, err_code, err = _check_idempotency(state, args.idempotency_key, sig)
        if err:
            return err_code, {"ok": False, "error": err, "fenced": fenced}
        if existing is not None:
            return 0, {"ok": True, "idempotent_replay": True, "fenced": fenced, "lease": existing}
    active = [le for le in state["leases"].values() if le.get("status") == "active"]
    if reason := _lane_denial(active, policy, args):
        return 3, {"ok": False, "reason": reason, "fenced": fenced}
    ok, reserve_mc, detail = _admit_pool(state, policy, args, now, max_req)
    if not ok:
        return 3, {"ok": False, "pool": args.pool, "fenced": fenced, **detail}
    lease = _record_lease(state, args, target, sig, now, ttl, max_req, reserve_mc, detail.get("snapshot_observed_at"))
    return 0, {"ok": True, "pool": args.pool, "fenced": fenced, "lease": lease, **detail}


def cmd_admit(args: argparse.Namespace) -> int:
    if args.profile is not None:
        profile = LOOP_PROFILES[args.profile]
        if args.pool not in profile["allowed_pools"]:
            print(json.dumps({"ok": False, "pool": args.pool, "profile": args.profile, "reason": f"pool {args.pool} is disallowed for profile {args.profile}"}))
            return 3
    try:
        target, policy, ttl, max_req, sig = _parse_admit_inputs(args)
    except (OSError, ValueError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 2
    state_path = _resolve_state_path(args.state)
    with locked_state(state_path) as state:
        now = now_utc(args.now)
        code, payload = _admit_locked(state, args, policy, target, sig, now, ttl, max_req)
    if code == 0 and args.ticket_out:
        _atomic_write_json(args.ticket_out, payload["lease"])
    print(json.dumps(payload))
    return code


def _update_circuit_breaker(state: dict, pool: str, error_class: str | None, now: datetime) -> None:
    if not error_class:
        return
    br = _pool_breaker(state, pool)
    if error_class in IMMEDIATE_TRIP_ERRORS:
        br["circuit_open"] = True
        br["circuit_reason"] = error_class
        br["circuit_opened_at"] = iso_utc(now)
    elif error_class == "transient":
        cutoff = now - timedelta(seconds=30)
        recent = [t for t in br["transient_errors"] if parse_ts(t, "transient") > cutoff]
        recent.append(iso_utc(now))
        br["transient_errors"] = recent
        if len(recent) >= 3:
            br["circuit_open"] = True
            br["circuit_reason"] = "3_transient_in_30s"
            br["circuit_opened_at"] = iso_utc(now)


def cmd_close(args: argparse.Namespace) -> int:
    try:
        if args.now is not None:
            parse_ts(args.now, "--now")
        measured_mc = None
        if args.measured_usd is not None:
            measured = to_dec(args.measured_usd, "--measured-usd")
            if measured < 0:
                raise ValueError("--measured-usd cannot be negative")
            measured_mc = ceil_micro_cents(measured)
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 2

    state_path = _resolve_state_path(args.state)
    with locked_state(state_path) as state:
        now = now_utc(args.now)
        fenced = fence_expired(state, now)
        lease = state["leases"].get(args.lease_id)
        if lease is None:
            print(json.dumps({"ok": False, "error": f"unknown lease {args.lease_id}"}))
            return 2
        if lease.get("status") in ("closed", "failed", "timeout", "cancelled"):
            print(json.dumps({"ok": True, "already_closed": True, "fenced": fenced, "lease": lease}))
            return 0

        pool = str(lease.get("pool") or "metered")
        cold_mc = int(lease["cold_reserve_micro_cents"])
        # Never refund timeouts or unknown usage on trust: retain at least cold reserve.
        if measured_mc is None:
            settled_mc = cold_mc
        elif args.status == "timeout":
            settled_mc = max(cold_mc, measured_mc)
        else:
            settled_mc = measured_mc
        closed_at = iso_utc(now)
        lease["status"] = args.status
        lease["fenced"] = True
        lease["closed_at"] = closed_at
        lease["settled_micro_cents"] = settled_mc
        lease["settled_usd"] = mc_to_usd_str(settled_mc)
        for entry in state["ledger"]:
            if entry.get("lease_id") == args.lease_id:
                entry["amount_mc"] = settled_mc
                entry["settled"] = True
                entry["reconciled_at"] = closed_at
                entry["closed_at"] = closed_at
        if measured_mc is not None and measured_mc > cold_mc:
            _update_circuit_breaker(state, pool, "spend_overrun", now)
        _update_circuit_breaker(state, pool, args.error_class, now)
        br = _pool_breaker(state, pool)
        retained = (measured_mc is None or (args.status == "timeout" and measured_mc < cold_mc)) and cold_mc > 0
        br_open = bool(br["circuit_open"])
        br_reason = br["circuit_reason"]
    print(json.dumps({
        "ok": True, "pool": pool, "fenced": fenced, "lease": lease,
        "retained_cold_ceiling": retained,
        "circuit_open": br_open,
        "circuit_reason": br_reason,
    }))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    try:
        if args.now is not None:
            parse_ts(args.now, "--now")
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 2
    state_path = _resolve_state_path(args.state)
    with locked_state(state_path) as state:
        now = now_utc(args.now)
        fenced = fence_expired(state, now)
        counts: dict[str, int] = {}
        for lease in state["leases"].values():
            st = str(lease.get("status"))
            counts[st] = counts.get(st, 0) + 1
        _, day_mc = committed_totals(state, "metered", "", now)
        claude_24h = len(rolling_window(state["claude_starts"], "started_at", now))
        breakers = {
            p: {k: _pool_breaker(state, p)[k] for k in ("circuit_open", "circuit_reason", "circuit_opened_at")}
            for p in POOLS
        }
        open_pools = [(p, b["circuit_reason"]) for p, b in breakers.items() if b["circuit_open"]]
    print(json.dumps({
        "ok": True,
        "fenced": fenced,
        "counts": counts,
        "metered_24h_committed_usd": mc_to_usd_str(day_mc),
        "claude_24h_starts": claude_24h,
        "breakers": breakers,
        "circuit_open": bool(open_pools),
        "circuit_reason": f"{open_pools[0][0]}: {open_pools[0][1]}" if open_pools else None,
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


def _parse_diff_git_header(line: str, section_paths: list[str]) -> tuple[list[str], str | None]:
    rest = line[len("diff --git "):]
    candidates = [(p_old, p_new) for p_old, p_new in DIFF_PREFIX_PAIRS if rest.startswith(p_old) and f" {p_new}" in rest]
    if not candidates:
        return [], "unsupported diff --git header"
    if (len(rest) - 1) % 2 == 0:
        mid = (len(rest) - 1) // 2
        if rest[mid] == " " and rest[2:mid] and rest[2:mid] == rest[mid + 3:] and any(
            rest[mid + 1:mid + 3] == p_new for _, p_new in candidates
        ):
            return [rest[2:mid]], None
    uniq = list(dict.fromkeys(section_paths))
    for p_old, p_new in candidates:
        for old in uniq:
            for new in uniq:
                if rest == f"{p_old}{old} {p_new}{new}":
                    return [old, new], None
    if uniq:
        return [], "mismatched diff --git header"
    splits = [(m.start(), p_old, p_new) for p_old, p_new in candidates for m in re.finditer(re.escape(f" {p_new}"), rest)]
    if len(splits) == 1:
        split = splits[0][0]
        return [rest[2:split], rest[split + 3:]], None
    return [], "ambiguous diff --git header"


def parse_patch(patch_text: str) -> tuple[list[str], int, list[str]]:
    """Return (paths, changed_lines, errors) from a unified diff."""
    paths: list[str] = []
    errors: list[str] = []
    if BINARY_RE.search(patch_text):
        errors.append("binary patches are not allowed")
    changed = 0
    current_header: str | None = None
    section_paths: list[str] = []

    def flush_section() -> None:
        if current_header is None:
            return
        hdr_paths, hdr_err = _parse_diff_git_header(current_header, section_paths)
        if hdr_err:
            errors.append(hdr_err)
        else:
            paths.extend(hdr_paths)

    for line in patch_text.splitlines():
        if line.startswith(QUOTED_HEADER_PREFIXES):
            errors.append("quoted diff paths are not allowed")
        elif MODE_RE.match(line):
            errors.append("symlink or submodule mode changes are not allowed")
        elif line.startswith("diff --git "):
            flush_section()
            current_header = line
            section_paths = []
        elif m := HEADER_TS_RE.match(line):
            candidate = m.group(1).split("\t", 1)[0]
            section_paths.append(candidate)
            paths.append(candidate)
        elif m := HEADER_COPY_RE.match(line):
            candidate = m.group(1)
            section_paths.append(candidate)
            paths.append(candidate)
        elif (line.startswith("+") and not line.startswith("+++ ")) or (line.startswith("-") and not line.startswith("--- ")):
            changed += 1
    flush_section()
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


def verify_lease_for_gate(lease_file: Path, manifest: dict, state_path: Path | None, now_raw: str | None) -> str | None:
    try:
        lease = json.loads(lease_file.read_text(encoding="utf-8"))
        exp = parse_ts(lease.get("expires_at"), "expires_at") if isinstance(lease, dict) else None
    except (OSError, ValueError) as exc:
        return f"lease unreadable or expired: {exc}"
    if not isinstance(lease, dict) or lease.get("schema") != LEASE_SCHEMA:
        return "invalid lease schema"
    if lease.get("run_id") != manifest["run_id"] or lease.get("task_id") != manifest["task_id"]:
        return "lease run_id or task_id mismatch"
    stored: dict | None = None
    if state_path is not None:
        try:
            with locked_state(state_path) as state:
                now = now_utc(now_raw)
                fence_expired(state, now)
                stored = state["leases"].get(lease.get("lease_id"))
        except (OSError, ValueError) as exc:
            return f"state unreadable: {exc}"
    else:
        now = now_utc(now_raw)
    if lease.get("status") != "active" or lease.get("fenced") or exp is None or exp <= now:
        return "lease is not active or expired"
    if state_path is not None and (not stored or stored.get("status") != "active" or stored.get("fenced") or stored.get("nonce") != lease.get("nonce")):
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
    status = result.get("status")
    if not isinstance(status, str) or status not in VALID_STATUSES:
        errors.append("result.json status is invalid")
    errors.extend(f"result.json.{f} must be a list" for f in RESULT_LIST_FIELDS if f in result and not isinstance(result[f], list))
    errors.extend(f"result.json.{f} must be a string" for f in RESULT_STR_FIELDS if f in result and not isinstance(result[f], str))
    prose_chars = sum(len(result[k]) for k in RESULT_STR_FIELDS if isinstance(result.get(k), str))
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


@contextlib.contextmanager
def _locked_tree(seen_path: Path | None, tree_sha: str):
    """Serialize dedup check, gate run, and seen recording per tree hash."""
    if seen_path is None:
        yield
        return
    if not HEX_TREE.match(tree_sha):
        raise ValueError(f"invalid tree sha: {tree_sha!r}")
    locks_dir = seen_path.with_name(seen_path.name + ".locks")
    locks_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = locks_dir / f"{tree_sha}.lock"
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _gate_interrupted(result: dict) -> bool:
    rc = int(result["exit_code"])
    return bool(result.get("timed_out")) or rc < 0 or rc in (130, 143)


def _is_tree_seen(seen_path: Path | None, tree_sha: str) -> bool:
    """Return True if tree_sha was already recorded as completed."""
    if seen_path is None or not seen_path.is_file():
        return False
    lock_path = seen_path.with_name(seen_path.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        seen = json.loads(seen_path.read_text(encoding="utf-8")) if seen_path.is_file() else []
        return isinstance(seen, list) and tree_sha in seen
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _record_seen_tree(seen_path: Path | None, tree_sha: str) -> None:
    """Atomically record a completed verification tree."""
    if seen_path is None:
        return
    seen_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = seen_path.with_name(seen_path.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        seen = json.loads(seen_path.read_text(encoding="utf-8")) if seen_path.is_file() else []
        if not isinstance(seen, list):
            seen = []
        if tree_sha not in seen:
            seen.append(tree_sha)
            _atomic_write_json_raw(seen_path, seen)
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


def _apply_and_run_gates(
    repo: Path,
    manifest: dict,
    patch_text: str,
    seen_trees: Path | None,
    *,
    skip_trees: set[str] | None = None,
) -> tuple[int, dict]:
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
            with _locked_tree(seen_trees, tree):
                already_seen = (tree in skip_trees) if skip_trees is not None else _is_tree_seen(seen_trees, tree)
                if already_seen:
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
                if not any(_gate_interrupted(r) for r in results.values()):
                    _record_seen_tree(seen_trees, tree)
                return (3 if failed else 0), {"ok": not failed, "tree_sha": tree, "gates": results}
        finally:
            subprocess.run(["git", "-C", str(repo), "worktree", "remove", "--force", str(wt)], capture_output=True, check=False)


def _est_tokens(obj: object) -> int:
    return (len(json.dumps(obj, sort_keys=True).encode("utf-8")) + 3) // 4


def _anon_label(idx: int) -> str:
    return f"cand-{chr(ord('A') + idx)}" if idx < 26 else f"cand-{idx + 1}"


def _trim_str_to_fit(packet: dict, assign, text: str, max_tokens: int) -> str:
    """Binary-search the longest character prefix of text keeping packet <= max_tokens."""
    assign("")
    if _est_tokens(packet) > max_tokens:
        return ""
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        assign(text[:mid])
        if _est_tokens(packet) <= max_tokens:
            lo = mid
        else:
            hi = mid - 1
    best = text[:lo]
    assign(best)
    return best


def _field_json_bytes(val: object) -> int:
    if not val:
        return 0
    return len(json.dumps(val, sort_keys=True).encode("utf-8"))


def _shrink_meta_field(packet: dict, field: str, max_tokens: int) -> bool:
    val = packet.get(field)
    if isinstance(val, str):
        if not val:
            return False
        _trim_str_to_fit(packet, lambda s: packet.__setitem__(field, s), val, max_tokens)
        return True
    if isinstance(val, list):
        if not val:
            return False
        sizes = [len(json.dumps(item, sort_keys=True).encode("utf-8")) for item in val]
        max_sz = max(sizes)
        if max_sz > 64:
            idx = sizes.index(max_sz)
            item = val[idx]
            if isinstance(item, str):
                shrunk = _trim_str_to_fit(packet, lambda s: val.__setitem__(idx, s), item, max_tokens)
                if not shrunk:
                    val.pop(idx)
            else:
                val.pop(idx)
        elif len(val) > 1:
            packet[field] = val[: len(val) // 2]
        else:
            packet[field] = []
        return True
    return False


def _build_anon_packet(label: str, cand: dict, max_tokens: int = MAX_PACKET_TOKENS) -> dict:
    res = cand["result"]
    gates = {gid: {"exit_code": g["exit_code"], "timed_out": g["timed_out"], "output": g["output"]} for gid, g in cand["gates"].items()}
    packet = {
        "label": label,
        "tree_sha": cand["tree_sha"],
        "changed_paths": list(res["changed_paths"]),
        "hypothesis": res["hypothesis"],
        "cause": res["cause"],
        "invariants": list(res["invariants"]),
        "tradeoffs": list(res["tradeoffs"]),
        "fails_if": list(res["fails_if"]),
        "unknowns": list(res["unknowns"]),
        "patch_diff": cand["patch_text"],
        "gates": gates,
    }
    return packet if _est_tokens(packet) <= max_tokens else _shrink_packet(packet, max_tokens)


def _cap_packet_list(packets: list[dict], total_cap: int = MAX_TOTAL_PACKET_TOKENS) -> list[dict]:
    if not packets or sum(_est_tokens(p) for p in packets) <= total_cap:
        return packets
    per_cap = max(1, total_cap // len(packets))
    return [p if _est_tokens(p) <= per_cap else _shrink_packet(p, per_cap) for p in packets]


def _shrink_packet(packet: dict, max_tokens: int) -> dict:
    trimmed = json.loads(json.dumps(packet))
    while _est_tokens(trimmed) > max_tokens:
        gates = trimmed.get("gates") if isinstance(trimmed.get("gates"), dict) else {}
        non_empty_gates = [
            (_field_json_bytes(str(g.get("output", ""))), gid)
            for gid, g in gates.items()
            if isinstance(g, dict) and g.get("output")
        ]
        # Always trim gate outputs first so verbose logs never wipe patch_diff.
        if non_empty_gates:
            _, gid = max(non_empty_gates)
            gate = gates[gid]
            _trim_str_to_fit(trimmed, lambda s, g=gate: g.__setitem__("output", s), str(gate["output"]), max_tokens)
            continue
        candidates = [(_field_json_bytes(trimmed.get("patch_diff")), "patch_diff")]
        candidates.extend((_field_json_bytes(trimmed.get(f)), f) for f in PACKET_META_FIELDS)
        best_sz, best_field = max(candidates, key=lambda pair: pair[0])
        if best_sz > 0:
            if best_field == "patch_diff":
                trimmed["patch_truncated"] = True
                _trim_str_to_fit(trimmed, lambda s: trimmed.__setitem__("patch_diff", s), str(trimmed.get("patch_diff", "")), max_tokens)
            else:
                trimmed["metadata_truncated"] = True
                if not _shrink_meta_field(trimmed, best_field, max_tokens):
                    trimmed[best_field] = "" if isinstance(trimmed.get(best_field), str) else []
            continue
        if gates:
            trimmed["metadata_truncated"] = True
            gates.pop(next(reversed(gates)))
            continue
        break
    return trimmed


def _paths_conflict(a: str, b: str) -> bool:
    return a == b or b.startswith(a + "/") or a.startswith(b + "/")


def _candidates_disjoint(passing: list[dict]) -> bool:
    groups = [c["paths"] for c in passing]
    for i, group_a in enumerate(groups):
        for group_b in groups[i + 1 :]:
            if any(_paths_conflict(a, b) for a in group_a for b in group_b):
                return False
    return True


def _partition_brackets(items: list[dict]) -> list[list[dict]]:
    chunks = [items[i : i + 4] for i in range(0, len(items), 4)]
    if len(chunks) >= 2 and len(chunks[-1]) == 1:
        chunks[-1].insert(0, chunks[-2].pop())
    return chunks


def _select_one_candidate(
    repo: Path,
    manifest: dict,
    cand_dir: Path,
    args: argparse.Namespace,
    state_path: Path | None,
    skip_trees: set[str],
) -> tuple[str, dict]:
    if args.lease_dir is not None:
        lease_file = args.lease_dir / f"{cand_dir.name}.json"
        if not lease_file.is_file():
            return "rejected", {"candidate": cand_dir.name, "errors": [f"missing lease file {lease_file.name}"]}
        if lease_err := verify_lease_for_gate(lease_file, manifest, state_path, args.now):
            return "rejected", {"candidate": cand_dir.name, "errors": [lease_err]}
    result, patch_text, patch_paths, c_errors = _validate_candidate(manifest, cand_dir)
    if c_errors or result is None or patch_text is None:
        return "rejected", {"candidate": cand_dir.name, "errors": c_errors}
    rc, payload = _apply_and_run_gates(repo, manifest, patch_text, args.seen_trees, skip_trees=skip_trees)
    if rc == 4:
        return "duplicate", {"candidate": cand_dir.name, "tree_sha": payload.get("tree_sha"), "reason": "duplicate_tree"}
    if rc != 0:
        gates = payload.get("gates")
        interrupted = isinstance(gates, dict) and any(_gate_interrupted(r) for r in gates.values())
        return "rejected", {
            "candidate": cand_dir.name, "tree_sha": payload.get("tree_sha"),
            "errors": payload.get("errors"), "gates": gates, "interrupted": interrupted,
        }
    all_paths = sorted({*map(str, result["changed_paths"]), *patch_paths})
    return "passing", {
        "name": cand_dir.name, "result": result, "patch_text": patch_text,
        "paths": all_paths, "tree_sha": payload["tree_sha"], "gates": payload["gates"],
    }


def _route_passing(passing: list[dict], duplicates: list[dict], rejected: list[dict], args: argparse.Namespace) -> tuple[int, dict]:
    base = {"ok": bool(passing), "passing_count": len(passing), "duplicates": duplicates, "rejected": rejected}
    if not passing:
        return 3, {**base, "action": "repair_or_block"}
    disjoint_ok = bool(args.disjoint) and _candidates_disjoint(passing)
    if len(passing) == 1 or disjoint_ok:
        selected = [{"candidate": c["name"], "tree_sha": c["tree_sha"], "changed_paths": c["paths"]} for c in passing]
        return 0, {**base, "action": "direct_integrate", "disjoint": disjoint_ok, "selected": selected}
    rng = random.Random(args.seed) if args.seed is not None else random.SystemRandom()
    order = list(passing)
    rng.shuffle(order)
    labeled = [(_anon_label(i), cand) for i, cand in enumerate(order)]
    anon_map = {lbl: {"candidate": c["name"], "result_id": c["result"].get("id"), "tree_sha": c["tree_sha"]} for lbl, c in labeled}
    if len(order) <= 4:
        packets = _cap_packet_list([_build_anon_packet(lbl, c) for lbl, c in labeled])
        return 0, {**base, "action": "merge_model", "disjoint": disjoint_ok, "anonymization_map": anon_map, "packets": packets}
    brackets = []
    for idx, chunk in enumerate(_partition_brackets(labeled), 1):
        pkts = _cap_packet_list([_build_anon_packet(lbl, c) for lbl, c in chunk])
        brackets.append({"bracket_id": f"b{idx}", "labels": [lbl for lbl, _ in chunk], "packets": pkts})
    return 0, {**base, "action": "bracket_merge", "disjoint": disjoint_ok, "anonymization_map": anon_map, "brackets": brackets}


def cmd_select(args: argparse.Namespace) -> int:
    try:
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        if args.now is not None:
            parse_ts(args.now, "--now")
    except (OSError, ValueError) as exc:
        print(json.dumps({"ok": False, "errors": [str(exc)]}))
        return 2
    if m_errors := _validate_manifest(manifest):
        print(json.dumps({"ok": False, "errors": m_errors}))
        return 2
    state_path = _resolve_select_state_path(args.state)
    passing: list[dict] = []
    seen_trees: dict[str, str] = {}
    skip_trees: set[str] = set()
    duplicates: list[dict] = []
    rejected: list[dict] = []
    for cand_dir in args.candidates:
        kind, info = _select_one_candidate(args.repo, manifest, cand_dir, args, state_path, skip_trees)
        if kind == "passing":
            tree = info["tree_sha"]
            if tree in seen_trees:
                duplicates.append({"candidate": info["name"], "duplicate_of": seen_trees[tree], "tree_sha": tree})
            else:
                seen_trees[tree] = info["name"]
                skip_trees.add(tree)
                passing.append(info)
        elif kind == "duplicate":
            tree = info.get("tree_sha")
            duplicates.append({**info, "duplicate_of": seen_trees.get(tree, "seen_trees")})
        else:
            interrupted = info.pop("interrupted", False)
            if not interrupted and info.get("tree_sha") and info.get("gates"):
                seen_trees[info["tree_sha"]] = info["candidate"]
                skip_trees.add(info["tree_sha"])
            rejected.append(info)
    code, payload = _route_passing(passing, duplicates, rejected, args)
    print(json.dumps(payload))
    return code


def cmd_gate(args: argparse.Namespace) -> int:
    try:
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        if args.now is not None:
            parse_ts(args.now, "--now")
    except (OSError, ValueError) as exc:
        print(json.dumps({"ok": False, "errors": [str(exc)]}))
        return 2
    m_errors = _validate_manifest(manifest)
    if m_errors:
        print(json.dumps({"ok": False, "errors": m_errors}))
        return 2
    if args.lease_file is not None and (lease_err := verify_lease_for_gate(args.lease_file, manifest, args.state, args.now)):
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
    _selftest_regressions(tmp, snap, snap_green, gem_data, now, expect)


def _selftest_regressions(tmp: Path, snap: Path, snap_green: dict, gem_data: dict, now: str, expect) -> None:
    import threading
    import time

    # S4: Gemini 429 opens only gemini breaker, leaving metered open.
    state4 = tmp / "pool-breakers.json"
    gem4 = tmp / "gem4.json"
    gem_data["usageLimits"]["checkedAt"] = "2026-12-27T19:20:00Z"
    gem_data["usageLimits"]["windows"][2]["usedPercent"] = 10
    gem4.write_text(json.dumps(gem_data))
    rc_g4, out_g4 = _run_cli([
        "admit", "--state", str(state4), "--run-id", "rg4", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "tg4", "--pool", "gemini", "--provider", "antigravity", "--model", "gemini-fast",
        "--now", now, "--antigravity-cache", str(gem4),
    ])
    _run_cli(["close", "--state", str(state4), "--lease-id", out_g4["lease"]["lease_id"], "--error-class", "429", "--now", now])
    rc_g4_after, _ = _run_cli([
        "admit", "--state", str(state4), "--run-id", "rg4", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "tg4b", "--pool", "gemini", "--provider", "antigravity", "--model", "gemini-fast",
        "--now", now, "--antigravity-cache", str(gem4),
    ])
    rc_m4_after, _ = _run_cli([
        "admit", "--state", str(state4), "--run-id", "rm4", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "tm4", "--pool", "metered", "--provider", "opencode", "--model", "venice-gateway/swarm-model",
        "--options", '{"variant":"low"}', "--now", now, "--metered-snapshot", str(snap),
    ])
    _, st4 = _run_cli(["status", "--state", str(state4), "--now", now])
    expect("S4 gemini 429 isolates breaker", rc_g4 == 0 and rc_g4_after == 3 and rc_m4_after == 0 and st4["breakers"]["gemini"]["circuit_open"] and not st4["breakers"]["metered"]["circuit_open"])
    # S1: unreconciled reservations subtract from snapshot key/account balance (sequential + concurrent).
    state_s1, snap_s1 = tmp / "s1.json", tmp / "snap-s1.json"
    snap_s1.write_text(json.dumps({**snap_green, "remaining_usd": "100.00", "key_unreserved_usd": "0.30"}))
    s1_base = [
        sys.executable, str(Path(__file__).resolve()), "admit", "--state", str(state_s1), "--wave-id", "w1",
        "--coordinator-id", "c1", "--provider", "opencode", "--model", "venice-gateway/swarm-model",
        "--options", '{"variant":"low"}', "--now", now, "--metered-snapshot", str(snap_s1),
        "--pool", "metered", "--cold-reserve-usd", "0.20",
    ]
    with ThreadPoolExecutor(max_workers=4) as pool:
        s1_codes = sorted(pool.map(lambda i: subprocess.run([*s1_base, "--run-id", f"rs1{i}", "--task-id", f"t{i}"], capture_output=True, check=False).returncode, range(4)))
    snap_s1_acct = tmp / "snap-s1-acct.json"
    snap_s1_acct.write_text(json.dumps({**snap_green, "remaining_usd": "0.30", "cycle_reset": "2026-12-28T19:24:54Z"}))
    state_s1_acct, pol_s1 = tmp / "s1-acct.json", tmp / "pol-s1.json"
    pol_s1.write_text(json.dumps({"metered": {"daily_cap_usd": "10.00", "run_cap_usd": "10.00", "daily_share_ratio": "1.0", "interactive_reserve_usd": "0"}}))
    s1_acct = [
        "admit", "--state", str(state_s1_acct), "--policy", str(pol_s1), "--wave-id", "w1", "--coordinator-id", "c1",
        "--provider", "opencode", "--model", "venice-gateway/swarm-model", "--options", '{"variant":"low"}',
        "--now", now, "--metered-snapshot", str(snap_s1_acct), "--pool", "metered", "--cold-reserve-usd", "0.20",
    ]
    rc_s1c, _ = _run_cli([*s1_acct, "--run-id", "ra1", "--task-id", "tc"])
    rc_s1d, _ = _run_cli([*s1_acct, "--run-id", "ra2", "--task-id", "td"])
    expect("S1 subtracts unreconciled from key and account", s1_codes == [0, 3, 3, 3] and rc_s1c == 0 and rc_s1d == 3)
    # C2: unreconciled reservation stays charged past 24h in status and budget; reconciled ages out.
    state_c2, snap_c2, pol_c2 = tmp / "c2.json", tmp / "snap-c2.json", tmp / "pol-c2.json"
    pol_c2.write_text(json.dumps({"metered": {"daily_cap_usd": "0.25", "run_cap_usd": "10.00", "daily_share_ratio": "1.0", "interactive_reserve_usd": "0"}}))
    snap_c2.write_text(json.dumps({**snap_green, "cycle_reset": "2027-01-14T01:15:00Z"}))
    _run_cli([
        "admit", "--state", str(state_c2), "--policy", str(pol_c2), "--run-id", "rc2a", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "tu", "--provider", "opencode", "--model", "venice-gateway/swarm-model",
        "--options", '{"variant":"low"}', "--now", now, "--metered-snapshot", str(snap_c2), "--pool", "metered", "--cold-reserve-usd", "0.20",
    ])
    _, out_c2_s = _run_cli([
        "admit", "--state", str(state_c2), "--policy", str(pol_c2), "--run-id", "rc2b", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "ts", "--provider", "opencode", "--model", "venice-gateway/swarm-model",
        "--options", '{"variant":"low"}', "--now", now, "--metered-snapshot", str(snap_c2), "--pool", "metered", "--cold-reserve-usd", "0.05",
    ])
    _run_cli(["close", "--state", str(state_c2), "--lease-id", out_c2_s["lease"]["lease_id"], "--measured-usd", "0.05", "--now", now])
    later = "2026-12-29T00:00:00Z"
    snap_c2.write_text(json.dumps({**snap_green, "observed_at": later, "cycle_reset": "2027-01-14T01:15:00Z"}))
    _, st_c2 = _run_cli(["status", "--state", str(state_c2), "--now", later])
    rc_c2_deny, _ = _run_cli([
        "admit", "--state", str(state_c2), "--policy", str(pol_c2), "--run-id", "rc2c", "--wave-id", "w1", "--coordinator-id", "c1",
        "--task-id", "ta", "--provider", "opencode", "--model", "venice-gateway/swarm-model",
        "--options", '{"variant":"low"}', "--now", later, "--metered-snapshot", str(snap_c2), "--pool", "metered", "--cold-reserve-usd", "0.10",
    ])
    expect("C2 unreconciled persists past 24h", st_c2["metered_24h_committed_usd"] == "0.20000000" and rc_c2_deny == 3)
    # S2: clock is sampled inside the state file lock (snapshot freshness and lease expiry).
    state_s2, pol_s2, snap_s2 = tmp / "s2.json", tmp / "pol-s2.json", tmp / "snap-s2.json"
    pol_s2.write_text(json.dumps({"metered": {"snapshot_max_age_seconds": 0.08, "daily_cap_usd": "10.00", "run_cap_usd": "10.00", "daily_share_ratio": "1.0", "interactive_reserve_usd": "0"}}))
    live_now = datetime.now(UTC)
    snap_s2.write_text(json.dumps({
        "observed_at": iso_utc(live_now), "remaining_usd": "100.00", "cycle_allocation_usd": "200.00",
        "net_spent_pct": "40.00", "elapsed_cycle_pct": "40.00", "cycle_reset": iso_utc(live_now + timedelta(days=10)), "access_permitted": True,
    }))
    lock_s2 = state_s2.with_name(state_s2.name + ".lock")
    lfd = os.open(lock_s2, os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(lfd, fcntl.LOCK_EX)

    def release_later() -> None:
        time.sleep(0.20)
        fcntl.flock(lfd, fcntl.LOCK_UN)
        os.close(lfd)

    t_rel = threading.Thread(target=release_later)
    t_rel.start()
    rc_s2, out_s2 = _run_cli([
        "admit", "--state", str(state_s2), "--policy", str(pol_s2), "--run-id", "rs2", "--wave-id", "w1",
        "--coordinator-id", "c1", "--task-id", "ts2", "--pool", "metered", "--provider", "opencode",
        "--model", "venice-gateway/swarm-model", "--metered-snapshot", str(snap_s2), "--cold-reserve-usd", "0.05",
    ])
    t_rel.join()
    expect("S2 samples clock inside lock", rc_s2 == 3 and "stale" in out_s2.get("reason", ""))
    _selftest_c4(tmp, snap_green, expect)


def _selftest_c4(tmp: Path, snap_green: dict, expect) -> None:
    # S1-R2 / C4: post-snapshot settled charges still deduct until a newer snapshot is observed after close.
    state_c4, snap_c4 = tmp / "c4.json", tmp / "snap-c4.json"
    t_snap_old = "2026-12-27T19:24:51Z"
    t_act = "2026-12-27T19:24:54Z"
    t_snap_new = "2026-12-27T19:24:55Z"
    t_after = "2026-12-27T19:24:56Z"
    snap_c4.write_text(json.dumps({**snap_green, "observed_at": t_snap_old, "remaining_usd": "100.00", "key_unreserved_usd": "0.30"}))
    c4_base = [
        "admit", "--state", str(state_c4), "--wave-id", "w1", "--coordinator-id", "c1",
        "--provider", "opencode", "--model", "venice-gateway/swarm-model", "--options", '{"variant":"low"}',
        "--metered-snapshot", str(snap_c4), "--pool", "metered", "--cold-reserve-usd", "0.20",
    ]
    rc_c4a, out_c4a = _run_cli([*c4_base, "--run-id", "rc4a", "--task-id", "ta", "--now", t_act])
    rc_c4cl, _ = _run_cli(["close", "--state", str(state_c4), "--lease-id", out_c4a["lease"]["lease_id"], "--measured-usd", "0.20", "--now", t_act])
    ledger_c4 = _load_state(state_c4)["ledger"][0]
    rc_c4b, out_c4b = _run_cli([*c4_base, "--run-id", "rc4b", "--task-id", "tb", "--now", t_act])
    snap_c4.write_text(json.dumps({**snap_green, "observed_at": t_snap_new, "remaining_usd": "100.00", "key_unreserved_usd": "0.30"}))
    rc_c4c, _ = _run_cli([*c4_base, "--run-id", "rc4c", "--task-id", "tc", "--now", t_after])
    # Also cover issued-before-snapshot (>24h ago) / reconciled-after-snapshot against account remaining_usd.
    state_c4_acct, snap_c4_acct, pol_c4 = tmp / "c4-acct.json", tmp / "snap-c4-acct.json", tmp / "pol-c4.json"
    pol_c4.write_text(json.dumps({"metered": {"daily_cap_usd": "10.00", "run_cap_usd": "10.00", "daily_share_ratio": "1.0", "interactive_reserve_usd": "0"}}))
    snap_c4_acct.write_text(json.dumps({**snap_green, "observed_at": "2026-12-26T19:24:50Z", "remaining_usd": "0.50", "cycle_reset": "2026-12-28T19:24:54Z"}))
    c4_acct_base = [
        "admit", "--state", str(state_c4_acct), "--policy", str(pol_c4), "--wave-id", "w1", "--coordinator-id", "c1",
        "--provider", "opencode", "--model", "venice-gateway/swarm-model", "--options", '{"variant":"low"}',
        "--metered-snapshot", str(snap_c4_acct), "--pool", "metered", "--cold-reserve-usd", "0.20",
    ]
    _, out_c4d = _run_cli([*c4_acct_base, "--run-id", "rc4d", "--task-id", "td", "--now", "2026-12-26T19:24:50Z"])
    _run_cli(["close", "--state", str(state_c4_acct), "--lease-id", out_c4d["lease"]["lease_id"], "--measured-usd", "0.20", "--now", "2026-12-27T19:24:52Z"])
    snap_c4_acct.write_text(json.dumps({**snap_green, "observed_at": "2026-12-27T19:24:51Z", "remaining_usd": "0.30", "cycle_reset": "2026-12-28T19:24:54Z"}))
    rc_c4e, out_c4e = _run_cli([*c4_acct_base, "--run-id", "rc4e", "--task-id", "te", "--now", "2026-12-27T19:24:54Z"])
    snap_c4_acct.write_text(json.dumps({**snap_green, "observed_at": "2026-12-27T19:24:53Z", "remaining_usd": "0.30", "cycle_reset": "2026-12-28T19:24:54Z"}))
    rc_c4f, out_c4f = _run_cli([*c4_acct_base, "--run-id", "rc4f", "--task-id", "tf", "--now", "2026-12-27T19:24:54Z"])
    expect(
        "S1-R2/C4 deducts post-snapshot settled spend",
        rc_c4a == 0 and rc_c4cl == 0
        and ledger_c4.get("issued_at") == t_act and ledger_c4.get("reconciled_at") == t_act and ledger_c4.get("closed_at") == t_act
        and rc_c4b == 3 and out_c4b.get("snapshot_deduction_usd") == "0.20000000" and "budget" in out_c4b.get("reason", "")
        and rc_c4c == 0
        and rc_c4e == 3 and out_c4e.get("snapshot_deduction_usd") == "0.20000000"
        and rc_c4f == 0 and out_c4f.get("snapshot_deduction_usd") == "0.00000000",
    )
    _selftest_r3(tmp, snap_green, expect)


def _selftest_r3(tmp: Path, snap_green: dict, expect) -> None:
    # R3-1: reject future snapshots and keep deducting settled spend against the same/older snapshot.
    state_r3, snap_r3 = tmp / "r3.json", tmp / "snap-r3.json"
    t_now = "2026-12-27T19:24:54Z"
    t_fut = "2026-12-27T19:24:56Z"
    t_earlier = "2026-12-27T19:24:53Z"
    t_newer = "2026-12-27T19:24:55Z"
    r3_base = [
        "admit", "--state", str(state_r3), "--wave-id", "w1", "--coordinator-id", "c1",
        "--provider", "opencode", "--model", "venice-gateway/swarm-model", "--options", '{"variant":"low"}',
        "--metered-snapshot", str(snap_r3), "--pool", "metered", "--cold-reserve-usd", "0.20",
    ]
    snap_r3.write_text(json.dumps({**snap_green, "observed_at": t_fut, "remaining_usd": "100.00", "key_unreserved_usd": "0.30"}))
    rc_fut, out_fut = _run_cli([*r3_base, "--run-id", "rr3f", "--task-id", "tf", "--now", t_now])
    snap_r3.write_text(json.dumps({**snap_green, "observed_at": t_now, "remaining_usd": "100.00", "key_unreserved_usd": "0.30"}))
    rc_eq1, out_eq1 = _run_cli([*r3_base, "--run-id", "rr3a", "--task-id", "ta", "--now", t_now])
    rc_eq_cl, _ = _run_cli(["close", "--state", str(state_r3), "--lease-id", out_eq1["lease"]["lease_id"], "--measured-usd", "0.20", "--now", t_now])
    st_r3 = _load_state(state_r3)
    entry_r3 = st_r3["ledger"][0]
    lease_r3 = st_r3["leases"][out_eq1["lease"]["lease_id"]]
    rc_eq2, out_eq2 = _run_cli([*r3_base, "--run-id", "rr3b", "--task-id", "tb", "--now", t_now])
    # Even if issued_at/reconciled_at precede observed_at, snapshot_observed_at blocks reuse of the same snapshot.
    st_r3["ledger"][0]["issued_at"] = t_earlier
    st_r3["ledger"][0]["reconciled_at"] = t_earlier
    st_r3["ledger"][0]["closed_at"] = t_earlier
    _save_state(state_r3, st_r3)
    rc_skew, out_skew = _run_cli([*r3_base, "--run-id", "rr3s", "--task-id", "ts", "--now", t_now])
    snap_r3.write_text(json.dumps({**snap_green, "observed_at": t_newer, "remaining_usd": "100.00", "key_unreserved_usd": "0.30"}))
    rc_new, out_new = _run_cli([*r3_base, "--run-id", "rr3n", "--task-id", "tn", "--now", t_newer])
    expect(
        "R3-1 rejects future snapshot and holds same-snapshot deduction",
        rc_fut == 3 and "snapshot_in_future" in out_fut.get("reason", "")
        and rc_eq1 == 0 and rc_eq_cl == 0
        and lease_r3.get("snapshot_observed_at") == t_now and entry_r3.get("snapshot_observed_at") == t_now
        and rc_eq2 == 3 and out_eq2.get("snapshot_deduction_usd") == "0.20000000"
        and rc_skew == 3 and out_skew.get("snapshot_deduction_usd") == "0.20000000"
        and rc_new == 0 and out_new.get("snapshot_deduction_usd") == "0.00000000",
    )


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
    expect("S3 idempotency seat mismatch", _run_cli([*base_admit, "--pool", "metered", "--uncertainty-usd", "3.00", "--seat-id", "s9", "--idempotency-key", "k1"])[0] == 2)
    expect("S3 idempotency ttl mismatch", _run_cli([*base_admit, "--pool", "metered", "--uncertainty-usd", "3.00", "--ttl-seconds", "300", "--idempotency-key", "k1"])[0] == 2)
    expect("S3 idempotency reserve mismatch", _run_cli([*base_admit, "--pool", "metered", "--uncertainty-usd", "3.00", "--cold-reserve-usd", "0.05", "--idempotency-key", "k1"])[0] == 2)
    expect("S3 idempotency max_requests mismatch", _run_cli([*base_admit, "--pool", "metered", "--uncertainty-usd", "3.00", "--max-requests", "2", "--idempotency-key", "k1"])[0] == 2)
    rc_cl, out_cl = _run_cli(["close", "--state", str(state), "--lease-id", lid, "--status", "timeout", "--measured-usd", "0.01", "--now", "2026-12-28T01:00:00Z"])
    expect("S6 close timeout retains cold reserve over partial", rc_cl == 0 and out_cl["retained_cold_ceiling"] and out_cl["lease"]["settled_usd"] == "0.02411520")
    expect("S3 closed idempotency replay rejected", _run_cli([*base_admit, "--pool", "metered", "--uncertainty-usd", "3.00", "--idempotency-key", "k1"])[0] == 3)
    rc_st, out_st = _run_cli(["status", "--state", str(state), "--now", "2026-12-28T01:00:00Z"])
    expect("rolling 24h crosses UTC midnight", rc_st == 0 and out_st["metered_24h_committed_usd"] == "0.02411520")
    # S3: expired lease replay rejected.
    rc_expk, _ = _run_cli([*base_admit, "--pool", "metered", "--run-id", "rexp", "--ttl-seconds", "5", "--idempotency-key", "kexp"])
    rc_expk_rep, _ = _run_cli([*base_admit, "--now", "2026-12-27T19:25:10Z", "--pool", "metered", "--run-id", "rexp", "--ttl-seconds", "5", "--idempotency-key", "kexp"])
    expect("S3 expired idempotency replay rejected", rc_expk == 0 and rc_expk_rep == 3)
    # S5: exact rational B24 yields $0.84 for $4 remaining with 25h left.
    state_b24, snap_b24 = tmp / "b24.json", tmp / "snap-b24.json"
    snap_b24.write_text(json.dumps({
        "observed_at": "2026-12-27T19:24:30Z", "remaining_usd": "4.00", "cycle_allocation_usd": "20.00",
        "net_spent_pct": "40.00", "elapsed_cycle_pct": "40.00", "cycle_reset": "2026-12-28T20:24:54Z", "access_permitted": True,
    }))
    rc_b24, out_b24 = _run_cli([
        "admit", "--state", str(state_b24), "--run-id", "rb24", "--wave-id", "w1", "--coordinator-id", "c1", "--task-id", "tb24",
        "--pool", "metered", "--provider", "opencode", "--model", "venice-gateway/swarm-model",
        "--options", '{"variant":"low"}', "--now", now, "--metered-snapshot", str(snap_b24),
    ])
    expect("S5 exact B24=0.84", rc_b24 == 0 and out_b24["b24_usd"] == "0.84")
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
        _selftest_gate_r2(tmp, repo, manifest, mpath, good, expect)
        _selftest_gate_spaces(tmp, repo, manifest, expect)
    finally:
        os.environ.pop("FAKE_SECRET", None)
    return failed


def _selftest_gate_r2(tmp: Path, repo: Path, manifest: dict, mpath: Path, good: Path, expect) -> None:
    # Timeout kills hanging gate cleanly and C3 does not poison seen-trees
    t_manifest = {**manifest, "gates": {"hang": {"argv": [sys.executable, "-c", "import time; time.sleep(5)"], "timeout_seconds": 0.2}}, "gate_ids": ["hang"]}
    tm_path = tmp / "t-manifest.json"
    tm_path.write_text(json.dumps(t_manifest))
    seen_to = tmp / "seen-to.json"
    rc_to, out_to = _run_cli(["gate", "--repo", str(repo), "--manifest", str(tm_path), "--candidate", str(good), "--seen-trees", str(seen_to)])
    rc_retry, out_retry = _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(good), "--seen-trees", str(seen_to)])
    expect("gate times out hanging command", rc_to == 3 and out_to["gates"]["hang"]["timed_out"])
    expect("C3 timed-out gate stays retryable", rc_retry == 0 and out_retry["ok"])
    # C3-R2a: 2-process concurrent identical-tree runs serialize via per-tree flock -> [0, 4] and 1 execution.
    runs_log = tmp / "conc-runs.log"
    conc_cmd = f"import time; time.sleep(0.3); open({str(runs_log)!r}, 'a').write('1\\n')"
    c_manifest = {**manifest, "gates": {"slow": {"argv": [sys.executable, "-c", conc_cmd], "timeout_seconds": 10}}, "gate_ids": ["slow"]}
    cm_path = tmp / "c-manifest.json"
    cm_path.write_text(json.dumps(c_manifest))
    seen_conc = tmp / "seen-conc.json"
    conc_argv = [sys.executable, str(Path(__file__).resolve()), "gate", "--repo", str(repo), "--manifest", str(cm_path), "--candidate", str(good), "--seen-trees", str(seen_conc)]
    p1 = subprocess.Popen(conc_argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    p2 = subprocess.Popen(conc_argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    out1, _ = p1.communicate(timeout=15)
    out2, _ = p2.communicate(timeout=15)
    conc_pairs = sorted([(p1.returncode, json.loads(out1)), (p2.returncode, json.loads(out2))], key=lambda pair: pair[0])
    expect(
        "C3-R2a concurrent identical tree serializes to [0, 4]",
        [c for c, _ in conc_pairs] == [0, 4]
        and conc_pairs[1][1].get("reason") == "duplicate_tree"
        and runs_log.is_file()
        and runs_log.read_text(encoding="utf-8").splitlines() == ["1"],
    )
    # C3-R2b: SIGTERM (-15) and shell signal exits (130, 143) are not persisted to seen-trees.
    sig_manifest = {**manifest, "gates": {"sig": {"argv": [sys.executable, "-c", "import os, signal; os.kill(os.getpid(), signal.SIGTERM)"], "timeout_seconds": 10}}, "gate_ids": ["sig"]}
    sm_path = tmp / "sig-manifest.json"
    sm_path.write_text(json.dumps(sig_manifest))
    seen_sig = tmp / "seen-sig.json"
    rc_sig, out_sig = _run_cli(["gate", "--repo", str(repo), "--manifest", str(sm_path), "--candidate", str(good), "--seen-trees", str(seen_sig)])
    rc_sig_retry, out_sig_retry = _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(good), "--seen-trees", str(seen_sig)])
    sig_codes_ok = True
    for exit_code in (130, 143):
        em_path = tmp / f"sig-{exit_code}-manifest.json"
        em_path.write_text(json.dumps({**manifest, "gates": {"sig": {"argv": [sys.executable, "-c", f"raise SystemExit({exit_code})"], "timeout_seconds": 10}}, "gate_ids": ["sig"]}))
        seen_ec = tmp / f"seen-{exit_code}.json"
        rc_ec, out_ec = _run_cli(["gate", "--repo", str(repo), "--manifest", str(em_path), "--candidate", str(good), "--seen-trees", str(seen_ec)])
        sig_codes_ok = sig_codes_ok and rc_ec == 3 and out_ec["gates"]["sig"]["exit_code"] == exit_code and not seen_ec.exists()
    expect(
        "C3-R2b signal-interrupted gates stay retryable",
        rc_sig == 3 and out_sig["gates"]["sig"]["exit_code"] == -15 and not out_sig["gates"]["sig"]["timed_out"]
        and rc_sig_retry == 0 and out_sig_retry["ok"] and sig_codes_ok,
    )


def _selftest_gate_spaces(tmp: Path, repo: Path, manifest: dict, expect) -> None:
    sp_dir = repo / "src" / "a b"
    sp_dir.mkdir(parents=True)
    sp_file = sp_dir / "my file.py"
    sp_file.write_text("S = 1\n")
    subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "space path"], check=True)
    sp_base = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    sp_file.write_text("S = 2\n")
    sp_patch = subprocess.run(["git", "-C", str(repo), "diff"], capture_output=True, text=True, check=True).stdout
    sp_file.write_text("S = 1\n")
    sp_paths, _, sp_errs = parse_patch(sp_patch)
    expect("S8 parse_patch handles spaces and b/", sp_paths == ["src/a b/my file.py"] and not sp_errs)
    canon_patch = (
        "diff --git a/src/a b/my file.py b/src/a b/my file.py\n"
        "--- a/src/a b/my file.py\t2026-12-27 00:00:00Z\n"
        "+++ b/src/a b/my file.py\t\n@@ -1 +1 @@\n-S = 1\n+S = 2\n"
    )
    c_paths, _, c_errs = parse_patch(canon_patch)
    expect("S8 parse_patch handles canonical a/b + tab suffix", c_paths == ["src/a b/my file.py"] and not c_errs)
    sp_manifest = {**manifest, "base_sha": sp_base, "gates": {"ok": {"argv": [sys.executable, "-c", "print('ok')"], "timeout_seconds": 10}}, "gate_ids": ["ok"]}
    sp_mpath = tmp / "sp-manifest.json"
    sp_mpath.write_text(json.dumps(sp_manifest))
    sp_cand = tmp / "sp-cand"
    sp_cand.mkdir()
    (sp_cand / "patch.diff").write_text(sp_patch)
    (sp_cand / "result.json").write_text(json.dumps({
        "id": "sp", "task_id": "t1", "base_sha": sp_base, "status": "solved",
        "hypothesis": "h", "cause": "c", "evidence": [], "changed_paths": ["src/a b/my file.py"],
        "invariants": [], "tradeoffs": [], "fails_if": [], "unknowns": [], "checks": [],
        "artifact_digest": compute_artifact_digest(sp_cand),
    }))
    rc_sp, out_sp = _run_cli(["gate", "--repo", str(repo), "--manifest", str(sp_mpath), "--candidate", str(sp_cand)])
    expect("S8 gate accepts space path patch", rc_sp == 0 and out_sp["ok"])


def _selftest_profiles_and_defaults(tmp: Path, expect) -> None:
    rc_p, out_p = _run_cli(["profiles"])
    expect("profiles prints all 7 presets", rc_p == 0 and set(out_p["profiles"]) == set(LOOP_PROFILES) and len(LOOP_PROFILES) == 7)
    gem = tmp / "prof-ag.json"
    gem.write_text(json.dumps({
        "usageLimits": {
            "checkedAt": "2026-12-27T19:20:00Z",
            "windows": [
                {"id": "gemini-5h", "usedPercent": 10, "resetAt": "2026-12-27T23:00:00Z"},
                {"id": "gemini-weekly", "usedPercent": 20, "resetAt": "2027-01-02T23:00:00Z"},
            ],
        }
    }))
    xdg = tmp / "xdg-state"
    saved = {k: os.environ.get(k) for k in ("JSTACK_WAVE_STATE", "XDG_STATE_HOME", "T3CODE_THREAD_ID")}
    try:
        os.environ.pop("JSTACK_WAVE_STATE", None)
        os.environ["XDG_STATE_HOME"] = str(xdg)
        os.environ["T3CODE_THREAD_ID"] = "thread-coord-42"
        base = [
            "admit", "--run-id", "rp", "--wave-id", "w1", "--task-id", "tp",
            "--provider", "antigravity", "--model", "gemini-fast",
            "--now", "2026-12-27T19:24:54Z", "--antigravity-cache", str(gem),
        ]
        # Denied metered pools for writer/refutation profiles (exit 3).
        for prof in ("epic-code", "hill-climb-rung", "hard-bug-bon", "refutation"):
            rc_d, _ = _run_cli([*base, "--profile", prof, "--pool", "metered"])
            expect(f"profile {prof} rejects metered", rc_d == 3)
        # Conflicting explicit --kind or --isolation fails with exit 2.
        expect("profile kind conflict exit 2", _run_cli([*base, "--profile", "epic-code", "--pool", "gemini", "--kind", "reader"])[0] == 2)
        expect("profile isolation conflict exit 2", _run_cli([*base, "--profile", "epic-scout", "--pool", "gemini", "--isolation", "worktree"])[0] == 2)
        # Defaults resolve XDG state path, coordinator env, kind/isolation/max_requests/ttl, profile/lane recorded.
        rc_ok, out_ok = _run_cli([*base, "--profile", "epic-code", "--pool", "gemini", "--idempotency-key", "kp1"])
        le = out_ok["lease"]
        expected_state = xdg / "jstack" / "wave" / "state.json"
        expect(
            "profile defaults + XDG state + env coordinator",
            rc_ok == 0 and expected_state.is_file()
            and le["coordinator_id"] == "thread-coord-42" and le["profile"] == "epic-code" and le["lane"] == "B"
            and le["kind"] == "writer" and le["isolation"] == "worktree" and le["max_requests"] == 12,
        )
        # Idempotency sig includes profile/lane only when profiled.
        expect("idempotency rejects different profile", _run_cli([*base, "--profile", "hill-climb-rung", "--pool", "gemini", "--idempotency-key", "kp1"])[0] == 2)
        unprof_state = tmp / "unprof-state.json"
        _, out_up = _run_cli([*base, "--state", str(unprof_state), "--pool", "gemini", "--idempotency-key", "ku1"])
        up_sig = _load_state(unprof_state)["idempotency"]["ku1"]["sig"]
        rc_up_rep, out_up_rep = _run_cli([*base, "--state", str(unprof_state), "--pool", "gemini", "--idempotency-key", "ku1"])
        expect(
            "S7 unprofiled idempotency omits profile/lane and replays",
            "profile" not in up_sig and "lane" not in up_sig
            and rc_up_rep == 0 and out_up_rep["idempotent_replay"]
            and out_up_rep["lease"]["lease_id"] == out_up["lease"]["lease_id"],
        )
        # Missing coordinator_id and env fails exit 2.
        os.environ.pop("T3CODE_THREAD_ID", None)
        expect("missing coordinator exit 2", _run_cli([*base, "--profile", "epic-scout", "--pool", "gemini"])[0] == 2)
        # Close and status also default to XDG state path.
        expect("close defaults to XDG state", _run_cli(["close", "--lease-id", le["lease_id"], "--now", "2026-12-27T19:25:00Z"])[0] == 0)
        rc_s, out_s = _run_cli(["status", "--now", "2026-12-27T19:25:00Z"])
        expect("status defaults to XDG state", rc_s == 0 and out_s["counts"].get("closed") == 1)
        # JSTACK_WAVE_STATE overrides XDG_STATE_HOME.
        alt_state = tmp / "alt-state.json"
        os.environ["JSTACK_WAVE_STATE"] = str(alt_state)
        os.environ["T3CODE_THREAD_ID"] = "thread-alt"
        rc_a, _ = _run_cli([*base, "--profile", "refutation", "--pool", "gemini"])
        expect("JSTACK_WAVE_STATE overrides XDG", rc_a == 0 and alt_state.is_file())
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def _selftest_select_packets(sdir: Path, repo: Path, base_sha: str, mk, expect) -> None:
    # Astra S2: 4x4 KiB gate logs trim before patch_diff so patch stays intact.
    verbose_gates = {
        f"g{i}": {"argv": [sys.executable, "-c", f"print({chr(ord('a') + i)!r} * 4096)"], "timeout_seconds": 10}
        for i in range(4)
    }
    vm_path = sdir / "verbose-manifest.json"
    vm_path.write_text(json.dumps({
        "schema": MANIFEST_SCHEMA, "run_id": "rv", "task_id": "ts", "base_sha": base_sha,
        "path_allowlist": ["src/**"], "gates": verbose_gates, "gate_ids": list(verbose_gates),
    }))
    v1 = mk("v1", "src/app.py", "VALUE = 11\n")
    v2 = mk("v2", "src/app.py", "VALUE = 12\n")
    rc_v, out_v = _run_cli(["select", "--repo", str(repo), "--manifest", str(vm_path), "--candidates", str(v1), str(v2), "--seed", "3"])
    expect(
        "S2 verbose gate logs trim before patch_diff",
        rc_v == 0 and out_v["action"] == "merge_model"
        and all(not p.get("patch_truncated") and "VALUE = " in p["patch_diff"] and _est_tokens(p) <= MAX_PACKET_TOKENS for p in out_v["packets"])
        and sum(_est_tokens(p) for p in out_v["packets"]) <= MAX_TOTAL_PACKET_TOKENS,
    )
    # Astra S3: oversized metadata fields bound both per-packet and total tokens.
    big_cand = {
        "result": {
            "changed_paths": [f"src/file_{i}.py" for i in range(500)],
            "hypothesis": "h" * 5000, "cause": "c" * 5000,
            "invariants": ["inv" * 2000], "tradeoffs": ["tr" * 5000],
            "fails_if": ["fi" * 2000], "unknowns": ["u" * 5000],
        },
        "patch_text": "diff --git a/src/app.py b/src/app.py\n+X = 1\n",
        "tree_sha": "a" * 40,
        "gates": {"ok": {"exit_code": 0, "timed_out": False, "output": "log" * 1000}},
    }
    bp = _build_anon_packet("cand-A", big_cand)
    capped = _cap_packet_list([_build_anon_packet(f"cand-{i}", big_cand) for i in range(6)], total_cap=MAX_TOTAL_PACKET_TOKENS)
    tiny_capped = _cap_packet_list([bp, bp, bp, bp], total_cap=1000)
    expect(
        "S3 packet and total token caps bound all metadata fields",
        bp.get("metadata_truncated") is True and "X = 1" in bp["patch_diff"]
        and _est_tokens(bp) <= MAX_PACKET_TOKENS
        and sum(_est_tokens(p) for p in capped) <= MAX_TOTAL_PACKET_TOKENS
        and sum(_est_tokens(p) for p in tiny_capped) <= 1000,
    )
    # Astra S4: malformed field types (e.g. unknowns: null) reject cleanly without crashing.
    bad_type = mk("badtype", "src/app.py", "VALUE = 77\n")
    bt_res = json.loads((bad_type / "result.json").read_text(encoding="utf-8"))
    bt_res["unknowns"] = None
    bt_res["hypothesis"] = 123
    (bad_type / "result.json").write_text(json.dumps(bt_res))
    good_s4 = mk("goods4", "src/app.py", "VALUE = 78\n")
    mpath = sdir / "manifest.json"
    rc_s4, out_s4 = _run_cli(["select", "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(bad_type), str(good_s4)])
    expect(
        "S4 malformed result field types reject only that candidate",
        rc_s4 == 0 and out_s4["action"] == "direct_integrate" and len(out_s4["rejected"]) == 1
        and any("unknowns" in e for e in out_s4["rejected"][0]["errors"])
        and any("hypothesis" in e for e in out_s4["rejected"][0]["errors"]),
    )
    # S4: unhashable status (e.g. []) rejects cleanly as JSON instead of raising TypeError.
    bad_status = mk("badstatus", "src/app.py", "VALUE = 79\n")
    bs_res = json.loads((bad_status / "result.json").read_text(encoding="utf-8"))
    bs_res["status"] = []
    (bad_status / "result.json").write_text(json.dumps(bs_res))
    rc_bs, out_bs = _run_cli(["select", "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(bad_status), str(good_s4)])
    expect(
        "S4 unhashable status rejects cleanly",
        rc_bs == 0 and out_bs["action"] == "direct_integrate" and len(out_bs["rejected"]) == 1
        and any("status" in e for e in out_bs["rejected"][0]["errors"]),
    )
    # S9: non-ASCII UTF-8 patch retains a multi-KB prefix instead of shrinking to 0 bytes.
    jp_patch = "diff --git a/src/app.py b/src/app.py\n+" + ("あ" * 6800) + "\n"
    jp_cand = {
        "result": {
            "changed_paths": ["src/app.py"], "hypothesis": "jp", "cause": "jp",
            "invariants": [], "tradeoffs": [], "fails_if": [], "unknowns": [],
        },
        "patch_text": jp_patch,
        "tree_sha": "b" * 40,
        "gates": {"ok": {"exit_code": 0, "timed_out": False, "output": "ok\n"}},
    }
    jp_pkt = _build_anon_packet("cand-A", jp_cand)
    expect(
        "S9 Japanese UTF-8 patch keeps non-empty prefix under token cap",
        len(jp_patch.encode("utf-8")) > 20000
        and jp_pkt.get("patch_truncated") is True
        and jp_patch.startswith(jp_pkt["patch_diff"])
        and len(jp_pkt["patch_diff"].encode("utf-8")) >= 4096
        and _est_tokens(jp_pkt) <= MAX_PACKET_TOKENS,
    )


def _selftest_select_routing(sdir: Path, sel_state: Path, repo: Path, mpath: Path, cands: dict[str, Path], expect) -> None:
    c1, c2, c3, c4, c5 = cands["c1"], cands["c2"], cands["c3"], cands["c4"], cands["c5"]
    rc_m1, out_m1 = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(c1), str(c2), str(c3), "--seed", "42"])
    rc_m2, out_m2 = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(c1), str(c2), str(c3), "--seed", "42"])
    stripped = all(
        "worker-" not in json.dumps(p) and "id" not in p and "task_id" not in p and _est_tokens(p) <= MAX_PACKET_TOKENS
        for p in out_m1["packets"]
    )
    expect(
        "select 2-4 merge_model anonymized and deterministic",
        rc_m1 == 0 and rc_m2 == 0 and out_m1["action"] == "merge_model"
        and out_m1["anonymization_map"] == out_m2["anonymization_map"]
        and stripped and sum(_est_tokens(p) for p in out_m1["packets"]) <= MAX_TOTAL_PACKET_TOKENS,
    )
    rc_b, out_b = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(c1), str(c2), str(c3), str(c4), str(c5), "--seed", "9"])
    sizes = [len(b["packets"]) for b in out_b["brackets"]]
    expect("select 5+ bracket_merge sizes 2-4", rc_b == 0 and out_b["action"] == "bracket_merge" and all(2 <= n <= 4 for n in sizes))
    ldir = sdir / "leases"
    ldir.mkdir()
    rc_nl, out_nl = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(c1), "--lease-dir", str(ldir)])
    expect("select --lease-dir rejects missing lease", rc_nl == 3 and out_nl["action"] == "repair_or_block")
    lease_rec = {
        "schema": LEASE_SCHEMA, "lease_id": "l1", "run_id": "rs", "task_id": "ts",
        "status": "active", "fenced": False, "nonce": "n1", "expires_at": "2099-01-01T00:00:00Z",
    }
    (ldir / "c1.json").write_text(json.dumps(lease_rec))
    _save_state(sel_state, {**empty_state(), "leases": {"l1": lease_rec}})
    rc_wl, out_wl = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(c1), "--lease-dir", str(ldir), "--now", "2026-12-27T00:00:00Z"])
    expect("select --lease-dir accepts valid lease", rc_wl == 0 and out_wl["action"] == "direct_integrate")


def _selftest_select(tmp: Path, repo: Path, base_sha: str, expect) -> None:
    sdir = tmp / "select"
    sdir.mkdir()
    sel_state = sdir / "state.json"
    saved = {k: os.environ.get(k) for k in ("JSTACK_WAVE_STATE", "XDG_STATE_HOME")}
    try:
        os.environ["JSTACK_WAVE_STATE"] = str(sel_state)
        os.environ["XDG_STATE_HOME"] = str(sdir / "xdg")
        manifest = {
            "schema": MANIFEST_SCHEMA, "run_id": "rs", "task_id": "ts", "base_sha": base_sha,
            "path_allowlist": ["src/**"], "protected_paths": ["hooks/**"],
            "gates": {"ok": {"argv": [sys.executable, "-c", "print('gate-ok')"], "timeout_seconds": 10}},
            "gate_ids": ["ok"],
        }
        mpath = sdir / "manifest.json"
        mpath.write_text(json.dumps(manifest))

        def mk(name: str, rel: str, content: str, *, extra_hyp: str = "fix", status: str = "solved", bad_digest: bool = False) -> Path:
            fpath = repo / rel
            old = fpath.read_text() if fpath.exists() else None
            fpath.parent.mkdir(parents=True, exist_ok=True)
            fpath.write_text(content)
            if old is None:
                patch = subprocess.run(["git", "-C", str(repo), "diff", "--no-index", "--src-prefix=a/", "--dst-prefix=b/", "/dev/null", rel], capture_output=True, text=True, check=False).stdout
                patch = patch.replace("diff --git a/dev/null b/", f"diff --git a/{rel} b/")
                fpath.unlink()
            else:
                patch = subprocess.run(["git", "-C", str(repo), "diff", "--src-prefix=a/", "--dst-prefix=b/", "--", rel], capture_output=True, text=True, check=True).stdout
                fpath.write_text(old)
            cdir = sdir / name
            cdir.mkdir()
            (cdir / "patch.diff").write_text(patch)
            (cdir / "result.json").write_text(json.dumps({
                "id": f"worker-{name}", "task_id": "ts", "base_sha": base_sha, "status": status,
                "hypothesis": extra_hyp, "cause": "cause", "evidence": [], "changed_paths": [rel],
                "invariants": ["inv"], "tradeoffs": ["tr"], "fails_if": ["fi"], "unknowns": ["u"], "checks": [],
                "artifact_digest": "0" * 64 if bad_digest else compute_artifact_digest(cdir),
            }))
            return cdir

        bad = mk("bad", "src/app.py", "VALUE = 9\n", bad_digest=True)
        c1 = mk("c1", "src/app.py", "VALUE = 10\n", extra_hyp="ten")
        c1_dup = mk("c1dup", "src/app.py", "VALUE = 10\n", extra_hyp="ten copy")
        cands = {f"c{i}": mk(f"c{i}", "src/app.py", f"VALUE = {i * 10}\n", extra_hyp="twenty" if i == 2 else "fix") for i in range(2, 6)}
        cands["c1"] = c1
        d1, d2 = mk("d1", "src/mod_a.py", "A = 1\n"), mk("d2", "src/mod_b.py", "B = 2\n")
        anc1, anc2 = mk("anc1", "src/config", "cfg = 1\n"), mk("anc2", "src/config/default.toml", "k = 1\n")
        rc0, out0 = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(bad)])
        expect("select 0 passing repair_or_block", rc0 == 3 and out0["action"] == "repair_or_block")
        sel_seen, cnt_log, cnt_mpath = sdir / "seen.json", sdir / "gate-count.log", sdir / "cnt-manifest.json"
        cnt_mpath.write_text(json.dumps({
            **manifest,
            "gates": {"cnt": {"argv": [sys.executable, "-c", f"open({str(cnt_log)!r}, 'a').write('1\\n')"], "timeout_seconds": 10}},
            "gate_ids": ["cnt"],
        }))
        rc1, out1 = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(cnt_mpath), "--candidates", str(c1), str(c1_dup), str(bad), "--seen-trees", str(sel_seen)])
        rc1_re, out1_re = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(c1), "--seen-trees", str(sel_seen)])
        rc_gate_dup, _ = _run_cli(["gate", "--repo", str(repo), "--manifest", str(mpath), "--candidate", str(c1), "--seen-trees", str(sel_seen)])
        expect(
            "select 1 unique + dup collapse + reused seen-trees",
            rc1 == 0 and out1["action"] == "direct_integrate" and len(out1["duplicates"]) == 1 and len(out1["rejected"]) == 1
            and cnt_log.read_text(encoding="utf-8").splitlines() == ["1"]
            and isinstance(json.loads(sel_seen.read_text(encoding="utf-8")), list)
            and rc1_re == 0 and out1_re["action"] == "direct_integrate"
            and rc_gate_dup == 4,
        )
        rc_dj, out_dj = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(d1), str(d2), "--disjoint"])
        expect("select disjoint direct_integrate", rc_dj == 0 and out_dj["action"] == "direct_integrate" and out_dj["disjoint"])
        rc_ov, out_ov = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(c1), str(cands["c2"]), "--disjoint", "--seed", "7"])
        rc_anc, out_anc = _run_cli(["select", "--state", str(sel_state), "--repo", str(repo), "--manifest", str(mpath), "--candidates", str(anc1), str(anc2), "--disjoint", "--seed", "7"])
        expect(
            "select overlapping and ancestor-path override --disjoint",
            rc_ov == 0 and out_ov["action"] == "merge_model" and out_ov["disjoint"] is False
            and rc_anc == 0 and out_anc["action"] == "merge_model" and out_anc["disjoint"] is False,
        )
        _selftest_select_routing(sdir, sel_state, repo, mpath, cands, expect)
        _selftest_select_packets(sdir, repo, base_sha, mk, expect)
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def cmd_self_test(_args: argparse.Namespace) -> int:
    with tempfile.TemporaryDirectory(prefix="jstack-wave-test-") as raw:
        tmp = Path(raw)
        failed = _selftest_admit_close(tmp) + _selftest_gate(tmp)
        pfail: list[str] = []
        _selftest_profiles_and_defaults(tmp, lambda n, ok: None if ok else pfail.append(n))
        repo = tmp / "repo"
        base_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        _selftest_select(tmp, repo, base_sha, lambda n, ok: None if ok else pfail.append(n))
        failed += pfail
    for name in failed:
        print(f"FAIL: {name}", file=sys.stderr)
    if failed:
        return 1
    print("ok: wave profiles, admit, close, reconciliation, race lock, quota gates, gate, and select")
    return 0


def _add_select_parser(sub) -> None:
    sel = sub.add_parser("select", help="gate candidates, collapse duplicates, and compute merge-model routing")
    sel.add_argument("--repo", type=Path, default=Path("."))
    sel.add_argument("--manifest", type=Path, required=True)
    sel.add_argument("--candidates", type=Path, nargs="+", required=True)
    sel.add_argument("--seen-trees", type=Path)
    sel.add_argument("--disjoint", action="store_true")
    sel.add_argument("--seed", type=int)
    sel.add_argument("--lease-dir", type=Path)
    sel.add_argument("--state", type=Path)
    sel.add_argument("--now")
    sel.set_defaults(func=cmd_select)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="wave.py", description="Wave admission, lease ledger, and deterministic gate.")
    sub = p.add_subparsers(dest="command", required=True)

    pr = sub.add_parser("profiles", help="print loop admission profile presets as JSON")
    pr.set_defaults(func=cmd_profiles)

    a = sub.add_parser("admit", help="admit one worker seat and emit a lease ticket")
    a.add_argument("--state", type=Path, default=None)
    a.add_argument("--policy", type=Path)
    a.add_argument("--profile", choices=tuple(sorted(LOOP_PROFILES)))
    a.add_argument("--pool", choices=("metered", "gemini", "claude"), required=True)
    a.add_argument("--kind", choices=("reader", "writer", "judge"), default=None)
    a.add_argument("--isolation", choices=("shared", "worktree"), default=None)
    a.add_argument("--run-id", required=True)
    a.add_argument("--wave-id", required=True)
    a.add_argument("--seat-id")
    a.add_argument("--coordinator-id", default=None)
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
    c.add_argument("--state", type=Path, default=None)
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

    _add_select_parser(sub)

    s = sub.add_parser("status", help="print wave lease and rolling 24h spend status")
    s.add_argument("--state", type=Path, default=None)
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
