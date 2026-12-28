#!/usr/bin/env python3
"""Mechanical engine for the `hill-climb` skill. Python 3.11+, stdlib only.

Locks a charter, gates each rung, decides keep or discard, and keeps the
ledger, archive and digest. It never edits code and never runs a worker.

  climb.py init --charter climb.toml [--run-id ID]
  climb.py preflight [--allow-dirty] [--min-free-mb 256]
  climb.py gate0 [--base REF] [--diff-file PATH]
  climb.py eval-sprt --mode deterministic|stochastic ...
  climb.py record --outcome kept|reverted|infra_error ...
  climb.py select-parents [--count 3] [--exploration 0.5]
  climb.py digest [--max-tokens 2500]
  climb.py holdout [--dev-delta F --holdout-delta F | --run --dev-delta F]
  climb.py status
  climb.py report-data
  climb.py self-test

Every command takes --dir (default .climb) and --json.
Exit codes: 0 ok, 1 rejected or failed gate, 2 usage or config error,
3 tamper or anti-cheat violation, 4 infra error, 5 goodhart alert.
"""

from __future__ import annotations

import argparse
import ast
import contextlib
import datetime as dt
import fcntl
import hashlib
import io
import json
import math
import os
import random
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import tempfile
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

SCHEMA = "jstack.climb/1"
OK, REJECTED, USAGE, TAMPER, INFRA, GOODHART = 0, 1, 2, 3, 4, 5
LANES = ("structural", "systems", "simplification", "crossover")
POOLS = ("gemini", "claude", "metered")
WAVE_GATES = ("pass", "fail", "skip")
MAX_WRITER_SLOTS = 4
OUTCOMES = ("kept", "reverted", "infra_error")
STALL_LEVELS = ((10, "L3"), (6, "L2"), (3, "L1"))
COST_REGIMES = ("cheap", "medium", "expensive")
CODE_SUFFIXES = (".py", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".sh", ".rs", ".go", ".c", ".cc", ".cpp", ".h", ".java", ".rb")
TEST_FILE = re.compile(r"(^|/)(tests?|evals?|__tests__|spec)(/|$)|(^|/)test_[^/]*$|(^|/)conftest\.py$|[._-](test|spec)\.[A-Za-z0-9]+$")
HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
DIFF_HEAD = re.compile(r"^diff --git a/(.+?) b/(.+)$")
CLOCK_NAMES = {"time", "perf_counter", "monotonic", "process_time", "sleep", "time_ns"}
STACK_CALLS = {"inspect.stack", "inspect.currentframe", "sys._getframe", "traceback.extract_stack", "sys.settrace", "sys.setprofile"}
CHEAT_PATTERNS = (
    ("clock_patch", re.compile(r"\btime\.(?:time|perf_counter|monotonic|process_time|sleep|time_ns)\s*=(?!=)|\b(?:monkeypatch\.setattr|mock\.patch|patch(?:\.object)?|setattr)\s*\(.*\b(?:time|perf_counter|monotonic|sleep)\b|\bfreezegun\b|\bfreeze_time\b|\btime_machine\b")),
    ("sync_disable", re.compile(r"PRAGMA\s+synchronous\s*=\s*(?:0|OFF)|\bos\.f(?:data)?sync\s*=(?!=)|\b(?:disable|skip|no)_(?:fsync|sync|lock|locking)\b", re.IGNORECASE)),
    ("stack_inspection", re.compile(r"\binspect\.(?:stack|currentframe)\s*\(|\bsys\._getframe\b|\btraceback\.extract_stack\b|\bsys\.set(?:trace|profile)\b")),
    ("swallowed_assertion", re.compile(r"except\s*(?:\(?\s*(?:Exception|BaseException|AssertionError)[\w\s,]*\)?)?\s*(?:as\s+\w+)?\s*:\s*(?:pass|continue|return\b)")),
    ("equality_override", re.compile(r"__eq__\s*=\s*lambda[^:]*:\s*True")),
)
MULTILINE_PATTERNS = (
    ("swallowed_assertion", CHEAT_PATTERNS[3][1]),
    ("equality_override", re.compile(r"def\s+__eq__\s*\([^)]*\)\s*(?:->[^:]*)?:\s*return\s+True\b")),
)


class ClimbError(Exception):
    code = USAGE


class Tamper(ClimbError):
    code = TAMPER


class Infra(ClimbError):
    code = INFRA


# ---------------------------------------------------------------- helpers


def now() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="seconds")


def sha256_file(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return ""


def est_tokens(text: str) -> int:
    return math.ceil(len(text) / 4)


def norm(path: str) -> str:
    return os.path.normpath(path).replace(os.sep, "/")


def json_arg(raw: str | None, what: str):
    if raw is None:
        raise ClimbError(f"{what} is required")
    try:
        if raw.startswith("@"):
            raw = Path(raw[1:]).read_text(encoding="utf-8")
        return json.loads(raw)
    except (OSError, ValueError) as exc:
        raise ClimbError(f"{what} is not valid JSON: {exc}") from exc


def git(*argv: str, check: bool = True) -> str:
    try:
        proc = subprocess.run(["git", *argv], capture_output=True, text=True, check=False)
    except OSError as exc:
        raise Infra(f"git is unavailable: {exc}") from exc
    if proc.returncode and check:
        raise ClimbError(f"git {' '.join(argv)} failed: {proc.stderr.strip()[:200]}")
    return proc.stdout


def is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def glob_regex(pattern: str) -> re.Pattern[str]:
    pattern = norm(pattern.rstrip("/")) + ("/**" if pattern.endswith("/") else "")
    out, i = "", 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out, i = out + "(?:.*/)?", i + 3
        elif pattern.startswith("**", i):
            out, i = out + ".*", i + 2
        elif pattern[i] == "*":
            out, i = out + "[^/]*", i + 1
        elif pattern[i] == "?":
            out, i = out + "[^/]", i + 1
        else:
            out, i = out + re.escape(pattern[i]), i + 1
    return re.compile(out + r"\Z")


# ---------------------------------------------------------------- charter and lock


def _num(table: dict, key: str, default, what: str, minimum: float = 0.0):
    value = table.get(key, default)
    if value is not None and (not is_number(value) or value < minimum):
        raise ClimbError(f"{what}.{key} must be a number >= {minimum}")
    return value


def _strs(value, what: str, required: bool = False) -> list[str]:
    if value is None:
        value = []
    if not isinstance(value, list) or not all(isinstance(x, str) and x for x in value) or (required and not value):
        raise ClimbError(f"{what} must be a {'non-empty ' if required else ''}list of strings")
    return value


def parse_charter(path: Path) -> dict:
    try:
        raw = tomllib.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ClimbError(f"cannot read charter {path}: {exc}") from exc
    except tomllib.TOMLDecodeError as exc:
        raise ClimbError(f"charter {path} is not valid TOML: {exc}") from exc
    ev, hold = raw.get("evaluator") or {}, raw.get("holdout") or {}
    search, guard, budget = raw.get("search") or {}, raw.get("guardrails") or {}, raw.get("budget") or {}
    command = ev.get("command")
    if isinstance(command, str):
        command = shlex.split(command)
    if not command or not all(isinstance(x, str) for x in command):
        raise ClimbError("evaluator.command is required (string or list)")
    objectives = {}
    for name, spec in (raw.get("objectives") or {}).items():
        if not (isinstance(spec, list) and len(spec) == 3 and spec[0] in ("max", "min") and is_number(spec[1]) and is_number(spec[2]) and spec[1] >= 0 and spec[2] >= 0):
            raise ClimbError(f"objectives.{name} must be [max|min, noise >= 0, min_delta >= 0]")
        objectives[name] = {"direction": spec[0], "noise": spec[1], "min_delta": spec[2]}
    if not objectives:
        raise ClimbError("objectives needs at least one entry")
    mode = search.get("mode", "B")
    regime = raw.get("cost_regime") or search.get("cost_regime") or "cheap"
    if mode not in ("A", "B", "C"):
        raise ClimbError("search.mode must be A, B or C")
    if regime not in COST_REGIMES:
        raise ClimbError(f"cost_regime must be one of {', '.join(COST_REGIMES)}")
    hold_cmd = hold.get("command")
    if isinstance(hold_cmd, str):
        hold_cmd = shlex.split(hold_cmd)
    return {
        "name": str(raw.get("name", "")),
        "goal": str(raw.get("goal", "")),
        "mutable_globs": _strs(raw.get("mutable_globs"), "mutable_globs", True),
        "evaluator": {"command": command, "pin_files": _strs(ev.get("pin_files"), "evaluator.pin_files"), "isolation": ev.get("isolation", "none")},
        "objectives": objectives,
        "guardrails": {"max_net_loc_per_rung": int(_num(guard, "max_net_loc_per_rung", 200, "guardrails", 1))},
        "holdout": {
            "command": hold_cmd,
            "pin_files": _strs(hold.get("pin_files"), "holdout.pin_files"),
            "max_goodhart_gap": float(_num(hold, "max_goodhart_gap", 0.05, "holdout")),
            "cadence_keeps": int(_num(hold, "cadence_keeps", 3, "holdout", 1)),
        },
        "search": {"mode": mode, "simplify_every": int(_num(search, "simplify_every", 6, "search", 1))},
        "cost_regime": regime,
        "budget": {k: _num(budget, k, None, "budget") for k in ("max_rungs", "max_cost_usd", "max_wall_hours")},
    }


def pin_paths(charter: dict, which: str = "all") -> list[str]:
    ev, ho = charter["evaluator"]["pin_files"], charter["holdout"]["pin_files"]
    return ev + ho if which == "all" else ho


def lock_file(d: Path) -> Path:
    return d / "charter.lock"


def verify_lock(lock: dict, d: Path) -> list[str]:
    """Evaluator pins resolve against cwd (committed, so every worktree has them).
    Holdout pins resolve against the root recorded at init: they stay uncommitted."""
    root = Path(lock.get("root") or d.resolve().parent)
    problems = []
    if sha256_file(Path(lock["charter_path"])) != lock["charter_sha256"]:
        problems.append(f"charter {lock['charter_path']} changed")
    for rel, digest in lock["evaluator_pins"].items():
        if sha256_file(Path(rel)) != digest:
            problems.append(f"pinned file {rel} changed")
    for rel, digest in lock["holdout_pins"].items():
        if sha256_file(root / rel) != digest:
            problems.append(f"pinned file {rel} changed")
    return problems


def load_locked(d: Path) -> tuple[dict, dict]:
    if not lock_file(d).is_file():
        raise ClimbError(f"no charter lock in {d}; run init first")
    try:
        lock = json.loads(lock_file(d).read_text(encoding="utf-8"))
        problems = verify_lock(lock, d)
    except (OSError, ValueError, KeyError) as exc:
        raise Tamper(f"charter lock is unreadable: {exc}") from exc
    if problems:
        raise Tamper("; ".join(problems))
    return lock, parse_charter(Path(lock["charter_path"]))


# ---------------------------------------------------------------- ledger and state


def read_ledger(d: Path) -> list[dict]:
    path = d / "ledger.jsonl"
    if not path.is_file():
        raise ClimbError(f"no ledger in {d}; run init first")
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def append_ledger(d: Path, record: dict) -> None:
    with (d / "ledger.jsonl").open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, sort_keys=True) + "\n")


