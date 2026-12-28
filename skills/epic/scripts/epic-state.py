#!/usr/bin/env python3
"""Mechanical epic wave and scope state (`jstack.epic/1`). Stdlib only.

  epic-state.py init --goal TEXT [--plan-url URL] [--epic-id ID] [--force]
  epic-state.py add-wave --wave ID
  epic-state.py add-task --wave ID --task ID --title TEXT --glob GLOB [--glob GLOB ...]
                         [--issue URL] [--brief-file PATH] [--max-brief-tokens 2500]
  epic-state.py checkpoint --wave ID --task ID [--status S] [--worker ID] [--branch B]
                           [--pr URL] [--head-sha SHA] [--proof-head-sha SHA]
                           [--review-verdict APPROVE|SKIP_LOW_RISK|CHANGES|PENDING] [--merged-sha SHA]
                           [--lease-id ID] [--wave-gate pass|fail|skip] [--gate-tree-sha SHA]
  epic-state.py check-ready --wave ID [--task ID]
  epic-state.py status [--json]
  epic-state.py self-test

Every subcommand but `self-test` takes `--state PATH` (default `.epic/state.json`).
Tasks in one wave must own disjoint file globs. `check-ready` is the pre-merge gate:
disjoint globs, a head SHA, proof on that same head, and an APPROVE or SKIP_LOW_RISK verdict.

Exit codes: 0 ok, 1 refused or not ready, 2 usage error.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import io
import json
import os
import re
import sys
import tempfile
from datetime import UTC, datetime
from functools import cache
from pathlib import Path

SCHEMA = "jstack.epic/1"
DEFAULT_STATE = ".epic/state.json"
STATUSES = ("pending", "running", "merged", "blocked")
VERDICTS = ("APPROVE", "SKIP_LOW_RISK", "CHANGES", "PENDING")
WAVE_GATES = ("pass", "fail", "skip")
READY_VERDICTS = frozenset({"APPROVE", "SKIP_LOW_RISK"})
SHA = re.compile(r"^[0-9a-f]{7,64}$")
ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


class Refused(Exception):
    """A request the state must not accept. Exit 1."""


# ---- Globs ------------------------------------------------------------------


def normalize_glob(raw: str) -> str:
    glob = raw.strip().replace("\\", "/")
    if not glob or glob.startswith("/") or re.match(r"^[A-Za-z]:", glob):
        raise Refused(f"glob {raw!r} must be a non-empty relative path")
    parts = [p for p in glob.split("/") if p not in ("", ".")]
    if ".." in parts:
        raise Refused(f"glob {raw!r} must not contain '..'")
    if not parts:
        raise Refused(f"glob {raw!r} is empty")
    return "/".join(parts)


@cache
def _segments_overlap(s: str, t: str) -> bool:
    """True when one name can match both segment patterns (`*`, `?` and literals)."""

    @cache
    def go(i: int, j: int) -> bool:
        if i == len(s) and j == len(t):
            return True
        if i < len(s) and s[i] == "*" and (go(i + 1, j) or (j < len(t) and go(i, j + 1))):
            return True
        if j < len(t) and t[j] == "*" and (go(i, j + 1) or (i < len(s) and go(i + 1, j))):
            return True
        if i < len(s) and j < len(t) and "*" not in (s[i], t[j]):
            return (s[i] == t[j] or "?" in (s[i], t[j])) and go(i + 1, j + 1)
        return False

    return go(0, 0)


def _paths_overlap(a: tuple[str, ...], b: tuple[str, ...]) -> bool:
    @cache
    def go(i: int, j: int) -> bool:
        if i == len(a) and j == len(b):
            return True
        stars = False
        if i < len(a) and a[i] == "**":
            stars = True
            if go(i + 1, j) or (j < len(b) and go(i, j + 1)):
                return True
        if j < len(b) and b[j] == "**":
            stars = True
            if go(i, j + 1) or (i < len(a) and go(i + 1, j)):
                return True
        if stars or i >= len(a) or j >= len(b):
            return False
        return _segments_overlap(a[i], b[j]) and go(i + 1, j + 1)

    return go(0, 0)


def globs_overlap(a: str, b: str) -> bool:
    """True when some path can match both globs. A plain name may also be a directory."""

    def forms(glob: str) -> list[tuple[str, ...]]:
        parts = tuple(glob.split("/"))
        out = [parts]
        if not re.search(r"[*?]", parts[-1]):
            out.append((*parts, "**"))
        return out

    return any(_paths_overlap(x, y) for x in forms(a) for y in forms(b))


def conflicts(globs: list[str], others: dict[str, dict]) -> list[str]:
    return [
        f"task {tid}: {mine!r} overlaps {theirs!r}"
        for tid, task in others.items()
        for mine in globs
        for theirs in task["globs"]
        if globs_overlap(mine, theirs)
    ]


# ---- State ------------------------------------------------------------------


def load(path: Path) -> dict:
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise Refused(f"no state at {path}; run init first") from None
    except (OSError, ValueError) as exc:
        raise Refused(f"cannot read state {path}: {exc}") from None
    if not isinstance(state, dict) or state.get("schema") != SCHEMA:
        raise Refused(f"{path} is not a {SCHEMA} state file")
    return state


def save(path: Path, state: dict) -> None:
    """Atomic write: temp file in the same directory, then os.replace. Mode 0600."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(state, handle, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def need_id(kind: str, value: str) -> str:
    if not ID.match(value):
        raise Refused(f"{kind} id {value!r} must match {ID.pattern}")
    return value


