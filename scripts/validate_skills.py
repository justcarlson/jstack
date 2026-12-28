#!/usr/bin/env python3
"""Validate jstack skills, manifests and size budgets. Stdlib only.

Checks:
- every skills/<name>/SKILL.md has frontmatter with name == folder and a
  non-empty description;
- no symlinks under skills/;
- relative Markdown links resolve and stay inside their own skills/<name>/,
  or point into a sibling that scripts/install.py declares as a dependency;
- all manifests share one version (plugin.json, .claude-plugin/plugin.json,
  .claude-plugin/marketplace.json, .codex-plugin/plugin.json);
- both hook configs parse and point at scripts that exist;
- .github/workflows/ci.yml runs the PR-body lint from skills/pr/scripts/check-pr-body.py;
- no CLAUDE.md at the repo root;
- every skill appears in README.md;
- description, body and rules sizes stay within size-budget.json, and total
  description, body and rules bytes stay at their ratchets;
- no skill duplicates canonical boilerplate owned by another skill;
- delivery workflows link the authority, draft and worker brief contracts they use;
- no dead references under skills/*/references/ or unwired scripts under skills/*/scripts/;
- each principles card stays small, keeps its shape and is linked once from the index;
- every rules/AGENTS.md bullet has a row in ENFORCEMENT.md that names an
  enforcer path that exists, or says `judgment`.

Run with --write-budget to regenerate size-budget.json from the current tree.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DESCRIPTION_CAP = 250
BODY_CAP = 6144
BUDGET_FILE = "size-budget.json"
METRICS = ("description_bytes", "body_bytes")
TOTAL = "total_description_bytes"
TOTAL_BODY = "total_body_bytes"
TOTAL_REFS = "total_reference_bytes"
RULES_BYTES = "rules_bytes"
CARD_LINES = 20
CARD_BYTES = 1200
CARD_FIELDS = ("Apply when:", "Check:", "Counter-signal:")
CANONICAL_PHRASES: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "sol-loop",
        (
            "every finding starts as **decline**",
            "never upgrade a nit to",
            "once `verdict: approve` arrives",
        ),
    ),
    (
        "full-send",
        (
            "disable auto-merge (`gh pr merge --disable-auto`)",
            "once every non-ci gate passes on the final head",
            "deleting unregenerable data",
            "deleting data that cannot be regenerated",
            "touching production or a host outside",
        ),
    ),
    (
        "prove",
        (
            "never bypass a `full-send` gate, captcha",
            "never route around these. record them with `block --class`",
            "proof and tests are different things",
            "source-text greps:",
        ),
    ),
    (
        "t3-launch-worktrees",
        (
            "never `ungroup` or move a thread",
            "passes the group on through `t3_thread_launch`",
        ),
    ),
    (
        "babysit-pr",
        (
            "codex-review-state:v1",
            "cap `@codex review` at 1 batched re-run",
            "post at most one `@codex review`",
        ),
    ),
    (
        "swarm",
        (
            "default to real: false",
            "lossless research / audit swarm",
            "lossless swarm (4 stages)",
        ),
    ),
    (
        "council",
        (
            "explicit-only: run `council` only when the user explicitly asks",
            "bring in your configured council delegates",
            "`<= 6/10` for missing/stale/mocked proof",
            "cap: 2 rounds",
        ),
    ),
    (
        "no-prose",
        (
            "architecture -> types/lint -> test -> prose",
        ),
    ),
    (
        "leaving-pr-comments",
        (
            "prefix every agent-authored comment",
            "if the harness does not expose a model name",
        ),
    ),
)
ENFORCEMENT_COVERAGES = frozenset({"validator", "script", "hook", "hook + prose", "judgment"})
ENFORCER_FILE_EXTS = (".py", ".ts", ".sh", ".json", ".yml", ".yaml", ".md")
REQUIRED_SKILL_INVARIANTS: tuple[tuple[str, str], ...] = (
    ("Never merge with `--admin`", "hooks/pre-tool-guard.py"),
    ("Never ungroup or move a thread out of its group", "hooks/pre-tool-guard.py"),
    ("Delegated children never call `watch_pull_request`", "hooks/pre-tool-guard.py"),
    ("Worktree `t3_thread_launch` supplies `baseRef`", "hooks/pre-tool-guard.py"),
    ("Worker file-scope isolation (`JSTACK_ALLOWED_GLOBS`)", "hooks/pre-tool-guard.py"),
    ("Wave admission, lease binding, and deterministic gate", "skills/swarm/scripts/wave.py"),
    ("Worker tool and compaction limits", "skills/swarm/scripts/worker_guard.py"),
    ("Single canonical owner and reference byte ratchet", "scripts/validate_skills.py"),
    ("Liveness `checked` requires completed nonempty search", "skills/model-protocol/scripts/spec-lock.py"),
    ("Distill cuts must not grow `slop_signals`", "skills/distill/scripts/distill-metrics.py"),
    ("Keep `.climb/` and `holdout.pin_files` untracked", "skills/hill-climb/scripts/climb.py"),
    ("No secrets in `~/.config/hindsight/sources.json`", "skills/hindsight/scripts/hindsight-discover"),
    ("No secrets or dangling aliases in `rig.json`", "skills/jstack-setup/scripts/jstack-rig.py"),
    ("Disjoint wave scopes and brief token cap", "skills/epic/scripts/epic-state.py"),
    ("Proof packet, guard replay, mutation, and test-bar checks", "skills/prove/scripts/proof-pack.py"),
    ("PR body shape and `## Review ledger` schema", "skills/pr/scripts/check-pr-body.py"),
    ("Review bot and CI readiness without duplicate watchers", "skills/babysit-pr/scripts/pr-wait"),
)
NON_SCRIPT_NAMES = frozenset({"README.md", "package.json", "__init__.py"})


class FrontmatterError(ValueError):
    pass


def split_frontmatter(text: str) -> tuple[str, str]:
    """Return (frontmatter, body). Body is everything after the closing ---."""
    if not text.startswith("---\n"):
        raise FrontmatterError("file must start with a --- frontmatter line")
    end = re.search(r"(?m)^---[ \t]*\n", text[4:])
    if not end:
        raise FrontmatterError("frontmatter has no closing --- line")
    return text[4 : 4 + end.start()], text[4 + end.end() :]


def _scalar(raw: str) -> str:
    raw = raw.strip()
    if not raw:
        return ""
    if raw[0] == '"':
        if not raw.endswith('"') or len(raw) < 2:
            raise FrontmatterError(f"unterminated double-quoted value: {raw}")
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise FrontmatterError(f"bad double-quoted value: {raw}") from exc
    if raw[0] == "'":
        if not raw.endswith("'") or len(raw) < 2:
            raise FrontmatterError(f"unterminated single-quoted value: {raw}")
        return raw[1:-1].replace("''", "'")
    if raw[0] in "[{&*!|>%@`":
        raise FrontmatterError(f"unsupported YAML value: {raw}")
    if re.search(r"(^|\s)#", raw):
        raw = re.split(r"(?:^|\s)#", raw, maxsplit=1)[0].rstrip()
    if ": " in raw:
        raise FrontmatterError(f"plain value contains ': ' (quote it): {raw}")
    return raw


def parse_frontmatter(fm: str) -> dict:
    """Parse the YAML subset skills use: mappings, scalars, and > or | blocks."""
    lines = fm.split("\n")
    root: dict = {}
    stack: list[tuple[int, dict]] = [(-1, root)]
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.strip() or line.lstrip().startswith("#"):
            i += 1
            continue
        if "\t" in line[: len(line) - len(line.lstrip())]:
            raise FrontmatterError("tabs are not allowed for indentation")
        indent = len(line) - len(line.lstrip(" "))
        match = re.match(r"^\s*([A-Za-z0-9_-]+):(?:\s+(.*))?$", line)
        if not match:
            raise FrontmatterError(f"cannot parse line: {line!r}")
        key, value = match.group(1), match.group(2) or ""
        while stack[-1][0] >= indent:
            stack.pop()
        parent = stack[-1][1]
        if key in parent:
            raise FrontmatterError(f"duplicate key: {key}")
        i += 1
        block = re.fullmatch(r"([>|])([+-]?)", value.strip())
        if block:
            style, chomp = block.groups()
            chunk: list[str] = []
            while i < len(lines) and (
                not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip(" ")) > indent
            ):
                chunk.append(lines[i])
                i += 1
            body = [ln.strip() for ln in chunk]
            while body and not body[-1]:
                body.pop()
            if style == ">":
                text = re.sub(r"(?<!\n)\n(?!\n)", " ", "\n".join(body))
                text = re.sub(r"\n(\n+)", r"\1", text)
            else:
                text = "\n".join(body)
            parent[key] = text if chomp == "-" else text + "\n"
        elif value.strip() == "":
            child: dict = {}
            parent[key] = child
            stack.append((indent, child))
        else:
            parent[key] = _scalar(value)
    return root


def skill_dirs(root: Path) -> list[Path]:
    return sorted(p for p in (root / "skills").iterdir() if p.is_dir() and not p.name.startswith("."))


def measure(root: Path) -> dict[str, dict[str, int]]:
    sizes = {}
    for d in skill_dirs(root):
        skill_md = d / "SKILL.md"
        if not skill_md.is_file():
            raise FileNotFoundError(f"skills/{d.name}/SKILL.md is missing")
        text = skill_md.read_text(encoding="utf-8")
        fm, body = split_frontmatter(text)
        meta = parse_frontmatter(fm)
        sizes[d.name] = {
            "description_bytes": len(str(meta.get("description", "")).encode("utf-8")),
            "body_bytes": len(body.encode("utf-8")),
        }
    return sizes


def build_budget(sizes: dict[str, dict[str, int]], root: Path | None = None) -> dict:
    base = root if root is not None else ROOT
    caps = {
        "description_bytes": DESCRIPTION_CAP,
        "body_bytes": BODY_CAP,
        TOTAL: total_descriptions(sizes),
        TOTAL_BODY: total_bodies(sizes),
        TOTAL_REFS: reference_bytes(base),
        RULES_BYTES: rules_bytes(base),
    }
    grandfathered = {}
    for name, size in sorted(sizes.items()):
        over = {m: size[m] for m in METRICS if size[m] > caps[m]}
        if over:
            grandfathered[name] = over
    return {
        "_comment": (
            "Caps are UTF-8 bytes. Grandfathered ceilings are exact current sizes and only "
            "ratchet down: shrink a skill, then run scripts/validate_skills.py --write-budget."
        ),
        "caps": caps,
        "grandfathered": grandfathered,
    }


def total_descriptions(sizes: dict[str, dict[str, int]]) -> int:
    return sum(size["description_bytes"] for size in sizes.values())


def total_bodies(sizes: dict[str, dict[str, int]]) -> int:
    return sum(size["body_bytes"] for size in sizes.values())


def rules_bytes(root: Path) -> int:
    rules = root / "rules" / "AGENTS.md"
    return len(rules.read_bytes()) if rules.is_file() else 0


def reference_bytes(root: Path) -> int:
    skills = root / "skills"
    if not skills.is_dir():
        return 0
    return sum(len(p.read_bytes()) for p in sorted(skills.rglob("*.md")) if p.name != "SKILL.md")


def _check_ratchet(errors: list[str], key: str, actual: int, ceiling: object, hint: str) -> None:
    if not isinstance(ceiling, int) or actual > ceiling:
        errors.append(f"skills: {key} {actual} > ratchet {ceiling}; {hint}")
    elif actual < ceiling:
        errors.append(f"{BUDGET_FILE}: {key} shrank to {actual}; lower the ratchet (--write-budget)")


def check_budget(root: Path, sizes: dict[str, dict[str, int]]) -> list[str]:
    path = root / BUDGET_FILE
    if not path.is_file():
        return [f"{BUDGET_FILE} is missing; run --write-budget"]
    budget = json.loads(path.read_text())
    caps = budget.get("caps", {})
    errors = []
    for metric, want in (("description_bytes", DESCRIPTION_CAP), ("body_bytes", BODY_CAP)):
        if caps.get(metric) != want:
            errors.append(f"{BUDGET_FILE}: caps.{metric} must be {want}")
    _check_ratchet(errors, TOTAL, total_descriptions(sizes), caps.get(TOTAL), "shorten descriptions")
    _check_ratchet(errors, TOTAL_BODY, total_bodies(sizes), caps.get(TOTAL_BODY), "trim skill prose")
    _check_ratchet(errors, TOTAL_REFS, reference_bytes(root), caps.get(TOTAL_REFS), "trim reference prose")
    _check_ratchet(errors, RULES_BYTES, rules_bytes(root), caps.get(RULES_BYTES), "trim rules/AGENTS.md")
    grand = budget.get("grandfathered", {})
    errors.extend(f"{BUDGET_FILE}: grandfathered skill {name} does not exist" for name in sorted(set(grand) - set(sizes)))
    for name, size in sorted(sizes.items()):
        ceilings = grand.get(name, {})
        errors.extend(f"{BUDGET_FILE}: {name}.{metric} is not a known metric" for metric in sorted(set(ceilings) - set(METRICS)))
        for metric in METRICS:
            cap = caps.get(metric, 0)
            actual = size[metric]
            ceiling = ceilings.get(metric)
            if ceiling is None:
                if actual > cap:
                    errors.append(f"skills/{name}: {metric} {actual} > cap {cap}")
            elif ceiling <= cap:
                errors.append(f"{BUDGET_FILE}: {name}.{metric} ceiling {ceiling} is not above the cap; remove it")
            elif actual > ceiling:
                errors.append(f"skills/{name}: {metric} {actual} > grandfathered ceiling {ceiling}")
            elif actual < ceiling:
                new = "remove the entry" if actual <= cap else f"lower it to {actual}"
                errors.append(f"{BUDGET_FILE}: {name}.{metric} shrank to {actual}; {new} (--write-budget)")
    return errors


LINK = re.compile(r"!?\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
REFDEF = re.compile(r"(?m)^ {0,3}\[[^\]\n]+\]:\s*<?(\S+?)>?(?:\s|$)")


def strip_code(text: str) -> str:
    text = re.sub(r"(?ms)^ {0,3}(```|~~~).*?^ {0,3}\1[^\n]*$", "", text)
    return re.sub(r"`[^`\n]*`", "", text)


def sibling_deps() -> dict[str, tuple[str, ...]]:
    """Dependencies declared in install.py; those siblings are always installed alongside."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        from install import DEPS
    finally:
        sys.path.pop(0)
    return DEPS


