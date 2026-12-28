#!/usr/bin/env python3
"""Install jstack skills into agent clients' user skill folders.

Stdlib only. Links (or copies) each skills/<name> folder into the client's
skills folder. It never puts a binary on $PATH, and uninstall removes only
entries this checkout owns.

Rig rendering: when ~/.config/jstack/rig.json (or --rig PATH) exists, every
skill whose SKILL.md holds a `<!-- jstack:slot:NAME -->` block is rendered into
~/.local/share/jstack/rendered/skills/<name>/ (or --render-dir) and installed
from there. The slot grows by at most 1,024 bytes. Without a rig, installs are
the plain links or copies of skills/<name>.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SKILLS_DIR = REPO / "skills"
MARKER = ".jstack-install.json"
RIG_TOOL = REPO / "skills" / "jstack-setup" / "scripts" / "jstack-rig.py"
RIG_SCHEMA = "jstack.rig/1"
OVERLAY_CAP = 1024
SLOT = re.compile(r"<!-- jstack:slot:([a-z0-9][a-z0-9-]*) -->(.*?)<!-- /jstack:slot:\1 -->", re.DOTALL)
HOOK_MARK = "# jstack:managed-hook"
HOOKS = ("post-merge", "post-checkout")
CLIENTS = ("claude", "codex", "antigravity", "opencode")
# Never touch these names, even if a stray marker or link claims them.
PROTECTED = frozenset({"synced"})
# Skills removed from this repo; unmodified installer-owned entries are pruned on install/reconcile.
RETIRED_SKILLS = ("oc-sandbox",)
COPY_IGNORE = ("__pycache__", "*.py[cod]", ".DS_Store")

# Sibling skills each skill calls. Resolved transitively.
DEPS: dict[str, tuple[str, ...]] = {
    "sol-loop": ("prove", "swarm"),
    "council": ("prove", "sol-loop"),
    "full-send": ("sol-loop", "file-pr", "babysit-pr", "leaving-pr-comments", "pr", "prove", "swarm"),
    "full-stop": ("full-send",),
    "file-pr": ("babysit-pr", "leaving-pr-comments"),
    "babysit-pr": ("leaving-pr-comments", "full-send", "sol-loop", "file-pr"),
    "modernize": ("leaving-pr-comments",),
    "takeover": ("modernize", "file-pr", "babysit-pr", "leaving-pr-comments"),
    "bug": ("council", "leaving-pr-comments"),
    "epic": (
        "full-send",
        "prove",
        "model-protocol",
        "council",
        "sol-loop",
        "file-pr",
        "babysit-pr",
        "pr",
        "hindsight",
        "hill-climb",
        "distill",
        "swarm",
        "t3-launch-worktrees",
    ),
    "model-protocol": ("prove",),
    "hill-climb": ("prove", "sol-loop", "council", "full-send", "distill", "t3-launch-worktrees", "swarm"),
    "distill": ("prove", "sol-loop", "council", "file-pr", "pr", "full-send", "principles", "swarm"),
    "ci-retro": ("no-prose", "prove", "swarm"),
    "hindsight": ("principles", "prove", "swarm"),
    "hindsight-setup": ("hindsight",),
    "shift-left": ("principles", "hindsight", "model-protocol", "distill", "no-prose", "ci-retro", "prove"),
    "no-prose": ("principles", "prove", "council"),
    "jstack-setup": ("prove",),
    "prove": ("swarm",),
    "swarm": ("prove", "sol-loop", "council", "full-send", "file-pr", "pr", "babysit-pr", "t3-launch-worktrees"),
}


def available_skills() -> list[str]:
    return sorted(p.name for p in SKILLS_DIR.iterdir() if (p / "SKILL.md").is_file())


def resolve(selected: list[str], with_deps: bool = True) -> list[str]:
    known = set(available_skills())
    unknown = [s for s in selected if s not in known]
    if unknown:
        raise SystemExit(f"unknown skill(s): {', '.join(unknown)}")
    out: set[str] = set()
    stack = list(selected)
    while stack:
        name = stack.pop()
        if name in out:
            continue
        out.add(name)
        if with_deps:
            stack.extend(DEPS.get(name, ()))
    return sorted(out)


@dataclass(frozen=True)
class Target:
    client: str
    path: Path


def client_dirs(home: Path, client: str, env: dict[str, str]) -> list[Path]:
    """Skill folders for one client. `env` is empty when --home is explicit."""
    if client == "claude":
        return [home / ".claude" / "skills"]
    if client == "codex":
        return [Path(env.get("CODEX_HOME") or home / ".codex") / "skills"]
    if client == "antigravity":
        # Antigravity reads ~/.gemini/config/skills. T3-managed Antigravity
        # keeps a per-provider config folder; when its skills entry is a link
        # it already points here, so only add real folders.
        dirs = [home / ".gemini" / "config" / "skills"]
        t3 = home / ".t3" / "userdata" / "providers" / "antigravity"
        if t3.is_dir():
            for provider in sorted(t3.iterdir()):
                skills = provider / "config" / "skills"
                if skills.is_dir() and not skills.is_symlink():
                    dirs.append(skills)
        return dirs
    if client == "opencode":
        config = Path(env.get("XDG_CONFIG_HOME") or home / ".config")
        return [config / "opencode" / "skills"]
    raise ValueError(client)


def detected(home: Path, client: str, env: dict[str, str]) -> bool:
    if client == "claude":
        return (home / ".claude").exists()
    if client == "codex":
        return Path(env.get("CODEX_HOME") or home / ".codex").exists()
    if client == "antigravity":
        return (home / ".gemini").exists() or (
            home / ".t3" / "userdata" / "providers" / "antigravity"
        ).exists()
    if client == "opencode":
        return (Path(env.get("XDG_CONFIG_HOME") or home / ".config") / "opencode").exists()
    raise ValueError(client)


def choose(home: Path, client: str, env: dict[str, str]) -> list[str]:
    if client != "all":
        return [client]
    chosen = [c for c in CLIENTS if detected(home, c, env)]
    if not chosen:
        raise SystemExit(f"no supported client found under {home}; pass --client")
    return chosen


def targets(home: Path, client: str, env: dict[str, str]) -> list[Target]:
    return [Target(c, d) for c in choose(home, client, env) for d in client_dirs(home, c, env)]


def tree_digest(src: Path, follow: bool = False) -> str:
    """Deterministic SHA-256 of a skill folder, ignoring install markers, bytecode and Finder noise.

    With follow=True, symlinks are read through, so a rendered folder that links
    its static subfolders hashes like a real copy of itself.
    """
    h = hashlib.sha256()
    if follow:
        paths = sorted(
            Path(dirpath) / name for dirpath, _dirs, files in os.walk(src, followlinks=True) for name in files
        )
    else:
        paths = sorted(src.rglob("*"))
    for path in paths:
        rel = path.relative_to(src)
        if any(part in ("__pycache__", ".DS_Store", MARKER) for part in rel.parts):
            continue
        if path.suffix in (".pyc", ".pyo", ".pyd"):
            continue
        if path.is_symlink() and not follow:
            h.update(b"L" + rel.as_posix().encode("utf-8") + b"\0")
            h.update(os.readlink(path).encode("utf-8", errors="surrogateescape") + b"\0")
            continue
        if path.is_file():
            h.update(rel.as_posix().encode("utf-8") + b"\0")
            h.update(path.read_bytes() + b"\0")
    return h.hexdigest()


def read_marker(folder: Path) -> dict | None:
    """The install marker of a real folder, or None when it is missing, linked or unreadable."""
    marker = folder / MARKER
    if folder.is_symlink() or not folder.is_dir() or marker.is_symlink() or not marker.is_file():
        return None
    try:
        data = json.loads(marker.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def from_this_repo(data: dict) -> bool:
    """True when a marker's `source` is this checkout's absolute path."""
    source = data.get("source")
    try:
        return isinstance(source, str) and Path(source).is_absolute() and Path(source).resolve() == REPO.resolve()
    except (OSError, RuntimeError):
        return False


def is_rendered_dir(path: Path, name: str) -> bool:
    """True for a folder this checkout rendered: a real folder with our non-symlink render marker."""
    data = read_marker(path)
    return data is not None and bool(data.get("rendered")) and data.get("skill") == name and from_this_repo(data)


def owns_link(entry: Path) -> bool:
    """True only for entries this checkout installed.

    A symlink must point directly at the same-named child of this repo's skills/
    tree. A real folder must hold a non-symlink marker naming this repo's
    absolute path and matching entry.name. Anything else belongs to the user.
    """
    if entry.name in PROTECTED:
        return False
    if not entry.is_symlink():
        data = read_marker(entry)
        return data is not None and data.get("skill") == entry.name and from_this_repo(data)
    try:
        dest = entry.resolve(strict=False)
    except (OSError, RuntimeError):
        return False
    return dest.name == entry.name and (dest.parent == SKILLS_DIR.resolve() or is_rendered_dir(dest, entry.name))


def is_modified_copy(entry: Path) -> bool:
    """True when an owned copy-mode folder has local edits relative to its installed digest."""
    if entry.is_symlink() or not entry.is_dir():
        return False
    marker = entry / MARKER
    if marker.is_symlink() or not marker.is_file():
        return False
    try:
        recorded = json.loads(marker.read_text()).get("digest")
    except (OSError, ValueError):
        return True
    return not recorded or tree_digest(entry) != recorded


def status(entry: Path, name: str, mode: str, rendered: Path | None = None) -> str:
    """State of one installed entry. `rendered` is the folder it must come from, when a rig renders this skill."""
    src = (rendered if rendered is not None else SKILLS_DIR / name).resolve()
    if not entry.exists() and not entry.is_symlink():
        return "missing"
    if not owns_link(entry):
        return "conflict"
    if entry.is_symlink():
        if not entry.exists():
            return "broken"
        if entry.resolve() != src:
            return "stale"
        return "ok" if mode == "symlink" else "mode"
    data = json.loads((entry / MARKER).read_text())
    recorded = data.get("digest")
    current = tree_digest(entry)
    target = tree_digest(src, follow=rendered is not None)
    if not recorded or (current != recorded and current != target):
        return "modified"
    if data.get("version") != version() or recorded != target or current != target or data.get("skill") != name:
        return "stale"
    return "ok" if mode == "copy" else "mode"


def version() -> str:
    return json.loads((REPO / ".claude-plugin" / "plugin.json").read_text())["version"]


def remove(entry: Path) -> None:
    if entry.is_symlink() or entry.is_file():
        entry.unlink()
    else:
        shutil.rmtree(entry)


def place(entry: Path, name: str, mode: str, rendered: Path | None = None) -> None:
    src = rendered if rendered is not None else SKILLS_DIR / name
    if mode == "symlink":
        entry.symlink_to(src.resolve(), target_is_directory=True)
        return
    shutil.copytree(src, entry, symlinks=False, ignore=shutil.ignore_patterns(*COPY_IGNORE))
    marker = {
        "source": str(REPO.resolve()),
        "skill": name,
        "version": version(),
        "digest": tree_digest(src, follow=rendered is not None),
    }
    if rendered is not None:
        recorded = json.loads((rendered / MARKER).read_text())
        for key in ("source_digest", "rig_digest", "rendered_digest"):
            marker[key] = recorded.get(key)
    (entry / MARKER).write_text(json.dumps(marker, indent=2) + "\n")


# Rig rendering ------------------------------------------------------------


def rig_tool():
    """Load the rig validator from jstack-setup without leaving bytecode in the checkout."""
    loader = importlib.machinery.SourceFileLoader("jstack_rig", str(RIG_TOOL))
    spec = importlib.util.spec_from_loader("jstack_rig", loader)
    module = importlib.util.module_from_spec(spec)
    keep = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = keep
    return module


def load_rig(path: Path) -> dict:
    """Read and validate a rig file. Exits with a clear message when it is unusable."""
    try:
        rig = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"rig {path.name}: cannot read as JSON ({exc.__class__.__name__}); fix or remove it") from None
    problems = rig_tool().validate(rig)
    if problems:
        raise SystemExit("rig file is invalid:\n  " + "\n  ".join(problems))
    return rig


def rig_digest(rig: dict) -> str:
    return hashlib.sha256(json.dumps(rig, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


SWARM_DEFAULTS = {"swarm_orchestrator": "lead", "swarm_worker": "worker_cheap"}
EPIC_ROLES = ("council", "design", "fallback", "lead", "review", "worker_cheap", "worker_strong", *SWARM_DEFAULTS)
REVIEW_ROLES = ("review", "council", "lead", "worker_strong")
SWARM_ROLES = (*SWARM_DEFAULTS, "worker_strong", "review", "design", "fallback")


def _model_suffix(entry: dict) -> str:
    extra = []
    if entry.get("providers"):
        extra.append("spread " + ",".join(entry["providers"]))
    if entry.get("variant"):
        extra.append(f"variant {entry['variant']}")
    if entry.get("max_concurrent"):
        extra.append(f"max {entry['max_concurrent']}")
    return f" ({'; '.join(extra)})" if extra else ""


def render_role_line(role: str, entry: dict) -> str:
    """One compact line for a resolved role: optional (@alias), provider/model, spread, variant, concurrency."""
    alias = f" (@{entry['alias']})" if entry.get("alias") else ""
    return f"- Role {role}{alias}: `{entry['provider']}/{entry['model']}`{_model_suffix(entry)}"


def _format_member(entry: dict, *, include_limits: bool = False) -> str:
    alias = f"@{entry['alias']} " if entry.get("alias") else ""
    extra = []
    if include_limits and entry.get("providers"):
        extra.append("spread " + ",".join(entry["providers"]))
    if entry.get("variant"):
        extra.append(entry["variant"])
    if include_limits and entry.get("max_concurrent"):
        extra.append(f"max {entry['max_concurrent']}")
    suffix = f" ({'; '.join(extra)})" if extra else ""
    return f"{alias}`{entry['provider']}/{entry['model']}`{suffix}"


def render_roles(rig: dict, names: tuple[str, ...] = EPIC_ROLES, *, compact: bool = False) -> list[str]:
    """Keep every role visible. Oversized slots can refer to identical bindings by name."""
    tool = rig_tool()
    lines = []
    seen = {}
    for role in names:
        entries = tool.resolve_role_list(rig, role)
        if not entries and role in SWARM_DEFAULTS:
            entries = tool.resolve_role_list(rig, SWARM_DEFAULTS[role])
        if not entries and role == "fallback" and names == SWARM_ROLES and (fallback := tool.resolve_fallback(rig)):
            entries = [fallback]
        if len(entries) == 1:
            line = render_role_line(role, entries[0])
            if compact:
                match = next((name for name, entry in seen.items() if entry == entries[0]), None)
                if match:
                    line = min(line, f"- Role {role}: same as {match}", key=len)
                else:
                    seen[role] = entries[0]
            lines.append(line)
        elif len(entries) > 1:
            members = ", ".join(_format_member(e, include_limits=(role == "swarm_worker")) for e in entries)
            lines.append(f"- Role {role}: {members}")
    return lines


def render_slot_body(slot: str, rig: dict) -> str | None:
    """Replacement text for one slot, or None to keep the stock text. Known slots: `rig`, `roles`, `swarm-roles`, `review-roles`."""
    header = "\nLocal rig, rendered by jstack from the rig file. Edit the rig file, not this skill.\n"
    lines = []
    if slot == "rig":
        fallback = rig_tool().resolve_fallback(rig)
        if fallback:
            alias = f" (@{fallback['alias']})" if fallback.get("alias") else ""
            lines.append(f"- Fallback model{alias}: `{fallback['provider']}/{fallback['model']}`{_model_suffix(fallback)}")
        if rig.get("media_uploader"):
            lines.append(f"- Media uploader: `{rig['media_uploader']}`")
        for lane, tools in sorted((rig.get("lanes") or {}).items()):
            if tools:
                lines.append(f"- Lane {lane}: " + ", ".join(f"`{t}`" for t in tools))
    elif slot == "roles":
        if refs := rig.get("references"):
            lines.append("- References (read-only; grep before trusting memory): " + ", ".join(f"{n}=`{p}`" for n, p in sorted(refs.items())))
        roles = render_roles(rig)
        if len((header + "\n".join(roles + lines) + "\n").encode()) > OVERLAY_CAP:
            roles = render_roles(rig, compact=True)
        lines = roles + lines
    elif slot == "swarm-roles":
        lines = render_roles(rig, SWARM_ROLES)
    elif slot == "review-roles":
        lines = render_roles(rig, REVIEW_ROLES)
    if not lines:
        return None
    return header + "\n".join(lines) + "\n"


def render_text(text: str, rig: dict) -> str:
    def swap(match: re.Match[str]) -> str:
        body = render_slot_body(match.group(1), rig)
        if body is None:
            return match.group(0)
        return f"<!-- jstack:slot:{match.group(1)} -->{body}<!-- /jstack:slot:{match.group(1)} -->"

    return SLOT.sub(swap, text)


def has_slot(name: str) -> bool:
    skill_md = SKILLS_DIR / name / "SKILL.md"
    return skill_md.is_file() and SLOT.search(skill_md.read_text(encoding="utf-8")) is not None


def render_state(name: str, rig_dig: str, render_root: Path) -> str | None:
    """None when the rendered folder is current; otherwise why it is not."""
    out = render_root / name
    if not is_rendered_dir(out, name):
        return "not rendered"
    try:
        marker = json.loads((out / MARKER).read_text())
    except (OSError, ValueError):
        return "render marker unreadable"
    if marker.get("source_digest") != tree_digest(SKILLS_DIR / name):
        return "skill source changed"
    if marker.get("rig_digest") != rig_dig:
        return "rig changed"
    if marker.get("rendered_digest") != tree_digest(out):
        return "rendered folder edited"
    return None


def render_skill(name: str, rig: dict, rig_dig: str, render_root: Path) -> None:
    """Write render_root/<name>/ from the stock skill and the rig. Raises ValueError over the overlay cap."""
    src = SKILLS_DIR / name
    stock = (src / "SKILL.md").read_text(encoding="utf-8")
    text = render_text(stock, rig)
    growth = len(text.encode("utf-8")) - len(stock.encode("utf-8"))
    if growth > OVERLAY_CAP:
        raise ValueError(f"overlay adds {growth} bytes, over the {OVERLAY_CAP}-byte cap; trim the rig")
    out = render_root / name
    if (out.exists() or out.is_symlink()) and not is_rendered_dir(out, name):
        raise ValueError(f"{out.name} exists in the render folder and was not rendered by jstack")
    render_root.mkdir(parents=True, exist_ok=True)
    tmp = render_root / f".{name}.tmp"
    if tmp.exists() or tmp.is_symlink():
        remove(tmp)
    tmp.mkdir()
    (tmp / "SKILL.md").write_text(text, encoding="utf-8")
    for child in sorted(src.iterdir()):
        if child.name in ("SKILL.md", "__pycache__", ".DS_Store", MARKER):
            continue
        (tmp / child.name).symlink_to(child.resolve(), target_is_directory=child.is_dir())
    marker = {
        "source": str(REPO.resolve()),
        "skill": name,
        "version": version(),
        "rendered": True,
        "source_digest": tree_digest(src),
        "rig_digest": rig_dig,
        "rendered_digest": tree_digest(tmp),
    }
    (tmp / MARKER).write_text(json.dumps(marker, indent=2) + "\n")
    if out.exists() or out.is_symlink():
        remove(out)
    tmp.rename(out)


# Plugin bundle -----------------------------------------------------------
#
# Claude Code and Antigravity load jstack as one native plugin. The installer
# stages one rendered bundle (skills with rig slots filled, manifests, hooks,
# rules) and points both clients at it. Codex and OpenCode have no plugin
# format here, so they keep single-owner skill links.

PLUGIN_NAME = "jstack"
PLUGIN_CLIENTS = ("claude", "antigravity")
SKILL_CLIENTS = ("codex", "opencode")
BUNDLE_FILES = ("plugin.json", "hooks.json")
BUNDLE_DIRS = (".claude-plugin", "hooks", "rules")


def bundle_inputs_digest(rig_dig: str) -> str:
    """Digest of everything the bundle is built from, plus the rig."""
    h = hashlib.sha256()
    h.update(b"skills\0" + tree_digest(SKILLS_DIR).encode())
    for rel in BUNDLE_FILES:
        h.update(rel.encode() + b"\0" + (REPO / rel).read_bytes() + b"\0")
    for rel in BUNDLE_DIRS:
        h.update(rel.encode() + b"\0" + tree_digest(REPO / rel).encode())
    h.update(b"rig\0" + rig_dig.encode())
    return h.hexdigest()


def is_bundle(path: Path) -> bool:
    """True for a real folder this checkout staged: a non-symlink marker naming this repo."""
    data = read_marker(path)
    return data is not None and bool(data.get("bundle")) and from_this_repo(data)


def bundle_state(bundle: Path, rig_dig: str) -> str:
    if not bundle.exists() and not bundle.is_symlink():
        return "missing"
    if not is_bundle(bundle):
        return "conflict"
    data = json.loads((bundle / MARKER).read_text())
    if data.get("inputs") != bundle_inputs_digest(rig_dig) or data.get("bundle_digest") != tree_digest(bundle):
        return "stale"
    return "ok"


def build_bundle(bundle: Path, rig: dict | None, rig_dig: str) -> list[str]:
    """Stage the plugin bundle. Returns warnings (for example a slot over the overlay cap)."""
    warnings: list[str] = []
    if (bundle.exists() or bundle.is_symlink()) and not is_bundle(bundle):
        raise ValueError(f"{bundle} exists and was not staged by jstack")
    bundle.parent.mkdir(parents=True, exist_ok=True)
    tmp = bundle.parent / f".{bundle.name}.tmp"
    if tmp.exists() or tmp.is_symlink():
        remove(tmp)
    tmp.mkdir()
    ignore = shutil.ignore_patterns(*COPY_IGNORE)
    shutil.copytree(SKILLS_DIR, tmp / "skills", symlinks=False, ignore=ignore)
    for rel in BUNDLE_DIRS:
        shutil.copytree(REPO / rel, tmp / rel, symlinks=False, ignore=ignore)
    for rel in BUNDLE_FILES:
        shutil.copy2(REPO / rel, tmp / rel)
    if rig is not None:
        for name in available_skills():
            if not has_slot(name):
                continue
            skill_md = tmp / "skills" / name / "SKILL.md"
            stock = skill_md.read_text(encoding="utf-8")
            text = render_text(stock, rig)
            growth = len(text.encode("utf-8")) - len(stock.encode("utf-8"))
            if growth > OVERLAY_CAP:
                warnings.append(f"{name}: overlay adds {growth} bytes, over the {OVERLAY_CAP}-byte cap; bundled stock")
                continue
            skill_md.write_text(text, encoding="utf-8")
    marker = {
        "source": str(REPO.resolve()),
        "bundle": True,
        "version": version(),
        # A capped slot means the bundle does not match the rig, so it never reads as current.
        "inputs": bundle_inputs_digest("" if warnings else rig_dig),
        "bundle_digest": tree_digest(tmp),
    }
    (tmp / MARKER).write_text(json.dumps(marker, indent=2) + "\n")
    if bundle.exists() or bundle.is_symlink():
        remove(bundle)
    tmp.rename(bundle)
    return warnings


def global_plugins(home: Path) -> Path:
    return home / ".gemini" / "config" / "plugins"


def t3_profile_configs(home: Path) -> list[Path]:
    """Each distinct profile registry, excluding aliases of the global config."""
    t3 = home / ".t3" / "userdata" / "providers" / "antigravity"
    if not t3.is_dir():
        return []
    seen = {global_plugins(home).parent.resolve()}
    out: list[Path] = []
    for provider in sorted(t3.iterdir()):
        config = provider / "config"
        if config.is_dir() and (key := config.resolve()) not in seen:
            seen.add(key)
            out.append(config)
    return out


def configs_by_plugin_dir(home: Path) -> dict[Path, list[Path]]:
    """Several registries can depend on one legacy link."""
    groups: dict[Path, list[Path]] = {}
    for config in t3_profile_configs(home):
        groups.setdefault((config / "plugins").resolve(strict=False), []).append(config)
    return groups


def plugin_dirs(home: Path) -> list[Path]:
    """All possible Antigravity link locations, including legacy profile links."""
    plugins = global_plugins(home)
    groups = configs_by_plugin_dir(home)
    groups.pop(plugins.resolve(strict=False), None)
    return [plugins, *(configs[0] / "plugins" for configs in groups.values())]


OWNED_PLUGIN_LINKS = ("ok", "stale", "broken")


def plugin_link_state(entry: Path, bundle: Path) -> str:
    if not entry.is_symlink():
        return "conflict" if entry.exists() else "missing"
    try:
        dest = entry.resolve(strict=False)
    except (OSError, RuntimeError):
        return "conflict"
    if dest == bundle.resolve():
        return "ok" if entry.exists() else "broken"
    return "stale" if is_bundle(dest) else "conflict"


def matches_global_plugins(entry: object, home: Path) -> bool:
    raw = entry.get("path") if isinstance(entry, dict) else None
    if not isinstance(raw, str) or not raw:
        return False
    path = Path(raw)
    try:
        path = home / path.relative_to("~") if path.is_relative_to("~") else path.expanduser()
        return path.is_absolute() and path.resolve() == global_plugins(home).resolve()
    except (OSError, RuntimeError, ValueError):
        return False


def filters_jstack(entry: dict, home: Path) -> bool:
    exclude = entry.get("exclude")
    include = entry.get("include_only")
    for names in (exclude, include):
        if names is not None and (not isinstance(names, list) or not all(isinstance(name, str) for name in names)):
            return True
    if include and PLUGIN_NAME not in include:
        return True
    plugins = global_plugins(home)
    for name in exclude or []:
        if "/" not in name:
            if name == PLUGIN_NAME:
                return True
        elif (plugins / PLUGIN_NAME).as_posix().endswith(name) or (plugins.resolve() / PLUGIN_NAME).as_posix().endswith(name):
            return True
    return False


def reject_json_constant(value: str) -> None:
    raise ValueError(f"{value} is not valid JSON")


def profile_registration(path: Path, home: Path) -> tuple[str, dict]:
    """Read a T3 profile's plugin sources without following a linked registry or overriding a filter."""
    try:
        if not stat.S_ISREG(path.lstat().st_mode):
            return "conflict", {}
        data = json.loads(path.read_text(encoding="utf-8"), parse_constant=reject_json_constant)
    except FileNotFoundError:
        return "missing", {}
    except (OSError, ValueError):
        return "conflict", {}
    if not isinstance(data, dict) or not isinstance(data.get("entries", []), list):
        return "conflict", {}
    matches = [entry for entry in data.get("entries", []) if matches_global_plugins(entry, home)]
    if any(filters_jstack(entry, home) for entry in matches):
        return "conflict", {}
    return ("ok" if matches else "missing"), data


