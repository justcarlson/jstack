#!/usr/bin/env python3
"""Guard protocol specs against base-branch weakening and verify checker reports. Stdlib only.

Reads .tla/.cfg/.qnt files and spec-lock.json from `--base` via `git show` so a PR
cannot silently drop invariants, lower distinct-state floors, delete weaker-assumption
configs, or omit guard flips.

Commands:
  lock          compare specs, .cfg invariants/properties, and spec-lock.json against --base
  check-report  validate a JSON model-checker report against anti-verification-theater rules
                (and against the --base or --manifest spec-lock.json when supplied)
  self-test     prove lock and check-report catch every weakening and theater pattern offline

Exit codes: 0 ok, 1 policy or check violation, 2 usage or environment error.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

SPEC_SUFFIXES = frozenset({".tla", ".cfg", ".qnt"})
MANIFEST_NAME = "spec-lock.json"
CFG_KEYWORDS = frozenset(
    {
        "SPECIFICATION",
        "INIT",
        "NEXT",
        "CONSTANT",
        "CONSTANTS",
        "INVARIANT",
        "INVARIANTS",
        "PROPERTY",
        "PROPERTIES",
        "SYMMETRY",
        "CONSTRAINT",
        "CONSTRAINTS",
        "ACTION_CONSTRAINT",
        "ACTION_CONSTRAINTS",
        "VIEW",
        "CHECK_DEADLOCK",
        "ALIAS",
        "POSTCONDITION",
        "OVERRIDE",
    }
)
IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
STATUS_ALIASES = {
    "checked": "checked",
    "counterexample": "counterexample",
    "not-checked": "not-checked",
    "notChecked": "not-checked",
}


def git_run(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "GIT_OPTIONAL_LOCKS": "0"}
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=30, check=False, env=env)


def git_resolve(repo: Path, ref: str) -> str:
    proc = git_run(repo, "rev-parse", "--verify", f"{ref}^{{commit}}")
    if proc.returncode != 0:
        raise RuntimeError(f"cannot resolve git ref {ref!r}: {proc.stderr.strip() or 'not found'}")
    return proc.stdout.strip()


def git_ls_tree(repo: Path, commit: str) -> list[str]:
    proc = git_run(repo, "ls-tree", "-r", "--name-only", "-z", commit)
    if proc.returncode != 0:
        raise RuntimeError(f"git ls-tree failed for {commit}: {proc.stderr.strip()}")
    return [p for p in proc.stdout.split("\0") if p]


def git_show(repo: Path, commit: str, rel: str) -> str:
    proc = git_run(repo, "show", f"{commit}:{rel}")
    if proc.returncode != 0:
        raise RuntimeError(f"git show {commit}:{rel} failed: {proc.stderr.strip()}")
    return proc.stdout


def strip_tla_comments(text: str) -> str:
    """Remove TLA+ block (* ... *) (nesting-aware) and line \\* comments."""
    out: list[str] = []
    i, n, depth = 0, len(text), 0
    while i < n:
        if text[i : i + 2] == "(*":
            depth += 1
            i += 2
        elif depth and text[i : i + 2] == "*)":
            depth -= 1
            i += 2
        elif depth:
            if text[i] == "\n":
                out.append("\n")
            i += 1
        elif text[i : i + 2] == "\\*":
            end = text.find("\n", i)
            i = n if end == -1 else end
        else:
            out.append(text[i])
            i += 1
    return "".join(out)


def parse_cfg(text: str) -> dict[str, object]:
    """Extract INVARIANT(S), PROPERTY/PROPERTIES, and CHECK_DEADLOCK from a TLA+ .cfg file."""
    cleaned = strip_tla_comments(text)
    invariants: set[str] = set()
    properties: set[str] = set()
    check_deadlock = True
    section: str | None = None
    for token in cleaned.split():
        if token in CFG_KEYWORDS:
            if token in ("INVARIANT", "INVARIANTS"):
                section = "invariants"
            elif token in ("PROPERTY", "PROPERTIES"):
                section = "properties"
            elif token == "CHECK_DEADLOCK":
                section = "deadlock"
            else:
                section = None
        elif section == "invariants" and IDENT_RE.match(token):
            invariants.add(token)
        elif section == "properties" and IDENT_RE.match(token):
            properties.add(token)
        elif section == "deadlock":
            if token.upper() == "FALSE":
                check_deadlock = False
            elif token.upper() == "TRUE":
                check_deadlock = True
            section = None
    return {"invariants": invariants, "properties": properties, "check_deadlock": check_deadlock}


def under_dirs(path: str, prefixes: list[str]) -> bool:
    if not prefixes:
        return True
    norm = Path(path).as_posix()
    for raw in prefixes:
        pref = Path(raw).as_posix().strip("/")
        if not pref or norm == pref or norm.startswith(pref + "/"):
            return True
    return False


def load_json_text(text: str, label: str) -> dict:
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise RuntimeError(f"{label}: invalid JSON ({exc})") from None
    if not isinstance(data, dict):
        raise RuntimeError(f"{label}: root must be a JSON object")
    return data


def _by_key(entries: object, key: str, label: str) -> dict[str, dict]:
    if entries is None:
        return {}
    if not isinstance(entries, list):
        raise RuntimeError(f"{label}: must be a list")
    out: dict[str, dict] = {}
    for idx, item in enumerate(entries):
        if not isinstance(item, dict) or not isinstance(item.get(key), str) or not item[key].strip():
            raise RuntimeError(f"{label}[{idx}]: missing non-empty string {key!r}")
        name = item[key].strip()
        if name in out:
            raise RuntimeError(f"{label}: duplicate {key!r} value {name!r}")
        out[name] = item
    return out


def compare_manifests(rel: str, base_doc: dict, head_doc: dict, base_ref: str) -> list[str]:
    """Fail if head_doc drops a base check, lowers min_states, or alters a weaker/flip target."""
    errors: list[str] = []
    base_safety = _by_key(base_doc.get("safety"), "config", f"{base_ref}:{rel}.safety")
    head_safety = _by_key(head_doc.get("safety"), "config", f"{rel}.safety")
    for cfg, b_item in sorted(base_safety.items()):
        h_item = head_safety.get(cfg)
        if h_item is None:
            errors.append(f"{rel}: removed safety config {cfg!r} (required by {base_ref})")
            continue
        b_floor = b_item.get("min_states", 1)
        h_floor = h_item.get("min_states", 1)
        if not isinstance(b_floor, int) or isinstance(b_floor, bool):
            b_floor = 1
        if not isinstance(h_floor, int) or isinstance(h_floor, bool) or h_floor < b_floor:
            errors.append(f"{rel}: safety {cfg!r} lowered min_states from {b_floor} to {h_floor!r}")

    for section in ("liveness", "weaker"):
        base_map = _by_key(base_doc.get(section), "config", f"{base_ref}:{rel}.{section}")
        head_map = _by_key(head_doc.get(section), "config", f"{rel}.{section}")
        for cfg, b_item in sorted(base_map.items()):
            h_item = head_map.get(cfg)
            if h_item is None:
                errors.append(f"{rel}: removed {section} config {cfg!r} (required by {base_ref})")
            elif section == "weaker" and h_item.get("expected_invariant") != b_item.get("expected_invariant"):
                errors.append(
                    f"{rel}: weaker {cfg!r} changed expected_invariant from {b_item.get('expected_invariant')!r} "
                    f"to {h_item.get('expected_invariant')!r}"
                )

    base_flips = _by_key(base_doc.get("flips"), "name", f"{base_ref}:{rel}.flips")
    head_flips = _by_key(head_doc.get("flips"), "name", f"{rel}.flips")
    for name, b_item in sorted(base_flips.items()):
        h_item = head_flips.get(name)
        if h_item is None:
            errors.append(f"{rel}: removed guard flip {name!r} (required by {base_ref})")
        elif h_item.get("invariant") != b_item.get("invariant"):
            errors.append(f"{rel}: guard flip {name!r} changed invariant from {b_item.get('invariant')!r} to {h_item.get('invariant')!r}")
    return errors


def check_lock(repo: Path, base_ref: str, spec_dirs: list[str], manifest_rel: str | None = None) -> tuple[list[str], dict[str, int]]:
    """Compare base specs and manifests against the working tree."""
    commit = git_resolve(repo, base_ref)
    tracked = git_ls_tree(repo, commit)
    errors: list[str] = []
    spec_files = [p for p in tracked if Path(p).suffix in SPEC_SUFFIXES and under_dirs(p, spec_dirs)]
    for rel in sorted(spec_files):
        head_path = repo / rel
        if not head_path.is_file():
            errors.append(f"deleted spec file {rel!r} (present on {base_ref})")
            continue
        if Path(rel).suffix == ".cfg":
            b_cfg = parse_cfg(git_show(repo, commit, rel))
            h_cfg = parse_cfg(head_path.read_text(encoding="utf-8"))
            b_invs, h_invs = b_cfg["invariants"], h_cfg["invariants"]
            b_props, h_props = b_cfg["properties"], h_cfg["properties"]
            errors.extend(f"{rel}: dropped INVARIANT {name!r} (present on {base_ref})" for name in sorted(b_invs - h_invs))
            errors.extend(f"{rel}: dropped PROPERTY {name!r} (present on {base_ref})" for name in sorted(b_props - h_props))
            if b_cfg["check_deadlock"] and not h_cfg["check_deadlock"]:
                errors.append(f"{rel}: disabled CHECK_DEADLOCK (enabled on {base_ref})")

    manifests = [manifest_rel] if manifest_rel else [p for p in tracked if Path(p).name == MANIFEST_NAME and under_dirs(p, spec_dirs)]
    checked_manifests = 0
    for rel in sorted(manifests):
        if rel not in tracked:
            continue
        checked_manifests += 1
        head_path = repo / rel
        if not head_path.is_file():
            errors.append(f"deleted manifest {rel!r} (present on {base_ref})")
            continue
        base_doc = load_json_text(git_show(repo, commit, rel), f"{base_ref}:{rel}")
        head_doc = load_json_text(head_path.read_text(encoding="utf-8"), rel)
        errors.extend(compare_manifests(rel, base_doc, head_doc, base_ref))
    return errors, {"specs": len(spec_files), "manifests": checked_manifests}


def _norm_status(raw: object) -> str | None:
    return STATUS_ALIASES.get(raw) if isinstance(raw, str) else None


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_safety_entries(entries: list, base_floors: dict[str, int]) -> tuple[list[str], set[str]]:
    errors: list[str] = []
    seen: set[str] = set()
    for idx, item in enumerate(entries):
        if not isinstance(item, dict) or not isinstance(item.get("config"), str) or not item["config"].strip():
            errors.append(f"safety[{idx}]: missing non-empty 'config'")
            continue
        cfg = item["config"].strip()
        seen.add(cfg)
        status = _norm_status(item.get("status"))
        if status != "checked":
            reason = f" ({item.get('reason')})" if item.get("reason") else ""
            errors.append(f"safety {cfg!r}: status is {item.get('status')!r}, must be 'checked'{reason}")
            continue
        if item.get("queue_empty") is not True:
            errors.append(f"safety {cfg!r}: queue_empty must be true (incomplete search is not-checked)")
        states = item.get("distinct_states")
        own_floor = item.get("min_states", 1)
        floor = max(1, own_floor if _is_int(own_floor) else 1, base_floors.get(cfg, 1))
        if not _is_int(states) or states < floor:
            errors.append(f"safety {cfg!r}: distinct_states {states!r} < floor {floor}")
    return errors, seen


def _check_liveness_entries(entries: list, strict: bool) -> tuple[list[str], list[str], set[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    seen: set[str] = set()
    for idx, item in enumerate(entries):
        if not isinstance(item, dict) or not isinstance(item.get("config"), str) or not item["config"].strip():
            errors.append(f"liveness[{idx}]: missing non-empty 'config'")
            continue
        cfg = item["config"].strip()
        seen.add(cfg)
        status = _norm_status(item.get("status"))
        if status == "checked":
            incomplete = (
                item.get("queue_empty") is not True
                or not _is_int(item.get("distinct_states"))
                or item["distinct_states"] < 1
            )
            if not incomplete:
                continue
            reason = str(item.get("reason") or "incomplete or empty search")
            if strict:
                errors.append(f"liveness {cfg!r}: checked claim rejected ({reason})")
            else:
                warnings.append(f"::warning::not-checked: {cfg}: {reason}")
            continue
        if status == "not-checked":
            reason = str(item.get("reason") or "unfinished search")
            if strict:
                errors.append(f"liveness {cfg!r}: not-checked ({reason})")
            else:
                warnings.append(f"::warning::not-checked: {cfg}: {reason}")
        else:
            errors.append(f"liveness {cfg!r}: status is {item.get('status')!r} (counterexample or invalid status)")
    return errors, warnings, seen


def _check_expected_failure(entries: list, kind: str, key: str, require_guard_once: bool) -> tuple[list[str], set[str]]:
    errors: list[str] = []
    seen: set[str] = set()
    for idx, item in enumerate(entries):
        if not isinstance(item, dict) or not isinstance(item.get(key), str) or not item[key].strip():
            errors.append(f"{kind}[{idx}]: missing non-empty {key!r}")
            continue
        name = item[key].strip()
        seen.add(name)
        status = _norm_status(item.get("status"))
        if status != "counterexample":
            errors.append(f"{kind} {name!r}: expected 'counterexample', got {item.get('status')!r}")
            continue
        expected = item.get("expected_invariant")
        violated = item.get("violated_invariant")
        if not isinstance(expected, str) or not expected.strip():
            errors.append(f"{kind} {name!r}: missing expected_invariant")
        elif violated != expected:
            errors.append(f"{kind} {name!r}: violated {violated!r}, expected {expected!r}")
        trace_len = item.get("trace_len")
        if not _is_int(trace_len) or trace_len < 1:
            errors.append(f"{kind} {name!r}: trace_len {trace_len!r} must be >= 1")
        if require_guard_once:
            occ = item.get("guard_occurrences")
            if not _is_int(occ) or occ != 1:
                errors.append(f"{kind} {name!r}: guard_occurrences is {occ!r}, must be 1")
    return errors, seen


def _working_tree_manifests(repo: Path, spec_dirs: list[str]) -> list[str]:
    proc = git_run(repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
    if proc.returncode == 0 and proc.stdout:
        paths = [p for p in proc.stdout.split("\0") if p]
    else:
        paths = [p.relative_to(repo).as_posix() for p in repo.rglob(MANIFEST_NAME) if p.is_file()]
    return sorted(p for p in paths if Path(p).name == MANIFEST_NAME and under_dirs(p, spec_dirs) and (repo / p).is_file())


def load_required_manifests(repo: Path, base_ref: str | None, manifest_path: Path | None, spec_dirs: list[str]) -> list[tuple[str, dict]]:
    if manifest_path is not None:
        return [(str(manifest_path), load_json_text(manifest_path.read_text(encoding="utf-8"), str(manifest_path)))]
    # Load working-tree manifests first so newly added protocols/configs are enforced,
    # then base manifests last so base expectations always win on conflicts.
    out = [(rel, load_json_text((repo / rel).read_text(encoding="utf-8"), rel)) for rel in _working_tree_manifests(repo, spec_dirs)]
    if not base_ref:
        return out
    commit = git_resolve(repo, base_ref)
    tracked = git_ls_tree(repo, commit)
    rels = sorted(p for p in tracked if Path(p).name == MANIFEST_NAME and under_dirs(p, spec_dirs))
    out.extend((f"{base_ref}:{rel}", load_json_text(git_show(repo, commit, rel), f"{base_ref}:{rel}")) for rel in rels)
    return out


def _extract_manifest_reqs(
    manifests: list[tuple[str, dict]],
) -> tuple[dict[str, int], set[str], set[str], dict[str, str], dict[str, str]]:
    base_floors: dict[str, int] = {}
    req_safety: set[str] = set()
    req_liveness: set[str] = set()
    req_weaker: dict[str, str] = {}
    req_flips: dict[str, str] = {}
    for label, doc in manifests:
        for cfg, item in _by_key(doc.get("safety"), "config", f"{label}.safety").items():
            req_safety.add(cfg)
            floor = item.get("min_states", 1)
            base_floors[cfg] = max(base_floors.get(cfg, 1), floor if _is_int(floor) else 1)
        req_liveness.update(_by_key(doc.get("liveness"), "config", f"{label}.liveness"))
        for cfg, item in _by_key(doc.get("weaker"), "config", f"{label}.weaker").items():
            req_weaker[cfg] = str(item.get("expected_invariant", ""))
        for name, item in _by_key(doc.get("flips"), "name", f"{label}.flips").items():
            req_flips[name] = str(item.get("invariant", ""))
    return base_floors, req_safety, req_liveness, req_weaker, req_flips


def _check_manifest_coverage(
    req_map: dict[str, str],
    seen: set[str],
    entries: list,
    kind: str,
    key: str,
) -> list[str]:
    by_key = {i[key].strip(): i for i in entries if isinstance(i, dict) and isinstance(i.get(key), str)}
    errors: list[str] = []
    for name, inv in sorted(req_map.items()):
        if name not in seen:
            errors.append(f"report missing required {kind} {name!r}")
        elif inv and by_key[name].get("violated_invariant") != inv:
            errors.append(f"{kind} {name!r}: base manifest expects violation {inv!r}")
    return errors


def check_report(report: dict, manifests: list[tuple[str, dict]], strict_liveness: bool = False) -> tuple[list[str], list[str]]:
    """Validate report against anti-verification-theater rules and optional required manifests."""
    base_floors, req_safety, req_liveness, req_weaker, req_flips = _extract_manifest_reqs(manifests)

    for section in ("safety", "liveness", "weaker", "flips"):
        if section in report and not isinstance(report[section], list):
            return [f"report.{section} must be a list"], []

    safety_list = report.get("safety", [])
    liveness_list = report.get("liveness", [])
    weaker_list = report.get("weaker", [])
    flips_list = report.get("flips", [])
    if not (safety_list or liveness_list or weaker_list or flips_list):
        return ["report is empty: record at least one safety, liveness, weaker, or flip result"], []

    s_err, seen_safety = _check_safety_entries(safety_list, base_floors)
    l_err, warnings, seen_liveness = _check_liveness_entries(liveness_list, strict_liveness)
    w_err, seen_weaker = _check_expected_failure(weaker_list, "weaker", "config", require_guard_once=False)
    f_err, seen_flips = _check_expected_failure(flips_list, "flips", "name", require_guard_once=True)
    errors = s_err + l_err + w_err + f_err
    errors.extend(f"report missing required safety config {cfg!r}" for cfg in sorted(req_safety - seen_safety))
    errors.extend(f"report missing required liveness config {cfg!r}" for cfg in sorted(req_liveness - seen_liveness))
    errors.extend(_check_manifest_coverage(req_weaker, seen_weaker, weaker_list, "weaker config", "config"))
    errors.extend(_check_manifest_coverage(req_flips, seen_flips, flips_list, "guard flip", "name"))
    return errors, warnings


def cmd_lock(args: argparse.Namespace) -> int:
    try:
        errors, stats = check_lock(args.repo.resolve(), args.base, args.spec_dir or [], args.manifest)
    except RuntimeError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    for err in errors:
        print(f"spec-lock: {err}", file=sys.stderr)
    if errors:
        return 1
    print(f"spec-lock ok: {stats['specs']} spec file(s), {stats['manifests']} manifest(s) verified against {args.base}")
    return 0


def cmd_check_report(args: argparse.Namespace) -> int:
    try:
        raw = sys.stdin.read() if args.report == "-" else Path(args.report).read_text(encoding="utf-8")
        report = load_json_text(raw, args.report)
        manifests = load_required_manifests(args.repo.resolve(), args.base, args.manifest, args.spec_dir or [])
        errors, warnings = check_report(report, manifests, strict_liveness=args.strict_liveness)
    except (OSError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    for warn in warnings:
        print(warn)
    for err in errors:
        print(f"spec-report: {err}", file=sys.stderr)
    if errors:
        return 1
    print(f"spec-report ok: {len(warnings)} warning(s)")
    return 0


class SelfTest:
    """Offline proof in a temp git repo for lock and check-report."""

    def __init__(self, repo: Path) -> None:
        self.repo = repo
        self.failures: list[str] = []
        self.env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.invalid",
        }
        self.base_cfg = (
            "(* Nested (* block *) comment INVARIANT Fake *)\n"
            "SPECIFICATION Spec\n"
            "\\* line comment INVARIANT Ignored\n"
            "INVARIANTS\n"
            "  TypeOK\n"
            "  OwedIsFindable\n"
            "PROPERTY EventuallySettled\n"
        )
        self.base_manifest = {
            "safety": [{"config": "models/Proto.cfg", "min_states": 500}],
            "liveness": [{"config": "models/ProtoLive.cfg"}],
            "weaker": [{"config": "models/ProtoSplit.cfg", "expected_invariant": "OwedIsFindable"}],
            "flips": [{"name": "sticky-erase", "invariant": "EraseSticky", "spec": "models/Proto.tla"}],
        }

    def expect(self, name: str, ok: bool) -> None:
        if not ok:
            self.failures.append(name)

    def git(self, *args: str) -> None:
        subprocess.run(["git", "-C", str(self.repo), *args], check=True, capture_output=True, text=True, env=self.env)

    def cli(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(list(args))
        return code, out.getvalue(), err.getvalue()

    def setup(self) -> None:
        self.git("init", "-q", "-b", "main")
        models = self.repo / "models"
        models.mkdir()
        (models / "Proto.tla").write_text("---- MODULE Proto ----\n====\n", encoding="utf-8")
        (models / "Proto.cfg").write_text(self.base_cfg, encoding="utf-8")
        (models / "ProtoLive.cfg").write_text("SPECIFICATION LiveSpec\nPROPERTIES\n  EventuallySettled\n", encoding="utf-8")
        (models / "ProtoSplit.cfg").write_text("SPECIFICATION Spec\nINVARIANT OwedIsFindable\n", encoding="utf-8")
        (models / MANIFEST_NAME).write_text(json.dumps(self.base_manifest, indent=2) + "\n", encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        self.git("checkout", "-q", "-b", "feat/check")

    def test_lock(self) -> None:
        models = self.repo / "models"
        # Adding an invariant and raising min_states passes.
        (models / "Proto.cfg").write_text(self.base_cfg.replace("OwedIsFindable", "OwedIsFindable\n  ExtraInv"), encoding="utf-8")
        stronger = json.loads(json.dumps(self.base_manifest))
        stronger["safety"][0]["min_states"] = 600
        (models / MANIFEST_NAME).write_text(json.dumps(stronger, indent=2) + "\n", encoding="utf-8")
        self.expect("adding invariant and raising floor passes", self.cli("lock", "--repo", str(self.repo), "--base", "main")[0] == 0)

        # Dropping an invariant fails.
        (models / "Proto.cfg").write_text(self.base_cfg.replace("OwedIsFindable", ""), encoding="utf-8")
        code, _, err = self.cli("lock", "--repo", str(self.repo), "--base", "main")
        self.expect("dropping INVARIANT fails", code == 1 and "OwedIsFindable" in err)

        # Dropping a PROPERTY fails.
        (models / "Proto.cfg").write_text(self.base_cfg.replace("EventuallySettled", ""), encoding="utf-8")
        code, _, err = self.cli("lock", "--repo", str(self.repo), "--base", "main")
        self.expect("dropping PROPERTY fails", code == 1 and "EventuallySettled" in err)
        (models / "Proto.cfg").write_text(self.base_cfg, encoding="utf-8")

        # Disabling CHECK_DEADLOCK fails.
        (models / "Proto.cfg").write_text(self.base_cfg + "CHECK_DEADLOCK FALSE\n", encoding="utf-8")
        code, _, err = self.cli("lock", "--repo", str(self.repo), "--base", "main")
        self.expect("disabling CHECK_DEADLOCK fails", code == 1 and "CHECK_DEADLOCK" in err)
        (models / "Proto.cfg").write_text(self.base_cfg, encoding="utf-8")

        # Deleting a spec file fails.
        (models / "ProtoSplit.cfg").unlink()
        code, _, err = self.cli("lock", "--repo", str(self.repo), "--base", "main")
        self.expect("deleting spec file fails", code == 1 and "ProtoSplit.cfg" in err)
        (models / "ProtoSplit.cfg").write_text("SPECIFICATION Spec\nINVARIANT OwedIsFindable\n", encoding="utf-8")

        # Weakening manifest (lowering min_states + dropping flip) fails against main.
        weaker = json.loads(json.dumps(self.base_manifest))
        weaker["safety"][0]["min_states"] = 100
        weaker["flips"] = []
        (models / MANIFEST_NAME).write_text(json.dumps(weaker, indent=2) + "\n", encoding="utf-8")
        code, _, err = self.cli("lock", "--repo", str(self.repo), "--base", "main")
        self.expect("weakening manifest fails", code == 1 and "lowered min_states" in err and "sticky-erase" in err)
        (models / MANIFEST_NAME).write_text(json.dumps(self.base_manifest, indent=2) + "\n", encoding="utf-8")

    def test_report(self) -> None:
        good = {
            "safety": [{"config": "models/Proto.cfg", "status": "checked", "distinct_states": 550, "min_states": 500, "queue_empty": True}],
            "liveness": [{"config": "models/ProtoLive.cfg", "status": "checked", "queue_empty": True, "distinct_states": 120}],
            "weaker": [
                {
                    "config": "models/ProtoSplit.cfg",
                    "status": "counterexample",
                    "expected_invariant": "OwedIsFindable",
                    "violated_invariant": "OwedIsFindable",
                    "trace_len": 4,
                }
            ],
            "flips": [
                {
                    "name": "sticky-erase",
                    "status": "counterexample",
                    "expected_invariant": "EraseSticky",
                    "violated_invariant": "EraseSticky",
                    "guard_occurrences": 1,
                    "trace_len": 3,
                }
            ],
        }
        rpt = self.repo / "report.json"

        def run_rpt(doc: dict, *extra: str) -> tuple[int, str, str]:
            rpt.write_text(json.dumps(doc), encoding="utf-8")
            return self.cli("check-report", str(rpt), "--repo", str(self.repo), "--base", "main", *extra)

        self.expect("good report passes", run_rpt(good)[0] == 0)

        # Safety not-checked fails.
        bad = json.loads(json.dumps(good))
        bad["safety"][0]["status"] = "not-checked"
        self.expect("not-checked safety fails", run_rpt(bad)[0] == 1)

        # Safety below base min_states fails even if report lowers min_states.
        bad = json.loads(json.dumps(good))
        bad["safety"][0]["distinct_states"] = 200
        bad["safety"][0]["min_states"] = 100
        self.expect("states below base floor fail", run_rpt(bad)[0] == 1)

        # Liveness not-checked warns and passes unless --strict-liveness.
        warn_doc = json.loads(json.dumps(good))
        warn_doc["liveness"][0] = {"config": "models/ProtoLive.cfg", "status": "not-checked", "reason": "timeout"}
        code, out, _ = run_rpt(warn_doc)
        self.expect("not-checked liveness warns", code == 0 and "::warning::not-checked:" in out)
        self.expect("strict liveness fails not-checked", run_rpt(warn_doc, "--strict-liveness")[0] == 1)

        # Liveness checked without queue_empty/distinct_states is incomplete (not-checked).
        hollow = json.loads(json.dumps(good))
        hollow["liveness"][0] = {"config": "models/ProtoLive.cfg", "status": "checked"}
        code, out, _ = run_rpt(hollow)
        self.expect("hollow checked liveness warns", code == 0 and "::warning::not-checked:" in out)
        self.expect("strict liveness fails hollow checked", run_rpt(hollow, "--strict-liveness")[0] == 1)

        # Liveness claiming checked with incomplete queue or 0 states warns / fails strict.
        incomplete = json.loads(json.dumps(good))
        incomplete["liveness"][0] = {"config": "models/ProtoLive.cfg", "status": "checked", "queue_empty": False, "distinct_states": 0}
        code, out, _ = run_rpt(incomplete)
        self.expect("incomplete checked liveness warns", code == 0 and "::warning::not-checked:" in out)
        self.expect("strict liveness fails incomplete checked liveness", run_rpt(incomplete, "--strict-liveness")[0] == 1)

        # Newly added safety config in working-tree manifest must also appear in the report.
        added = json.loads(json.dumps(self.base_manifest))
        added["safety"].append({"config": "models/NewProto.cfg", "min_states": 50})
        (self.repo / "models" / MANIFEST_NAME).write_text(json.dumps(added, indent=2) + "\n", encoding="utf-8")
        self.expect("report missing newly added working-tree safety config fails", run_rpt(good)[0] == 1)
        (self.repo / "models" / MANIFEST_NAME).write_text(json.dumps(self.base_manifest, indent=2) + "\n", encoding="utf-8")

        # Liveness counterexample always fails.
        bad = json.loads(json.dumps(good))
        bad["liveness"][0]["status"] = "counterexample"
        self.expect("liveness counterexample fails", run_rpt(bad)[0] == 1)

        # Weaker config passing or wrong invariant fails.
        bad = json.loads(json.dumps(good))
        bad["weaker"][0]["status"] = "checked"
        self.expect("passing weaker config fails", run_rpt(bad)[0] == 1)
        bad = json.loads(json.dumps(good))
        bad["weaker"][0]["violated_invariant"] = "TypeOK"
        self.expect("wrong weaker invariant fails", run_rpt(bad)[0] == 1)

        # Flip with guard_occurrences != 1 or missing required entry fails.
        bad = json.loads(json.dumps(good))
        bad["flips"][0]["guard_occurrences"] = 2
        self.expect("flip guard_occurrences != 1 fails", run_rpt(bad)[0] == 1)
        bad = json.loads(json.dumps(good))
        bad["flips"] = []
        self.expect("missing base-required flip fails", run_rpt(bad)[0] == 1)


def cmd_self_test(_args: argparse.Namespace) -> int:
    with tempfile.TemporaryDirectory(prefix="spec-lock-self-test-") as tmp:
        test = SelfTest(Path(tmp).resolve())
        test.setup()
        test.test_lock()
        test.test_report()
    for name in test.failures:
        print(f"FAIL {name}", file=sys.stderr)
    print("self-test: ok" if not test.failures else f"self-test: {len(test.failures)} failed")
    return 1 if test.failures else 0


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--repo", type=Path, default=Path("."), help="git repository root (default: .)")
    common.add_argument("--spec-dir", action="append", help="restrict check to spec directory prefix (repeatable)")

    parser = argparse.ArgumentParser(prog="spec-lock.py", description="Guard protocol specs and checker reports.")
    sub = parser.add_subparsers(dest="command", required=True)

    lk = sub.add_parser("lock", parents=[common], help="guard specs, .cfg invariants/properties, and spec-lock.json against --base")
    lk.add_argument("--base", required=True, help="base git ref (for example origin/main)")
    lk.add_argument("--manifest", help="explicit repo-relative path to spec-lock.json")
    lk.set_defaults(func=cmd_lock)

    cr = sub.add_parser("check-report", parents=[common], help="verify checker JSON report against anti-verification-theater rules")
    cr.add_argument("report", help="path to checker JSON report, or '-' for stdin")
    cr.add_argument("--base", help="base git ref to read required spec-lock.json manifest(s) from")
    cr.add_argument("--manifest", type=Path, help="local spec-lock.json manifest file")
    cr.add_argument("--strict-liveness", action="store_true", help="fail on not-checked liveness entries")
    cr.set_defaults(func=cmd_check_report)

    st = sub.add_parser("self-test", help="prove lock and check-report catch weakening and theater offline")
    st.set_defaults(func=cmd_self_test)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