def check_links(skill: Path, deps: tuple[str, ...] = ()) -> list[str]:
    """Relative links must stay inside the skill, except into a declared sibling dependency."""
    errors = []
    root = skill.resolve()
    allowed = [(skill.parent / dep).resolve() for dep in deps]
    for md in sorted(skill.rglob("*.md")):
        text = strip_code(md.read_text(encoding="utf-8"))
        targets = LINK.findall(text) + REFDEF.findall(text)
        for target in targets:
            if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", target) or target.startswith("#"):
                continue
            path = target.split("#", 1)[0].split("?", 1)[0]
            if not path:
                continue
            rel = md.relative_to(skill.parent.parent)
            if path.startswith(("/", "~")):
                errors.append(f"{rel}: link {target} is absolute; use a path inside the skill")
                continue
            dest = (md.parent / path).resolve()
            inside = [r for r in (root, *allowed) if dest == r or r in dest.parents]
            if not inside:
                errors.append(f"{rel}: link {target} leaves skills/{skill.name}/")
            elif not dest.exists():
                errors.append(f"{rel}: link {target} does not resolve")
    return errors


SLOT_TAG = re.compile(r"<!-- (/?)jstack:slot:([A-Za-z0-9_-]+) -->")
SLOT_NAME = re.compile(r"^[a-z0-9][a-z0-9-]*\Z")