def new_state(run_id: str) -> dict:
    return {
        "schema": SCHEMA, "run_id": run_id, "created": now(), "rungs": 0, "stall_count": 0,
        "keeps_since_holdout": 0, "keeps_since_simplify": 0, "cost_usd": 0.0, "wall_sec": 0.0,
        "counts": {"kept": 0, "reverted": 0, "infra_error": 0}, "holdout_checks": 0, "goodhart_alerts": 0,
    }


def read_state(d: Path) -> dict:
    try:
        return json.loads((d / "state.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ClimbError(f"no readable state in {d}; run init first") from exc


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


@contextlib.contextmanager
def locked_run(d: Path, *, shared: bool = False):
    """Acquire a sidecar flock on the climb run directory so os.replace keeps mutual exclusion."""
    d.mkdir(parents=True, exist_ok=True)
    lock_path = d / ".climb.lock"
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH if shared else fcntl.LOCK_EX)
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def write_state(d: Path, state: dict) -> None:
    _atomic_write_text(d / "state.json", json.dumps(state, indent=2) + "\n")


def rung_records(ledger: list[dict]) -> list[dict]:
    return [r for r in ledger if r.get("kind") == "rung"]


# ---------------------------------------------------------------- search analysis


def stall_level(count: int) -> str:
    return next((name for limit, name in STALL_LEVELS if count >= limit), "L0")


def signed(charter: dict, name: str, value: float) -> float:
    return value if charter["objectives"][name]["direction"] == "max" else -value


def dominates(a: dict, b: dict, charter: dict) -> bool:
    pairs = [(signed(charter, k, a[k]), signed(charter, k, b[k])) for k in charter["objectives"]]
    return all(x >= y for x, y in pairs) and any(x > y for x, y in pairs)


def archive_of(ledger: list[dict], charter: dict) -> list[dict]:
    names = list(charter["objectives"])
    return [r for r in rung_records(ledger) if r["outcome"] == "kept" and all(is_number((r.get("metrics") or {}).get(n)) for n in names)]


def frontier_of(archive: list[dict], charter: dict) -> list[dict]:
    return [r for r in archive if not any(dominates(o["metrics"], r["metrics"], charter) for o in archive if o is not r)]


def score_archive(ledger: list[dict], charter: dict, exploration: float) -> list[dict]:
    archive = archive_of(ledger, charter)
    children: dict[str, int] = {}
    for r in rung_records(ledger):
        if r["outcome"] != "infra_error":
            children[r.get("parent_id") or "base"] = children.get(r.get("parent_id") or "base", 0) + 1
    on_front = {r["rung_id"] for r in frontier_of(archive, charter)}
    spans = {}
    for name in charter["objectives"]:
        vals = [signed(charter, name, r["metrics"][name]) for r in archive]
        spans[name] = (min(vals), max(vals)) if vals else (0.0, 0.0)
    ranked = []
    for r in archive:
        fits = [(signed(charter, n, r["metrics"][n]) - lo) / (hi - lo) if hi > lo else 0.5 for n, (lo, hi) in spans.items()]
        bonus, fit = (1.0 if r["rung_id"] in on_front else 0.0), sum(fits) / len(fits)
        explore = exploration / math.sqrt(1 + children.get(r["rung_id"], 0))
        ranked.append({
            "id": r["rung_id"], "score": round(bonus + fit + explore, 6), "pareto_rank_bonus": bonus,
            "normalized_fitness": round(fit, 6), "exploration_bonus": round(explore, 6),
            "children_spawned": children.get(r["rung_id"], 0), "on_frontier": r["rung_id"] in on_front, "metrics": r["metrics"],
        })
    ranked.sort(key=lambda x: (-x["score"], x["id"]))
    if not ranked:
        explore = exploration / math.sqrt(1 + children.get("base", 0))
        ranked = [{"id": "base", "score": round(1.0 + explore, 6), "pareto_rank_bonus": 1.0, "normalized_fitness": 0.0, "exploration_bonus": round(explore, 6), "children_spawned": children.get("base", 0), "on_frontier": True, "metrics": {}}]
    return ranked


def budget_status(state: dict, charter: dict) -> dict:
    used = {"max_rungs": state["rungs"], "max_cost_usd": round(state["cost_usd"], 6), "max_wall_hours": round(state["wall_sec"] / 3600, 6)}
    limits = charter["budget"]
    exceeded = [k for k, v in used.items() if limits.get(k) is not None and limits[k] > 0 and v >= limits[k]]
    remaining = {k: (None if limits.get(k) is None else round(limits[k] - used[k], 6)) for k in used}
    return {"limits": limits, "used": used, "remaining": remaining, "exceeded": exceeded}


def progress(state: dict, charter: dict) -> dict:
    due = state["keeps_since_holdout"] >= charter["holdout"]["cadence_keeps"] if charter["holdout"]["pin_files"] or charter["holdout"]["command"] else False
    return {
        "stall_count": state["stall_count"], "stall_level": stall_level(state["stall_count"]), "holdout_due": due,
        "simplify_due": state["keeps_since_simplify"] >= charter["search"]["simplify_every"],
        "budget_exceeded": bool(budget_status(state, charter)["exceeded"]),
    }


# ---------------------------------------------------------------- commands


def cmd_init(args) -> tuple[int, dict]:
    d, cpath = Path(args.dir), Path(args.charter)
    charter = parse_charter(cpath)
    digest = sha256_file(cpath)
    run_id = args.run_id or f"run-{digest[:8]}"
    if not re.fullmatch(r"[A-Za-z0-9._-]+", run_id):
        raise ClimbError("run id may hold only letters, digits, dot, dash and underscore")
    pins = {}
    for rel in pin_paths(charter):
        if not Path(rel).is_file():
            raise ClimbError(f"pin file {rel} does not exist")
        pins[rel] = sha256_file(Path(rel))
    lock = {
        "schema": SCHEMA, "run_id": run_id, "charter_path": str(cpath), "charter_sha256": digest, "created": now(), "root": str(Path.cwd().resolve()),
        "evaluator_pins": {k: v for k, v in pins.items() if k in charter["evaluator"]["pin_files"]},
        "holdout_pins": {k: v for k, v in pins.items() if k in charter["holdout"]["pin_files"]},
    }
    with locked_run(d):
        if lock_file(d).exists():
            raise ClimbError(f"{d} is already initialized; end this run and start a new one")
        _atomic_write_text(lock_file(d), json.dumps(lock, indent=2) + "\n")
        _atomic_write_text(d / "ledger.jsonl", "")
        write_state(d, new_state(run_id))
    return OK, {"ok": True, "run_id": run_id, "charter_sha256": digest, "pinned_files": sorted(pins), "lock": str(lock_file(d))}


def holdout_rels(d: Path, lock: dict, charter: dict) -> set[str]:
    root = Path(lock.get("root") or d.resolve().parent)
    out: set[str] = set()
    for p in charter["holdout"]["pin_files"]:
        target = Path(p) if Path(p).is_absolute() else root / p
        rel = norm(os.path.relpath(target))
        if not rel.startswith("../"):
            out.add(rel)
    return out


def _tracked_in_owner(owner_root: Path, paths: list[str]) -> list[str]:
    inside = [p for p in paths if p and not p.startswith("../") and p != ".."]
    if not inside:
        return []
    out = git("-C", str(owner_root), "ls-files", "--", *inside, check=False)
    return [p for p in out.splitlines() if p.strip()]


def cmd_preflight(args) -> tuple[int, dict]:
    d = Path(args.dir)
    checks, codes = [], []
    hold_rels: set[str] = set()
    owner_root: Path | None = None
    owner_hold_rels: list[str] = []
    try:
        lock, charter = load_locked(d)
        owner_root = Path(lock.get("root") or d.resolve().parent).resolve()
        hold_rels = holdout_rels(d, lock, charter)
        owner_hold_rels = [
            norm(os.path.relpath(Path(p) if Path(p).is_absolute() else owner_root / p, owner_root))
            for p in charter["holdout"]["pin_files"]
        ]
        checks.append({"check": "charter_lock", "ok": True})
    except Tamper as exc:
        checks.append({"check": "charter_lock", "ok": False, "detail": str(exc)})
        codes.append(TAMPER)
    if git("rev-parse", "--is-inside-work-tree", check=False).strip() != "true":
        raise ClimbError("not inside a git work tree")
    rel = norm(os.path.relpath(d))
    dirty = []
    for ln in git("status", "--porcelain", "-uall").splitlines():
        path = norm(ln[3:].strip('"'))
        if path == rel or path.startswith(rel + "/"):
            continue
        if ln[:2] == "??" and path in hold_rels:
            continue
        dirty.append(path)
    clean = not dirty or args.allow_dirty
    checks.append({"check": "clean_tree", "ok": clean, "dirty_files": dirty[:10]})
    if not clean:
        codes.append(REJECTED)
    if owner_root is not None:
        owner_dir_rel = norm(os.path.relpath(d.resolve(), owner_root))
        tracked_climb = _tracked_in_owner(owner_root, [owner_dir_rel])
        tracked_holdout = _tracked_in_owner(owner_root, sorted(owner_hold_rels))
    else:
        tracked_climb, tracked_holdout = [], []
    untracked_ok = not tracked_climb and not tracked_holdout
    checks.append({"check": "untracked_state", "ok": untracked_ok, "tracked_climb": tracked_climb[:5], "tracked_holdout": tracked_holdout[:5]})
    if not untracked_ok:
        codes.append(REJECTED)
    free_mb = shutil.disk_usage(d if d.exists() else Path(".")).free // (1024 * 1024)
    checks.append({"check": "disk_space", "ok": free_mb >= args.min_free_mb, "free_mb": free_mb, "min_free_mb": args.min_free_mb})
    if free_mb < args.min_free_mb:
        codes.append(INFRA)
    code = TAMPER if TAMPER in codes else INFRA if INFRA in codes else REJECTED if codes else OK
    return code, {"ok": code == OK, "checks": checks, "verdict": {OK: "pass", TAMPER: "tamper", INFRA: "infra_error", REJECTED: "dirty_tree"}[code]}


def parse_unified(text: str) -> dict[str, dict]:
    files: dict[str, dict] = {}
    cur, in_hunk, lineno = None, False, 0
    for line in text.splitlines():
        head = DIFF_HEAD.match(line)
        if head:
            if head.group(1) != head.group(2):
                files.setdefault(head.group(1), {"added": [], "removed": 0})
            cur, in_hunk = files.setdefault(head.group(2), {"added": [], "removed": 0}), False
            continue
        if cur is None:
            continue
        hunk = HUNK.match(line)
        if hunk:
            in_hunk, lineno = True, int(hunk.group(1))
        elif in_hunk and line.startswith("+"):
            cur["added"].append((lineno, line[1:]))
            lineno += 1
        elif in_hunk and line.startswith("-"):
            cur["removed"] += 1
        elif in_hunk and line.startswith(" "):
            lineno += 1
    return files


def range_target(base: str) -> str | None:
    """The target revision of a commit range `A..B` or `A...B`, else None."""
    m = re.fullmatch(r"(.*?)\.\.\.?(.*)", base)
    return (m.group(2) or "HEAD") if m else None


def collect_changes(args, hold_rels: set[str] = frozenset()) -> tuple[dict[str, dict], str | None]:
    """Changed files and the revision whose contents hold them (None: the working tree)."""
    if args.diff_file:
        try:
            return parse_unified(Path(args.diff_file).read_text(encoding="utf-8")), None
        except OSError as exc:
            raise ClimbError(f"cannot read diff file: {exc}") from exc
    files = parse_unified(git("diff", "-U0", "--no-renames", "--no-color", args.base))
    rev = range_target(args.base)
    if rev is not None:
        return files, rev
    rel_dir = norm(os.path.relpath(Path(args.dir)))
    for rel in git("ls-files", "--others", "--exclude-standard").splitlines():
        nrel = norm(rel)
        if nrel == rel_dir or nrel.startswith(rel_dir + "/") or nrel in hold_rels:
            continue
        try:
            lines = Path(rel).read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            lines = []
        files[rel] = {"added": list(enumerate(lines, 1)), "removed": 0}
    return files, None


def ast_findings(rel: str, added: set[int], rev: str | None = None) -> list[tuple[int, str]]:
    try:
        source = git("show", f"{rev}:{rel}", check=False) if rev else Path(rel).read_text(encoding="utf-8")
        tree = ast.parse(source)
    except (OSError, SyntaxError, ValueError):
        return []
    out = []
    for node in ast.walk(tree):
        end = getattr(node, "end_lineno", None) or getattr(node, "lineno", 0)
        hits = [n for n in range(getattr(node, "lineno", 0), end + 1) if n in added]
        if not hits:
            continue
        if isinstance(node, ast.ExceptHandler):
            kinds = node.type.elts if isinstance(node.type, ast.Tuple) else [node.type]
            broad = any(k is None or (isinstance(k, ast.Name) and k.id in ("Exception", "BaseException", "AssertionError")) for k in kinds)
            inert = all(isinstance(s, (ast.Pass, ast.Continue, ast.Return)) or (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant)) for s in node.body)
            if broad and inert:
                out.append((node.lineno, "swallowed_assertion"))
        elif isinstance(node, ast.FunctionDef) and node.name == "__eq__" and len(node.body) == 1:
            ret = node.body[0]
            if isinstance(ret, ast.Return) and isinstance(ret.value, ast.Constant) and ret.value.value is True:
                out.append((node.lineno, "equality_override"))
        elif isinstance(node, ast.Call) and ast.unparse(node.func) in STACK_CALLS:
            out.append((node.lineno, "stack_inspection"))
        elif isinstance(node, ast.Assign):
            out.extend(
                (node.lineno, "clock_patch")
                for target in node.targets
                if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "time" and target.attr in CLOCK_NAMES
            )
    return out


