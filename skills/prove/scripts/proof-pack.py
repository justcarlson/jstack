#!/usr/bin/env python3
"""Build and verify a mechanical proof packet. Stdlib only.

A packet is `<dir>/pack.json` (default dir: .proof) plus logs under `<dir>/logs/`.
Every record carries the git HEAD it was made at, so a packet goes stale when
the branch moves. Secrets are redacted before anything is stored.

Commands:
  init     start a packet for a task and required level (L0-L4); --guard marks
           a packet that ships a new check, so verify needs a passing replay
  run      run one command, record argv, exit code, timing, HEAD and a log hash;
           --expect-fail succeeds only if the command exits non-zero (red-first)
  replay   run a check against a past commit: git archive the commit into a temp
           folder, copy --overlay paths from the working tree, run the command
           there. Succeeds only if it exits non-zero. No .git in the copy, so a
           check that needs history cannot replay; that fails loudly.
  note     record a test justification and/or a review-growth justification
  baseline record the pre-review non-test diff against --base (run once, before review)
  attach   record an artifact file (size, sha256, surface, level)
  block    record a blocked surface; refused until the rig's lanes are exhausted
  mutation plant a bug in a file (--find OLD --replace NEW), run a check that must
           fail, restore the exact bytes always, then run it again to pass
  verify   re-check every record against disk and HEAD; --markdown for a PR;
           --check-test-bar BASE also checks the added test lines in BASE...HEAD;
           with a baseline it reports review churn, and --max-review-churn N
           fails when churn passes N without a review-growth justification.
           A pass stamps verified_head_sha and verified_tree_hash (tracked files
           against HEAD, minus .proof/) for the Stop hook; a fail clears them.
           --markdown adds a 10-block app/tests/docs diff bar against --base
  self-test  prove the stamps, the Stop hook, mutation and the diff bar offline

Exit codes: 0 ok, 1 verify failed, 2 usage or state error, 3 redaction gate
refused an artifact, 4 block refused as unexhausted. `run` returns the exit code
of the command it ran.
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
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

SCHEMA = "jstack.proof/1"
LEVELS = ("L0", "L1", "L2", "L3", "L4")
# Captures of these surfaces can show credentials, codes or private windows.
GATED_SURFACES = frozenset({"auth", "native_gui", "vnc", "desktop"})
# Blockers an agent must never work around: stop and ask the user.
GATE_CLASSES = ("captcha", "anti-bot", "2fa", "access-denied", "approval")
BLOCK_CLASSES = ("physical", "other", *GATE_CLASSES)
SURFACE_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
REDACTED = "[REDACTED]"

# Test bar (see references/test-bar.md). Heuristics over added diff lines.
TEST_LOC_LIMIT = 40
DEFAULT_REVIEW_CHURN_WARN = 15
TEST_PATH = re.compile(r"(^|/)(tests?|__tests__|spec)/|(^|/)test_[^/]*$|[._-](test|spec)\.[A-Za-z0-9]+$")
DOC_PATH = re.compile(r"(^|/)docs?/|\.(md|mdx|rst|txt)$|(^|/)(README|CHANGELOG|LICENSE)[^/]*$", re.IGNORECASE)
MIX_GLYPHS = (("app", "█"), ("tests", "▓"), ("docs", "░"))
SKIP_DIRS = frozenset({".git", ".proof", "__pycache__", "node_modules", ".venv", "venv", "dist", "build", ".pytest_cache"})
# A finding id such as S1, F2, CX-1 or R2-1; bare numbers do not count.
FINDING_TOKEN = re.compile(r"\b[A-Za-z]{1,3}-?\d{1,4}(?:[.-]\d{1,3})?\b")
MINIMUM_FLOOR = re.compile(r"--minimum(?:[ =]+|\s*[\"']\s*,\s*[\"'])(\d+)")
# A read of the repo's own files: the receiver of read_text, or the argument of readFileSync,
# is a module-level constant, a repo-root name, or a source path.
_ANCHOR = r"(?:\b(?:ROOT|REPO|REPO_ROOT)\b|__file__|__dirname|process\.cwd\(\)|[\"'](?:\.?/)?(?:skills|src|lib|scripts|\.github)/)"
SOURCE_READ = re.compile(rf"\b[A-Z][A-Z0-9_]{{1,}}\.read_text\(|{_ANCHOR}[^\n]*?\.read_text\(|\breadFileSync\([^)\n]*{_ANCHOR}")

TOKEN_PATTERNS = [
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{16,}"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{12,}"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{6,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)"),
]
URL_USERINFO = re.compile(r"(://)[^/\s@]+@")
BEARER = re.compile(r"(?i)\bbearer\s+[^\s\"']+")
KEY_VALUE = re.compile(
    r"""(?i)(["']?)\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|authorization))\b\1(\s*[:=]\s*)(?:(["'])(?:\\.|(?!\4).)*\4|([^\s"',;&}\]]+))"""
)
# Keep public packets free of the machine's identity.
HOME_PATH = re.compile(r"/(?:home|Users)/[A-Za-z0-9._-]+")
TAILNET = re.compile(r"\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net\b", re.IGNORECASE)
CGNAT = re.compile(r"(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\d)")
ENV_SECRET = re.compile(
    r"(?i)^([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY|COOKIE)[A-Za-z0-9_]*)=(.*)$"
)
SECRET_WORDS = frozenset(
    {"token", "password", "passwd", "pass", "secret", "apikey", "authorization", "cookie", "bearer", "credential", "credentials", "auth"}
)


def redact_text(text: str) -> str:
    for pattern in TOKEN_PATTERNS:
        text = pattern.sub(REDACTED, text)
    text = URL_USERINFO.sub(rf"\1{REDACTED}@", text)
    text = BEARER.sub(f"Bearer {REDACTED}", text)
    text = KEY_VALUE.sub(
        lambda m: f"{m.group(1)}{m.group(2)}{m.group(1)}{m.group(3)}{m.group(4) or ''}{REDACTED}{m.group(4) or ''}",
        text,
    )
    text = HOME_PATH.sub("~", text)
    text = TAILNET.sub("<tailnet-host>", text)
    return CGNAT.sub("<cgnat-ip>", text)


def secret_flag(flag: str) -> bool:
    parts = set(re.split(r"[-_]+", flag.lstrip("-").lower()))
    return bool(
        parts & SECRET_WORDS
        or {"api", "key"} <= parts
        or {"private", "key"} <= parts
    )


def redact_argv(argv: list[str]) -> list[str]:
    out: list[str] = []
    hide_next = False
    for arg in argv:
        if hide_next and not arg.startswith("-"):
            out.append(REDACTED)
            hide_next = False
            continue
        hide_next = False
        pair = re.match(r"^(--?[A-Za-z0-9_-]+)=(.*)$", arg, re.DOTALL)
        if pair and secret_flag(pair.group(1)):
            out.append(f"{pair.group(1)}={REDACTED}")
            continue
        if arg.startswith("-") and secret_flag(arg):
            out.append(redact_text(arg))
            hide_next = True
            continue
        env = ENV_SECRET.match(arg)
        if env:
            out.append(f"{env.group(1)}={REDACTED}")
            continue
        out.append(redact_text(arg))
    return out


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def git_head(repo: Path, override: str | None) -> str | None:
    if override:
        return override
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=repo, capture_output=True, text=True, timeout=10, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return None
    sha = proc.stdout.strip()
    return sha if proc.returncode == 0 and re.fullmatch(r"[0-9a-f]{40,64}", sha) else None


# Unstaged and staged edits both count: `diff HEAD` hides an index that differs from HEAD while the file matches it.
TREE_GIT_ARGS = (
    ("diff", "HEAD", "--binary", "--no-ext-diff", "--no-color", "--no-renames"),
    ("diff", "--cached", "HEAD", "--binary", "--no-ext-diff", "--no-color", "--no-renames"),
)


def tracked_tree_hash(repo: Path) -> str | None:
    """SHA-256 of tracked changes against HEAD, staged or not, minus .proof/. None when git cannot say.

    hooks/stop-proof-guard.py computes the same digest. Untracked files never count.
    """
    env = {**os.environ, "GIT_OPTIONAL_LOCKS": "0"}
    try:
        top = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=repo, capture_output=True, text=True, timeout=10, check=False, env=env)
        if top.returncode != 0:
            return None
        digest = hashlib.sha256()
        for args in (*TREE_GIT_ARGS, ("status", "--porcelain", "--untracked-files=no")):
            proc = subprocess.run(
                ["git", "-C", top.stdout.strip(), *args, "--", ":/", ":(top,exclude).proof"],
                capture_output=True, timeout=30, check=False, env=env,
            )
            if proc.returncode != 0:
                return None
            digest.update(args[0].encode() + b"\0" + proc.stdout + b"\0")
    except (OSError, subprocess.SubprocessError):
        return None
    return digest.hexdigest()


def detect_visibility(repo: Path) -> str:
    """public, private or unknown. Unknown is treated as public by the redaction gate."""
    try:
        proc = subprocess.run(
            ["gh", "repo", "view", "--json", "isPrivate", "--jq", ".isPrivate"],
            cwd=repo,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    answer = proc.stdout.strip()
    if proc.returncode == 0 and answer in ("true", "false"):
        return "private" if answer == "true" else "public"
    return "unknown"


def default_rig(env: dict[str, str] | None = None) -> Path:
    env = dict(os.environ if env is None else env)
    base = env.get("XDG_CONFIG_HOME") or str(Path(env.get("HOME") or Path.home()) / ".config")
    return Path(base) / "jstack" / "rig.json"


def rig_lanes(rig_path: Path | None, surface: str) -> list[str]:
    """Lanes the rig configures for a surface. Empty when there is no rig or no lane."""
    path = rig_path or default_rig()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        tools = data["lanes"][surface]
    except (OSError, ValueError, KeyError, TypeError):
        return []
    return [t for t in tools if isinstance(t, str)] if isinstance(tools, list) else []


def clear_verified(data: dict) -> None:
    """New or changed evidence is not covered by the last passing verify; the Stop hook needs a fresh one."""
    data.pop("verified_head_sha", None)
    data.pop("verified_tree_hash", None)


class Pack:
    def __init__(self, directory: Path) -> None:
        self.dir = directory
        self.file = directory / "pack.json"
        self.data: dict = {}

    def load(self) -> dict:
        try:
            self.data = json.loads(self.file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise SystemExit(f"error: no readable packet at {self.file}; run init first") from None
        if not isinstance(self.data, dict) or self.data.get("schema") != SCHEMA:
            raise SystemExit(f"error: {self.file} is not a {SCHEMA} packet")
        return self.data

    def save(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".pack.", suffix=".tmp", dir=self.dir)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(self.data, fh, indent=2, sort_keys=True)
                fh.write("\n")
            os.replace(tmp, self.file)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise

    @contextlib.contextmanager
    def lock(self) -> Iterator[None]:
        """Serialize packet read-modify-write mutations across processes."""
        self.dir.mkdir(parents=True, exist_ok=True)
        with (self.dir / ".pack.lock").open("a+") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    @contextlib.contextmanager
    def verify_lock(self) -> Iterator[None]:
        """Serialize concurrent verify invocations without failing on each other."""
        self.dir.mkdir(parents=True, exist_ok=True)
        with (self.dir / ".verify.lock").open("a+") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    @contextlib.contextmanager
    def exec_lock(self, exclusive: bool = False) -> Iterator[None]:
        """Coordinate active runs/replays (LOCK_SH) against mutations and verify (LOCK_EX)."""
        self.dir.mkdir(parents=True, exist_ok=True)
        mode = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        with (self.dir / ".exec.lock").open("a+") as fh:
            fcntl.flock(fh.fileno(), mode)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    @contextlib.contextmanager
    def try_exec_lock(self) -> Iterator[None]:
        """Acquire exclusive execution lock without blocking; raises BlockingIOError if busy."""
        self.dir.mkdir(parents=True, exist_ok=True)
        with (self.dir / ".exec.lock").open("a+") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    @contextlib.contextmanager
    def label_lock(self, label: str) -> Iterator[None]:
        """Reject overlapping concurrent runs that share the same step label."""
        self.dir.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256(label.encode("utf-8")).hexdigest()[:12]
        with (self.dir / f".label-{digest}.lock").open("a+") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

    def next_number(self, prefix: str, key: str) -> int:
        max_n = len(self.data.get(key, []))
        for rec in self.data.get(key, []):
            match = re.fullmatch(rf"{re.escape(prefix)}(\d+)", str(rec.get("id", "")))
            if match:
                max_n = max(max_n, int(match.group(1)))
        return max_n + 1

    def next_id(self, prefix: str, key: str) -> str:
        return f"{prefix}{self.next_number(prefix, key)}"

    def rel(self, path: Path) -> str:
        return os.path.relpath(path.resolve(), self.dir.resolve().parent)

    def resolve(self, rel: str) -> Path:
        return (self.dir.resolve().parent / rel).resolve()


def cmd_init(args: argparse.Namespace, pack: Pack) -> int:
    with pack.lock():
        if pack.file.exists() and not args.force:
            print(f"error: {pack.file} exists; pass --force to start over", file=sys.stderr)
            return 2
        visibility = args.visibility if args.visibility != "auto" else detect_visibility(args.repo)
        pack.data = {
            "schema": SCHEMA,
            "generation": uuid.uuid4().hex,
            "task": redact_text(args.task),
            "created": now(),
            "head_sha": git_head(args.repo, args.head),
            "required_level": args.level,
            "visibility": visibility,
            "steps": [],
            "artifacts": [],
            "blocks": [],
        }
        if args.test_justification:
            pack.data["test_justification"] = redact_text(args.test_justification)
        if args.guard:
            pack.data["guard"] = True
            pack.data["replays"] = []
        pack.save()
    print(f"packet started: {pack.file} (level {args.level}, repo {visibility}, head {short(pack.data['head_sha'])})")
    return 0


def cmd_note(args: argparse.Namespace, pack: Pack) -> int:
    growth = args.review_growth_justification
    if not (args.test_justification or growth):
        print("error: note needs --test-justification or --review-growth-justification", file=sys.stderr)
        return 2
    if growth and not FINDING_TOKEN.search(growth):
        print("error: --review-growth-justification must cite the finding ids it answers, such as S1 or CX-1", file=sys.stderr)
        return 2
    with pack.lock():
        data = pack.load()
        if args.test_justification:
            data["test_justification"] = redact_text(args.test_justification)
        if growth:
            data["review_growth_justification"] = redact_text(growth)
        pack.save()
    print("justification recorded")
    return 0


# Review churn: non-test code added or rewritten after review began. Lines are compared as
# (path, text) multisets, so a rebase moves nothing and an in-place +20/-20 rewrite counts 20.


def git_out(repo: Path, *args: str, env: dict[str, str] | None = None) -> str:
    try:
        proc = subprocess.run(["git", *args], cwd=repo, env=env, capture_output=True, text=True, timeout=120, check=False)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError(f"git {args[0]} could not run") from None
    if proc.returncode != 0:
        raise RuntimeError(f"git {args[0]} failed: {(proc.stderr.strip().splitlines() or ['unknown error'])[-1]}")
    return proc.stdout


def counted(path: str) -> bool:
    return bool(path) and not TEST_PATH.search(path) and not SKIP_DIRS.intersection(Path(path).parts)


def snapshot_tree(repo: Path, pack_dir: Path) -> str:
    """A tree object of the working tree, built in a temporary index so .git/index never changes."""
    top = Path(git_out(repo, "rev-parse", "--show-toplevel").strip())
    skip = [f":(top,exclude,glob)**/{name}/**" for name in sorted(SKIP_DIRS)]
    with contextlib.suppress(ValueError):  # the packet may live outside the checkout
        rel = pack_dir.resolve().relative_to(top.resolve())
        ignored = subprocess.run(["git", "check-ignore", "-q", "--", rel.as_posix()], cwd=top, check=False).returncode == 0
        if not SKIP_DIRS.intersection(rel.parts) and not ignored:
            skip.append(f":(top,exclude){rel.as_posix()}")
    with tempfile.TemporaryDirectory(prefix="proof-index-") as tmp:
        env = {**os.environ, "GIT_INDEX_FILE": str(Path(tmp) / "index")}
        git_out(top, "read-tree", "HEAD", env=env)
        git_out(top, "add", "-A", "--", ":/", *skip, env=env)
        return git_out(top, "write-tree", env=env).strip()


def hunk_lines(diff: str) -> Iterator[tuple[bool, str, str]]:
    """(added, path, text) for each +/- line of a unified diff; added lines carry the new path."""
    old_path = new_path = ""
    in_hunk = False
    for line in diff.splitlines():
        if line.startswith("diff --git "):
            in_hunk, old_path, new_path = False, "", ""
        elif line.startswith("@@ "):
            in_hunk = True
        elif not in_hunk:
            # File headers. Only here may a line start with --- or +++.
            if line.startswith("--- "):
                old_path = "" if line == "--- /dev/null" else line[4:].removeprefix("a/")
            elif line.startswith("+++ "):
                new_path = "" if line == "+++ /dev/null" else line[4:].removeprefix("b/")
        elif line[:1] in ("+", "-"):
            added = line[0] == "+"
            yield added, new_path if added else old_path, line[1:]


def diff_lines(repo: Path, old: str, new: str) -> tuple[Counter, Counter]:
    """(added, removed) as Counters of (path, line) over non-test text files in `git diff old new`."""
    out = git_out(repo, "-c", "core.quotepath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", old, new)
    added: Counter = Counter()
    removed: Counter = Counter()
    for is_add, path, text in hunk_lines(out):
        if counted(path):
            (added if is_add else removed)[path, text] += 1
    return added, removed


def per_file(added: Counter, removed: Counter) -> dict[str, list[int]]:
    files: dict[str, list[int]] = {}
    for (path, _), n in added.items():
        files.setdefault(path, [0, 0])[0] += n
    for (path, _), n in removed.items():
        files.setdefault(path, [0, 0])[1] += n
    return dict(sorted(files.items()))


def cmd_baseline(args: argparse.Namespace, pack: Pack) -> int:
    with pack.lock():
        data = pack.load()
        if data.get("review_baseline") and not args.force:
            print("error: a review baseline exists; pass --force to replace it", file=sys.stderr)
            return 2
        try:
            merge_base = git_out(args.repo, "merge-base", "HEAD", args.base).strip()
            tree = snapshot_tree(args.repo, pack.dir)
            added, removed = diff_lines(args.repo, merge_base, tree)
        except RuntimeError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        plus, minus = sum(added.values()), sum(removed.values())
        data["review_baseline"] = {
            "base_ref": args.base,
            "merge_base": merge_base,
            "head_sha": git_head(args.repo, args.head),
            "tree": tree,
            "non_test_additions": plus,
            "non_test_deletions": minus,
            "non_test_churn": plus + minus,
            "files": per_file(added, removed),
            "recorded": now(),
        }
        pack.save()
    print(f"review baseline recorded: +{plus}/-{minus} non-test lines against {args.base} ({short(merge_base)})")
    return 0


def review_churn(repo: Path, pack_dir: Path, baseline: dict) -> dict:
    """Current non-test stats against the baseline snapshot. Raises RuntimeError when git cannot say."""
    base_add, base_del = diff_lines(repo, baseline["merge_base"], baseline["tree"])
    merge_base = git_out(repo, "merge-base", "HEAD", baseline["base_ref"]).strip()
    cur_add, cur_del = diff_lines(repo, merge_base, snapshot_tree(repo, pack_dir))
    return {
        "base_add": sum(base_add.values()),
        "base_del": sum(base_del.values()),
        "add": sum(cur_add.values()),
        "del": sum(cur_del.values()),
        "churn": sum((cur_add - base_add).values()) + sum((cur_del - base_del).values()),
    }


def review_line(review: dict) -> str:
    if "error" in review:
        return f"unavailable ({review['error']})"
    da, dd = review["add"] - review["base_add"], review["del"] - review["base_del"]
    delta = f"{'+' if da >= 0 else '-'}{abs(da)}/{'-' if dd >= 0 else '+'}{abs(dd)}"
    return (
        f"baseline +{review['base_add']}/-{review['base_del']} -> current +{review['add']}/-{review['del']} "
        f"(delta {delta}, review churn {review['churn']} LOC)"
    )


def test_bar_failures(repo: Path, base: str, justification: str | None) -> list[str]:
    """Failures from the added test lines in `git diff base...HEAD`. Fails closed."""
    try:
        proc = subprocess.run(
            ["git", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", f"{base}...HEAD"],
            cwd=repo, capture_output=True, text=True, timeout=60, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return [f"test bar: could not run git diff against {base}"]
    if proc.returncode != 0:
        detail = (proc.stderr.strip().splitlines() or ["unknown error"])[-1]
        return [f"test bar: git diff {base}...HEAD failed: {detail}"]
    failures: list[str] = []
    net = 0
    for added, path, text in hunk_lines(proc.stdout):
        is_test = bool(TEST_PATH.search(path))
        if is_test:
            net += 1 if added else -1
        if not added:
            continue
        failures.extend(
            f"test bar: {path}: --minimum {match.group(1)} count floor; delete the floor"
            for match in MINIMUM_FLOOR.finditer(text)
            if int(match.group(1)) > 1
        )
        if is_test and SOURCE_READ.search(text):
            failures.append(f"test bar: {path}: reads a repo source file to grep it: {text.strip()[:80]}")
    if net > TEST_LOC_LIMIT and not (justification or "").strip():
        failures.append(
            f"test bar: net +{net} test lines (over {TEST_LOC_LIMIT}) with no test justification; "
            "run proof-pack.py note --test-justification \"<invariant>\""
        )
    return failures


def capture(argv: list[str], cwd: Path | None, timeout: int) -> tuple[dict, str]:
    """Run argv outside the packet lock and return its common record fields and redacted text."""
    started = now()
    t0 = time.monotonic()
    timed_out = False
    error = None
    try:
        proc = subprocess.run(argv, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout, check=False)
        code, raw = proc.returncode, proc.stdout
    except subprocess.TimeoutExpired as exc:
        code, raw, timed_out = 124, exc.stdout or b"", True
    except OSError as exc:
        code, raw, error = 127, b"", exc.__class__.__name__
    text = redact_text(raw.decode("utf-8", errors="replace"))
    rec = {
        "argv": redact_argv(argv),
        "exit_code": code,
        "started": started,
        "finished": now(),
        "duration_s": round(time.monotonic() - t0, 2),
        "timed_out": timed_out,
    }
    if error:
        rec["error"] = error
    return rec, text


def log_path_for(pack: Pack, log_name: str) -> Path:
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", log_name).strip(".-")[:44] or "step"
    return pack.dir / "logs" / f"{stem}.log"


def stage_output(pack: Pack, text: str) -> Path:
    """Write a command log to a unique temp file in pack.dir for an atomic move later."""
    pack.dir.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".tmp-{os.getpid()}-", suffix=".log", dir=pack.dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    return Path(tmp)


def commit_log(pack: Pack, tmp: Path, log_path: Path) -> dict:
    """Atomically move a staged log to its final path and return its record fields."""
    log_path.parent.mkdir(parents=True, exist_ok=True)
    os.replace(tmp, log_path)
    return {
        "log": pack.rel(log_path),
        "log_sha256": sha256_file(log_path),
        "output_bytes": log_path.stat().st_size,
    }


def max_log_number(logs_dir: Path, prefix: str) -> int:
    max_n = 0
    if logs_dir.is_dir():
        pattern = re.compile(rf"^{re.escape(prefix)}(\d+)-")
        for item in logs_dir.iterdir():
            match = pattern.match(item.name)
            if match:
                max_n = max(max_n, int(match.group(1)))
    return max_n


def next_log_target(pack: Pack, data: dict, key: str, id_prefix: str, log_prefix: str, suffix: str) -> tuple[int, Path]:
    """Allocate a sequential record id and a log path that no record or existing file uses."""
    max_n = max(pack.next_number(id_prefix, key) - 1, max_log_number(pack.dir / "logs", log_prefix))
    seq = max_n + 1
    while True:
        log_path = log_path_for(pack, f"{log_prefix}{seq:03d}-{suffix}")
        in_use = any(rec.get("log") == pack.rel(log_path) for rec in data.get(key, []))
        if not log_path.exists() and not in_use:
            return seq, log_path
        seq += 1


def execute(pack: Pack, argv: list[str], cwd: Path | None, timeout: int, log_name: str, head: str | None) -> tuple[dict, str]:
    """Run argv, write its redacted log, and return the common record fields and the log text."""
    rec, text = capture(argv, cwd, timeout)
    rec["head_sha"] = head
    tmp = stage_output(pack, text)
    try:
        rec.update(commit_log(pack, tmp, log_path_for(pack, log_name)))
    except BaseException:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise
    return rec, text


def failed_for_real(rec: dict) -> bool:
    """A non-zero exit that is not a timeout, a missing command (126, 127) or a missing git history."""
    return rec.get("exit_code") not in (0, None, 126, 127) and not rec.get("timed_out") and not rec.get("error") and not rec.get("needs_git")


def command_argv(raw: list[str], name: str) -> list[str] | None:
    argv = raw[1:] if raw and raw[0] == "--" else list(raw)
    if not argv:
        print(f"error: {name} needs a command after --", file=sys.stderr)
        return None
    return argv


def begin_generation(pack: Pack) -> str:
    """Read current packet generation and clear any stale verified stamp under the pack lock."""
    with pack.lock():
        data = pack.load()
        generation = data.get("generation", "")
        if "verified_head_sha" in data or "verified_tree_hash" in data:
            clear_verified(data)
            pack.save()
    return generation


def cmd_run(args: argparse.Namespace, pack: Pack) -> int:
    if not pack.file.exists():
        pack.load()
    argv = command_argv(args.cmd, "run")
    if argv is None:
        return 2
    if args.label:
        label = args.label
    else:
        base = re.sub(r"[^A-Za-z0-9._-]+", "-", Path(argv[0]).name)[:32] or "step"
        resolved_cwd = str((args.cwd or Path.cwd()).resolve())
        sig = hashlib.sha256(json.dumps({"cwd": resolved_cwd, "argv": argv}, sort_keys=True).encode()).hexdigest()[:8]
        label = f"{base}-{sig}"
    with pack.exec_lock(exclusive=False):
        try:
            label_guard = pack.label_lock(label)
            label_guard.__enter__()
        except BlockingIOError:
            print(f"error: another run with label {label!r} is already in progress; pass distinct --label values", file=sys.stderr)
            return 2
        try:
            generation = begin_generation(pack)
            head = git_head(args.repo, args.head)
            rec, text = capture(argv, args.cwd, args.timeout)
            rec["head_sha"] = head
            tmp = stage_output(pack, text)
            try:
                with pack.lock():
                    data = pack.load()
                    if data.get("generation", "") != generation:
                        print("error: packet was re-initialized while run was in progress; discarding stale result", file=sys.stderr)
                        return 1
                    seq, log_path = next_log_target(pack, data, "steps", "s", "", label)
                    rec.update(commit_log(pack, tmp, log_path))
                    tmp = None
                    step = {"id": f"s{seq}", "label": label, "level": args.level, **rec, "allow_empty": bool(args.allow_empty)}
                    if args.expect_fail:
                        step["expect_fail"] = True
                    data.setdefault("steps", []).append(step)
                    if head and not args.expect_fail:
                        data["head_sha"] = head
                    clear_verified(pack.data)
                    pack.save()
            finally:
                if tmp is not None:
                    with contextlib.suppress(OSError):
                        tmp.unlink()
        finally:
            label_guard.__exit__(None, None, None)
    head, code = step["head_sha"], step["exit_code"]
    # --expect-fail wants a real failure: a timeout or a missing command is not one.
    reproduced = bool(args.expect_fail) and failed_for_real(step)
    sys.stdout.write(text)
    note = " (expected failure reproduced)" if reproduced else ""
    print(f"[proof-pack] {step['id']} {label}: exit {code}{note}, {step['output_bytes']} bytes logged", file=sys.stderr)
    if args.expect_fail:
        if reproduced:
            return 0
        return code if code != 0 else 1
    return code


NEEDS_GIT = re.compile(r"not a git repository", re.IGNORECASE)


def overlay_path(repo: Path, rel: str) -> Path | None:
    """A working-tree file under the repo, or None when the path is absolute, escapes or is not a file."""
    top = repo.resolve()
    path = (top / rel).resolve()
    return path if not Path(rel).is_absolute() and top in path.parents and path.is_file() else None


def in_repo(repo: Path, arg: str) -> bool:
    try:
        return overlay_path(repo, arg) is not None
    except (OSError, ValueError):
        return False


def replay_in_tree(
    repo: Path, commit: str, overlay_paths: list[str], argv: list[str], timeout: int
) -> tuple[dict[str, str], dict, str] | None:
    """Extract commit, copy and hash overlays under the exec lock, and run argv."""
    with tempfile.TemporaryDirectory(prefix="proof-replay-") as tmp:
        tar, tree = Path(tmp) / "tree.tar", Path(tmp) / "tree"
        try:
            git_out(repo, "archive", "--format=tar", "-o", str(tar), commit)
        except RuntimeError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return None
        with tarfile.open(tar) as archive:
            archive.extractall(tree, filter="data")
        overlays: dict[str, str] = {}
        for rel in overlay_paths:
            dest = tree / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(repo / rel, dest)
            overlays[rel] = sha256_file(dest)
        paths = [a.partition("::")[0] for a in argv[1:] if not a.startswith("-")]
        missing = [p for p in paths if in_repo(repo, p) and not (tree / p).exists()]
        if missing:
            print(f"error: {short(commit)} lacks {', '.join(missing)}; pass each as --overlay so the check runs", file=sys.stderr)
            return None
        rec, text = capture(argv, tree, timeout)
    return overlays, rec, text


def cmd_replay(args: argparse.Namespace, pack: Pack) -> int:
    if not pack.file.exists():
        pack.load()
    argv = command_argv(args.cmd, "replay")
    if argv is None:
        return 2
    overlay_paths: list[str] = []
    for rel in args.overlay or []:
        if overlay_path(args.repo, rel) is None:
            print(f"error: --overlay {rel} must be a file inside the repo", file=sys.stderr)
            return 2
        overlay_paths.append(Path(rel).as_posix())
    try:
        commit = git_out(args.repo, "rev-parse", "--verify", f"{args.commit}^{{commit}}").strip()
    except RuntimeError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    if args.label:
        label = args.label
    else:
        sig = hashlib.sha256(
            json.dumps({"commit": commit, "argv": argv, "overlays": sorted(overlay_paths)}, sort_keys=True).encode()
        ).hexdigest()[:8]
        label = f"replay-{commit[:12]}-{sig}"
    with pack.exec_lock(exclusive=False):
        try:
            label_guard = pack.label_lock(f"replay:{label}")
            label_guard.__enter__()
        except BlockingIOError:
            print(f"error: another replay with label {label!r} is already in progress; pass distinct --label values", file=sys.stderr)
            return 2
        try:
            generation = begin_generation(pack)
            head = git_head(args.repo, args.head)
            ran = replay_in_tree(args.repo, commit, overlay_paths, argv, args.timeout)
            if ran is None:
                return 2
            overlays, rec, text = ran
            rec["head_sha"] = head
            if NEEDS_GIT.search(text):
                rec["needs_git"] = True
            tmp_log = stage_output(pack, text)
            try:
                with pack.lock():
                    data = pack.load()
                    if data.get("generation", "") != generation:
                        print("error: packet was re-initialized while replay was in progress; discarding stale result", file=sys.stderr)
                        return 1
                    seq, log_path = next_log_target(pack, data, "replays", "r", "r", label)
                    rec.update(commit_log(pack, tmp_log, log_path))
                    tmp_log = None
                    rec = {"id": f"r{seq}", "kind": "replay", "label": label, "commit": commit, "overlays": overlays, **rec}
                    data.setdefault("replays", []).append(rec)
                    clear_verified(pack.data)
                    pack.save()
            finally:
                if tmp_log is not None:
                    with contextlib.suppress(OSError):
                        tmp_log.unlink()
        finally:
            label_guard.__exit__(None, None, None)
    sys.stdout.write(text)
    if rec.get("needs_git"):
        print("error: the check needs git history, which a replay copy does not have; it cannot replay", file=sys.stderr)
    ok = failed_for_real(rec)
    print(f"[proof-pack] {rec['id']} replay at {short(commit)}: exit {rec['exit_code']}{' (past failure reproduced)' if ok else ''}", file=sys.stderr)
    return 0 if ok else (rec["exit_code"] or 1)


def cmd_mutation(args: argparse.Namespace, pack: Pack) -> int:
    """Plant a bug, prove the check goes red, restore the exact bytes, prove it goes green."""
    if not pack.file.exists():
        pack.load()
    with pack.exec_lock(exclusive=True), pack.lock():
        data = pack.load()
        argv = command_argv(args.cmd, "mutation")
        if argv is None:
            return 2
        target = (args.repo / args.file).resolve()
        top = args.repo.resolve()
        if top not in target.parents or not target.is_file():
            print(f"error: --file {args.file} must be a file inside the repo", file=sys.stderr)
            return 2
        old, new = args.find.encode(), args.replace.encode()
        original = target.read_bytes()
        if not old or old == new or old not in original:
            print(f"error: --find must occur in {args.file} and differ from --replace", file=sys.stderr)
            return 2
        if "verified_head_sha" in data or "verified_tree_hash" in data:
            clear_verified(data)
            pack.save()
        rel = target.relative_to(top).as_posix()
        label = args.label or f"{Path(rel).name}-planted-bug"
        data.setdefault("mutations", [])
        seq = pack.next_number("m", "mutations")
        head = git_head(args.repo, args.head)
        st = target.stat()
        # Mtimes only move forward, so caches and incremental builders (.pyc, make, cargo) rebuild on the
        # planted run and again on the restored run, and no artifact built in between looks newer than the source.
        planted_ns = max(time.time_ns(), st.st_mtime_ns + 2_000_000_000)
        try:
            target.write_bytes(original.replace(old, new, 1))
            os.utime(target, ns=(st.st_atime_ns, planted_ns))
            red, red_text = execute(pack, argv, args.repo, args.timeout, f"m{seq:03d}-planted-{label}", head)
        finally:
            target.write_bytes(original)
            os.utime(target, ns=(st.st_atime_ns, max(time.time_ns(), planted_ns + 2_000_000_000)))
        green, green_text = execute(pack, argv, args.repo, args.timeout, f"m{seq:03d}-restored-{label}", head)
        ok = failed_for_real(red) and green["exit_code"] == 0 and not green.get("timed_out") and not green.get("error")
        data["mutations"].append(
            {
                "id": f"m{seq}",
                "label": label,
                "file": rel,
                "head_sha": head,
                "argv": red["argv"],
                "planted_exit_code": red["exit_code"],
                "planted_timed_out": bool(red.get("timed_out")),
                "restored_exit_code": green["exit_code"],
                "restored_timed_out": bool(green.get("timed_out")),
                **{f"{which}_error": rec["error"] for which, rec in (("planted", red), ("restored", green)) if rec.get("error")},
                "planted_log": red["log"],
                "planted_log_sha256": red["log_sha256"],
                "restored_log": green["log"],
                "restored_log_sha256": green["log_sha256"],
                "ok": ok,
                "added": now(),
            }
        )
        clear_verified(pack.data)
        pack.save()
    sys.stdout.write(red_text + green_text)
    print(f"[proof-pack] m{seq} {label}: planted exit {red['exit_code']}, restored exit {green['exit_code']}, {'ok' if ok else 'FAILED'}", file=sys.stderr)
    if not failed_for_real(red):
        print("error: the check did not fail on the planted bug, so it proves nothing about that code", file=sys.stderr)
        return 1
    return green["exit_code"] or (0 if ok else 1)


def cmd_attach(args: argparse.Namespace, pack: Pack) -> int:
    if not SURFACE_RE.fullmatch(args.surface):
        print(f"error: invalid surface {args.surface!r}; use lowercase letters, digits, hyphens or underscores", file=sys.stderr)
        return 2
    with pack.lock():
        data = pack.load()
        path = Path(args.path)
        if not path.is_file():
            print(f"error: {path.name} is not a file", file=sys.stderr)
            return 2
        size = path.stat().st_size
        if size == 0:
            print(f"error: {path.name} is empty", file=sys.stderr)
            return 2
        if args.surface in GATED_SURFACES and data.get("visibility") != "private" and not args.redacted:
            print(
                f"refused: {args.surface} captures can show credentials or private windows, and this repo is "
                f"{data.get('visibility', 'unknown')}. Redact the file, then attach with --redacted.",
                file=sys.stderr,
            )
            return 3
        seq = int(data.get("seq", 0)) + 1
        data["seq"] = seq
        art = {
            "id": pack.next_id("a", "artifacts"),
            "seq": seq,
            "path": pack.rel(path),
            "sha256": sha256_file(path),
            "bytes": size,
            "surface": args.surface,
            "level": args.level,
            "kind": args.kind,
            "redacted": bool(args.redacted),
            "head_sha": git_head(args.repo, args.head),
            "added": now(),
        }
        if args.note:
            art["note"] = redact_text(args.note)
        data["artifacts"].append(art)
        clear_verified(pack.data)
        pack.save()
    print(f"attached {art['id']}: {path.name} ({size} bytes, sha256 {art['sha256'][:12]}, {args.surface} {args.level})")
    return 0


def exhaustion_gaps(surface: str, tried: dict[str, str], lanes: list[str]) -> list[str]:
    """Reasons a block is not yet exhausted. Empty means every lane was tried with evidence."""
    gaps = [f"lane {lane} not tried" for lane in lanes if not tried.get(lane)]
    if not lanes and len(tried) < 2:
        gaps.append("no rig lanes for this surface; log at least two distinct methods tried")
    return gaps


def cmd_block(args: argparse.Namespace, pack: Pack) -> int:
    if not SURFACE_RE.fullmatch(args.surface):
        print(f"error: invalid surface {args.surface!r}; use lowercase letters, digits, hyphens or underscores", file=sys.stderr)
        return 2
    with pack.lock():
        data = pack.load()
        tried: dict[str, str] = {}
        for item in args.tried or []:
            lane, sep, evidence = item.partition("=")
            if not sep or not lane.strip() or not evidence.strip():
                print("error: --tried must look like LANE=EVIDENCE", file=sys.stderr)
                return 2
            tried[lane.strip()] = redact_text(evidence.strip())
        gate = args.cls in GATE_CLASSES
        if args.human_only and args.cls != "physical" and not gate:
            print("error: --human-only is for physical blockers (touch, biometrics, presence)", file=sys.stderr)
            return 2
        lanes = rig_lanes(args.rig, args.surface)
        if not gate:
            gaps = exhaustion_gaps(args.surface, tried, lanes)
            if gaps:
                for gap in gaps:
                    print(f"refused: {gap}", file=sys.stderr)
                print("refused: exhaust every configured lane before blocking", file=sys.stderr)
                return 4
        seq = int(data.get("seq", 0)) + 1
        data["seq"] = seq
        block = {
            "id": pack.next_id("b", "blocks"),
            "seq": seq,
            "surface": args.surface,
            "class": args.cls,
            "reason": redact_text(args.reason),
            "tried": tried,
            "human_only": bool(args.human_only or gate),
            "escalate": False if gate else None,
            "head_sha": git_head(args.repo, args.head),
            "added": now(),
        }
        data["blocks"].append(block)
        clear_verified(pack.data)
        pack.save()
    print(f"blocked {block['id']}: {args.surface} ({args.cls}); stop and ask the user" if gate else f"blocked {block['id']}: {args.surface} ({args.cls})")
    return 0


def short(sha: str | None) -> str:
    return sha[:7] if sha else "none"


def is_ancestor(repo: Path, older: str | None, head: str | None) -> bool:
    if not older or not head:
        return False
    if older == head:
        return True
    try:
        proc = subprocess.run(
            ["git", "merge-base", "--is-ancestor", older, head], cwd=repo, capture_output=True, timeout=10, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0


def level_index(level: str) -> int:
    return LEVELS.index(level)


def order_key(rec: dict) -> tuple[int, str]:
    return (int(rec.get("seq", 0)), str(rec.get("added", "")))


def step_problems(pack: Pack, step: dict) -> list[str]:
    problems: list[str] = []
    if step.get("expect_fail"):
        if not failed_for_real(step):
            problems.append(f"step {step['id']} ({step['label']}): expected a failure but exit was {step.get('exit_code')}")
    elif step.get("exit_code") != 0:
        problems.append(f"step {step['id']} ({step['label']}) exited {step.get('exit_code')}")
    log = pack.resolve(step.get("log", ""))
    if not log.is_file():
        problems.append(f"step {step['id']}: log is missing")
    elif sha256_file(log) != step.get("log_sha256"):
        problems.append(f"step {step['id']}: log hash mismatch")
    elif step.get("output_bytes", 0) == 0 and not step.get("allow_empty"):
        problems.append(f"step {step['id']} ({step['label']}): empty output; add --allow-empty if expected")
    return problems


def artifact_problems(pack: Pack, art: dict) -> list[str]:
    problems: list[str] = []
    path = pack.resolve(art.get("path", ""))
    if not path.is_file():
        problems.append(f"artifact {art['id']}: file is missing")
    elif path.stat().st_size == 0:
        problems.append(f"artifact {art['id']}: file is empty")
    elif sha256_file(path) != art.get("sha256"):
        problems.append(f"artifact {art['id']}: sha256 mismatch")
    if art.get("surface") in GATED_SURFACES and pack.data.get("visibility") != "private" and not art.get("redacted"):
        problems.append(f"artifact {art['id']}: unredacted {art['surface']} capture on a non-private repo")
    return problems


@dataclass
class Audit:
    """One verify pass: failures in record order, evidence rows, and the highest level reached."""

    pack: Pack
    args: argparse.Namespace
    head: str | None
    failures: list[str] = field(default_factory=list)
    rows: list[dict] = field(default_factory=list)
    reached: int = -1

    def stale(self, kind: str, rec: dict) -> bool:
        if rec.get("head_sha") == self.head:
            return False
        self.failures.append(f"stale {kind} {rec.get('id')}: recorded at {short(rec.get('head_sha'))}, HEAD is {short(self.head)}")
        return True

    def accept(self, problems: list[str]) -> bool:
        self.failures += problems
        return not problems

    def reach(self, level: object) -> None:
        if level in LEVELS:
            self.reached = max(self.reached, level_index(str(level)))

    def steps(self) -> None:
        # The last step with a label replaces earlier ones.
        effective = {step.get("label", step.get("id")): step for step in self.pack.data.get("steps", [])}
        for step in effective.values():
            ok = self.accept(step_problems(self.pack, step))
            # A red-first repro runs before the fix commit, so its head may be an ancestor of HEAD.
            # That older repro is kept as evidence but does not count toward the level reached.
            older_repro = bool(step.get("expect_fail")) and step.get("head_sha") != self.head and is_ancestor(
                self.args.repo, step.get("head_sha"), self.head
            )
            if not older_repro and self.stale("step", step):
                ok = False
            if ok and not older_repro:
                self.reach(step.get("level"))
            expected = " (expected fail)" if step.get("expect_fail") else ""
            self.rows.append(
                {
                    "id": step["id"],
                    "level": step.get("level"),
                    "what": " ".join(step.get("argv", [])),
                    "result": f"exit {step.get('exit_code')}{expected}, {step.get('output_bytes', 0)} B, log sha256 {str(step.get('log_sha256', ''))[:12]}",
                    "ok": ok,
                }
            )

    def replays(self) -> None:
        """A replay must fail for real at a strict ancestor of HEAD, with its overlays unchanged on disk."""
        good = []
        # The last replay with a label replaces earlier ones, as for steps.
        for rec in {r.get("label", r.get("id")): r for r in self.pack.data.get("replays", [])}.values():
            problems = []
            if not failed_for_real(rec):
                problems.append(f"replay {rec['id']}: the check did not fail at {short(rec.get('commit'))} (exit {rec.get('exit_code')})")
            if rec.get("commit") == self.head or not is_ancestor(self.args.repo, rec.get("commit"), self.head):
                problems.append(f"replay {rec['id']}: {short(rec.get('commit'))} is not a past commit of HEAD")
            for rel, digest in rec.get("overlays", {}).items():
                src = overlay_path(self.args.repo, rel)
                if src is None or sha256_file(src) != digest:
                    problems.append(f"replay {rec['id']}: overlay {rel} changed since the replay; replay again")
            log = self.pack.resolve(rec.get("log", ""))
            if not log.is_file() or sha256_file(log) != rec.get("log_sha256"):
                problems.append(f"replay {rec['id']}: log is missing or changed")
            if self.accept(problems):
                good.append(rec)
            self.rows.append({"id": rec["id"], "level": "L1", "what": " ".join(rec.get("argv", [])), "ok": not problems,
                              "result": f"exit {rec.get('exit_code')} at {short(rec.get('commit'))} (replay), overlays {len(rec.get('overlays', {}))}"})
        if not self.pack.data.get("guard"):
            return
        passing = [s.get("argv") for s in self.pack.data.get("steps", []) if s.get("exit_code") == 0 and not s.get("expect_fail") and s.get("head_sha") == self.head]
        if not any(rec.get("argv") in passing for rec in good):
            self.failures.append("guard: a new check needs a replay that fails at a past commit and a run of the same command that passes on HEAD")

    def mutations(self) -> None:
        """A planted bug must have failed for real and the restored file passed, at HEAD, with logs unchanged."""
        # The last mutation with a label replaces earlier ones, as for steps.
        for rec in {m.get("label", m.get("id")): m for m in self.pack.data.get("mutations", [])}.values():
            problems = []
            planted = {"exit_code": rec.get("planted_exit_code"), "timed_out": rec.get("planted_timed_out"), "error": rec.get("planted_error")}
            if not failed_for_real(planted):
                problems.append(f"mutation {rec['id']} ({rec.get('label')}): the check did not fail on the planted bug (exit {rec.get('planted_exit_code')})")
            if rec.get("restored_exit_code") != 0 or rec.get("restored_timed_out") or rec.get("restored_error"):
                problems.append(f"mutation {rec['id']} ({rec.get('label')}): the check failed on the restored file (exit {rec.get('restored_exit_code')})")
            for which in ("planted", "restored"):
                log = self.pack.resolve(rec.get(f"{which}_log", ""))
                if not log.is_file() or sha256_file(log) != rec.get(f"{which}_log_sha256"):
                    problems.append(f"mutation {rec['id']}: {which} log is missing or changed")
            if rec.get("ok") is False and not problems:
                problems.append(f"mutation {rec['id']} ({rec.get('label')}): recorded as failed")
            ok = self.accept(problems)
            if self.stale("mutation", rec):
                ok = False
            self.rows.append(
                {
                    "id": rec["id"],
                    "level": "L1",
                    "what": f"planted bug in {rec.get('file')}: {' '.join(rec.get('argv', []))}",
                    "result": f"planted exit {rec.get('planted_exit_code')}, restored exit {rec.get('restored_exit_code')}",
                    "ok": ok,
                }
            )

    def artifacts(self) -> dict[str, tuple[int, str]]:
        """Check every artifact; return the newest good artifact's order key per surface."""
        proven_after: dict[str, tuple[int, str]] = {}
        for art in self.pack.data.get("artifacts", []):
            ok = self.accept(artifact_problems(self.pack, art))
            if self.stale("artifact", art):
                ok = False
            if ok:
                surface = art.get("surface", "")
                proven_after[surface] = max(order_key(art), proven_after.get(surface, order_key(art)))
                self.reach(art.get("level"))
            redacted = ", redacted" if art.get("redacted") else ""
            self.rows.append(
                {
                    "id": art["id"],
                    "level": art.get("level"),
                    "what": f"{art.get('surface')} {art.get('kind')} {Path(art.get('path', '')).name}",
                    "result": f"{art.get('bytes')} B, sha256 {str(art.get('sha256', ''))[:12]}{redacted}",
                    "ok": ok,
                }
            )
        return proven_after

    def blocks(self, proven_after: dict[str, tuple[int, str]]) -> list[dict]:
        """Blocks not cleared by a later good artifact on the same surface."""
        blocked: list[dict] = []
        for block in self.pack.data.get("blocks", []):
            latest = proven_after.get(block.get("surface", ""))
            if latest is not None and latest > order_key(block):
                continue
            self.stale("block", block)
            if block.get("class") not in GATE_CLASSES:
                lanes = rig_lanes(self.args.rig, block.get("surface", ""))
                gaps = exhaustion_gaps(block.get("surface", ""), block.get("tried", {}), lanes)
                self.failures.extend(f"block {block['id']}: {gap}" for gap in gaps)
            blocked.append(block)
            if not self.args.allow_blocked:
                self.failures.append(f"block {block['id']}: {block['surface']} is blocked ({block.get('class')}): {block.get('reason')}")
        return blocked

    def review(self) -> tuple[dict | None, list[str]]:
        data = self.pack.data
        limit = getattr(self.args, "max_review_churn", None)
        if limit is not None and limit < 0:
            self.failures.append("review churn: --max-review-churn must be >= 0")
            return None, []
        if not data.get("review_baseline"):
            if limit is not None:
                self.failures.append("review churn: no baseline recorded; run proof-pack.py baseline --base <ref> before review starts")
            return None, []
        try:
            review = review_churn(self.args.repo, self.pack.dir, data["review_baseline"])
        except (RuntimeError, KeyError) as exc:
            review = {"error": str(exc)}
        warnings: list[str] = []
        if limit is None:
            if "error" not in review and review["churn"] > DEFAULT_REVIEW_CHURN_WARN and not data.get("review_growth_justification"):
                warnings.append(
                    f"review churn {review['churn']} LOC exceeds default {DEFAULT_REVIEW_CHURN_WARN} LOC without review-growth justification; "
                    "pass --max-review-churn or run proof-pack.py note --review-growth-justification \"<finding ids and why>\""
                )
            return review, warnings
        if "error" in review:
            self.failures.append(f"review churn: {review['error']}")
        elif review["churn"] > limit and not data.get("review_growth_justification"):
            self.failures.append(
                f"review churn {review['churn']} LOC is over --max-review-churn {limit} with no review-growth justification; "
                "run proof-pack.py note --review-growth-justification \"<finding ids and why>\""
            )
        return review, warnings

    def level(self, required: str) -> None:
        if required not in LEVELS:
            self.failures.append(f"required level {required!r} is not one of {', '.join(LEVELS)}")
        elif self.reached < level_index(required):
            got = LEVELS[self.reached] if self.reached >= 0 else "none"
            self.failures.append(f"level {required} required, reached {got}")