def check_slots(skill: Path) -> list[str]:
    """Rig slots in SKILL.md must be named in lowercase and opened and closed in matching pairs."""
    text = (skill / "SKILL.md").read_text(encoding="utf-8")
    rel = f"skills/{skill.name}/SKILL.md"
    errors: list[str] = []
    opened: str | None = None
    for closing, name in SLOT_TAG.findall(text):
        if not SLOT_NAME.match(name):
            errors.append(f"{rel}: slot name {name!r} must be lowercase letters, digits and hyphens")
        if closing:
            if opened != name:
                errors.append(f"{rel}: closing slot {name!r} does not match open slot {opened!r}")
                opened = None
            else:
                opened = None
        else:
            if opened is not None:
                errors.append(f"{rel}: slot {name!r} opened while {opened!r} is still open")
            opened = name
    if opened is not None:
        errors.append(f"{rel}: unclosed slot {opened!r}")
    return errors


def check_cards(root: Path) -> list[str]:
    """Each principles card stays small, keeps its fields, and the index links it exactly once."""
    skill = root / "skills" / "principles"
    if not (skill / "SKILL.md").is_file():
        return []
    index = strip_code((skill / "SKILL.md").read_text(encoding="utf-8"))
    links = [t.split("#", 1)[0] for t in LINK.findall(index)]
    errors = []
    for card in sorted((skill / "references").glob("*.md")):
        rel = f"skills/principles/references/{card.name}"
        text = card.read_text(encoding="utf-8")
        lines = [ln for ln in text.splitlines() if ln.strip()]
        if len(lines) > CARD_LINES or len(text.encode("utf-8")) > CARD_BYTES:
            errors.append(f"{rel}: {len(lines)} lines and {len(text.encode('utf-8'))} B; a card is at most {CARD_LINES} non-blank lines and {CARD_BYTES} B")
        missing = [f for f in CARD_FIELDS if not any(ln.startswith(f) for ln in lines)]
        if not text.startswith("# ") or missing:
            errors.append(f"{rel}: a card starts with '# Title' and has {', '.join(CARD_FIELDS)} lines; missing {missing or ['# Title']}")
        count = links.count(f"references/{card.name}")
        if count != 1:
            errors.append(f"{rel}: the principles index links it {count} times; link it once")
    return errors