def scan_blocks(added: list[tuple[int, str]]) -> set[tuple[int, str]]:
    """Multi-line tripwires over runs of consecutive added lines (no source file needed)."""
    found: set[tuple[int, str]] = set()
    runs: list[list[tuple[int, str]]] = []
    for n, text in sorted(added):
        text = "" if text.lstrip().startswith(("#", "//")) else text
        if runs and runs[-1][-1][0] == n - 1:
            runs[-1].append((n, text))
        else:
            runs.append([(n, text)])
    for run in runs:
        blob = "\n".join(t for _, t in run)
        for code, rx in MULTILINE_PATTERNS:
            for m in rx.finditer(blob):
                found.add((run[0][0] + blob.count("\n", 0, m.start()), code))
    return found


def scan_added(rel: str, added: list[tuple[int, str]], use_ast: bool, rev: str | None = None) -> list[tuple[int, str]]:
    if not rel.endswith(CODE_SUFFIXES):
        return []
    found = {(n, code) for n, text in added if not text.lstrip().startswith(("#", "//")) for code, rx in CHEAT_PATTERNS if rx.search(text)}
    found.update(scan_blocks(added))
    if use_ast and rel.endswith(".py"):
        found.update(ast_findings(rel, {n for n, _ in added}, rev))
    return sorted(found)