def need_wave(state: dict, wave: str) -> dict:
    if wave not in state["waves"]:
        raise Refused(f"unknown wave {wave!r}")
    return state["waves"][wave]


def need_task(state: dict, wave: str, task: str) -> dict:
    tasks = need_wave(state, wave)["tasks"]
    if task not in tasks:
        raise Refused(f"unknown task {task!r} in wave {wave!r}")
    return tasks[task]


# ---- Commands ---------------------------------------------------------------


@contextlib.contextmanager
def locked(path: Path):
    """Acquire an exclusive sidecar flock around state load/save mutations."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def cmd_init(args: argparse.Namespace) -> int:
    path = Path(args.state)
    with locked(path):
        if path.exists() and not args.force:
            raise Refused(f"{path} exists; pass --force to replace it")
        epic_id = need_id("epic", args.epic_id or "epic-" + hashlib.sha256(args.goal.encode()).hexdigest()[:8])
        save(path, {
            "schema": SCHEMA, "epic_id": epic_id, "goal": args.goal, "plan_url": args.plan_url or "",
            "created_at": datetime.now(UTC).isoformat(timespec="seconds"), "waves": {},
        })
    print(f"init {epic_id} -> {path}")
    return 0


def cmd_add_wave(args: argparse.Namespace) -> int:
    path = Path(args.state)
    with locked(path):
        state = load(path)
        wave = need_id("wave", args.wave)
        if wave in state["waves"]:
            raise Refused(f"wave {wave!r} already exists")
        state["waves"][wave] = {"tasks": {}}
        save(path, state)
    print(f"added wave {wave}")
    return 0


def cmd_add_task(args: argparse.Namespace) -> int:
    path = Path(args.state)
    with locked(path):
        state = load(path)
        tasks = need_wave(state, args.wave)["tasks"]
        task_id = need_id("task", args.task)
        if task_id in tasks:
            raise Refused(f"task {task_id!r} already exists in wave {args.wave!r}")
        globs = [normalize_glob(g) for g in args.glob]
        clash = conflicts(globs, tasks)
        if clash:
            raise Refused("globs overlap another task in the wave: " + "; ".join(clash))
        tokens = 0
        if args.brief_file:
            try:
                text = Path(args.brief_file).read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as exc:
                raise Refused(f"cannot read brief {args.brief_file}: {exc}") from None
            tokens = (len(text) + 3) // 4
            if tokens >= args.max_brief_tokens:
                raise Refused(f"brief is ~{tokens} tokens; the cap is {args.max_brief_tokens}. Trim it.")
        tasks[task_id] = {
            "title": args.title, "globs": sorted(set(globs)), "issue": args.issue or "", "brief_tokens": tokens,
            "status": "pending", "worker": "", "branch": "", "pr": "", "head_sha": "", "proof_head_sha": "",
            "review_verdict": "PENDING", "merged_sha": "", "lease_id": "", "wave_gate": "", "gate_tree_sha": "",
        }
        save(path, state)
    print(f"added task {args.wave}/{task_id}")
    return 0


CHECKPOINT_FIELDS = (
    "status", "worker", "branch", "pr", "head_sha", "proof_head_sha",
    "review_verdict", "merged_sha", "lease_id", "wave_gate", "gate_tree_sha",
)


def cmd_checkpoint(args: argparse.Namespace) -> int:
    path = Path(args.state)
    with locked(path):
        state = load(path)
        task = need_task(state, args.wave, args.task)
        for field in CHECKPOINT_FIELDS:
            value = getattr(args, field)
            if value is None:
                continue
            if field.endswith("sha") and value and not SHA.match(value):
                raise Refused(f"--{field.replace('_', '-')} {value!r} is not a hex SHA")
            if field == "head_sha" and value != task["head_sha"]:
                if args.review_verdict is None:
                    task["review_verdict"] = "PENDING"  # a new head voids the earlier verdict
                if args.wave_gate is None:
                    task["wave_gate"] = ""
                if args.gate_tree_sha is None:
                    task["gate_tree_sha"] = ""
            task[field] = value
        save(path, state)
    print(f"checkpoint {args.wave}/{args.task}: {task['status']} verdict={task['review_verdict']}")
    return 0


def readiness(state: dict, wave: str, only: str | None) -> list[str]:
    tasks = need_wave(state, wave)["tasks"]
    if only is not None:
        need_task(state, wave, only)
    problems = []
    if not tasks:
        problems.append(f"wave {wave} has no tasks")
    ids = list(tasks)
    for index, first in enumerate(ids):
        for second in ids[index + 1 :]:
            problems += [f"{first} and {c}" for c in conflicts(tasks[first]["globs"], {second: tasks[second]})]
    for tid in [only] if only else ids:
        task = tasks[tid]
        if task.get("status") == "blocked":
            problems.append(f"{tid}: status is blocked")
        if not task["head_sha"]:
            problems.append(f"{tid}: no head_sha")
        elif task["proof_head_sha"] != task["head_sha"]:
            problems.append(f"{tid}: proof head {task['proof_head_sha'] or 'unset'} is not head {task['head_sha']}")
        if task["review_verdict"] not in READY_VERDICTS:
            problems.append(f"{tid}: review verdict is {task['review_verdict']}, not APPROVE or SKIP_LOW_RISK")
        if task.get("wave_gate") == "fail":
            problems.append(f"{tid}: wave_gate is fail")
    return problems


def cmd_check_ready(args: argparse.Namespace) -> int:
    problems = readiness(load(Path(args.state)), args.wave, args.task)
    if problems:
        print(f"not ready: wave {args.wave}", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 1
    print(f"ready: wave {args.wave}" + (f" task {args.task}" if args.task else ""))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    state = load(Path(args.state))
    if args.json:
        print(json.dumps(state, indent=2, sort_keys=True))
        return 0
    print(f"{state['epic_id']}: {state['goal']}")
    for wave, body in state["waves"].items():
        print(f"wave {wave}: {len(body['tasks'])} task(s)")
        for tid, task in body["tasks"].items():
            print(f"  {tid} [{task['status']}] {task['review_verdict']} {task['pr'] or '-'} {task['title']}")
    return 0


# ---- CLI --------------------------------------------------------------------


def parser() -> argparse.ArgumentParser:
    top = argparse.ArgumentParser(description="Epic wave and scope state.")
    sub = top.add_subparsers(dest="cmd", required=True)

    def add(name: str, func, *, state: bool = True) -> argparse.ArgumentParser:
        p = sub.add_parser(name)
        p.set_defaults(func=func)
        if state:
            p.add_argument("--state", default=DEFAULT_STATE)
        return p

    p = add("init", cmd_init)
    p.add_argument("--goal", required=True)
    p.add_argument("--plan-url")
    p.add_argument("--epic-id")
    p.add_argument("--force", action="store_true")
    p = add("add-wave", cmd_add_wave)
    p.add_argument("--wave", required=True)
    p = add("add-task", cmd_add_task)
    p.add_argument("--wave", required=True)
    p.add_argument("--task", required=True)
    p.add_argument("--title", required=True)
    p.add_argument("--glob", action="append", required=True)
    p.add_argument("--issue")
    p.add_argument("--brief-file")
    p.add_argument("--max-brief-tokens", type=int, default=2500)
    p = add("checkpoint", cmd_checkpoint)
    p.add_argument("--wave", required=True)
    p.add_argument("--task", required=True)
    p.add_argument("--status", choices=STATUSES)
    p.add_argument("--worker")
    p.add_argument("--branch")
    p.add_argument("--pr")
    p.add_argument("--head-sha")
    p.add_argument("--proof-head-sha")
    p.add_argument("--review-verdict", choices=VERDICTS)
    p.add_argument("--merged-sha")
    p.add_argument("--lease-id")
    p.add_argument("--wave-gate", choices=WAVE_GATES)
    p.add_argument("--gate-tree-sha")
    p = add("check-ready", cmd_check_ready)
    p.add_argument("--wave", required=True)
    p.add_argument("--task")
    p = add("status", cmd_status)
    p.add_argument("--json", action="store_true")
    add("self-test", lambda _args: self_test(), state=False)
    return top


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        return args.func(args)
    except Refused as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1


# ---- Self-test --------------------------------------------------------------


def _gate_cases(run, expect, base: tuple[str, ...]) -> None:
    def gate(label: str, want: int, needle: str = "") -> None:
        code, text = run("check-ready", *base, "--wave", "w1", "--task", "a")
        expect(label, code, want, text, needle)

    def mark(*fields: str) -> int:
        return run("checkpoint", *base, "--wave", "w1", "--task", "a", *fields)[0]

    expect("not ready", *run("check-ready", *base, "--wave", "w1")[:1], 1)
    gate("task not ready", 1, "no head_sha")
    sha = "a" * 40
    expect("checkpoint", mark("--status", "running", "--head-sha", sha, "--proof-head-sha", "b" * 40, "--review-verdict", "APPROVE"), 0)
    gate("stale proof", 1, "is not head")
    mark("--proof-head-sha", sha)
    gate("task ready", 0)
    mark("--review-verdict", "CHANGES")
    gate("verdict gate", 1, "not APPROVE")
    mark("--review-verdict", "SKIP_LOW_RISK")
    gate("low-risk skip ready", 0)
    mark("--head-sha", "d" * 40, "--proof-head-sha", "d" * 40)
    gate("new head voids skip verdict", 1, "PENDING")
    mark("--review-verdict", "APPROVE")
    mark("--head-sha", "c" * 40, "--proof-head-sha", "c" * 40)
    gate("new head voids verdict", 1, "PENDING")
    mark("--review-verdict", "APPROVE", "--status", "blocked")
    gate("blocked task", 1, "blocked")
    mark("--status", "running", "--lease-id", "lease-1", "--wave-gate", "fail", "--gate-tree-sha", "e" * 40)
    gate("wave_gate fail blocks ready", 1, "wave_gate is fail")
    mark("--wave-gate", "skip")
    gate("wave_gate skip ready", 0)
    mark("--wave-gate", "pass", "--gate-tree-sha", "e" * 40)
    gate("wave_gate pass ready", 0)
    mark("--head-sha", "f" * 40, "--proof-head-sha", "f" * 40, "--review-verdict", "APPROVE")
    st_after = json.loads(run("status", *base, "--json")[1])["waves"]["w1"]["tasks"]["a"]
    expect("new head voids wave_gate and tree sha", int(st_after["wave_gate"] == "" and st_after["gate_tree_sha"] == ""), 1)
    mark("--head-sha", "1" * 40, "--proof-head-sha", "1" * 40, "--review-verdict", "APPROVE", "--wave-gate", "pass", "--gate-tree-sha", "2" * 40)
    st_kept = json.loads(run("status", *base, "--json")[1])["waves"]["w1"]["tasks"]["a"]
    expect("explicit wave_gate with new head kept", int(st_kept["wave_gate"] == "pass" and st_kept["gate_tree_sha"] == "2" * 40 and st_kept["lease_id"] == "lease-1"), 1)
    expect("bad gate tree sha", *run("checkpoint", *base, "--wave", "w1", "--task", "a", "--gate-tree-sha", "zz")[:1], 1)
    expect("bad sha", *run("checkpoint", *base, "--wave", "w1", "--task", "a", "--head-sha", "zz")[:1], 1)
    expect("unknown task", *run("checkpoint", *base, "--wave", "w1", "--task", "nope")[:1], 1)


def self_test() -> int:
    failures: list[str] = []

    def run(*argv: str) -> tuple[int, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(list(argv))
        return code, out.getvalue() + err.getvalue()

    def expect(label: str, got: int, want: int, text: str = "", needle: str = "") -> None:
        if got != want or needle not in text:
            failures.append(f"{label}: exit {got} (want {want}), output {text.strip()!r}")

    with tempfile.TemporaryDirectory() as tmp:
        state = str(Path(tmp) / ".epic" / "state.json")
        base = ("--state", state)
        task = lambda wave, tid, *globs, extra=(): run(  # noqa: E731
            "add-task", *base, "--wave", wave, "--task", tid, "--title", tid,
            *[x for g in globs for x in ("--glob", g)], *extra)

        code, text = run("init", *base, "--goal", "demo", "--epic-id", "e1")
        expect("init", code, 0, text)
        code, text = run("init", *base, "--goal", "demo")
        expect("init again", code, 1, text, "--force")
        if oct(os.stat(state).st_mode & 0o777) != "0o600":
            failures.append("state mode is not 0600")
        expect("wave", *run("add-wave", *base, "--wave", "w1")[:1], 0)
        expect("task a", *task("w1", "a", "./skills/epic/**")[:1], 0)
        expect("task b disjoint", *task("w1", "b", "hooks/*.py", "docs/x.md")[:1], 0)
        for label, globs in {
            "exact": ("skills/epic/**",), "prefix": ("skills/epic/SKILL.md",), "dir": ("skills",),
            "wildcard": ("hooks/pre-*.py",), "doublestar": ("**/*.py",), "star-md": ("docs/*.md",),
        }.items():
            code, text = task("w1", "x-" + label, *globs)
            expect("overlap " + label, code, 1, text, "overlaps")
        code, text = task("w1", "c", "skills/epic/*", "skills/other/*.md")
        expect("overlap names task", code, 1, text, "task a")
        for label, globs in {"abs": ("/etc/x",), "dotdot": ("a/../b",), "empty": (" ",)}.items():
            expect("reject " + label, *task("w1", "y-" + label, *globs)[:1], 1)
        expect("wildcard vs globstar", *task("w1", "d", "skills/epic/*", "skills/other/*.md")[:1], 1)
        expect("different wave ok", *run("add-wave", *base, "--wave", "w2")[:1], 0)
        expect("same globs in other wave", *task("w2", "a", "skills/epic/**")[:1], 0)
        expect("duplicate task", *task("w1", "a", "zzz/**")[:1], 1)

        brief = Path(tmp) / "brief.md"
        brief.write_text("x" * 4000)
        expect("brief fits", *task("w1", "e", "e/**", extra=("--brief-file", str(brief)))[:1], 0)
        brief.write_text("x" * 10000)
        code, text = task("w1", "f", "f/**", extra=("--brief-file", str(brief)))
        expect("brief too big", code, 1, text, "cap")

        _gate_cases(run, expect, base)

        code, text = run("status", *base)
        expect("status", code, 0, text, "wave w1")
        expect("status json", *run("status", *base, "--json")[:1], 0)
        if not globs_overlap("a/**/b", "a/b") or globs_overlap("a/*", "a/b/c"):
            failures.append("globstar or single-star semantics are wrong")
        import subprocess
        from concurrent.futures import ThreadPoolExecutor

        script = str(Path(__file__).resolve())

        def add_concurrent(idx: int) -> int:
            cmd = [sys.executable, script, "add-task", *base, "--wave", "w2", "--task", f"c{idx}", "--title", f"c{idx}", "--glob", f"c{idx}/**"]
            return subprocess.run(cmd, capture_output=True, check=False).returncode

        with ThreadPoolExecutor(max_workers=6) as pool:
            rc_conc = list(pool.map(add_concurrent, range(6)))
        st_w2 = json.loads(run("status", *base, "--json")[1])["waves"]["w2"]["tasks"]
        if rc_conc != [0] * 6 or len(st_w2) != 7:
            failures.append(f"concurrent flock add-task lost updates: rc={rc_conc}, len={len(st_w2)}")
        if sorted(p.name for p in Path(state).parent.iterdir()) != ["state.json", "state.json.lock"]:
            failures.append("unexpected files left behind")
    for failure in failures:
        print("FAIL " + failure, file=sys.stderr)
    print("epic-state self-test: " + ("FAIL" if failures else "ok"))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