ENFORCEMENT = "ENFORCEMENT.md"
BACKTICK = re.compile(r"`([^`\n]+)`")


def _enforcement_tables(text: str) -> tuple[list[list[str]], list[list[str]]]:
    """Return (rule_rows, skill_rows) parsed from ENFORCEMENT.md."""
    table_kind: str | None = None
    rule_rows: list[list[str]] = []
    skill_rows: list[list[str]] = []
    for line in text.splitlines():
        if not line.startswith("|"):
            table_kind = None
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) < 2 or not cells[0] or set(cells[0]) <= set("-: "):
            continue
        if cells[0] == "Rule":
            table_kind = "rules"
            continue
        if cells[0] == "Skill invariant":
            table_kind = "skills"
            continue
        (skill_rows if table_kind == "skills" else rule_rows).append(cells)
    return rule_rows, skill_rows


def _check_enforcer_paths(root: Path, label: str, enforcer: str, *, allow_judgment: bool = True) -> list[str]:
    paths = [t for t in BACKTICK.findall(enforcer) if "/" in t or t.endswith(ENFORCER_FILE_EXTS)]
    if not paths and (not allow_judgment or not enforcer.startswith("judgment")):
        return [f"{ENFORCEMENT}: row {label[:50]!r} names no enforcer path; name one or write judgment"]
    return [f"{ENFORCEMENT}: row {label[:50]!r} names {path}, which does not exist" for path in paths if not (root / path).exists()]