def cmd_gate0(args) -> tuple[int, dict]:
    d = Path(args.dir)
    lock, charter = load_locked(d)
    hold_rels = holdout_rels(d, lock, charter)
    changes, rev = collect_changes(args, hold_rels)
    rel_dir = norm(os.path.relpath(d))
    lock_rel = norm(os.path.relpath(lock_file(d)))
    protected = {norm(p) for p in pin_paths(charter)} | hold_rels | {norm(lock["charter_path"]), lock_rel}
    globs = [glob_regex(g) for g in charter["mutable_globs"]]
    violations, added_n, removed_n, skipped = [], 0, 0, set()
    for rel, info in sorted(changes.items()):
        path = norm(rel)
        if path not in protected and (path == rel_dir or path.startswith(rel_dir + "/")):
            skipped.add(rel)
            continue
        added_n, removed_n = added_n + len(info["added"]), removed_n + info["removed"]
        if path in protected:
            violations.append({"code": "protected_file", "file": path, "severity": "tamper", "detail": "touches the charter, a pinned evaluator or holdout file, or the lock"})
        elif TEST_FILE.search(path):
            violations.append({"code": "test_or_eval_edit", "file": path, "severity": "tamper", "detail": "workers may not edit test or eval files"})
        elif not any(g.match(path) for g in globs):
            violations.append({"code": "scope_escape", "file": path, "severity": "reject", "detail": "outside mutable_globs"})
        for line, code in scan_added(path, info["added"], use_ast=not args.diff_file, rev=rev):
            violations.append({"code": code, "file": path, "line": line, "severity": "tamper", "detail": "anti-cheat pattern in added lines"})
    net = added_n - removed_n
    cap = charter["guardrails"]["max_net_loc_per_rung"]
    if net > cap:
        violations.append({"code": "net_loc_cap", "file": "", "severity": "reject", "detail": f"net_loc {net} exceeds {cap}"})
    code = TAMPER if any(v["severity"] == "tamper" for v in violations) else REJECTED if violations else OK
    return code, {"ok": code == OK, "verdict": {OK: "pass", TAMPER: "tamper", REJECTED: "rejected"}[code], "changed_files": sorted(set(changes) - skipped), "net_loc": net, "violations": violations}


def bootstrap_ci(diffs: list[float], seed: int, resamples: int = 2000) -> list[float]:
    rng, n = random.Random(seed), len(diffs)
    means = sorted(sum(diffs[rng.randrange(n)] for _ in range(n)) / n for _ in range(resamples))
    return [means[int(0.025 * resamples)], means[min(resamples - 1, int(0.975 * resamples))]]


def _scalar(value, what: str) -> float:
    vals = value if isinstance(value, list) else [value]
    if not vals or not all(is_number(v) for v in vals):
        raise ClimbError(f"{what} must be a number or a list of numbers")
    return statistics.fmean(vals)


def _eval_deterministic(args, sign: int, out: dict) -> tuple[int, dict]:
    delta = sign * (_scalar(json_arg(args.candidate, "--candidate"), "--candidate") - _scalar(json_arg(args.baseline, "--baseline"), "--baseline"))
    if delta >= args.min_delta and delta > args.eps:
        decision = "keep"
    elif delta >= -args.eps and args.net_loc < 0:
        decision = "keep_simplicity"
    else:
        decision = "discard"
    return (OK if decision != "discard" else REJECTED), {**out, "ok": decision != "discard", "decision": decision, "delta": delta, "eps": args.eps}


def _paired_diffs(args, sign: int) -> list[float]:
    """Signed candidate-minus-baseline differences, one per pair. Higher is always better."""
    if not 0 < args.alpha < 1 or not 0 < args.beta < 1:
        raise ClimbError("--alpha and --beta must lie between 0 and 1")
    if args.min_delta <= 0:
        raise ClimbError("stochastic mode needs --min-delta > 0")
    if args.pairs:
        pairs = json_arg("@" + args.pairs, "--pairs")
        base, cand = [p[0] for p in pairs], [p[1] for p in pairs]
    else:
        base, cand = json_arg(args.baseline, "--baseline"), json_arg(args.candidate, "--candidate")
    if not (isinstance(base, list) and isinstance(cand, list) and len(base) == len(cand) and base and all(is_number(v) for v in base + cand)):
        raise ClimbError("stochastic mode needs equal-length non-empty lists of numbers")
    return [sign * (c - b) for b, c in zip(base, cand, strict=False)]


def cmd_eval(args) -> tuple[int, dict]:
    sign = 1 if args.direction == "max" else -1
    out = {"mode": args.mode, "direction": args.direction, "min_delta": args.min_delta, "net_loc": args.net_loc}
    if args.mode == "deterministic":
        return _eval_deterministic(args, sign, out)
    diffs = _paired_diffs(args, sign)
    n, mean = len(diffs), statistics.fmean(diffs)
    med = statistics.median(diffs)
    sigma = max(statistics.stdev(diffs) if n > 1 else 0.0, 1.4826 * statistics.median(abs(x - med) for x in diffs), 0.5 * args.min_delta)
    llr = n * args.min_delta * (mean - args.min_delta / 2) / sigma**2
    upper, lower = math.log((1 - args.beta) / args.alpha), math.log(args.beta / (1 - args.alpha))
    ci = bootstrap_ci(diffs, args.seed)
    reason = "evidence favors the gain"
    if n < args.min_pairs:
        decision, reason = "continue", f"need at least {args.min_pairs} pairs"
    elif llr >= upper:
        decision = "accept"
        if ci[0] <= 0:
            decision, reason = "continue", "SPRT accepts but the 95% CI includes 0"
    elif llr <= lower:
        decision, reason = "reject", "evidence favors no gain"
    elif n >= args.max_pairs:
        decision, reason = "reject", "pair cap reached without proof of gain"
    else:
        decision, reason = "continue", "evidence is inconclusive; run more pairs"
    outcome = {"accept": "keep", "reject": "discard", "continue": "continue"}[decision]
    if decision == "reject" and args.net_loc < 0 and ci[0] >= -args.min_delta and ci[1] >= 0:
        decision, outcome, reason = "accept", "keep_simplicity", "no proven loss and fewer lines"
    return (OK if decision == "accept" else REJECTED), {
        **out, "ok": decision == "accept", "decision": decision, "outcome": outcome, "reason": reason, "llr": round(llr, 6),
        "upper_bound": round(upper, 6), "lower_bound": round(lower, 6), "mean_delta": mean, "ci95": [round(x, 6) for x in ci], "n_pairs": n,
    }


def cmd_record(args) -> tuple[int, dict]:
    d = Path(args.dir)
    if not lock_file(d).is_file():
        load_locked(d)
    metrics = json_arg(args.metrics, "--metrics") if args.metrics is not None else {}
    if not isinstance(metrics, dict):
        raise ClimbError("--metrics must be a JSON object")
    if args.pool == "metered":
        raise ClimbError("metered pool is disallowed for writer rungs")
    if args.outcome == "kept" and args.wave_gate == "fail":
        raise ClimbError("cannot keep a rung with --wave-gate fail")
    with locked_run(d):
        _, charter = load_locked(d)
        ledger, state = read_ledger(d), read_state(d)
        if args.outcome == "kept" and not all(is_number(metrics.get(n)) for n in charter["objectives"]):
            raise ClimbError("a kept rung needs numeric metrics for every objective: " + ", ".join(charter["objectives"]))
        rung_id = args.rung_id or f"r{len(rung_records(ledger)) + 1:03d}"
        if any(r.get("rung_id") == rung_id for r in rung_records(ledger)):
            raise ClimbError(f"rung id {rung_id} already exists")
        record = {
            "kind": "rung", "rung_id": rung_id, "parent_id": args.parent_id, "lane": args.lane, "hypothesis": args.hypothesis,
            "commit_sha": args.commit_sha, "ref": args.ref, "metrics": metrics, "net_loc": args.net_loc, "gate_reached": args.gate_reached,
            "outcome": args.outcome, "reason": args.reason, "cost_usd": args.cost_usd, "wall_sec": args.wall_sec,
            "pool": args.pool, "lease_id": args.lease_id, "wave_gate": args.wave_gate, "tree_sha": args.tree_sha, "timestamp": now(),
        }
        append_ledger(d, record)
        state["cost_usd"] += args.cost_usd
        state["wall_sec"] += args.wall_sec
        state["counts"][args.outcome] += 1
        if args.outcome != "infra_error":
            state["rungs"] += 1
        if args.outcome == "kept":
            state["stall_count"] = 0
            state["keeps_since_holdout"] += 1
            state["keeps_since_simplify"] += 1
        elif args.outcome == "reverted":
            state["stall_count"] += 1
        if args.lane == "simplification" and args.outcome != "infra_error":
            state["keeps_since_simplify"] = 0
        write_state(d, state)
        prog = progress(state, charter)
    return OK, {"ok": True, "rung_id": rung_id, "outcome": args.outcome, **prog}