def write_plugin_registry(path: Path, data: dict) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".plugins.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, indent=2, allow_nan=False)
            handle.write("\n")
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def legacy_skill_entries(home: Path, client: str, env: dict[str, str]) -> list[tuple[Path, str]]:
    """Per-skill entries in a plugin client's skills folders: ('duplicate', jstack's own link) or ('conflict', someone else's)."""
    found: list[tuple[Path, str]] = []
    seen: set[Path] = set()
    for folder in client_dirs(home, client, env):
        if not folder.is_dir():
            continue
        for name in available_skills():
            entry = folder / name
            if not (entry.exists() or entry.is_symlink()):
                continue
            # Key on the folder's own path, not the link target: every jstack link points at one source.
            real = folder.resolve(strict=False) / name
            if real in seen:
                continue
            seen.add(real)
            found.append((entry, "duplicate" if owns_link(entry) else "conflict"))
    return found


def claude_plugins(home: Path) -> dict:
    """Claude's installed-plugin records for jstack, keyed like `jstack@jstack`."""
    try:
        data = json.loads((home / ".claude" / "plugins" / "installed_plugins.json").read_text())
    except (OSError, ValueError):
        return {}
    plugins = data.get("plugins") if isinstance(data, dict) else None
    if not isinstance(plugins, dict):
        return {}
    return {k: v for k, v in plugins.items() if k == PLUGIN_NAME or k.startswith(f"{PLUGIN_NAME}@")}