def _check_skill_enforcers(root: Path, skill_rows: list[list[str]]) -> list[str]:
    errors: list[str] = []
    seen: dict[str, str] = {}
    for row in skill_rows:
        invariant, enforcer = row[0], row[1]
        coverage = row[2] if len(row) >= 3 else ""
        if invariant in seen:
            errors.append(f"{ENFORCEMENT}: duplicate skill invariant {invariant[:50]!r}")
        seen[invariant] = enforcer
        if coverage not in ENFORCEMENT_COVERAGES:
            errors.append(f"{ENFORCEMENT}: skill row {invariant[:50]!r} has invalid coverage {coverage!r}")
        errors += _check_enforcer_paths(root, invariant, enforcer, allow_judgment=(coverage == "judgment"))
    for req_inv, req_path in REQUIRED_SKILL_INVARIANTS:
        if req_inv not in seen:
            errors.append(f"{ENFORCEMENT}: missing required skill invariant {req_inv!r}")
        elif req_path not in BACKTICK.findall(seen[req_inv]):
            errors.append(f"{ENFORCEMENT}: skill invariant {req_inv!r} must name `{req_path}`")
    return errors


def check_enforcement(root: Path) -> list[str]:
    """Every always-on bullet and required skill invariant maps to an existing enforcer path or `judgment`."""
    rules = root / "rules" / "AGENTS.md"
    if not rules.is_file():
        return []
    bullets = [ln[2:].strip() for ln in rules.read_text(encoding="utf-8").splitlines() if ln.startswith("- ")]
    table = root / ENFORCEMENT
    rule_rows, skill_rows = _enforcement_tables(table.read_text(encoding="utf-8")) if table.is_file() else ([], [])
    errors: list[str] = []
    for bullet in bullets:
        hits = [r for r in rule_rows if bullet.startswith(r[0])]
        if len(hits) != 1:
            errors.append(f"rules/AGENTS.md: bullet {bullet[:50]!r} has {len(hits)} rows in {ENFORCEMENT}; it needs exactly 1")
    for rule, enforcer, *_ in rule_rows:
        if not any(b.startswith(rule) for b in bullets):
            errors.append(f"{ENFORCEMENT}: row {rule[:50]!r} matches no rules/AGENTS.md bullet")
        errors += _check_enforcer_paths(root, rule, enforcer)
    return errors + _check_skill_enforcers(root, skill_rows)