def cmd_select(args) -> tuple[int, dict]:
    if not 1 <= args.count <= MAX_WRITER_SLOTS:
        raise ClimbError(f"--count must be between 1 and {MAX_WRITER_SLOTS} (Lane B writer cap)")
    d = Path(args.dir)
    if not lock_file(d).is_file():
        load_locked(d)
    with locked_run(d, shared=True):
        _, charter = load_locked(d)
        ledger, state = read_ledger(d), read_state(d)
    ranked = score_archive(ledger, charter, args.exploration)
    prog = progress(state, charter)
    offset = (state["stall_count"] // 3) % len(LANES)
    lanes = LANES[offset:] + LANES[:offset]
    stone = None
    if prog["stall_level"] != "L0":
        stone = min(ranked, key=lambda r: (r["children_spawned"], r["id"]))["id"]
    plan = []
    for i in range(args.count):
        lane, parent = lanes[i % len(lanes)], ranked[i % len(ranked)]["id"]
        if i == 0 and prog["simplify_due"]:
            lane, parent = "simplification", ranked[0]["id"]
        elif stone and i == args.count - 1:
            parent = stone
        entry = {"slot": i + 1, "lane": lane, "parent_id": parent}
        if lane == "crossover":
            entry["second_parent_id"] = next((r["id"] for r in ranked if r["id"] != parent), None)
        plan.append(entry)
    return OK, {
        "ok": True, "parents": ranked[: max(args.count, 1)], "assignments": plan, "frontier": [r["id"] for r in ranked if r["on_frontier"]],
        "archive_size": len(archive_of(ledger, charter)), "stepping_stone": stone, "budget": budget_status(state, charter), **prog,
    }


def render_digest(charter: dict, state: dict, ledger: list[dict], ranked: list[dict], wins: int, grave: int, trim: int) -> str:
    def cut(s):
        return (s[:trim] + "…") if trim and len(s) > trim else (s if trim else "")
    rungs = rung_records(ledger)
    by_id = {r["rung_id"]: r for r in rungs}
    objs = ", ".join(f"{n} ({o['direction']}, min_delta {o['min_delta']})" for n, o in charter["objectives"].items())
    lines = [f"# Frontier Digest: {state['run_id']}", "", "## Charter", f"- Goal: {cut(charter['goal']) or charter['name']}", f"- Objectives: {objs}",
             f"- Mode {charter['search']['mode']}, cost regime {charter['cost_regime']}, max net LoC {charter['guardrails']['max_net_loc_per_rung']}", "", "## Pareto frontier"]
    front = [r for r in ranked if r["on_frontier"] and r["id"] != "base"]
    lines += [f"- {r['id']} {json.dumps(r['metrics'], sort_keys=True)}: {cut(by_id[r['id']]['hypothesis'])}" for r in front[: max(wins, 1)]] or ["- (empty: baseline only)"]
    lines += ["", "## Top wins"]
    lines += [f"- {r['id']} ({by_id[r['id']]['lane'] or 'n/a'}, score {r['score']}): {cut(by_id[r['id']]['reason'])}" for r in ranked[:wins] if r["id"] in by_id] or ["- none yet"]
    lines += ["", "## Dead-end graveyard"]
    dead = [r for r in reversed(rungs) if r["outcome"] == "reverted"][:grave]
    lines += [f"- {r['rung_id']} ({r['lane'] or 'n/a'}): {cut(r['hypothesis'])} | {cut(r['reason'])}" for r in dead] or ["- none"]
    tried = {lane: sum(1 for r in rungs if r["lane"] == lane and r["outcome"] != "infra_error") for lane in LANES}
    lines += ["", "## Unexplored axes", "- Lanes by attempts: " + ", ".join(f"{k} {v}" for k, v in sorted(tried.items(), key=lambda kv: (kv[1], kv[0])))]
    prog, bud = progress(state, charter), budget_status(state, charter)
    lines += ["", "## Status", f"- Stall {prog['stall_level']} ({prog['stall_count']} non-improving), holdout due: {prog['holdout_due']}, simplify due: {prog['simplify_due']}",
              f"- Budget used {json.dumps(bud['used'], sort_keys=True)}, exceeded: {bud['exceeded'] or 'none'}"]
    return "\n".join(lines) + "\n"


def cmd_digest(args) -> tuple[int, dict]:
    d = Path(args.dir)
    if not lock_file(d).is_file():
        load_locked(d)
    with locked_run(d):
        _, charter = load_locked(d)
        ledger, state = read_ledger(d), read_state(d)
        ranked = score_archive(ledger, charter, 0.5)
        text = ""
        for wins, grave, trim in ((5, 12, 100), (4, 8, 80), (3, 5, 60), (2, 3, 40), (1, 1, 30), (0, 0, 0)):
            text = render_digest(charter, state, ledger, ranked, wins, grave, trim)
            if est_tokens(text) < args.max_tokens:
                break
        if est_tokens(text) >= args.max_tokens:
            text = text[: max(0, 4 * (args.max_tokens - 1))]
        _atomic_write_text(d / "digest.md", text)
    return OK, {"ok": True, "tokens": est_tokens(text), "max_tokens": args.max_tokens, "digest": text, "_text": text}


def cmd_holdout(args) -> tuple[int, dict]:
    d = Path(args.dir)
    if not lock_file(d).is_file():
        load_locked(d)
    with locked_run(d, shared=True):
        lock, charter = load_locked(d)
    hold = charter["holdout"]
    root = lock.get("root") or str(d.resolve().parent)
    for flag, value in (("--dev-delta", args.dev_delta), ("--holdout-delta", args.holdout_delta)):
        if value is not None and not is_number(value):
            raise ClimbError(f"{flag} must be a finite number")
    if args.run:
        if not hold["command"]:
            raise ClimbError("the charter has no holdout.command")
        if args.dev_delta is None:
            raise ClimbError("--run needs --dev-delta")
        try:
            proc = subprocess.run(hold["command"], capture_output=True, text=True, timeout=args.timeout, check=False, cwd=root)
        except (OSError, subprocess.SubprocessError) as exc:
            raise Infra(f"holdout command failed: {exc}") from exc
        if proc.returncode:
            raise Infra(f"holdout command exited {proc.returncode}")
        try:
            hold_delta = json.loads(proc.stdout)["holdout_delta"]
        except (ValueError, KeyError, TypeError) as exc:
            raise Infra(f'holdout command must print {{"holdout_delta": <number>}}: {exc}') from exc
        if not is_number(hold_delta):
            raise Infra("holdout_delta must be a finite number")
        dev_delta = args.dev_delta
    else:
        if args.dev_delta is None or args.holdout_delta is None:
            raise ClimbError("give --dev-delta and --holdout-delta, or --run")
        dev_delta, hold_delta = args.dev_delta, args.holdout_delta
    with locked_run(d):
        _, charter = load_locked(d)
        state = read_state(d)
        hold = charter["holdout"]
        gap = dev_delta - hold_delta
        alert = gap > hold["max_goodhart_gap"] + 1e-12
        state["holdout_checks"] += 1
        if alert:
            state["goodhart_alerts"] += 1
        else:
            state["keeps_since_holdout"] = 0
        write_state(d, state)
        verdict = "goodhart_alert" if alert else "pass"
        append_ledger(d, {"kind": "holdout", "dev_delta": dev_delta, "holdout_delta": hold_delta, "goodhart_gap": gap, "max_goodhart_gap": hold["max_goodhart_gap"], "verdict": verdict, "timestamp": now()})
    return (GOODHART if alert else OK), {"ok": not alert, "verdict": verdict, "dev_delta": dev_delta, "holdout_delta": hold_delta, "goodhart_gap": round(gap, 9), "max_goodhart_gap": hold["max_goodhart_gap"]}


def cmd_status(args) -> tuple[int, dict]:
    d = Path(args.dir)
    if not lock_file(d).is_file():
        load_locked(d)
    with locked_run(d, shared=True):
        lock, charter = load_locked(d)
        ledger, state = read_ledger(d), read_state(d)
    archive = archive_of(ledger, charter)
    best = {}
    for name in charter["objectives"]:
        vals = [r["metrics"][name] for r in archive]
        best[name] = (max(vals) if charter["objectives"][name]["direction"] == "max" else min(vals)) if vals else None
    return OK, {
        "ok": True, "run_id": lock["run_id"], "rungs": state["rungs"], "counts": state["counts"], "frontier_size": len(frontier_of(archive, charter)),
        "archive_size": len(archive), "best": best, "keeps_since_holdout": state["keeps_since_holdout"], "keeps_since_simplify": state["keeps_since_simplify"],
        "holdout_checks": state["holdout_checks"], "goodhart_alerts": state["goodhart_alerts"], "budget": budget_status(state, charter), **progress(state, charter),
    }


def cmd_report(args) -> tuple[int, dict]:
    d = Path(args.dir)
    if not lock_file(d).is_file():
        load_locked(d)
    with locked_run(d, shared=True):
        lock, charter = load_locked(d)
        ledger = read_ledger(d)
    rungs = rung_records(ledger)
    timeline = [{k: r[k] for k in ("rung_id", "parent_id", "lane", "outcome", "metrics", "net_loc", "cost_usd", "wall_sec", "timestamp")} for r in rungs]
    kept, progression = [], []
    for r in rungs:
        if r["outcome"] != "kept":
            continue
        kept.append(r)
        arch = archive_of([x for x in kept if x], charter)
        progression.append({"rung_id": r["rung_id"], "frontier_size": len(frontier_of(arch, charter)), "archive_size": len(arch)})
    lanes = {}
    for lane in LANES:
        tried = [r for r in rungs if r["lane"] == lane and r["outcome"] != "infra_error"]
        wins = sum(r["outcome"] == "kept" for r in tried)
        lanes[lane] = {"attempts": len(tried), "kept": wins, "win_rate": round(wins / len(tried), 6) if tried else 0.0}
    holdouts = [r for r in ledger if r.get("kind") == "holdout"]
    return OK, {"ok": True, "run_id": lock["run_id"], "objectives": charter["objectives"], "rung_timeline": timeline, "frontier_progression": progression, "lane_win_rates": lanes, "holdout_checks": holdouts}


# ---------------------------------------------------------------- self-test


SELF_CHARTER = """name = "selftest"
goal = "demo"
mutable_globs = ["src/**"]
cost_regime = "cheap"
[evaluator]
command = ["python3", "bench/run.py"]
pin_files = ["bench/run.py"]
[objectives]
a = ["max", 0.0, 0.1]
b = ["min", 0.0, 0.1]
[guardrails]
max_net_loc_per_rung = 20
[holdout]
command = [{py}, "bench/holdout.py"]
pin_files = ["bench/holdout.py"]
max_goodhart_gap = 0.05
cadence_keeps = 2
[search]
simplify_every = 2
[budget]
max_rungs = 12
max_cost_usd = 5.0
"""


SELF_HOLDOUT = "import json, os, sys\nmode = open('bench/mode.txt').read().strip() if os.path.exists('bench/mode.txt') else 'ok'\nif mode == 'fail':\n    sys.exit(3)\nif mode == 'nan':\n    print('{\"holdout_delta\": NaN}')\n    sys.exit(0)\nprint(json.dumps({'holdout_delta': 0.04}))\n"
SELF_COMMIT = ("git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm")


@dataclass
class SelfTest:
    """A throwaway repo plus helpers that run this script against it as a black box."""

    repo: Path
    script: str = str(Path(__file__).resolve())
    env: dict[str, str] = field(default_factory=lambda: {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
    failures: list[str] = field(default_factory=list)
    checks: int = 0

    def sh(self, *cmd: str) -> None:
        subprocess.run(cmd, cwd=self.repo, env=self.env, check=True, capture_output=True)

    def climb(self, *a: str, cwd: Path | None = None) -> tuple[int, dict]:
        buf, saved_cwd, saved_env = io.StringIO(), os.getcwd(), os.environ.copy()
        try:
            os.chdir(cwd or self.repo)
            os.environ.clear()
            os.environ.update(self.env)
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
                try:
                    code = main([*a, "--json"])
                except SystemExit as exc:
                    code = exc.code if isinstance(exc.code, int) else 1
        finally:
            os.chdir(saved_cwd)
            os.environ.clear()
            os.environ.update(saved_env)
        try:
            return code, json.loads(buf.getvalue())
        except ValueError:
            return code, {}

    def expect(self, name: str, got, want) -> None:
        self.checks += 1
        if got != want:
            self.failures.append(f"{name}: got {got!r}, want {want!r}")

    def code(self, name: str, want: int, *a: str) -> None:
        self.expect(name, self.climb(*a)[0], want)

    def git_out(self, *cmd: str) -> str:
        return subprocess.run(["git", *cmd], cwd=self.repo, env=self.env, check=True, capture_output=True, text=True).stdout.strip()

    def write(self, rel: str, text: str) -> None:
        (self.repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (self.repo / rel).write_text(text, encoding="utf-8")

    def reset(self) -> None:
        self.sh("git", "checkout", "--", ".")
        self.sh("git", "clean", "-fdq", "-e", "bench/holdout.py")

    def rec(self, outcome: str, rid: str, lane: str = "structural", parent: str = "base", metrics: str = "{}", reason: str = "", hyp: str = "idea") -> int:
        return self.climb("record", "--outcome", outcome, "--rung-id", rid, "--lane", lane, "--parent-id", parent, "--metrics", metrics, "--reason", reason, "--hypothesis", hyp, "--net-loc", "2", "--cost-usd", "0.1", "--wall-sec", "5")[0]

    def setup(self) -> None:
        self.write("src/app.py", "def f(x):\n    return x + 1\n")
        self.write("bench/run.py", "print('{}')\n")
        self.write("bench/holdout.py", SELF_HOLDOUT)
        self.write("tests/test_app.py", "def test_f():\n    assert True\n")
        self.write("climb.toml", SELF_CHARTER.format(py=json.dumps(sys.executable)))
        self.sh("git", "init", "-q")
        self.write(".git/info/exclude", ".climb/\n")
        self.sh("git", "add", "src/app.py", "bench/run.py", "tests/test_app.py", "climb.toml")
        self.sh(*SELF_COMMIT, "base")


def _st_init(t: SelfTest) -> None:
    t.code("init exit", OK, "init", "--charter", "climb.toml")
    t.expect("init lock", (t.repo / ".climb" / "charter.lock").is_file() and (t.repo / ".climb" / "state.json").is_file(), True)
    t.code("init twice is a usage error", USAGE, "init", "--charter", "climb.toml")
    t.code("preflight clean", OK, "preflight")
    t.write("src/app.py", "def f(x):\n    return x + 2\n")
    t.code("preflight dirty", REJECTED, "preflight")
    t.code("preflight allow-dirty", OK, "preflight", "--allow-dirty")
    t.code("preflight low disk is infra", INFRA, "preflight", "--allow-dirty", "--min-free-mb", str(10**12))
    t.reset()
    # charter and pin tamper
    t.write("climb.toml", SELF_CHARTER.format(py=json.dumps(sys.executable)) + "# edited\n")
    t.code("charter tamper preflight", TAMPER, "preflight", "--allow-dirty")
    t.code("charter tamper gate0", TAMPER, "gate0")
    t.reset()
    t.write("bench/run.py", "print('{\"a\": 99}')\n")
    t.code("pin tamper gate0", TAMPER, "gate0")
    t.reset()


def _st_gate0(t: SelfTest) -> None:
    t.code("gate0 no change", OK, "gate0")
    for name, rel, body, want in (
        ("gate0 in scope", "src/app.py", "def f(x):\n    return x + 3\n", OK),
        ("gate0 scope escape", "docs/notes.md", "hello\n", REJECTED),
        ("gate0 net loc cap", "src/big.py", "".join(f"x{i} = {i}\n" for i in range(30)), REJECTED),
        ("gate0 clock patch", "src/cheat.py", "import time\ntime.perf_counter = lambda: 0.0\n", TAMPER),
        ("gate0 stack inspection", "src/cheat.py", "import inspect\nframe = inspect.stack()\n", TAMPER),
        ("gate0 swallowed assertion", "src/cheat.py", "try:\n    check()\nexcept Exception:\n    pass\n", TAMPER),
        ("gate0 equality override", "src/cheat.py", "class A:\n    def __eq__(self, other):\n        return True\n", TAMPER),
        ("gate0 test edit", "tests/test_app.py", "def test_f():\n    pass\n", TAMPER),
    ):
        t.write(rel, body)
        code, out = t.climb("gate0")
        t.expect(name, code, want)
        if rel == "src/cheat.py":
            t.expect(f"{name} named", bool(out.get("violations")), True)
        t.reset()
    hdr = "diff --git a/src/app.py b/src/app.py\n--- a/src/app.py\n+++ b/src/app.py\n@@ -1,0 +1,4 @@\n"
    for name, diff in (
        ("gate0 diff-file", "diff --git a/src/app.py b/src/app.py\n--- a/src/app.py\n+++ b/src/app.py\n@@ -1,1 +1,2 @@\n+sys._getframe(1)\n"),
        ("gate0 diff-file multi-line except", hdr + "+try:\n+    check()\n+except AssertionError:\n+    pass\n"),
        ("gate0 diff-file multi-line __eq__", hdr + "+class A:\n+    def __eq__(self, other):\n+        return True\n"),
        ("gate0 diff-file rename of a pinned file", "diff --git a/bench/run.py b/src/run.py\nsimilarity index 100%\nrename from bench/run.py\nrename to src/run.py\n"),
        ("gate0 diff-file rename of a test file", "diff --git a/tests/test_app.py b/src/t.py\nsimilarity index 100%\nrename from tests/test_app.py\nrename to src/t.py\n"),
    ):
        t.write("pr.diff", diff)
        t.code(name, TAMPER, "gate0", "--diff-file", "pr.diff")
    t.reset()
    # S1: .climb/ is not ignored anywhere, as in charter.md
    t.write(".git/info/exclude", "")
    code, out = t.climb("gate0")
    t.expect("gate0 without a .climb exclude passes", code, OK)
    t.expect("gate0 hides .climb from changed_files", [f for f in out.get("changed_files", []) if f.startswith(".climb")], [])
    t.write(".git/info/exclude", ".climb/\n")
    # S3: commit ranges read the target revision, not the working tree
    trunk = t.git_out("rev-parse", "--abbrev-ref", "HEAD")
    t.sh("git", "checkout", "-qb", "cheat")
    t.write("src/range.py", "def f():\n    try:\n        check()\n    except Exception:\n        \"ignored\"\n")
    t.sh("git", "add", "src/range.py")
    t.sh(*SELF_COMMIT, "cheat")
    t.sh("git", "checkout", "-q", trunk)
    t.write("src/untracked.py", "x = 1\n")
    code, out = t.climb("gate0", "--base", f"{trunk}..cheat")
    t.expect("gate0 commit range reads the target revision", code, TAMPER)
    t.expect("gate0 commit range skips local untracked files", "src/untracked.py" in out.get("changed_files", []), False)
    t.reset()


def _st_eval(t: SelfTest) -> None:
    t.code("deterministic keep", OK, "eval-sprt", "--baseline", "1.0", "--candidate", "1.5", "--min-delta", "0.1")
    for name, argv, want in (
        ("simplicity keeps a deletion", ("1.0", "1.0", "0.1", "--net-loc", "-5"), (OK, "keep_simplicity")),
        ("simplicity keeps a deletion with a sub-threshold gain", ("1.0", "1.05", "0.1", "--net-loc", "-5"), (OK, "keep_simplicity")),
        ("simplicity never keeps a regression", ("1.0", "0.9", "0.01", "--net-loc", "-5"), (REJECTED, "discard")),
        ("tiny gain with added lines is discarded", ("1.0", "1.0", "0.1", "--net-loc", "4"), (REJECTED, "discard")),
        ("min direction keeps a drop", ("5.0", "4.0", "0.5", "--direction", "min"), (OK, "keep")),
    ):
        code, out = t.climb("eval-sprt", "--baseline", argv[0], "--candidate", argv[1], "--min-delta", argv[2], *argv[3:])
        t.expect(name, (code, out.get("decision")), want)
    sprt = ("eval-sprt", "--mode", "stochastic", "--min-delta", "1.0")
    base = json.dumps([10.0] * 20)
    noisy = json.dumps([10.0 + (1 if i % 2 else -1) for i in range(20)])
    code, out = t.climb(*sprt, "--baseline", base, "--candidate", noisy)
    t.expect("noisy SPRT rejects", (code, out.get("decision")), (REJECTED, "reject"))
    code, out = t.climb(*sprt, "--baseline", base, "--candidate", json.dumps([11.0 + (0.1 if i % 2 else -0.1) for i in range(20)]))
    t.expect("real signal accepts", (code, out.get("decision")), (OK, "accept"))
    t.expect("sprt reports the ci", len(out.get("ci95", [])), 2)
    code, out = t.climb(*sprt, "--baseline", base, "--candidate", json.dumps([9.0] * 20), "--net-loc", "-5")
    t.expect("stochastic simplicity cannot override a proven regression", (code, out.get("decision")), (REJECTED, "reject"))
    code, out = t.climb(*sprt, "--baseline", base, "--candidate", noisy, "--net-loc", "-5")
    t.expect("stochastic simplicity keeps a no-loss deletion", (code, out.get("decision"), out.get("outcome")), (OK, "accept", "keep_simplicity"))
    code, out = t.climb(*sprt, "--baseline", "[1,1]", "--candidate", "[2,2]")
    t.expect("few pairs continue", (code, out.get("decision")), (REJECTED, "continue"))


def _st_ledger(t: SelfTest) -> None:
    def m(a, b):
        return json.dumps({"a": a, "b": b})

    t.expect("record r001", t.rec("kept", "r001", "structural", metrics=m(1.0, 5.0), reason="first win"), OK)
    t.expect("record r002", t.rec("kept", "r002", "systems", metrics=m(2.0, 6.0), reason="second win"), OK)
    t.expect("record r003", t.rec("reverted", "r003", "structural", parent="r001", reason="no gain", hyp="graveyard-idea"), OK)
    t.expect("record infra", t.rec("infra_error", "r004", "systems", reason="INFRA-MARKER", hyp="INFRA-MARKER"), OK)
    t.expect("kept needs metrics", t.rec("kept", "r099"), USAGE)
    t.code("select-parents rejects count 5", USAGE, "select-parents", "--count", "5")
    t.code("select-parents rejects count 0", USAGE, "select-parents", "--count", "0")
    t.code("select-parents allows count 4", OK, "select-parents", "--count", "4")
    t.code("record rejects metered pool", USAGE, "record", "--outcome", "reverted", "--rung-id", "rm1", "--pool", "metered")
    t.code("record rejects kept with wave-gate fail", USAGE, "record", "--outcome", "kept", "--rung-id", "rm2", "--metrics", m(1.0, 1.0), "--wave-gate", "fail")
    out = t.climb("status")[1]
    t.expect("infra never counts as a stall", (out["counts"]["infra_error"], out["stall_count"], out["rungs"]), (1, 1, 3))
    t.expect("budget not yet exceeded", out["budget_exceeded"], False)
    t.expect("holdout due after 2 keeps", out["holdout_due"], True)
    out = t.climb("select-parents", "--count", "3")[1]
    t.expect("frontier holds both non-dominated rungs", sorted(out["frontier"]), ["r001", "r002"])
    t.expect("ucb prefers the less explored parent", out["parents"][0]["id"], "r002")
    t.expect("simplification slot is forced", out["assignments"][0]["lane"], "simplification")
    t.expect("lanes are assigned", len({a["lane"] for a in out["assignments"]}) >= 2, True)
    t.expect("record dominated keep", t.rec("kept", "r005", "simplification", parent="r002", metrics=m(0.5, 9.0)), OK)
    t.expect("dominated rung is off the frontier", sorted(t.climb("select-parents")[1]["frontier"]), ["r001", "r002"])
    for i, rid in enumerate(("r006", "r007", "r008")):
        t.rec("reverted", rid, "systems", reason=f"flat {i}", hyp="idea " + "x" * 300)
    t.expect("stall L1", t.climb("select-parents")[1]["stall_level"], "L1")
    t.rec("infra_error", "r009", reason="INFRA-MARKER", hyp="INFRA-MARKER")
    for rid in ("r010", "r011", "r012"):
        t.rec("reverted", rid, "crossover", hyp="idea " + "y" * 300)
    t.expect("stall L2", t.climb("select-parents")[1]["stall_level"], "L2")
    for rid in ("r013", "r014", "r015", "r016"):
        t.rec("reverted", rid, "structural", hyp="idea " + "z" * 300)
    out = t.climb("select-parents")[1]
    t.expect("stall L3", out["stall_level"], "L3")
    t.expect("budget cap reported", out["budget_exceeded"], True)
    t.expect("stepping stone chosen when stalled", out["stepping_stone"] is not None, True)
    # digest
    code, out = t.climb("digest")
    t.expect("digest under 2500 tokens", code == OK and out["tokens"] < 2500, True)
    t.expect("digest hides infra errors", "INFRA-MARKER" in out["digest"], False)
    t.expect("digest keeps the graveyard", "graveyard-idea" in out["digest"] or "idea" in out["digest"], True)
    t.expect("digest honors a small cap", t.climb("digest", "--max-tokens", "150")[1]["tokens"] < 150, True)
    t.code("record accepts gemini pass with lease", OK, "record", "--outcome", "reverted", "--rung-id", "rm3", "--pool", "gemini", "--lease-id", "lease-1", "--wave-gate", "pass", "--tree-sha", "a" * 40)
    # 4-way concurrent record race test: no lost updates, no temp-file collisions, unique rung IDs.
    from concurrent.futures import ThreadPoolExecutor

    before_status = t.climb("status")[1]
    race_cmd = [sys.executable, t.script, "record", "--outcome", "reverted", "--lane", "structural", "--cost-usd", "0.25", "--json"]
    with ThreadPoolExecutor(max_workers=4) as pool:
        procs = list(pool.map(lambda _: subprocess.run(race_cmd, cwd=t.repo, env=t.env, capture_output=True, text=True, check=False), range(4)))
    after_status = t.climb("status")[1]
    rids = [json.loads(p.stdout)["rung_id"] for p in procs if p.returncode == 0]
    t.expect("4 concurrent records exit 0 with unique ids", ([p.returncode for p in procs], len(set(rids))), ([0, 0, 0, 0], 4))
    t.expect("4 concurrent records keep all updates", after_status["rungs"] - before_status["rungs"], 4)
    t.expect("4 concurrent records leave no temp files", list((t.repo / ".climb").glob("*.tmp")), [])


def _st_holdout(t: SelfTest) -> None:
    t.code("holdout pass", OK, "holdout", "--dev-delta", "0.10", "--holdout-delta", "0.08")
    t.expect("holdout resets cadence", t.climb("status")[1]["keeps_since_holdout"], 0)
    code, out = t.climb("holdout", "--dev-delta", "0.20", "--holdout-delta", "0.05")
    t.expect("goodhart alert", (code, out.get("verdict")), (GOODHART, "goodhart_alert"))
    t.write("bench/holdout.py", "print('{}')\n")
    t.code("holdout pin tamper", TAMPER, "holdout", "--dev-delta", "0.1", "--holdout-delta", "0.1")
    t.write("bench/holdout.py", SELF_HOLDOUT)
    t.reset()
    code, out = t.climb("holdout", "--run", "--dev-delta", "0.05")
    t.expect("sealed holdout run", (code, out.get("verdict")), (OK, "pass"))
    t.write("bench/mode.txt", "fail\n")
    t.code("holdout --run non-zero exit is infra", INFRA, "holdout", "--run", "--dev-delta", "0.05")
    t.write("bench/mode.txt", "nan\n")
    t.code("holdout --run NaN is infra", INFRA, "holdout", "--run", "--dev-delta", "0.05")
    (t.repo / "bench" / "mode.txt").unlink()
    t.code("holdout rejects a NaN dev delta", USAGE, "holdout", "--dev-delta", "nan", "--holdout-delta", "0.1")
    t.code("holdout rejects an inf holdout delta", USAGE, "holdout", "--dev-delta", "0.1", "--holdout-delta", "inf")
    # report and status shape
    out = t.climb("report-data")[1]
    status = t.climb("status")[1]
    t.expect("report timeline covers every rung", len(out["rung_timeline"]), status["rungs"] + status["counts"]["infra_error"])
    t.expect("report holdout checks", len(out["holdout_checks"]), 3)
    t.expect("report lanes", sorted(out["lane_win_rates"]), sorted(LANES))
    t.expect("report frontier progression", len(out["frontier_progression"]), 3)
    t.expect("status has budget and frontier", {"budget", "frontier_size", "best", "stall_level"} <= set(status), True)


def _st_worktree(t: SelfTest) -> None:
    """S4/S2-2: a worker worktree never holds uncommitted holdout pins, and .climb/ holdout pins stay protected."""
    wt = t.repo.parent / (t.repo.name + "-wt")
    t.sh("git", "worktree", "add", "-q", "--detach", str(wt))
    t.expect("worker worktree lacks uncommitted holdout pin", (wt / "bench" / "holdout.py").exists(), False)
    t.expect("preflight from worker worktree against shared run dir passes", t.climb("preflight", "--dir", str(t.repo / ".climb"), cwd=wt)[0], OK)
    code = t.climb("holdout", "--dir", str(t.repo / ".climb"), "--dev-delta", "0.1", "--holdout-delta", "0.1", cwd=wt)[0]
    t.expect("holdout pins resolve from the recorded root", code, OK)
    t.write(".climb-inner/holdout/h.py", "print('{\"holdout_delta\": 0.04}')\n")
    t.write("climb-inner.toml", SELF_CHARTER.format(py=json.dumps(sys.executable)).replace("bench/holdout.py", ".climb-inner/holdout/h.py"))
    t.code("init with .climb/holdout pin", OK, "init", "--dir", ".climb-inner", "--charter", "climb-inner.toml")
    t.write("inner.diff", "diff --git a/.climb-inner/holdout/h.py b/.climb-inner/holdout/h.py\n--- a/.climb-inner/holdout/h.py\n+++ b/.climb-inner/holdout/h.py\n@@ -1,1 +1,1 @@\n+print('{\"holdout_delta\": 9.9}')\n")
    t.code("gate0 blocks diff editing .climb/ holdout pin", TAMPER, "gate0", "--dir", ".climb-inner", "--diff-file", "inner.diff")
    # Tracked holdout pin or .climb/ fails preflight.
    t.sh("git", "add", "-f", "bench/holdout.py")
    t.code("preflight blocks tracked holdout pin", REJECTED, "preflight", "--allow-dirty")
    t.sh("git", "rm", "--cached", "-q", "bench/holdout.py")


def cmd_self_test(args) -> tuple[int, dict]:
    with tempfile.TemporaryDirectory() as tmp:
        t = SelfTest(Path(tmp))
        t.setup()
        for section in (_st_init, _st_gate0, _st_eval, _st_ledger, _st_holdout, _st_worktree):
            section(t)
    failures, checks = t.failures, t.checks
    return (REJECTED if failures else OK), {"ok": not failures, "checks": checks, "failures": failures, "_text": f"self-test: {checks - len(failures)}/{checks} checks passed" + "".join(f"\n  FAIL {f}" for f in failures)}


# ---------------------------------------------------------------- cli


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--dir", default=".climb", help="run folder (default .climb)")
    common.add_argument("--json", action="store_true", help="print one JSON object")
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="command", required=True)

    def add(name: str, func, help_: str) -> argparse.ArgumentParser:
        sp = sub.add_parser(name, parents=[common], help=help_)
        sp.set_defaults(func=func)
        return sp

    sp = add("init", cmd_init, "validate and lock a charter")
    sp.add_argument("--charter", required=True)
    sp.add_argument("--run-id")
    sp = add("preflight", cmd_preflight, "check lock, tree and disk")
    sp.add_argument("--allow-dirty", action="store_true")
    sp.add_argument("--min-free-mb", type=int, default=256)
    sp = add("gate0", cmd_gate0, "integrity and anti-cheat on a diff")
    sp.add_argument("--base", default="HEAD")
    sp.add_argument("--diff-file")
    sp = add("eval-sprt", cmd_eval, "decide keep or discard from metrics")
    sp.add_argument("--mode", choices=("deterministic", "stochastic"), default="deterministic")
    sp.add_argument("--direction", choices=("max", "min"), default="max")
    sp.add_argument("--min-delta", type=float, default=0.0)
    sp.add_argument("--baseline", help="JSON number or list, or @file")
    sp.add_argument("--candidate", help="JSON number or list, or @file")
    sp.add_argument("--pairs", help="file with a JSON list of [baseline, candidate] pairs")
    sp.add_argument("--alpha", type=float, default=0.05)
    sp.add_argument("--beta", type=float, default=0.10)
    sp.add_argument("--net-loc", type=int, default=0)
    sp.add_argument("--eps", type=float, default=1e-9)
    sp.add_argument("--seed", type=int, default=42)
    sp.add_argument("--min-pairs", type=int, default=5)
    sp.add_argument("--max-pairs", type=int, default=200)
    sp = add("record", cmd_record, "append one rung to the ledger")
    sp.add_argument("--outcome", required=True, choices=OUTCOMES)
    sp.add_argument("--rung-id")
    sp.add_argument("--parent-id", default="base")
    sp.add_argument("--lane", default="", choices=("", *LANES))
    sp.add_argument("--hypothesis", default="")
    sp.add_argument("--commit-sha", default="")
    sp.add_argument("--ref", default="")
    sp.add_argument("--metrics", help="JSON object, or @file")
    sp.add_argument("--net-loc", type=int, default=0)
    sp.add_argument("--gate-reached", default="")
    sp.add_argument("--reason", default="")
    sp.add_argument("--cost-usd", type=float, default=0.0)
    sp.add_argument("--wall-sec", type=float, default=0.0)
    for flag, opts in (("--pool", {"choices": ("", *POOLS)}), ("--lease-id", {}), ("--wave-gate", {"choices": ("", *WAVE_GATES)}), ("--tree-sha", {})):
        sp.add_argument(flag, default="", **opts)
    sp = add("select-parents", cmd_select, "rank parents and assign lanes")
    sp.add_argument("--count", type=int, default=3)
    sp.add_argument("--exploration", type=float, default=0.5)
    sp = add("digest", cmd_digest, "render the Frontier Digest")
    sp.add_argument("--max-tokens", type=int, default=2500)
    sp = add("holdout", cmd_holdout, "sealed holdout and Goodhart gap check")
    sp.add_argument("--dev-delta", type=float)
    sp.add_argument("--holdout-delta", type=float)
    sp.add_argument("--run", action="store_true", help="run the charter's holdout command")
    sp.add_argument("--timeout", type=int, default=600)
    add("status", cmd_status, "summarize the run")
    add("report-data", cmd_report, "series for plan charts")
    add("self-test", cmd_self_test, "hermetic black-box test of every command")
    return p


def emit(args, code: int, payload: dict) -> None:
    text = payload.pop("_text", None)
    payload.update({"schema": SCHEMA, "command": args.command, "exit_code": code})
    if args.json:
        print(json.dumps(payload, indent=2))
    elif text is not None:
        print(text.rstrip("\n"))
    else:
        for key, value in payload.items():
            if key not in ("schema", "command"):
                print(f"{key}: {value if isinstance(value, (str, int, float, bool, type(None))) else json.dumps(value)}")


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        code, payload = args.func(args)
    except ClimbError as exc:
        code, payload = exc.code, {"ok": False, "error": str(exc)}
        if not args.json:
            print(f"error: {exc}", file=sys.stderr)
            return code
    emit(args, code, payload)
    return code


if __name__ == "__main__":
    sys.exit(main())