def claude_registered(home: Path) -> bool:
    return bool(claude_plugins(home))


def claude_stale(home: Path, rig_dig: str) -> bool:
    """True when Claude's installed copy was built from other inputs than the current bundle.

    An entry with no `installPath` cannot be compared, so it counts as current.
    """
    records = [r for value in claude_plugins(home).values() for r in (value if isinstance(value, list) else [value])]
    paths = [r["installPath"] for r in records if isinstance(r, dict) and isinstance(r.get("installPath"), str)]
    if not paths:
        return False
    want = bundle_inputs_digest(rig_dig)
    for path in paths:
        try:
            if json.loads((Path(path) / MARKER).read_text()).get("inputs") != want:
                return True
        except (OSError, ValueError, AttributeError):
            return True
    return False


def claude_cli(args: argparse.Namespace, env: dict[str, str]) -> str | None:
    explicit = args.claude_bin or env.get("JSTACK_CLAUDE_BIN")
    if explicit:
        return str(explicit)
    return shutil.which("claude", path=env.get("PATH"))


def claude_run(binary: str, home: Path, *argv: str) -> bool:
    env = dict(os.environ)
    env["HOME"] = str(home)
    proc = subprocess.run([binary, *argv], capture_output=True, text=True, check=False, env=env)
    if proc.returncode != 0:
        print(f"claude {' '.join(argv)}: failed: {(proc.stderr or proc.stdout).strip()[:300]}", file=sys.stderr)
    return proc.returncode == 0