# The version every release manifest must share. plugin.json at the repo root is the reference.
VERSION_FILES = (
    "plugin.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
)


def manifest_versions(root: Path) -> dict[str, str]:
    """Version string per manifest. A missing file or key reads as an empty string."""
    out = {}
    for rel in VERSION_FILES:
        out[rel] = str(json.loads((root / rel).read_text()).get("version", "")).strip()
    market = json.loads((root / ".claude-plugin/marketplace.json").read_text())
    for i, plugin in enumerate(market.get("plugins", [])):
        if isinstance(plugin, dict):
            out[f".claude-plugin/marketplace.json plugins[{i}]"] = str(plugin.get("version", "")).strip()
    return out


def check_versions(root: Path) -> list[str]:
    """Every manifest must carry the version in the root plugin.json. Names only the offenders."""
    try:
        versions = manifest_versions(root)
    except (OSError, ValueError) as exc:
        return [f"plugin manifest invalid: {exc}"]
    reference = versions.get("plugin.json", "")
    if not reference:
        return ["plugin.json: version must be non-empty"]
    errors = []
    empty = [k for k, v in versions.items() if not v]
    if empty:
        errors.append("manifest versions must be non-empty: " + ", ".join(empty))
    off = {k: v for k, v in versions.items() if v != reference}
    if not off:
        return errors
    differing = ", ".join(f"{k}={v or '<missing>'}" for k, v in off.items())
    return [*errors, f"manifest versions must all equal {reference} (plugin.json); differing: {differing}"]


def check_hooks(root: Path) -> list[str]:
    """Both hook configs must parse and reference scripts that exist."""
    errors: list[str] = []
    for rel in ("hooks.json", "hooks/hooks.json"):
        try:
            data = json.loads((root / rel).read_text())
        except (OSError, ValueError) as exc:
            errors.append(f"{rel}: cannot read as JSON ({exc.__class__.__name__})")
            continue
        text = json.dumps(data)
        scripts = sorted(set(re.findall(r"hooks/([\w.-]+\.py)", text)))
        if not scripts:
            errors.append(f"{rel}: no hook script referenced")
        errors.extend(f"{rel}: hooks/{name} does not exist" for name in scripts if not (root / "hooks" / name).is_file())
    antigravity = (root / "hooks.json")
    try:
        data = json.loads(antigravity.read_text())
        errors.extend(
            f"hooks.json: {hook_name}.Stop must be flat handler objects with a command"
            for hook_name, spec in data.items()
            for handler in spec.get("Stop", [])
            if "hooks" in handler or "command" not in handler
        )
    except (OSError, ValueError, AttributeError):
        pass
    if not (root / "rules" / "AGENTS.md").is_file():
        errors.append("rules/AGENTS.md is missing")
    return errors


PLUGIN_FILES = (".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json")


def market_errors(root: Path, rel: str, market: dict, plugin_rel: str, plugin: dict) -> list[str]:
    """A marketplace must list plugins named like `plugin_rel` whose source folder holds that manifest."""
    codex = plugin_rel.startswith(".codex")
    field = "source.path" if codex else "source"
    errors = [] if market.get("plugins") else [f"{rel}: plugins must be non-empty"]
    for i, entry in enumerate(market.get("plugins", [])):
        where = f"{rel} plugins[{i}]"
        if not isinstance(entry, dict):
            errors.append(f"{where}: must be an object")
            continue
        if entry.get("name") != plugin.get("name"):
            errors.append(f"{where}: name must match {plugin_rel}")
        src = entry.get("source")
        if codex:
            src = src.get("path", "") if isinstance(src, dict) else ""
        if not isinstance(src, str) or not src or not (root / src / plugin_rel).is_file():
            errors.append(f"{where}: {field} {src!r} must contain {plugin_rel}")
    return errors