def mix_base(args: argparse.Namespace, data: dict) -> str | None:
    """The ref to measure the diff against: --base, the test-bar base, the review baseline, then origin/main or main."""
    explicit = getattr(args, "base", None) or getattr(args, "check_test_bar", None) or (data.get("review_baseline") or {}).get("base_ref")
    if explicit or getattr(args, "head", None):
        return explicit
    for ref in ("origin/main", "main"):
        with contextlib.suppress(RuntimeError):
            git_out(args.repo, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
            return ref
    return None


def mix_kind(path: str) -> str:
    return "tests" if TEST_PATH.search(path) else "docs" if DOC_PATH.search(path) else "app"


def mix_blocks(sizes: list[int]) -> list[int]:
    """Split 10 blocks by size (largest remainder); every non-empty kind keeps at least one block."""
    total = sum(sizes)
    exact = [n * 10 / total for n in sizes]
    blocks = [int(x) for x in exact]
    for i in sorted(range(len(sizes)), key=lambda k: exact[k] - blocks[k], reverse=True)[: 10 - sum(blocks)]:
        blocks[i] += 1
    for i, n in enumerate(sizes):
        if n and not blocks[i]:
            blocks[blocks.index(max(blocks))] -= 1
            blocks[i] = 1
    return blocks


def diff_mix(args: argparse.Namespace, data: dict) -> dict | None:
    """Added and removed lines in base...HEAD split into app, tests and docs. None when git cannot say or nothing changed."""
    base = mix_base(args, data)
    if not base:
        return None
    try:
        out = git_out(args.repo, "-c", "core.quotepath=false", "diff", "--numstat", "--no-renames", "--no-ext-diff", f"{base}...HEAD")
    except RuntimeError:
        return None
    kinds = {name: [0, 0] for name, _ in MIX_GLYPHS}
    for line in out.splitlines():
        added, _, rest = line.partition("\t")
        removed, _, path = rest.partition("\t")
        if added.isdigit() and removed.isdigit() and not SKIP_DIRS.intersection(Path(path).parts):
            kinds[mix_kind(path)][0] += int(added)
            kinds[mix_kind(path)][1] += int(removed)
    sizes = [sum(kinds[name]) for name, _ in MIX_GLYPHS]
    if not sum(sizes):
        return None
    bar = "".join(glyph * n for (_, glyph), n in zip(MIX_GLYPHS, mix_blocks(sizes), strict=True))
    return {"bar": bar, "base": base, "kinds": {name: {"add": kinds[name][0], "del": kinds[name][1], "pct": round(100 * size / sum(sizes))} for (name, _), size in zip(MIX_GLYPHS, sizes, strict=True)}}


def mix_line(mix: dict) -> str:
    parts = " · ".join(f"{name} {k['pct']}% (+{k['add']}/-{k['del']})" for name, k in mix["kinds"].items())
    return f"`{mix['bar']}` {parts}"


def find_spec_lock(repo: Path) -> Path | None:
    """Locate spec-lock.py from the sibling model-protocol skill first, then the repo's .github/scripts."""
    candidates = [repo / ".github" / "scripts" / "spec-lock.py"]
    parents = Path(__file__).resolve().parents
    if len(parents) > 2:
        candidates.insert(0, parents[2] / "model-protocol" / "scripts" / "spec-lock.py")
    return next((p for p in candidates if p.is_file()), None)


def spec_lock_check(repo: Path, base: str | None, report_path: Path | None) -> tuple[list[str], list[str]]:
    """Run spec-lock.py lock and/or check-report; return (failures, warnings)."""
    script = find_spec_lock(repo)
    if script is None:
        return ["spec-lock: spec-lock.py not found in sibling model-protocol skill or .github/scripts/spec-lock.py"], []
    failures: list[str] = []
    warnings: list[str] = []
    cmds: list[list[str]] = []
    if base:
        cmds.append([sys.executable, str(script), "lock", "--repo", str(repo), "--base", base])
    if report_path is not None:
        cmd = [sys.executable, str(script), "check-report", str(report_path), "--repo", str(repo)]
        if base:
            cmd += ["--base", base]
        cmds.append(cmd)
    for cmd in cmds:
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
        except (OSError, subprocess.SubprocessError) as exc:
            failures.append(f"spec-lock: failed to run {script.name}: {exc}")
            continue
        warnings.extend(ln.strip() for ln in proc.stdout.splitlines() if ln.strip().startswith("::warning::"))
        if proc.returncode != 0:
            lines = [ln.strip() for ln in (proc.stderr or proc.stdout).splitlines() if ln.strip()]
            failures.extend(lines or [f"spec-lock: {cmd[2]} exited {proc.returncode}"])
    return failures, warnings


def evaluate(pack: Pack, args: argparse.Namespace) -> dict:
    data = pack.load()
    audit = Audit(pack, args, git_head(args.repo, args.head))
    required = args.level or data.get("required_level", "L1")
    audit.steps()
    audit.replays()
    audit.mutations()
    blocked = audit.blocks(audit.artifacts())
    base = getattr(args, "check_test_bar", None)
    if base:
        audit.failures += test_bar_failures(args.repo, base, data.get("test_justification"))
    spec_base = getattr(args, "check_spec_lock", None)
    spec_report = getattr(args, "spec_report", None)
    warnings: list[str] = []
    if spec_base or spec_report is not None:
        spec_fail, spec_warn = spec_lock_check(args.repo, spec_base, spec_report)
        audit.failures += spec_fail
        warnings += spec_warn
    review, review_warnings = audit.review()
    warnings += review_warnings
    audit.level(required)
    return {
        "mix": diff_mix(args, data) if getattr(args, "markdown", False) else None,
        "review": review,
        "review_justification": data.get("review_growth_justification"),
        "task": data.get("task", ""),
        "head": audit.head,
        "required": required,
        "reached": LEVELS[audit.reached] if audit.reached >= 0 else None,
        "rows": audit.rows,
        "blocked": blocked,
        "justification": data.get("test_justification"),
        "warnings": warnings,
        "failures": audit.failures,
        "ok": not audit.failures,
    }


def cell(text: object, limit: int = 90) -> str:
    out = str(text).replace("|", "\\|").replace("\n", " ")
    return out if len(out) <= limit else out[: limit - 1] + "…"


def markdown(report: dict) -> str:
    status = "PASS" if report["ok"] else "FAIL"
    lines = [
        "### Proof packet",
        "",
        f"**Task:** {cell(report['task'], 200)}",
        f"**Head:** `{short(report['head'])}` · **Level:** {report['reached'] or 'none'} reached, {report['required']} required · **{status}**",
        "",
        "| Id | Level | Evidence | Result |",
        "| --- | --- | --- | --- |",
    ]
    for row in report["rows"]:
        what = f"`{cell(row['what'])}`" if row["id"].startswith("s") else cell(row["what"])
        mark = "" if row["ok"] else " ✗"
        lines.append(f"| {row['id']} | {row['level']} | {what} | {cell(row['result'])}{mark} |")
    if not report["rows"]:
        lines.append("| - | - | no evidence recorded | - |")
    if report.get("mix"):
        lines += ["", f"**Diff mix:** {mix_line(report['mix'])}"]
    if report.get("justification"):
        lines += ["", f"**Test justification:** {cell(report['justification'], 300)}"]
    if report.get("review"):
        lines += ["", f"**Review churn:** {review_line(report['review'])}"]
    if report.get("review_justification"):
        lines += ["", f"**Review growth justification:** {cell(report['review_justification'], 300)}"]
    for block in report["blocked"]:
        lines += ["", f"**Blocked:** {block['surface']} ({block.get('class')}): {cell(block.get('reason', ''), 160)}"]
    if report.get("warnings"):
        lines += ["", "**Warnings:**", *[f"- {cell(w, 200)}" for w in report["warnings"]]]
    if report["failures"]:
        lines += ["", "**Failures:**", *[f"- {cell(f, 200)}" for f in report["failures"]]]
    return "\n".join(lines) + "\n"


def print_verify_report(report: dict, as_markdown: bool) -> None:
    if as_markdown:
        sys.stdout.write(markdown(report))
        return
    print(f"task: {report['task']}")
    print(f"head: {short(report['head'])}  level: {report['reached'] or 'none'} reached, {report['required']} required")
    for row in report["rows"]:
        print(f"{'ok  ' if row['ok'] else 'FAIL'} {row['id']} {row['level']} {cell(row['what'], 60)}: {row['result']}")
    if report.get("justification"):
        print(f"test justification: {report['justification']}")
    if report.get("mix"):
        print(f"diff mix: {mix_line(report['mix'])}")
    if report.get("review"):
        print(f"review churn: {review_line(report['review'])}")
    for block in report["blocked"]:
        print(f"blocked {block['id']}: {block['surface']} ({block.get('class')})")
    for warning in report.get("warnings", []):
        print(warning)
    for failure in report["failures"]:
        print(f"error: {failure}", file=sys.stderr)
    print("verified" if report["ok"] else "NOT verified")


def cmd_verify(args: argparse.Namespace, pack: Pack) -> int:
    if not pack.file.exists():
        pack.load()
    with pack.verify_lock():
        try:
            exec_guard = pack.try_exec_lock()
            exec_guard.__enter__()
        except BlockingIOError:
            print("error: active proof-pack run, replay, or mutation is still in progress", file=sys.stderr)
            if not args.markdown:
                print("NOT verified")
            return 1
        try:
            with pack.lock():
                report = evaluate(pack, args)
                # A verified packet follows the branch: pack head_sha is the HEAD it was verified at. Only a pass
                # stamps the verified head and tracked-tree hash the Stop hook reads; a fail clears any old stamp.
                stamp = {"verified_head_sha": report["head"], "verified_tree_hash": tracked_tree_hash(args.repo)} if report["ok"] and report.get("head") else {}
                before = dict(pack.data)
                for key in ("verified_head_sha", "verified_tree_hash"):
                    pack.data.pop(key, None)
                pack.data.update({k: v for k, v in stamp.items() if v})
                if stamp:
                    pack.data["head_sha"] = report["head"]
                if pack.data != before:
                    pack.save()
        finally:
            exec_guard.__exit__(None, None, None)
    print_verify_report(report, args.markdown)
    return 0 if report["ok"] else 1


class SelfTest:
    """Offline proof, in a temp repo, that verify stamps, the Stop hook reads the stamps, mutation restores, and the diff bar renders."""

    NONE = {"verified_head_sha": None, "verified_tree_hash": None}

    def __init__(self, repo: Path, hook: Path | None) -> None:
        self.repo, self.hook = repo, hook if hook and hook.is_file() else None
        self.failures: list[str] = []
        self.env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        self.app, self.check = repo / "app.py", ["python3", "check.py"]
        self.good = ""
        self.sha = ""

    def expect(self, name: str, ok: bool) -> None:
        if not ok:
            self.failures.append(name)

    def git(self, *a: str) -> str:
        return subprocess.run(["git", "-C", str(self.repo), *a], check=True, capture_output=True, text=True, env=self.env).stdout.strip()

    def pp(self, *a: str) -> tuple[int, str]:
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = main([a[0], "--repo", str(self.repo), "--dir", str(self.repo / ".proof"), *a[1:]])
        return code, out.getvalue()

    def run(self, *cmd: str) -> None:
        self.pp("run", "--label", "check", "--allow-empty", "--cwd", str(self.repo), "--", *cmd)

    def blocked(self) -> bool:
        payload = json.dumps({"session_id": "s", "hook_event_name": "Stop", "cwd": str(self.repo), "stop_hook_active": False})
        out = subprocess.run([sys.executable, str(self.hook)], input=payload, capture_output=True, text=True, env=self.env, check=False).stdout
        return '"block"' in out

    def stamps(self) -> dict:
        data = json.loads((self.repo / ".proof" / "pack.json").read_text(encoding="utf-8"))
        return {k: data.get(k) for k in self.NONE}

    def setup(self) -> None:
        self.git("init", "-q", "-b", "main")
        self.app.write_text("VALUE = 1\n")
        (self.repo / "check.py").write_text("import app\nraise SystemExit(0 if app.VALUE == 1 else 1)\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        self.git("checkout", "-q", "-b", "feat/x")
        (self.repo / "docs").mkdir()
        (self.repo / "tests").mkdir()
        self.app.write_text("VALUE = 1\nOTHER = 2\nMORE = 3\nEVEN_MORE = 4\n")
        (self.repo / "docs" / "a.md").write_text("one\ntwo\n")
        (self.repo / "tests" / "test_a.py").write_text("x = 1\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "feature")
        self.good, self.sha = self.app.read_text(), self.git("rev-parse", "HEAD")
        self.pp("init", "--task", "self-test", "--level", "L1", "--visibility", "private")
        self.run(*self.check)

    def stamping(self) -> None:
        if self.hook:
            self.expect("hook blocks a packet that was run but never verified", self.blocked())
        self.expect("failing verify leaves no stamp", self.pp("verify", "--level", "L2")[0] == 1 and self.stamps() == self.NONE)
        code, md = self.pp("verify", "--markdown", "--base", "main")
        self.expect("passing verify stamps head and tree", code == 0 and self.stamps() == {"verified_head_sha": self.sha, "verified_tree_hash": tracked_tree_hash(self.repo)})
        bar = re.search(r"\*\*Diff mix:\*\* `([█▓░]{10})` app \d+% \(\+\d+/-\d+\) · tests \d+% \(\+1/-0\) · docs \d+% \(\+2/-0\)", md)
        self.expect("markdown shows a 10-block diff mix with all three kinds", bool(bar) and set("█▓░") <= set(bar.group(1)))
        if self.hook:
            self.expect("hook allows a verified, clean tree with untracked .proof/", not self.blocked())
            self.app.write_text(self.good + "# edit after verify\n")
            self.expect("hook blocks a tracked edit after verify", self.blocked())
            self.app.write_text(self.good)
            self.expect("hook allows again once the tree matches the stamp", not self.blocked())
        self.run("python3", "-c", "raise SystemExit(1)")
        self.expect("a failing run after verify clears the stamp", self.stamps() == self.NONE)
        if self.hook:
            self.expect("hook blocks after a failing run", self.blocked())
        self.run(*self.check)
        self.expect("a passing run does not restore the stamp", self.stamps() == self.NONE)
        self.expect("verify stamps again", self.pp("verify")[0] == 0 and self.stamps()["verified_head_sha"] == self.sha)
        staged = set()
        for body in ("VALUE = 1\n# a\n", "VALUE = 1\n# b\n"):
            self.app.write_text(body)
            self.git("add", "app.py")
            self.app.write_text(self.good)
            staged.add(tracked_tree_hash(self.repo))
            self.git("reset", "-q")
        self.expect("tracked_tree_hash sees an index that differs from HEAD while the file matches it", len(staged) == 2)

    def concurrent(self) -> None:
        script = Path(__file__).resolve()

        def spawn(pack_dir: Path, *cmd: str) -> subprocess.Popen[str]:
            return subprocess.Popen(
                [sys.executable, str(script), *cmd[:1], "--repo", str(self.repo), "--dir", str(pack_dir), *cmd[1:]],
                cwd=self.repo, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )

        def wait_file(path: Path, timeout: float = 10.0) -> bool:
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if path.exists():
                    return True
                time.sleep(0.02)
            return False

        # 1. Real synchronization barrier: fails if command execution were serialized under a lock.
        labels = ["conc-a", "conc-b", "conc-c"]
        before = len(json.loads((self.repo / ".proof" / "pack.json").read_text(encoding="utf-8")).get("steps", []))
        with tempfile.TemporaryDirectory(prefix="proof-barrier-") as btmp:
            bdir = Path(btmp)
            barrier_code = (
                "import pathlib, sys, time\n"
                "d, name, n = pathlib.Path(sys.argv[1]), sys.argv[2], int(sys.argv[3])\n"
                "(d / f'{name}.ready').write_text('1')\n"
                "end = time.monotonic() + 10\n"
                "while len(list(d.glob('*.ready'))) < n:\n"
                "  if time.monotonic() > end: raise SystemExit(9)\n"
                "  time.sleep(0.02)\n"
                "print(name)\n"
            )
            procs = [
                spawn(
                    self.repo / ".proof", "run", "--label", label, "--cwd", str(self.repo), "--",
                    sys.executable, "-c", barrier_code, str(bdir), label, str(len(labels)),
                )
                for label in labels
            ]
            for proc in procs:
                proc.communicate(timeout=30)
        self.expect("three concurrent runs overlap at barrier and exit 0", all(proc.returncode == 0 for proc in procs))
        data = json.loads((self.repo / ".proof" / "pack.json").read_text(encoding="utf-8"))
        steps = [step for step in data.get("steps", []) if step.get("label") in labels]
        logs = {step.get("log") for step in steps}
        self.expect(
            "three concurrent runs keep all three steps and distinct log files",
            len(data.get("steps", [])) == before + 3
            and len(steps) == 3
            and len({step.get("id") for step in steps}) == 3
            and len(logs) == 3
            and all(
                step.get("log") and (self.repo / step["log"]).is_file() and sha256_file(self.repo / step["log"]) == step.get("log_sha256")
                for step in steps
            ),
        )
        self.expect("verify passes after concurrent runs and ignores lock files", self.pp("verify")[0] == 0)
        self.concurrent_gates(spawn, wait_file)

    def concurrent_gates(self, spawn: object, wait_file: object) -> None:
        # 2. Verify blocks while a run is active, duplicate overlapping labels fail, generation rejects stale writes,
        # mutation excludes active runs, and distinct unlabeled commands keep distinct default labels.
        iso = self.repo / ".proof-conc"
        with tempfile.TemporaryDirectory(prefix="proof-gate-") as gtmp:
            gdir = Path(gtmp)
            init_p = spawn(iso, "init", "--task", "conc", "--level", "L1", "--visibility", "public")
            init_p.communicate(timeout=15)
            seed_p = spawn(iso, "run", "--label", "seed", "--cwd", str(self.repo), "--", sys.executable, "-c", "print('seed')")
            seed_p.communicate(timeout=15)
            ver_seed = spawn(iso, "verify")
            ver_seed.communicate(timeout=15)
            ver_c1, ver_c2 = spawn(iso, "verify", "--markdown"), spawn(iso, "verify")
            ver_c1.communicate(timeout=15)
            ver_c2.communicate(timeout=15)
            iso_data = json.loads((iso / "pack.json").read_text(encoding="utf-8"))
            self.expect(
                "concurrent verifiers serialize and preserve the passing stamp",
                ver_seed.returncode == 0 and ver_c1.returncode == 0 and ver_c2.returncode == 0 and bool(iso_data.get("verified_head_sha")),
            )
            started, release = gdir / "started", gdir / "release"
            hold_code = (
                "import pathlib, sys, time\n"
                "s, r, app = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3])\n"
                "s.write_text('1')\n"
                "end = time.monotonic() + 10\n"
                "while not r.exists():\n"
                "  if time.monotonic() > end: raise SystemExit(9)\n"
                "  time.sleep(0.02)\n"
                "assert 'VALUE = 1' in app.read_text()\n"
                "print('held')\n"
            )
            bg = spawn(iso, "run", "--label", "hold", "--cwd", str(self.repo), "--", sys.executable, "-c", hold_code, str(started), str(release), str(self.app))
            got_start = wait_file(started)
            ver_active = spawn(iso, "verify")
            _, ver_active_err = ver_active.communicate(timeout=15)
            dup = spawn(iso, "run", "--label", "hold", "--cwd", str(self.repo), "--", sys.executable, "-c", "print('dup')")
            dup.communicate(timeout=15)
            mut = spawn(iso, "mutation", "--file", "app.py", "--find", "VALUE = 1", "--replace", "VALUE = 2", "--label", "excl", "--", *self.check)
            time.sleep(0.15)
            self.expect("mutation waits while a run holds the checkout", mut.poll() is None and "VALUE = 1" in self.app.read_text())
            release.write_text("go")
            bg.communicate(timeout=30)
            mut.communicate(timeout=30)
            self.expect(
                "verify refuses seeded packet while a run is active and duplicate overlapping label is rejected",
                got_start and ver_active.returncode == 1 and "still in progress" in ver_active_err and dup.returncode == 2 and bg.returncode == 0 and mut.returncode == 0,
            )

            # Stale generation rejected after init --force.
            s2, r2 = gdir / "s2", gdir / "r2"
            stale = spawn(iso, "run", "--label", "gen", "--cwd", str(self.repo), "--", sys.executable, "-c", hold_code, str(s2), str(r2), str(self.app))
            got_s2 = wait_file(s2)
            reinit = spawn(iso, "init", "--force", "--task", "fresh", "--level", "L1", "--visibility", "public")
            reinit.communicate(timeout=15)
            r2.write_text("go")
            stale.communicate(timeout=30)
            fresh_data = json.loads((iso / "pack.json").read_text(encoding="utf-8"))
            self.expect("init --force generation discards stale in-flight run", got_s2 and reinit.returncode == 0 and stale.returncode == 1 and not fresh_data.get("steps"))

            # Unlabeled sh commands with different args get distinct default labels so a pass cannot hide a failure.
            p_fail = spawn(iso, "run", "--cwd", str(self.repo), "--", "sh", "-c", "echo fail; exit 3")
            p_ok = spawn(iso, "run", "--cwd", str(self.repo), "--", "sh", "-c", "echo ok")
            p_fail.communicate(timeout=15)
            p_ok.communicate(timeout=15)
            ver_unlabeled = spawn(iso, "verify")
            ver_unlabeled.communicate(timeout=15)
            self.expect("unlabeled distinct commands get distinct labels and preserve failures", p_fail.returncode == 3 and p_ok.returncode == 0 and ver_unlabeled.returncode == 1)
        shutil.rmtree(iso, ignore_errors=True)

    def mutating(self) -> None:
        def mutate(label: str, replace: str, *extra: str, find: str = "VALUE = 1") -> int:
            return self.pp("mutation", "--file", "app.py", "--find", find, "--replace", replace, "--label", label, *extra, "--", *self.check)[0]

        before, mtime = tracked_tree_hash(self.repo), self.app.stat().st_mtime_ns
        self.expect("mutation: red on the planted bug, green on the restored file", mutate("value", "VALUE = 2") == 0 and self.app.read_text() == self.good and tracked_tree_hash(self.repo) == before)
        self.expect("mutation moves the restored mtime forward so builders and .pyc rebuild", self.app.stat().st_mtime_ns >= mtime + 4_000_000_000)
        self.expect("mutation clears the stamp", self.stamps() == self.NONE)
        self.expect("verify accepts a good mutation", self.pp("verify")[0] == 0)
        self.pp("mutation", "--file", "app.py", "--find", "VALUE = 1", "--replace", "VALUE = 2", "--label", "slow", "--timeout", "1", "--", "python3", "-c", "import time; time.sleep(30)")
        self.expect("verify fails a mutation whose planted run timed out", self.pp("verify")[0] == 1 and self.app.read_text() == self.good)
        mutate("slow", "VALUE = 2")
        self.expect("a later mutation with the same label replaces the timed-out one", self.pp("verify")[0] == 0)
        self.expect("mutation restores the file and fails when the check misses the bug", mutate("silent", "VALUE =  1") == 1 and self.app.read_text() == self.good)
        self.expect("mutation refuses a missing --find", mutate("none", "x", find="NOPE") == 2)
        self.expect("verify fails on a check that missed its planted bug", self.pp("verify")[0] == 1 and self.stamps()["verified_head_sha"] is None)

    def spec_locking(self) -> None:
        if find_spec_lock(self.repo) is None:
            return
        models = self.repo / "models"
        models.mkdir()
        cfg = models / "Proto.cfg"
        cfg.write_text("SPECIFICATION Spec\nINVARIANTS\n  TypeOK\n  OwedIsFindable\n", encoding="utf-8")
        self.git("add", "models/Proto.cfg")
        self.git("commit", "-qm", "add spec")
        self.git("branch", "-f", "spec-base", "HEAD")
        self.sha = self.git("rev-parse", "HEAD")
        self.pp("init", "--force", "--task", "spec-lock-test", "--level", "L1", "--visibility", "private")
        self.run(*self.check)
        rpt = self.repo / ".proof" / "spec-report.json"
        rpt.write_text(json.dumps({"safety": [{"config": "models/Proto.cfg", "status": "checked", "distinct_states": 42, "queue_empty": True}]}))
        self.expect("verify --check-spec-lock passes on intact spec and report", self.pp("verify", "--check-spec-lock", "spec-base", "--spec-report", str(rpt))[0] == 0)
        rpt.write_text(json.dumps({
            "safety": [{"config": "models/Proto.cfg", "status": "checked", "distinct_states": 42, "queue_empty": True}],
            "liveness": [{"config": "models/ProtoLive.cfg", "status": "not-checked", "reason": "timeout"}],
        }))
        w_code, w_out = self.pp("verify", "--check-spec-lock", "spec-base", "--spec-report", str(rpt))
        self.expect("verify --spec-report surfaces nonfatal liveness warnings", w_code == 0 and "::warning::not-checked:" in w_out)
        rpt.write_text(json.dumps({"safety": [{"config": "models/Proto.cfg", "status": "not-checked", "reason": "timeout"}]}))
        self.expect("verify --spec-report fails on not-checked safety", self.pp("verify", "--check-spec-lock", "spec-base", "--spec-report", str(rpt))[0] == 1)
        cfg.write_text("SPECIFICATION Spec\nINVARIANTS\n  TypeOK\n", encoding="utf-8")
        self.expect("verify --check-spec-lock fails when an invariant is dropped", self.pp("verify", "--check-spec-lock", "spec-base")[0] == 1)


def cmd_self_test(args: argparse.Namespace, pack: Pack) -> int:
    parents = Path(__file__).resolve().parents
    with tempfile.TemporaryDirectory(prefix="proof-self-test-") as tmp:
        test = SelfTest(Path(tmp).resolve(), parents[3] / "hooks" / "stop-proof-guard.py" if len(parents) > 3 else None)
        test.setup()
        test.stamping()
        test.concurrent()
        test.mutating()
        test.spec_locking()
    for name in test.failures:
        print(f"FAIL {name}", file=sys.stderr)
    print("self-test: ok" if not test.failures else f"self-test: {len(test.failures)} failed")
    return 1 if test.failures else 0


def command_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("cmd", nargs=argparse.REMAINDER, help="-- COMMAND [ARGS...]")


def add_proof_parsers(sub: argparse._SubParsersAction, common: argparse.ArgumentParser) -> None:
    mu = sub.add_parser("mutation", parents=[common], help="plant a bug, prove the check fails, restore the file, prove it passes")
    mu.add_argument("--file", required=True, help="file inside the repo to plant the bug in")
    mu.add_argument("--find", required=True, help="text to replace; the first match changes")
    mu.add_argument("--replace", required=True, help="the planted bug")
    mu.add_argument("--label", "--planted-bug", dest="label", help="name for the planted bug; a later one with the same label replaces an earlier one")
    command_args(mu)
    mu.set_defaults(func=cmd_mutation)

    bl = sub.add_parser("baseline", parents=[common], help="record the pre-review non-test diff snapshot")
    bl.add_argument("--base", required=True, help="symbolic base ref, such as origin/main")
    bl.add_argument("--force", action="store_true", help="replace an existing baseline")
    bl.set_defaults(func=cmd_baseline)

    st = sub.add_parser("self-test", help="prove verify stamps, the Stop hook, mutation and the diff bar in a temp repo")
    st.set_defaults(func=cmd_self_test, dir=Path(".proof"))


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--dir", type=Path, default=Path(os.environ.get("JSTACK_PROOF_DIR", ".proof")), help="packet folder (default: .proof)")
    common.add_argument("--repo", type=Path, default=Path("."), help="git checkout the packet is about (default: .)")
    common.add_argument("--head", help="override the git HEAD sha (for non-git work and tests)")
    common.add_argument("--rig", type=Path, help="rig file (default: ~/.config/jstack/rig.json)")

    parser = argparse.ArgumentParser(prog="proof-pack.py", description="Build and verify a mechanical proof packet.")
    sub = parser.add_subparsers(dest="command", required=True)

    i = sub.add_parser("init", parents=[common], help="start a packet")
    i.add_argument("--task", required=True)
    i.add_argument("--level", choices=LEVELS, default="L2", help="level the claim needs (default: L2)")
    i.add_argument("--visibility", choices=("public", "private", "auto"), default="auto", help="repo visibility; auto asks gh, unknown counts as public")
    i.add_argument("--test-justification", help="invariant any net-new permanent tests guard (see references/test-bar.md)")
    i.add_argument("--force", action="store_true")
    i.add_argument("--guard", action="store_true", help="the change ships a new check: verify needs a replay that fails at a past commit")
    i.set_defaults(func=cmd_init)

    r = sub.add_parser("run", parents=[common], help="run a command and record it")
    r.add_argument("--level", choices=LEVELS, default="L1")
    r.add_argument("--label", help="step name; a later step with the same label replaces an earlier one")
    r.add_argument("--cwd", type=Path)
    r.add_argument("--allow-empty", action="store_true", help="empty output is expected")
    r.add_argument("--expect-fail", action="store_true", help="succeed only if the command exits non-zero (red-first repro)")
    command_args(r)
    r.set_defaults(func=cmd_run)

    rp = sub.add_parser("replay", parents=[common], help="run a check against a past commit with working-tree overlays")
    rp.add_argument("--commit", required=True, help="past commit to archive and run against")
    rp.add_argument("--overlay", action="append", metavar="PATH", help="working-tree file copied over the past tree (repeatable)")
    rp.add_argument("--label", help="replay name; a later replay with the same label replaces an earlier one")
    command_args(rp)
    rp.set_defaults(func=cmd_replay)

    add_proof_parsers(sub, common)

    n = sub.add_parser("note", parents=[common], help="record a test or review-growth justification (at least one)")
    n.add_argument("--test-justification")
    n.add_argument("--review-growth-justification", help="why review added code; cite the finding ids (S1, CX-1) it answers")
    n.set_defaults(func=cmd_note)

    a = sub.add_parser("attach", parents=[common], help="record an artifact file")
    a.add_argument("path")
    a.add_argument("--surface", required=True)
    a.add_argument("--level", choices=LEVELS, default="L3")
    a.add_argument("--kind", default="screenshot")
    a.add_argument("--redacted", action="store_true", help="the file has no credentials, codes or private windows")
    a.add_argument("--note")
    a.set_defaults(func=cmd_attach)

    b = sub.add_parser("block", parents=[common], help="record a blocked surface")
    b.add_argument("--surface", required=True)
    b.add_argument("--reason", required=True)
    b.add_argument("--class", dest="cls", choices=BLOCK_CLASSES, default="other")
    b.add_argument("--tried", action="append", metavar="LANE=EVIDENCE", help="a lane tried, with what happened (repeatable)")
    b.add_argument("--human-only", action="store_true", help="physical blocker only")
    b.set_defaults(func=cmd_block)

    v = sub.add_parser("verify", parents=[common], help="re-check the packet")
    v.add_argument("--level", choices=LEVELS, help="override the required level")
    v.add_argument("--allow-blocked", action="store_true", help="list blocked surfaces without failing")
    v.add_argument("--check-test-bar", metavar="BASE_REF", help="fail on test-bar violations in the added lines of BASE_REF...HEAD")
    v.add_argument("--check-spec-lock", metavar="BASE_REF", help="guard protocol specs and spec-lock.json against BASE_REF via spec-lock.py")
    v.add_argument("--spec-report", type=Path, metavar="PATH", help="verify a protocol checker JSON report via spec-lock.py check-report")
    v.add_argument("--max-review-churn", type=int, metavar="N", help="fail when review churn passes N LOC without a review-growth justification")
    v.add_argument("--base", metavar="BASE_REF", help="ref for the --markdown diff bar (default: --check-test-bar, the review baseline, origin/main, main)")
    v.add_argument("--markdown", action="store_true", help="print a PR-ready summary")
    v.set_defaults(func=cmd_verify)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args, Pack(args.dir))


if __name__ == "__main__":
    sys.exit(main())