@dataclass
class Ctx:
    """One installer run: parsed flags, the resolved home and the rig state."""

    args: argparse.Namespace
    home: Path
    env: dict[str, str]
    names: list[str]
    bundle: Path
    rig: dict | None = None
    rig_dig: str = ""
    renders: dict[str, Path] = field(default_factory=dict)
    reasons: dict[str, str] = field(default_factory=dict)


CLAUDE_ID = f"{PLUGIN_NAME}@{PLUGIN_NAME}"


def uninstall_claude(ctx: Ctx) -> int:
    if not claude_registered(ctx.home):
        return 0
    binary = claude_cli(ctx.args, ctx.env)
    if binary is None:
        print(f"claude: CLI not found; run: claude plugin uninstall {CLAUDE_ID}", file=sys.stderr)
        return 1
    claude_run(binary, ctx.home, "plugin", "uninstall", CLAUDE_ID)
    claude_run(binary, ctx.home, "plugin", "marketplace", "remove", PLUGIN_NAME)
    print("claude: plugin removed")
    return 0


def antigravity_in_use(ctx: Ctx) -> bool:
    return any(plugin_link_state(folder / PLUGIN_NAME, ctx.bundle) in OWNED_PLUGIN_LINKS for folder in plugin_dirs(ctx.home))