def check_manifests(root: Path) -> list[str]:
    try:
        claude_plugin, codex_plugin, claude_market, codex_market = (json.loads((root / rel).read_text()) for rel in PLUGIN_FILES)
    except (OSError, ValueError) as exc:
        return [f"plugin manifest invalid: {exc}"]
    errors = market_errors(root, PLUGIN_FILES[2], claude_market, PLUGIN_FILES[0], claude_plugin)
    errors += market_errors(root, PLUGIN_FILES[3], codex_market, PLUGIN_FILES[1], codex_plugin)
    for rel, data in ((PLUGIN_FILES[0], claude_plugin), (PLUGIN_FILES[1], codex_plugin)):
        skills_ref = data.get("skills")
        if not isinstance(skills_ref, str) or not skills_ref.strip() or not (root / skills_ref).is_dir():
            errors.append(f"{rel}: skills path {skills_ref!r} must be a non-empty existing directory")
    if not (root / ".claude-plugin/icon.png").is_file():
        errors.append(".claude-plugin/icon.png is missing")
    iface = codex_plugin.get("interface")
    logo = iface.get("logo") if isinstance(iface, dict) else None
    if not isinstance(logo, str) or not logo.strip() or not (root / logo).is_file():
        errors.append(f".codex-plugin/plugin.json: interface.logo {logo!r} must be a non-empty existing file")
    return errors + check_versions(root) + check_hooks(root)


def check_skill(d: Path, deps: tuple[str, ...], readme: str) -> list[str]:
    rel = f"skills/{d.name}/SKILL.md"
    if not (d / "SKILL.md").is_file():
        return [f"{rel}: missing"]
    try:
        fm, _ = split_frontmatter((d / "SKILL.md").read_text(encoding="utf-8"))
        meta = parse_frontmatter(fm)
    except (FrontmatterError, UnicodeDecodeError) as exc:
        return [f"{rel}: {exc}"]
    errors: list[str] = []
    if meta.get("name") != d.name:
        errors.append(f"{rel}: name {meta.get('name')!r} must equal folder {d.name!r}")
    desc = meta.get("description")
    if not isinstance(desc, str) or not desc.strip():
        errors.append(f"{rel}: description must be a non-empty string")
    errors += check_links(d, deps) + check_slots(d)
    if f"`{d.name}`" not in readme:
        errors.append(f"README.md: skill `{d.name}` is not listed")
    return errors


def check_deps(deps: dict[str, tuple[str, ...]], skill_names: set[str]) -> list[str]:
    errors: list[str] = []
    for owner, needed in deps.items():
        if owner not in skill_names:
            errors.append(f"scripts/install.py: DEPS key {owner!r} has no folder under skills/")
        errors.extend(f"scripts/install.py: DEPS[{owner!r}] references unknown skill {dep!r}" for dep in needed if dep not in skill_names)
    return errors


def check_duplicate_boilerplate(root: Path) -> list[str]:
    """Fail when another skill or reference copies canonical policy prose owned by one skill."""
    errors: list[str] = []
    for d in skill_dirs(root):
        for md in sorted(d.rglob("*.md")):
            if md.name == "CREDITS.md":
                continue
            rel = md.relative_to(root).as_posix()
            text = md.read_text(encoding="utf-8").lower()
            for owner, phrases in CANONICAL_PHRASES:
                if d.name == owner:
                    continue
                errors.extend(
                    f"{rel}: duplicates canonical {owner} boilerplate ({phrase!r}); reference `{owner}` instead"
                    for phrase in phrases
                    if phrase in text
                )
    return errors