def update_profile_registration(path: Path, home: Path, *, uninstall: bool = False) -> int:
    state, data = profile_registration(path, home)
    if uninstall:
        if state != "ok":
            return 0
        # Only a plain path entry could have been added by this installer.
        entries = data["entries"]
        data["entries"] = [e for e in entries if not (matches_global_plugins(e, home) and len(e) == 1)]
        if data["entries"] == entries:
            return 0
    elif state == "conflict":
        print(f"antigravity: {path}: conflict (unsafe registry or jstack filtered out)", file=sys.stderr)
        return 1
    elif state == "ok":
        return 0
    else:
        data.setdefault("entries", []).append({"path": str(global_plugins(home))})
    try:
        if data == {"entries": []}:
            path.unlink()
        else:
            write_plugin_registry(path, data)
    except (OSError, ValueError) as exc:
        print(f"antigravity: {path}: {exc}", file=sys.stderr)
        return 1
    print(f"antigravity: {path}: {'removed' if uninstall else 'registered'} {global_plugins(home)}")
    return 0


def uninstall_antigravity(ctx: Ctx) -> int:
    folders = plugin_dirs(ctx.home)
    for folder in folders:
        entry = folder / PLUGIN_NAME
        if plugin_link_state(entry, ctx.bundle) in OWNED_PLUGIN_LINKS:
            entry.unlink(missing_ok=True)
            print(f"antigravity: {entry}: removed")
    # Registrations belong to the whole directory, including other plugins.
    try:
        if any(folders[0].iterdir()):
            return 0
    except FileNotFoundError:
        pass
    except OSError as exc:
        print(f"antigravity: {exc}", file=sys.stderr)
        return 1
    rc = 0
    for config in t3_profile_configs(ctx.home):
        rc |= update_profile_registration(config / "plugins.json", ctx.home, uninstall=True)
    return rc


def uninstall_plugins(ctx: Ctx, chosen: list[str]) -> int:
    rc = 0
    for client in chosen:
        rc |= uninstall_claude(ctx) if client == "claude" else uninstall_antigravity(ctx)
    # The bundle is shared: keep it while Claude is registered or any Antigravity link still points at it.
    in_use = claude_registered(ctx.home) or antigravity_in_use(ctx)
    if in_use:
        print(f"bundle: {ctx.bundle}: kept, another client still uses it")
    elif is_bundle(ctx.bundle):
        remove(ctx.bundle)
        print(f"bundle: {ctx.bundle}: removed")
    return rc


def check_claude(ctx: Ctx) -> int:
    registered = claude_registered(ctx.home)
    drifted = registered and claude_stale(ctx.home, ctx.rig_dig)
    print(f"claude: plugin {CLAUDE_ID}: {'stale' if drifted else 'ok' if registered else 'missing'}")
    return int(not registered or drifted)


def check_antigravity(ctx: Ctx) -> int:
    entry = global_plugins(ctx.home) / PLUGIN_NAME
    link = plugin_link_state(entry, ctx.bundle)
    print(f"antigravity: {entry}: {link}")
    rc = int(link != "ok")
    for folder in plugin_dirs(ctx.home)[1:]:
        entry = folder / PLUGIN_NAME
        link = plugin_link_state(entry, ctx.bundle)
        if link != "missing":
            print(f"antigravity: {entry}: {'legacy' if link in OWNED_PLUGIN_LINKS else 'conflict'}")
            rc = 1
    for config in t3_profile_configs(ctx.home):
        path = config / "plugins.json"
        state, _ = profile_registration(path, ctx.home)
        print(f"antigravity: {path}: {state}")
        rc |= state != "ok"
    return rc


def check_plugins(ctx: Ctx, chosen: list[str]) -> int:
    state = bundle_state(ctx.bundle, ctx.rig_dig)
    print(f"bundle: {ctx.bundle}: {state}")
    rc = int(state != "ok")
    for client in chosen:
        rc |= check_claude(ctx) if client == "claude" else check_antigravity(ctx)
        for entry, kind in legacy_skill_entries(ctx.home, client, ctx.env):
            print(f"{client}: {entry}: {kind} (per-skill entry beside the plugin)")
            rc = 1
    return rc


def install_claude(ctx: Ctx, rebuilt: bool) -> int:
    registered = claude_registered(ctx.home)
    if ctx.args.reconcile and not registered:
        return 0
    binary = claude_cli(ctx.args, ctx.env)
    if binary is None:
        print(
            f"claude: CLI not found; run: claude plugin marketplace add {ctx.bundle} && claude plugin install {CLAUDE_ID}",
            file=sys.stderr,
        )
        return 1
    if registered and not (rebuilt or claude_stale(ctx.home, ctx.rig_dig)):
        return 0
    if registered:
        # `plugin update` keeps the cached copy when the version stays the same, so reinstall.
        claude_run(binary, ctx.home, "plugin", "uninstall", CLAUDE_ID)
        claude_run(binary, ctx.home, "plugin", "marketplace", "remove", PLUGIN_NAME)
    claude_run(binary, ctx.home, "plugin", "marketplace", "add", str(ctx.bundle))
    if not claude_run(binary, ctx.home, "plugin", "install", CLAUDE_ID):
        return 1
    print(f"claude: plugin {'reinstalled' if registered else 'installed'}")
    return 0


def install_antigravity(ctx: Ctx) -> int:
    plugins = global_plugins(ctx.home)
    entry = plugins / PLUGIN_NAME
    link = plugin_link_state(entry, ctx.bundle)
    if link == "conflict":
        print(f"antigravity: {entry}: conflict, not installed by jstack", file=sys.stderr)
        return 1
    if link != "ok":
        if link != "missing":
            entry.unlink()
        plugins.mkdir(parents=True, exist_ok=True)
        entry.symlink_to(ctx.bundle.resolve(), target_is_directory=True)
        print(f"antigravity: {entry}: installed")

    # Antigravity won't read through a profile-local link that leaves its --gemini-dir.
    rc = 0
    for folder, configs in configs_by_plugin_dir(ctx.home).items():
        entry = configs[0] / "plugins" / PLUGIN_NAME
        link = plugin_link_state(entry, ctx.bundle)
        if link == "conflict":
            print(f"antigravity: {entry}: conflict, not installed by jstack", file=sys.stderr)
            rc = 1
            continue
        reg_rc = 0
        for config in configs:
            reg_rc |= update_profile_registration(config / "plugins.json", ctx.home)
        rc |= reg_rc
        if reg_rc == 0 and link in OWNED_PLUGIN_LINKS and folder != plugins.resolve():
            entry.unlink()
            print(f"antigravity: {entry}: removed legacy profile link")
    return rc


def drop_legacy_entries(ctx: Ctx, client: str) -> int:
    """Remove jstack's own per-skill links beside the plugin; report anyone else's."""
    rc = 0
    for entry, kind in legacy_skill_entries(ctx.home, client, ctx.env):
        if kind == "duplicate":
            remove(entry)
            print(f"{client}: {entry}: removed (the plugin provides this skill)")
        else:
            print(f"{client}: {entry}: kept, not installed by jstack; it shadows the plugin skill", file=sys.stderr)
            rc = 1
    return rc