def check_delivery_links(root: Path) -> list[str]:
    """Keep the dispatch and publication contracts reachable from each caller."""
    orchestrators = ("epic/references/orchestrator.md", "swarm/references/orchestrator.md")
    contracts = {
        ("t3-launch-worktrees", "Dispatch"): ("epic/SKILL.md", "swarm/SKILL.md", *orchestrators),
        ("t3-launch-worktrees", "Worker briefs"): orchestrators,
        ("file-pr", "Authority"): (*orchestrators, "full-send/SKILL.md", "takeover/SKILL.md"),
        ("file-pr", "Review readiness"): (*orchestrators, "full-send/SKILL.md", "babysit-pr/SKILL.md"),
    }
    errors = []
    for (owner, heading), callers in contracts.items():
        doc = root / "skills" / owner / "SKILL.md"
        if not doc.is_file() or f"## {heading}" not in strip_code(doc.read_text()).splitlines():
            errors.append(f"skills/{owner}/SKILL.md: missing contract heading {heading!r}")
        anchor = heading.lower().replace(" ", "-")
        for caller in callers:
            path = root / "skills" / caller
            target = "../" * caller.count("/") + f"{owner}/SKILL.md#{anchor}"
            text = strip_code(path.read_text()) if path.is_file() else ""
            if target not in LINK.findall(text) + REFDEF.findall(text):
                errors.append(f"skills/{caller}: missing contract link to {target}")
    return errors


def check_wiring(root: Path, deps: dict[str, tuple[str, ...]], readme: str, ci_text: str) -> list[str]:
    """Fail on dead reference docs, unwired scripts, or unwired protocol skill gates."""
    errors = check_delivery_links(root)
    for d in skill_dirs(root):
        md_text = "\n".join(p.read_text(encoding="utf-8") for p in sorted(d.rglob("*.md")))
        refs = d / "references"
        if refs.is_dir():
            errors.extend(
                f"skills/{d.name}/references/{ref.name}: dead reference not named in skills/{d.name}/"
                for ref in sorted(refs.glob("*.md"))
                if ref.name not in md_text
            )
        scripts_dir = d / "scripts"
        if scripts_dir.is_dir():
            for sc in sorted(scripts_dir.rglob("*")):
                if not sc.is_file() or "__pycache__" in sc.parts or sc.suffix == ".pyc" or sc.name in NON_SCRIPT_NAMES:
                    continue
                if sc.name not in md_text and sc.name not in readme:
                    rel = sc.relative_to(root).as_posix()
                    errors.append(f"{rel}: unwired script not referenced in skills/{d.name}/ or README.md")
    if (root / "skills" / "model-protocol").is_dir():
        if "model-protocol" not in deps.get("epic", ()):
            errors.append("skills/model-protocol: missing from scripts/install.py DEPS['epic']")
        if "skills/model-protocol/scripts/spec-lock.py self-test" not in ci_text:
            errors.append(".github/workflows/ci.yml must run skills/model-protocol/scripts/spec-lock.py self-test")
    return errors


def validate(root: Path) -> list[str]:
    skills = root / "skills"
    errors = [f"{path.relative_to(root)}: symlinks are not allowed under skills/" for path in sorted(skills.rglob("*")) if path.is_symlink()]
    deps = sibling_deps()
    errors += check_deps(deps, {d.name for d in skill_dirs(root)})
    readme = (root / "README.md").read_text(encoding="utf-8") if (root / "README.md").is_file() else ""
    for d in skill_dirs(root):
        errors += check_skill(d, deps.get(d.name, ()), readme)
    errors += check_manifests(root)
    ci = root / ".github/workflows/ci.yml"
    ci_text = ci.read_text(encoding="utf-8") if ci.is_file() else ""
    if "skills/pr/scripts/check-pr-body.py" not in ci_text:
        errors.append(".github/workflows/ci.yml must run the PR-body lint from skills/pr/scripts/check-pr-body.py")
    errors += check_cards(root) + check_enforcement(root) + check_duplicate_boilerplate(root) + check_wiring(root, deps, readme, ci_text)
    if (root / "CLAUDE.md").exists():
        errors.append("CLAUDE.md must not exist at the repo root; keep rosters in your own config")
    if not errors:
        errors.extend(check_budget(root, measure(root)))
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--write-budget", action="store_true", help=f"rewrite {BUDGET_FILE} and exit")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    if args.write_budget:
        budget = build_budget(measure(root), root)
        (root / BUDGET_FILE).write_text(json.dumps(budget, indent=2) + "\n")
        print(f"wrote {BUDGET_FILE}: {len(budget['grandfathered'])} grandfathered skill(s)")
        return 0
    errors = validate(root)
    for error in errors:
        print(f"error: {error}", file=sys.stderr)
    if errors:
        return 1
    print(f"ok: {len(skill_dirs(root))} skills valid, version {manifest_versions(root)['plugin.json']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