def install_plugins(ctx: Ctx, chosen: list[str]) -> int:
    rc = 0
    if ctx.args.reconcile and "antigravity" in chosen and not antigravity_in_use(ctx):
        entry = global_plugins(ctx.home) / PLUGIN_NAME
        if plugin_link_state(entry, ctx.bundle) == "conflict":
            print(f"antigravity: {entry}: conflict, not installed by jstack", file=sys.stderr)
            rc = 1
        chosen = [client for client in chosen if client != "antigravity"]
    state = bundle_state(ctx.bundle, ctx.rig_dig)
    if not chosen or (ctx.args.reconcile and state == "missing" and "antigravity" not in chosen):
        return rc
    if state == "conflict":
        print(f"bundle: {ctx.bundle}: skipped, not staged by jstack", file=sys.stderr)
        return 1
    rebuilt = state != "ok"
    if rebuilt:
        try:
            warnings = build_bundle(ctx.bundle, ctx.rig, ctx.rig_dig)
        except (OSError, ValueError) as exc:
            print(f"bundle: {exc}", file=sys.stderr)
            return 1
        for warning in warnings:
            print(f"bundle: {warning}", file=sys.stderr)
        rc |= bool(warnings)
        print(f"bundle: {ctx.bundle}: staged")
    for client in chosen:
        rc |= install_antigravity(ctx) if client == "antigravity" else install_claude(ctx, rebuilt)
        rc |= drop_legacy_entries(ctx, client)
    return rc


def run_plugins(ctx: Ctx, chosen: list[str]) -> int:
    """Install, check, reconcile or remove the native plugin for Claude Code and Antigravity."""
    if ctx.args.uninstall:
        return uninstall_plugins(ctx, chosen)
    if ctx.args.check:
        return check_plugins(ctx, chosen)
    return install_plugins(ctx, chosen)


def hooks_dir(override: Path | None) -> Path:
    if override:
        return override
    proc = subprocess.run(
        ["git", "-C", str(REPO), "rev-parse", "--git-path", "hooks"], capture_output=True, text=True, check=False
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        raise SystemExit("cannot find this checkout's git hooks folder; pass --hooks-dir")
    path = Path(proc.stdout.strip())
    return path if path.is_absolute() else REPO / path


def install_hooks(folder: Path, reconcile_args: list[str] | None = None) -> int:
    """Opt-in post-merge and post-checkout hooks that run --reconcile. Never replaces a hook it did not write."""
    rc = 0
    folder.mkdir(parents=True, exist_ok=True)
    extra = "".join(f" {shlex.quote(arg)}" for arg in (reconcile_args or []))
    script = (
        f"#!/bin/sh\n{HOOK_MARK}\n"
        f"python3 {shlex.quote(str(REPO / 'scripts' / 'install.py'))} --reconcile{extra} >/dev/null 2>&1 || true\n"
    )
    for name in HOOKS:
        hook = folder / name
        if hook.exists() and HOOK_MARK not in hook.read_text(errors="replace"):
            print(f"hook {name}: skipped, a hook this checkout did not write already exists", file=sys.stderr)
            rc = 1
            continue
        hook.write_text(script)
        hook.chmod(0o755)
        print(f"hook {name}: installed")
    return rc


def hook_args(args: argparse.Namespace, home: Path) -> list[str]:
    """The flags a --reconcile hook needs to repeat this run's choices."""

    def absolute(path: Path | None) -> str | None:
        return str(path.expanduser().resolve()) if path else None

    pairs = (
        ("--client", args.client if args.client != "all" else None),
        ("--mode", args.mode if args.mode != "symlink" else None),
        ("--home", str(home) if args.home else None),
        ("--rig", absolute(args.rig)),
        ("--render-dir", absolute(args.render_dir)),
        ("--bundle-dir", absolute(args.bundle_dir)),
        ("--claude-bin", args.claude_bin),
    )
    return [part for flag, value in pairs if value for part in (flag, value)]


# Per-skill clients ---------------------------------------------------------


def render_slots(ctx: Ctx, rig: dict, render_root: Path) -> int:
    """Render every selected skill with a rig slot; record where each comes from and why it drifts."""
    rc = 0
    for name in filter(has_slot, ctx.names):
        why = render_state(name, ctx.rig_dig, render_root)
        if why and not ctx.args.check:
            try:
                render_skill(name, rig, ctx.rig_dig, render_root)
                why = None
            except ValueError as exc:
                print(f"{name}: not rendered, {exc}; installing stock", file=sys.stderr)
                rc = 1
                continue
        ctx.renders[name] = render_root / name
        if why:
            ctx.reasons[name] = why
    return rc


def prune_retired(ctx: Ctx, target: Target) -> int:
    """Remove unmodified, installer-owned copies or links of retired skills."""
    rc = 0
    label = f"{target.client}: {target.path}"
    for name in RETIRED_SKILLS:
        entry = target.path / name
        if not (entry.exists() or entry.is_symlink()) or not owns_link(entry):
            continue
        if is_modified_copy(entry):
            print(f"{label}/{name}: skipped, modified locally; remove it manually", file=sys.stderr)
            rc = 1
            continue
        if ctx.args.check:
            print(f"{label}/{name}: retired")
            rc = 1
            continue
        remove(entry)
        print(f"{label}/{name}: removed (retired)")
    return rc


def reconcile_skills(ctx: Ctx, target: Target) -> int:
    rc = prune_retired(ctx, target)
    label = f"{target.client}: {target.path}"
    for name in ctx.names:
        entry = target.path / name
        if not (entry.exists() or entry.is_symlink()) or not owns_link(entry):
            continue
        mode = "symlink" if entry.is_symlink() else "copy"
        state = status(entry, name, mode, ctx.renders.get(name))
        if state == "ok":
            continue
        if state in ("conflict", "modified"):
            print(f"{label}/{name}: skipped, {state}", file=sys.stderr)
            rc = 1
            continue
        remove(entry)
        place(entry, name, mode, ctx.renders.get(name))
        print(f"{label}/{name}: reconciled ({mode})")
    return rc


def uninstall_skills(ctx: Ctx, target: Target) -> int:
    if not target.path.is_dir():
        return 0
    rc = 0
    label = f"{target.client}: {target.path}"
    for entry in sorted(target.path.iterdir()):
        if (ctx.args.only is not None and entry.name not in ctx.names) or not owns_link(entry):
            continue
        if is_modified_copy(entry):
            print(f"{label}/{entry.name}: skipped, modified locally; remove it manually", file=sys.stderr)
            rc = 1
            continue
        remove(entry)
        print(f"{label}/{entry.name}: removed")
    return rc


def install_skills(ctx: Ctx, target: Target) -> int:
    """Install, or with --check report, every selected skill in one client folder."""
    rc = prune_retired(ctx, target)
    label = f"{target.client}: {target.path}"
    mode = ctx.args.mode
    for name in ctx.names:
        entry = target.path / name
        state = status(entry, name, mode, ctx.renders.get(name))
        if state == "ok" and name in ctx.reasons:
            state = "drift"
        if ctx.args.check:
            print(f"{label}/{name}: {state}" + (f" ({ctx.reasons[name]})" if state == "drift" else ""))
            rc |= state != "ok"
            continue
        if state in ("conflict", "modified"):
            reason = "modified locally; remove it first to replace" if state == "modified" else "not installed by jstack"
            print(f"{label}/{name}: skipped, {reason}", file=sys.stderr)
            rc = 1
            continue
        if state == "ok":
            print(f"{label}/{name}: ok")
            continue
        try:
            target.path.mkdir(parents=True, exist_ok=True)
        except (FileExistsError, NotADirectoryError):
            print(f"{label}: skills path is not a directory", file=sys.stderr)
            return 1
        if state != "missing":
            remove(entry)
        place(entry, name, mode, ctx.renders.get(name))
        print(f"{label}/{name}: installed ({mode}{', rendered' if name in ctx.renders else ''})")
    return rc


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="install.py",
        description="Install jstack: a native plugin for Claude Code and Antigravity, skill links for Codex and OpenCode.",
    )
    parser.add_argument("--client", choices=(*CLIENTS, "all"), default="all")
    parser.add_argument("--only", help="comma-separated skill names (dependencies are added)")
    parser.add_argument("--no-deps", action="store_true", help="do not add sibling skills")
    parser.add_argument("--mode", choices=("symlink", "copy"), default="symlink")
    parser.add_argument("--check", action="store_true", help="report state; change nothing")
    parser.add_argument("--uninstall", action="store_true", help="remove entries this checkout owns")
    parser.add_argument("--home", type=Path, help="home folder to install into (default: $HOME)")
    parser.add_argument("--rig", type=Path, help="rig file to render slots from (default: ~/.config/jstack/rig.json)")
    parser.add_argument("--render-dir", type=Path, help="where rendered skills go (default: ~/.local/share/jstack/rendered/skills)")
    parser.add_argument(
        "--reconcile",
        action="store_true",
        help="re-render and repair entries this checkout already installed; install nothing new",
    )
    parser.add_argument("--bundle-dir", type=Path, help="where the plugin bundle is staged (default: ~/.local/share/jstack/rendered/plugin)")
    parser.add_argument("--claude-bin", help="claude CLI used to register the plugin (default: claude on PATH, or $JSTACK_CLAUDE_BIN)")
    parser.add_argument("--install-hook", action="store_true", help="also add post-merge and post-checkout hooks that run --reconcile")
    parser.add_argument("--hooks-dir", type=Path, help="git hooks folder for --install-hook (default: this checkout's)")
    return parser


def pick_names(parser: argparse.ArgumentParser, args: argparse.Namespace) -> list[str]:
    if args.only is None:
        return available_skills()
    picked = [s.strip() for s in args.only.split(",") if s.strip()]
    if not picked:
        parser.error("--only requires at least one skill")
    # Uninstall removes only the named skills (including ones removed from the repo).
    if args.uninstall:
        return sorted(set(picked))
    names = resolve(picked, with_deps=not args.no_deps)
    added = sorted(set(names) - set(picked))
    if added:
        print(f"adding dependencies: {', '.join(added)}")
    return names


SKILL_ACTIONS = {"reconcile": reconcile_skills, "uninstall": uninstall_skills, "install": install_skills}


def run(argv: list[str] | None = None, environ: dict[str, str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    exclusive = [flag for flag, on in (("--check", args.check), ("--uninstall", args.uninstall), ("--reconcile", args.reconcile)) if on]
    if len(exclusive) > 1:
        parser.error(f"{' and '.join(exclusive)} are exclusive")
    if args.install_hook and exclusive:
        parser.error(f"--install-hook cannot combine with {exclusive[0]}")

    env = {} if args.home else dict(os.environ if environ is None else environ)
    home = args.home.expanduser().resolve() if args.home else Path(env.get("HOME") or Path.home())
    config_home = Path(env.get("XDG_CONFIG_HOME") or home / ".config")
    data_home = Path(env.get("XDG_DATA_HOME") or home / ".local" / "share")
    rig_path = args.rig.expanduser() if args.rig else config_home / "jstack" / "rig.json"
    render_root = args.render_dir.expanduser() if args.render_dir else data_home / "jstack" / "rendered" / "skills"
    bundle = args.bundle_dir.expanduser() if args.bundle_dir else data_home / "jstack" / "rendered" / "plugin"
    if args.rig and not rig_path.is_file():
        parser.error(f"--rig {rig_path.name} does not exist")

    ctx = Ctx(args, home, env, pick_names(parser, args), bundle)
    chosen = choose(home, args.client, env)
    skill_chosen = [c for c in chosen if c in SKILL_CLIENTS]
    plugin_chosen = [c for c in chosen if c in PLUGIN_CLIENTS]
    rc = 0
    # Slot rendering. With no rig file, nothing here runs and installs stay stock.
    if rig_path.is_file() and not args.uninstall:
        ctx.rig = load_rig(rig_path)
        ctx.rig_dig = rig_digest(ctx.rig)
        if skill_chosen:
            rc |= render_slots(ctx, ctx.rig, render_root)
    if plugin_chosen and args.only is None:
        rc |= run_plugins(ctx, plugin_chosen)
    elif plugin_chosen:
        print("plugin clients install the whole bundle; --only applies to codex and opencode", file=sys.stderr)
    action = SKILL_ACTIONS["reconcile" if args.reconcile else "uninstall" if args.uninstall else "install"]
    for target in (t for c in skill_chosen for t in targets(home, c, env)):
        rc |= action(ctx, target)
    if args.install_hook:
        rc |= install_hooks(hooks_dir(args.hooks_dir), hook_args(args, home))
    return rc


if __name__ == "__main__":
    sys.exit(run())
