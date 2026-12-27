#!/usr/bin/env python3
"""Discover, write and check the jstack rig file. Stdlib only.

The rig file (default ~/.config/jstack/rig.json, schema jstack.rig/1) names the
local tools, endpoints and fallback model that `scripts/install.py` renders into
deployed skills. It holds names only, never secrets.

Discovery is read-only. It looks up program names on $PATH, checks that a few
config folders exist, tries a TCP connect to loopback ports, and runs
`gh auth status` for its exit code alone. It never opens a secret file, a
transcript or a credential store, and never prints a token.

Commands:
  discover   inventory this machine; print JSON, or a table with --human
  write      validate and write the rig file atomically with mode 0600
  check      validate an existing rig file and report problems
  self-test  run built-in checks of roles, secret rejection and slot size

Exit codes: 0 ok, 1 check found a problem, 2 usage or validation error.
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

SCHEMA = "jstack.rig/1"
DISCOVER_SCHEMA = "jstack.discover/1"
TOP_KEYS = ("schema", "harnesses", "endpoints", "lanes", "media_uploader", "fallback", "aliases", "roles", "references")
ROLE_NAMES = ("lead", "worker_cheap", "worker_strong", "review", "council", "design", "fallback", "swarm_orchestrator", "swarm_worker")
ROLE_KEYS = frozenset({"provider", "model", "providers", "variant", "max_concurrent"})
ALIAS_OVERRIDE_KEYS = frozenset({"providers", "variant", "max_concurrent"})
ALIAS_REF_KEYS = frozenset({"alias"}) | ALIAS_OVERRIDE_KEYS
MAX_ALIASES = 16
MAX_PROVIDERS = 8
MAX_CONCURRENT = 64
COUNCIL_MIN = 2
COUNCIL_MAX = 4
MULTI_ROLES = frozenset({"council", "swarm_worker"})

# Verification lanes and the program names that can serve each one.
LANE_TOOLS: dict[str, tuple[str, ...]] = {
    "web": ("agent-browser", "browser-harness", "playwright", "chromium", "google-chrome-stable", "firefox"),
    "auth": ("oathtool", "ykman", "op", "bw"),
    "native_gui": ("cua-driver", "grim", "slurp", "wtype", "ydotool", "xdotool", "screencapture", "cliclick"),
    "vnc": ("vncviewer", "remmina", "wayvnc", "x11vnc"),
    "video": ("ffmpeg", "ffprobe", "wf-recorder"),
    "audio": ("whisper", "whisper-cli", "whisper-cpp", "arecord", "parecord", "pw-record", "sox", "say"),
    "vm": ("qemu-system-x86_64", "virsh", "limactl", "multipass", "quickemu", "docker", "podman"),
    "ssh": ("ssh", "mosh", "scp", "tailscale"),
    "secrets": ("op", "bw", "pass", "gopass", "vault", "sops"),
}
UPLOADER_TOOLS = ("gh", "rclone", "aws", "gcloud", "wrangler", "scp")
LOOPBACK_ENDPOINTS = {"opencode": 4096, "ollama": 11434, "llama_server": 8080}
# (name, config folder under $HOME or None, program on $PATH or None)
HARNESSES = (
    ("claude", ".claude", "claude"),
    ("codex", ".codex", "codex"),
    ("antigravity", ".gemini", None),
    ("opencode", ".config/opencode", "opencode"),
    ("pi", ".pi", "pi"),
    ("t3", ".t3", None),
)

NAME = r"[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,63}"
PLACEHOLDER = r"<[A-Za-z0-9._ -]{1,40}>"
NAME_RE = re.compile(rf"^(?:{NAME}|{PLACEHOLDER})\Z")
COMMAND_RE = re.compile(r"^(?:[A-Za-z0-9<][A-Za-z0-9._:/@+<>= ,-]{0,79})\Z")
LANE_RE = re.compile(r"^[a-z][a-z0-9_]{0,23}\Z")
ENDPOINT_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,23}\Z")
URL_RE = re.compile(
    r"^https?://(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\]|<[A-Za-z0-9._ -]{1,20}>)"
    r"(?::(?:\d{1,5}|<[A-Za-z0-9._ -]{1,20}>))?(?:/[A-Za-z0-9._/-]*)?\Z"
)
MAX_LANES = 16
MAX_TOOLS = 16
MAX_REFERENCES = 16
ALIAS_NAME_RE = re.compile(r"^[a-z][a-z0-9._-]{0,31}\Z")
REFERENCE_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}\Z")
REFERENCE_PATH_RE = re.compile(r"^(?:[A-Za-z0-9_./~:@+-]{1,160}|<[A-Za-z0-9._ -]{1,40}>)\Z")

SECRET_PATTERNS = [
    re.compile(r"://[^/\s@]*@"),  # credentials in a URL
    re.compile(r"(?i)[?&;](?:access_?token|token|key|apikey|api_key|secret|password|pass|auth|sig|signature)="),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{16,}"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{12,}"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{6,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\."),
    re.compile(r"-----BEGIN"),
    re.compile(r"(?i)\bbearer\s+\S{8,}"),
    re.compile(r"(?i)(?:password|passwd|secret|token|api[_-]?key|credential|authorization)\s*[:=]"),
    re.compile(r"\b[0-9a-fA-F]{32,}\b"),
]
LONG_TOKEN = re.compile(r"[A-Za-z0-9+_=]{32,}")


def looks_secret(value: str) -> bool:
    """True when a string resembles a token, password or credential URL."""
    if any(p.search(value) for p in SECRET_PATTERNS):
        return True
    return any(re.search(r"[A-Za-z]", chunk) and re.search(r"\d", chunk) for chunk in LONG_TOKEN.findall(value))


def _check(label: str, value: object, pattern: re.Pattern[str], errors: list[str]) -> None:
    """Record a problem for one string value. The value itself is never echoed."""
    if not isinstance(value, str) or not value:
        errors.append(f"{label}: must be a non-empty string")
    elif looks_secret(value):
        errors.append(f"{label}: value looks like a token, password or credential URL; rig files hold names only")
    elif not pattern.match(value):
        errors.append(f"{label}: value has characters outside the allowed set")


def _validate_harnesses(harnesses: object, errors: list[str]) -> None:
    if not isinstance(harnesses, list):
        errors.append("harnesses: must be a list")
        return
    for i, h in enumerate(harnesses):
        _check(f"harnesses[{i}]", h, NAME_RE, errors)


def _validate_endpoints(endpoints: object, errors: list[str]) -> None:
    if not isinstance(endpoints, dict):
        errors.append("endpoints: must be an object")
        return
    for i, (name, url) in enumerate(endpoints.items()):
        if not isinstance(name, str) or not ENDPOINT_NAME_RE.match(name) or looks_secret(name):
            errors.append(f"endpoints: name #{i + 1} is not a plain lowercase name")
        else:
            _check(f"endpoints.{name}", url, URL_RE, errors)


def _validate_lanes(lanes: object, errors: list[str]) -> None:
    if not isinstance(lanes, dict):
        errors.append("lanes: must be an object")
        return
    if len(lanes) > MAX_LANES:
        errors.append(f"lanes: at most {MAX_LANES} lanes")
    for i, (lane, tools) in enumerate(lanes.items()):
        if not isinstance(lane, str) or not LANE_RE.match(lane):
            errors.append(f"lanes: name #{i + 1} must match [a-z][a-z0-9_]*")
        elif not isinstance(tools, list) or len(tools) > MAX_TOOLS:
            errors.append(f"lanes.{lane}: must be a list of at most {MAX_TOOLS} tool names")
        else:
            for j, tool in enumerate(tools):
                _check(f"lanes.{lane}[{j}]", tool, NAME_RE, errors)


def _validate_model_fields(prefix: str, entry: dict, errors: list[str]) -> None:
    for key in ("provider", "model", "variant"):
        if key in entry:
            _check(f"{prefix}.{key}", entry[key], NAME_RE, errors)
    if "providers" in entry:
        many = entry["providers"]
        if not isinstance(many, list) or not 1 <= len(many) <= MAX_PROVIDERS:
            errors.append(f"{prefix}.providers: must be a list of 1 to {MAX_PROVIDERS} names")
        else:
            for j, name in enumerate(many):
                _check(f"{prefix}.providers[{j}]", name, NAME_RE, errors)
    if "max_concurrent" in entry:
        n = entry["max_concurrent"]
        if isinstance(n, bool) or not isinstance(n, int) or not 1 <= n <= MAX_CONCURRENT:
            errors.append(f"{prefix}.max_concurrent: must be an integer from 1 to {MAX_CONCURRENT}")


def _validate_alias_ref(label: str, alias: object, known: set[str], errors: list[str]) -> None:
    if not isinstance(alias, str) or not alias:
        errors.append(f"{label}: alias name must be a non-empty string")
    elif looks_secret(alias):
        errors.append(f"{label}: value looks like a token, password or credential URL; rig files hold names only")
    elif not ALIAS_NAME_RE.match(alias):
        errors.append(f"{label}: alias name must match [a-z][a-z0-9._-]* (32 chars max)")
    elif alias not in known:
        errors.append(f"{label}: references unknown alias '{alias}'")


def _validate_aliases(aliases: object, errors: list[str]) -> set[str]:
    if not isinstance(aliases, dict):
        errors.append("aliases: must be an object")
        return set()
    if len(aliases) > MAX_ALIASES:
        errors.append(f"aliases: at most {MAX_ALIASES} entries")
    known: set[str] = set()
    opt = ", ".join(sorted(ROLE_KEYS - {"provider", "model"}))
    for i, (name, entry) in enumerate(aliases.items()):
        if not isinstance(name, str) or not ALIAS_NAME_RE.match(name) or looks_secret(name):
            errors.append(f"aliases: name #{i + 1} must match [a-z][a-z0-9._-]* (32 chars max)")
            continue
        known.add(name)
        if not isinstance(entry, dict) or not {"provider", "model"} <= set(entry) or set(entry) - ROLE_KEYS:
            errors.append(f"aliases.{name}: must be an object with provider, model and optional {opt}")
            continue
        _validate_model_fields(f"aliases.{name}", entry, errors)
    return known


def _validate_fallback(fb: object, known: set[str], errors: list[str]) -> None:
    if isinstance(fb, str):
        if fb.startswith("@"):
            _validate_alias_ref("fallback", fb[1:], known, errors)
        elif looks_secret(fb):
            errors.append("fallback: value looks like a token, password or credential URL; rig files hold names only")
        else:
            errors.append("fallback: string value must be an @alias reference")
        return
    if not isinstance(fb, dict):
        errors.append("fallback: must be @alias, {alias}, or {provider, model}")
        return
    if "alias" in fb:
        if set(fb) != {"alias"}:
            errors.append("fallback: alias object must contain only alias (cannot mix with provider or model)")
            return
        _validate_alias_ref("fallback.alias", fb["alias"], known, errors)
        return
    if set(fb) != {"provider", "model"}:
        errors.append("fallback: must be an object with exactly provider and model, or an alias reference")
        return
    _check("fallback.provider", fb["provider"], NAME_RE, errors)
    _check("fallback.model", fb["model"], NAME_RE, errors)


def _validate_role_entry(role: str, entry: object, known: set[str], errors: list[str]) -> None:
    if isinstance(entry, str):
        if entry.startswith("@"):
            _validate_alias_ref(f"roles.{role}", entry[1:], known, errors)
        elif looks_secret(entry):
            errors.append(f"roles.{role}: value looks like a token, password or credential URL; rig files hold names only")
        else:
            errors.append(f"roles.{role}: string value must be an @alias reference")
        return
    if not isinstance(entry, dict):
        errors.append(f"roles.{role}: must be @alias, an alias object, or an object with provider and model")
        return
    if "alias" in entry:
        if set(entry) - ALIAS_REF_KEYS:
            errors.append(f"roles.{role}: alias object cannot mix alias with provider, model, or unknown keys")
            return
        _validate_alias_ref(f"roles.{role}.alias", entry["alias"], known, errors)
        _validate_model_fields(f"roles.{role}", entry, errors)
        return
    if not {"provider", "model"} <= set(entry) or set(entry) - ROLE_KEYS:
        opt = ", ".join(sorted(ROLE_KEYS - {"provider", "model"}))
        errors.append(f"roles.{role}: must be an object with provider, model and optional {opt}")
        return
    _validate_model_fields(f"roles.{role}", entry, errors)


def _resolved_identity(entry: dict) -> tuple | None:
    provider = entry.get("provider")
    model = entry.get("model")
    variant = entry.get("variant")
    raw_providers = entry.get("providers")
    if not isinstance(provider, str) or not isinstance(model, str):
        return None
    if variant is not None and not isinstance(variant, str):
        return None
    if raw_providers is not None and (not isinstance(raw_providers, list) or not all(isinstance(p, str) for p in raw_providers)):
        return None
    return (provider, model, variant, tuple(sorted(raw_providers or ())))


def _validate_roles(roles: object, known: set[str], errors: list[str], aliases: dict | None = None) -> None:
    if not isinstance(roles, dict):
        errors.append("roles: must be an object")
        return
    alias_map = aliases if isinstance(aliases, dict) else {}
    for i, (role, entry) in enumerate(roles.items()):
        if role not in ROLE_NAMES:
            errors.append(f"roles: name #{i + 1} is not one of {', '.join(ROLE_NAMES)}")
            continue
        if role in MULTI_ROLES and isinstance(entry, list):
            if not COUNCIL_MIN <= len(entry) <= COUNCIL_MAX:
                errors.append(f"roles.{role}: list must have {COUNCIL_MIN} to {COUNCIL_MAX} entries")
                continue
            seen: set[tuple] = set()
            for j, item in enumerate(entry):
                before = len(errors)
                _validate_role_entry(f"{role}[{j}]", item, known, errors)
                if role != "swarm_worker" or len(errors) != before:
                    continue
                resolved = _resolve_entry(item, alias_map)
                if resolved is None:
                    continue
                ident = _resolved_identity(resolved)
                if ident is None:
                    continue
                if ident in seen:
                    errors.append(f"roles.{role}[{j}]: duplicate entry after alias resolution")
                else:
                    seen.add(ident)
            continue
        _validate_role_entry(role, entry, known, errors)


def _resolve_entry(entry: object, aliases: dict) -> dict | None:
    """Resolve an inline entry, '@alias' string, or {'alias': ...} object against `aliases`."""
    if isinstance(entry, str) and entry.startswith("@"):
        name = entry[1:]
        base = aliases.get(name)
        if not isinstance(base, dict) or not isinstance(base.get("provider"), str) or not base["provider"] or not isinstance(base.get("model"), str) or not base["model"]:
            return None
        merged = {k: base[k] for k in ROLE_KEYS if k in base}
        merged["alias"] = name
    elif isinstance(entry, dict) and "alias" in entry:
        name = entry["alias"]
        base = aliases.get(name) if isinstance(name, str) else None
        if not isinstance(base, dict) or not isinstance(base.get("provider"), str) or not base["provider"] or not isinstance(base.get("model"), str) or not base["model"]:
            return None
        merged = {k: base[k] for k in ROLE_KEYS if k in base}
        for key in ALIAS_OVERRIDE_KEYS:
            if key in entry:
                merged[key] = entry[key]
        merged["alias"] = name
    elif isinstance(entry, dict) and isinstance(entry.get("provider"), str) and entry["provider"] and isinstance(entry.get("model"), str) and entry["model"]:
        merged = {k: entry[k] for k in ROLE_KEYS if k in entry}
    else:
        return None
    if isinstance(merged.get("providers"), list):
        merged["providers"] = list(merged["providers"])
    return merged


def resolve_role_list(rig: dict, role: str) -> list[dict]:
    """Return resolved role dicts (empty if unset, 1-item list if scalar, N items if list)."""
    if not isinstance(rig, dict):
        return []
    roles = rig.get("roles")
    if not isinstance(roles, dict) or role not in roles:
        return []
    aliases = rig.get("aliases")
    alias_map = aliases if isinstance(aliases, dict) else {}
    raw = roles[role]
    items = raw if (role in MULTI_ROLES and isinstance(raw, list)) else [raw]
    return [resolved for item in items if (resolved := _resolve_entry(item, alias_map)) is not None]


def resolve_role(rig: dict, role: str) -> dict | None:
    """Return the first resolved role dict (role overrides win over alias defaults), or None."""
    resolved = resolve_role_list(rig, role)
    return resolved[0] if resolved else None


def resolve_fallback(rig: dict) -> dict | None:
    """Return the resolved top-level fallback dict (inline or alias-backed), or None."""
    if not isinstance(rig, dict) or "fallback" not in rig:
        return None
    aliases = rig.get("aliases")
    return _resolve_entry(rig["fallback"], aliases if isinstance(aliases, dict) else {})


def _validate_references(refs: object, errors: list[str]) -> None:
    """Local read-only clones the agent greps instead of trusting memory: name -> path or placeholder."""
    if not isinstance(refs, dict):
        errors.append("references: must be an object")
        return
    if len(refs) > MAX_REFERENCES:
        errors.append(f"references: at most {MAX_REFERENCES} entries")
    for i, (name, path) in enumerate(refs.items()):
        if not isinstance(name, str) or not REFERENCE_NAME_RE.match(name) or looks_secret(name):
            errors.append(f"references: name #{i + 1} must match [a-z][a-z0-9_-]* (32 chars max)")
        elif isinstance(path, str) and ".." in path.split("/"):
            errors.append(f"references.{name}: path must not contain '..' segments")
        else:
            _check(f"references.{name}", path, REFERENCE_PATH_RE, errors)


def validate(rig: object) -> list[str]:
    """Return problems with a rig document. Empty means valid."""
    if not isinstance(rig, dict):
        return ["rig must be a JSON object"]
    errors: list[str] = []
    if rig.get("schema") != SCHEMA:
        errors.append(f"schema must be {SCHEMA}")
    errors.extend(f"unknown top-level key #{i + 1}" for i, key in enumerate(rig) if key not in TOP_KEYS)
    _validate_harnesses(rig.get("harnesses", []), errors)
    _validate_endpoints(rig.get("endpoints", {}), errors)
    _validate_lanes(rig.get("lanes", {}), errors)
    if "media_uploader" in rig:
        _check("media_uploader", rig["media_uploader"], COMMAND_RE, errors)
    known_aliases = _validate_aliases(rig["aliases"], errors) if "aliases" in rig else set()
    if "fallback" in rig:
        _validate_fallback(rig["fallback"], known_aliases, errors)
    if "roles" in rig:
        _validate_roles(rig["roles"], known_aliases, errors, rig.get("aliases"))
    if "references" in rig:
        _validate_references(rig["references"], errors)
    return errors


def default_path(env: dict[str, str] | None = None) -> Path:
    env = dict(os.environ if env is None else env)
    base = env.get("XDG_CONFIG_HOME") or str(Path(env.get("HOME") or Path.home()) / ".config")
    return Path(base) / "jstack" / "rig.json"


def which(name: str, env: dict[str, str]) -> bool:
    return shutil.which(name, path=env.get("PATH")) is not None


def tcp_open(port: int, timeout: float = 0.3) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def gh_state(env: dict[str, str]) -> dict[str, object]:
    if not which("gh", env):
        return {"installed": False, "authenticated": None}
    try:
        proc = subprocess.run(
            ["gh", "auth", "status"], capture_output=True, timeout=10, check=False, env=env
        )
    except (OSError, subprocess.SubprocessError):
        return {"installed": True, "authenticated": None}
    return {"installed": True, "authenticated": proc.returncode == 0}


def discover(home: Path, env: dict[str, str], net: bool = True, gh: bool = True) -> dict[str, object]:
    harnesses = {}
    for name, folder, program in HARNESSES:
        found = (home / folder).exists() or bool(program and which(program, env))
        harnesses[name] = found
    lanes = {lane: [t for t in tools if which(t, env)] for lane, tools in LANE_TOOLS.items()}
    uploaders = [t for t in UPLOADER_TOOLS if which(t, env)]
    endpoints = {}
    if net:
        for name, port in LOOPBACK_ENDPOINTS.items():
            if tcp_open(port):
                endpoints[name] = f"http://127.0.0.1:{port}"
    candidate: dict[str, object] = {
        "schema": SCHEMA,
        "harnesses": sorted(n for n, ok in harnesses.items() if ok),
        "endpoints": endpoints,
        "lanes": {lane: tools for lane, tools in lanes.items() if tools},
    }
    return {
        "schema": DISCOVER_SCHEMA,
        "harnesses": harnesses,
        "lanes": lanes,
        "uploader_candidates": uploaders,
        "endpoints": endpoints,
        "network_probed": net,
        "gh": gh_state(env) if gh else None,
        "rig": candidate,
    }


def human(report: dict[str, object]) -> str:
    rows = ["lane        tools found"]
    lanes = report["lanes"]
    assert isinstance(lanes, dict)
    for lane, tools in lanes.items():
        rows.append(f"{lane:<11} {', '.join(tools) if tools else '(none)'}")
    harnesses = report["harnesses"]
    assert isinstance(harnesses, dict)
    rows.append("")
    rows.append("harnesses   " + (", ".join(n for n, ok in harnesses.items() if ok) or "(none)"))
    endpoints = report["endpoints"]
    assert isinstance(endpoints, dict)
    probed = report["network_probed"]
    rows.append("endpoints   " + (", ".join(endpoints) or ("(none on loopback)" if probed else "(not probed)")))
    uploaders = report["uploader_candidates"]
    assert isinstance(uploaders, list)
    rows.append("uploaders   " + (", ".join(uploaders) or "(none)"))
    gh = report["gh"]
    if isinstance(gh, dict):
        auth = gh["authenticated"]
        rows.append("gh          " + ("not installed" if not gh["installed"] else "signed in" if auth else "not signed in"))
    return "\n".join(rows)


def atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".rig.", suffix=".tmp", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    os.chmod(path, 0o600)


def load_rig(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise TypeError("rig must be a JSON object")
    return data


def read_input(source: str) -> dict:
    raw = sys.stdin.read() if source == "-" else Path(source).read_text(encoding="utf-8")
    data = json.loads(raw)
    if isinstance(data, dict) and data.get("schema") == DISCOVER_SCHEMA:
        data = data.get("rig", {})
    if not isinstance(data, dict):
        raise TypeError("input must be a JSON object")
    return data


def split_pair(raw: str, what: str, *, allow_empty: bool = False) -> tuple[str, str]:
    key, sep, value = raw.partition("=")
    if not sep or not key or (not allow_empty and not value):
        raise ValueError(f"error: {what} must look like NAME=VALUE")
    return key, value


def cmd_discover(args: argparse.Namespace) -> int:
    env = dict(os.environ)
    home = args.home.expanduser().resolve() if args.home else Path(env.get("HOME") or Path.home())
    report = discover(home, env, net=not args.no_net, gh=not args.no_gh)
    print(human(report) if args.human else json.dumps(report, indent=2, sort_keys=True))
    return 0


def starting_rig(args: argparse.Namespace, path: Path) -> dict:
    """The rig before flag edits: the existing file, discovery and --input, in that order."""
    rig: dict = {}
    if args.merge and path.is_file():
        rig.update(load_rig(path))
    if args.from_discover:
        found = discover(Path(os.environ.get("HOME") or Path.home()), dict(os.environ), net=not args.no_net, gh=False)["rig"]
        assert isinstance(found, dict)
        for key, value in found.items():
            merge = isinstance(value, dict) and isinstance(rig.get(key), dict)
            rig[key] = {**rig[key], **value} if merge else value
    if args.input:
        rig.update(read_input(args.input))
    return rig


def parse_model_spec(spec: str, what: str) -> dict[str, str]:
    """Parse PROVIDER/MODEL[#VARIANT] into a dict. Never echoes `spec` in errors."""
    base, sep_v, variant = spec.partition("#")
    if sep_v and not variant:
        raise ValueError(f"error: {what} variant after '#' must be non-empty")
    provider, sep, model = base.partition("/")
    if not sep or not provider or not model:
        raise ValueError(f"error: {what} must look like PROVIDER/MODEL[#VARIANT]")
    out = {"provider": provider, "model": model}
    if variant:
        out["variant"] = variant
    return out


def apply_aliases(rig: dict, raws: list[str]) -> None:
    """--alias NAME=PROVIDER/MODEL[#VARIANT] sets an alias; empty value removes it."""
    for raw in raws:
        name, spec = split_pair(raw, "--alias", allow_empty=True)
        aliases = dict(rig.get("aliases") or {})
        if spec:
            parsed = parse_model_spec(spec, "--alias")
            prev = aliases.get(name) if isinstance(aliases.get(name), dict) else {}
            aliases[name] = {**prev, **parsed}
        else:
            aliases.pop(name, None)
        if aliases:
            rig["aliases"] = aliases
        else:
            rig.pop("aliases", None)


def _parse_role_spec(spec: str, prev: object = None) -> str | dict:
    if spec.startswith("@"):
        alias_name, sep_v, variant = spec[1:].partition("#")
        if not alias_name or (sep_v and not variant):
            raise ValueError("error: --role must look like ROLE=@ALIAS[#VARIANT] or ROLE=PROVIDER/MODEL[#VARIANT]")
        if variant:
            base = (
                {k: prev[k] for k in ALIAS_OVERRIDE_KEYS if k in prev}
                if isinstance(prev, dict) and prev.get("alias") == alias_name
                else {}
            )
            return {**base, "alias": alias_name, "variant": variant}
        return f"@{alias_name}"
    parsed = parse_model_spec(spec, "--role")
    base = prev if isinstance(prev, dict) and "alias" not in prev else {}
    return {**base, **parsed}


def apply_roles(rig: dict, raws: list[str]) -> None:
    """--role ROLE=@ALIAS[#VARIANT] or ROLE=PROVIDER/MODEL[#VARIANT] (comma-list for council/swarm_worker); empty clears."""
    for raw in raws:
        role, spec = split_pair(raw, "--role", allow_empty=True)
        roles = dict(rig.get("roles") or {})
        if not spec:
            roles.pop(role, None)
        elif role in MULTI_ROLES and "," in spec:
            parts = spec.split(",")
            if any(not p for p in parts):
                raise ValueError(f"error: --role {role} list cannot contain empty items")
            roles[role] = [_parse_role_spec(p) for p in parts]
        else:
            roles[role] = _parse_role_spec(spec, roles.get(role))
        if roles:
            rig["roles"] = roles
        else:
            rig.pop("roles", None)


def apply_references(rig: dict, raws: list[str]) -> None:
    """--reference NAME=PATH sets a reference; an empty PATH removes it."""
    for raw in raws:
        name, path = split_pair(raw, "--reference", allow_empty=True)
        refs = dict(rig.get("references") or {})
        if path:
            refs[name] = path
        else:
            refs.pop(name, None)
        if refs:
            rig["references"] = refs
        else:
            rig.pop("references", None)


def apply_flags(rig: dict, args: argparse.Namespace) -> None:
    """Apply the write flags to rig. Raises ValueError with the message to print."""
    rig["schema"] = SCHEMA
    if args.fallback:
        if args.fallback.startswith("@"):
            if len(args.fallback) == 1:
                raise ValueError("error: --fallback must look like PROVIDER/MODEL or @ALIAS")
            rig["fallback"] = args.fallback
        else:
            provider, sep, model = args.fallback.partition("/")
            if not sep or not provider or not model:
                raise ValueError("error: --fallback must look like PROVIDER/MODEL or @ALIAS")
            rig["fallback"] = {"provider": provider, "model": model}
    if args.uploader:
        rig["media_uploader"] = args.uploader
    if args.harness:
        rig["harnesses"] = sorted(set(args.harness))
    for raw in args.lane or []:
        lane, tools = split_pair(raw, "--lane", allow_empty=True)
        lanes = dict(rig.get("lanes") or {})
        if items := [t for t in tools.split(",") if t]:
            lanes[lane] = items
        else:
            lanes.pop(lane, None)
        rig["lanes"] = lanes
    for raw in args.endpoint or []:
        name, url = split_pair(raw, "--endpoint")
        rig["endpoints"] = {**(rig.get("endpoints") or {}), name: url}
    apply_aliases(rig, getattr(args, "alias", None) or [])
    apply_roles(rig, args.role or [])
    apply_references(rig, getattr(args, "reference", None) or [])


def cmd_write(args: argparse.Namespace) -> int:
    path = args.path or default_path()
    try:
        rig = starting_rig(args, path)
    except (OSError, TypeError, ValueError) as exc:
        print(f"error: cannot read rig input: {exc.__class__.__name__}", file=sys.stderr)
        return 2
    try:
        apply_flags(rig, args)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    problems = validate(rig)
    if problems:
        for problem in problems:
            print(f"error: {problem}", file=sys.stderr)
        print("error: nothing written", file=sys.stderr)
        return 2
    text = json.dumps(rig, indent=2, sort_keys=True) + "\n"
    if args.dry_run:
        sys.stdout.write(text)
        return 0
    atomic_write(path, text)
    print(f"wrote {path} (mode 0600)")
    return 0


def cmd_check(args: argparse.Namespace) -> int:
    path = args.path or default_path()
    env = dict(os.environ)
    errors: list[str] = []
    warnings: list[str] = []
    if not path.is_file():
        print(f"error: {path} does not exist; run jstack-setup", file=sys.stderr)
        return 1
    mode = path.stat().st_mode & 0o777
    if mode & 0o077:
        errors.append(f"mode is {mode:04o}; run chmod 600 on the rig file")
    try:
        rig = load_rig(path)
    except (OSError, TypeError, ValueError) as exc:
        print(f"error: rig is not valid JSON ({exc.__class__.__name__}); fix or rewrite it", file=sys.stderr)
        return 1
    errors.extend(validate(rig))
    lanes = rig.get("lanes") if isinstance(rig.get("lanes"), dict) else {}
    for lane, tools in sorted(lanes.items()):
        warnings.extend(
            f"lanes.{lane}: {tool} is not on PATH"
            for tool in (tools if isinstance(tools, list) else [])
            if isinstance(tool, str) and not tool.startswith("<") and not which(tool, env)
        )
    refs = rig.get("references") if isinstance(rig.get("references"), dict) else {}
    warnings.extend(
        f"references.{name}: {path} is not a directory"
        for name, path in sorted(refs.items())
        if isinstance(path, str)
        and REFERENCE_NAME_RE.match(name)
        and not looks_secret(name)
        and ".." not in path.split("/")
        and REFERENCE_PATH_RE.match(path)
        and not looks_secret(path)
        and not path.startswith("<")
        and not Path(path).expanduser().is_dir()
    )
    if "fallback" not in rig:
        warnings.append("fallback: not set; a refused or avoided task will be reported as blocked")
    if "media_uploader" not in rig:
        warnings.append("media_uploader: not set; artifacts stay local")
    if args.strict:
        errors.extend(warnings)
        warnings = []
    for line in warnings:
        print(f"warn: {line}")
    for line in errors:
        print(f"error: {line}")
    if errors:
        return 1
    print(f"ok: {path} valid ({len(lanes)} lane(s))")
    return 0


def reference_checks() -> list[str]:
    """Failed check names for `references` validation, --reference edits and the check warning."""
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    base = {"schema": SCHEMA}
    expect("references ok", validate({**base, "references": {"upstream": "~/src/up-1", "docs": "<local-clone>"}}) == [])
    for i, refs in enumerate(
        [
            [],
            {"Bad": "/a"},
            {"a": ""},
            {"a": "../x"},
            {"a": "/x/../y"},
            {"a": "/has space"},
            {"a": "/tmp/" + "x" * 160},
            {"a": "https://u:pw@h/x"},
            {"a": "/x/ghp_" + "a1" * 12},
            {f"r{n}": "/a" for n in range(MAX_REFERENCES + 1)},
        ]
    ):
        problems = validate({**base, "references": refs})
        expect(f"reject reference #{i}", bool(problems))
        expect(f"no echo reference #{i}", not any("ghp_" in p or "pw@" in p for p in problems))
    ns = argparse.Namespace(reference=["up=/src/up", "docs=/src/docs"])
    rig = {}
    apply_references(rig, ns.reference)
    expect("--reference set", rig["references"] == {"up": "/src/up", "docs": "/src/docs"} and validate({**base, **rig}) == [])
    ns.reference = ["up="]
    apply_references(rig, ns.reference)
    expect("--reference remove", rig["references"] == {"docs": "/src/docs"})
    ns.reference = ["docs="]
    apply_references(rig, ns.reference)
    expect("--reference remove all", "references" not in rig)
    ns.reference = ["noequals"]
    try:
        apply_references({}, ns.reference)
        expect("--reference bad", False)
    except ValueError:
        pass
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()):
        path = Path(tmp) / "rig.json"
        clone = Path(tmp) / "clone"
        clone.mkdir()
        expect("write bad reference", main(["write", "--path", str(path), "--reference", "a=/x/../y", "--dry-run"]) == 2)
        expect("write reference", main(["write", "--path", str(path), "--reference", f"up={clone}", "--reference", "gone=/nonexistent/clone"]) == 0)
        out.truncate(0)
        main(["check", "--path", str(path)])
        expect("check warns on missing reference", "references.gone" in out.getvalue() and "references.up" not in out.getvalue())
    return failed


def reference_noecho_checks() -> list[str]:
    """`check` must never print an invalid or secret-looking reference name or path."""
    secret = "ghp_" + "a1" * 12
    bad_name = "Bad" + secret
    lower_name = secret
    hex_name = "abcdef0123456789" * 2
    refs = {"ok": "/nonexistent/clone", "a": f"/x/{secret}", "b": "/x y/../z", bad_name: "/y", lower_name: "/lower", hex_name: "/hex", "c": "/nonexistent/../secret-dir"}
    rig = {"schema": SCHEMA, "references": refs}
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "rig.json"
        path.write_text(json.dumps(rig), encoding="utf-8")
        path.chmod(0o600)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(["check", "--path", str(path)])
    text = out.getvalue() + err.getvalue()
    return [
        name
        for name, ok in (
            ("check fails invalid references", code == 1),
            ("check no echo of secret", secret not in text and "a1a1a1" not in text and bad_name not in text),
            ("check no echo of bad path", "x y" not in text and "/z" not in text),
            ("check no probe of lowercase secret name", lower_name not in text and hex_name not in text and "/lower" not in text and "/hex" not in text),
            ("check no echo of traversal path", "secret-dir" not in text),
            ("check still warns on valid missing", "references.ok" in text),
        )
        if not ok
    ]


def alias_checks() -> list[str]:
    """Failed check names for aliases, alias-backed roles/fallback, resolvers and secret no-echo."""
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    secret = "ghp_" + "a1" * 12
    base = {"schema": SCHEMA}
    aliases = {
        "flash": {"provider": "prov-a", "model": "vendor/fast", "providers": ["prov-a", "prov-b"], "variant": "high", "max_concurrent": 8},
        "lead": {"provider": "prov-b", "model": "vendor/smart", "variant": "high"},
        "local": {"provider": "opencode", "model": "local/mod"},
    }
    good = {
        **base,
        "aliases": aliases,
        "fallback": "@local",
        "roles": {
            "lead": "@lead",
            "worker_cheap": "@flash",
            "swarm_orchestrator": "@lead",
            "swarm_worker": {"alias": "flash", "variant": "low", "max_concurrent": 4},
            "review": {"provider": "prov-c", "model": "vendor/rev"},
        },
    }
    expect("aliases rig valid", validate(good) == [])
    expect("fallback alias obj valid", validate({**good, "fallback": {"alias": "local"}}) == [])
    sw = resolve_role(good, "swarm_worker")
    expect("resolve override wins", sw == {"provider": "prov-a", "model": "vendor/fast", "providers": ["prov-a", "prov-b"], "variant": "low", "max_concurrent": 4, "alias": "flash"})
    if sw and isinstance(sw.get("providers"), list):
        sw["providers"].append("mutated")
        expect("resolve copies providers", good["aliases"]["flash"]["providers"] == ["prov-a", "prov-b"])
    expect("resolve shorthand", resolve_role(good, "lead") == {"provider": "prov-b", "model": "vendor/smart", "variant": "high", "alias": "lead"})
    expect("resolve inline has no alias", resolve_role(good, "review") == {"provider": "prov-c", "model": "vendor/rev"})
    expect("resolve fallback shorthand", resolve_fallback(good) == {"provider": "opencode", "model": "local/mod", "alias": "local"})
    expect("resolve fallback obj", resolve_fallback({**good, "fallback": {"alias": "local"}}) == {"provider": "opencode", "model": "local/mod", "alias": "local"})
    expect("resolve missing/dangling", resolve_role(good, "design") is None and resolve_role({**base, "roles": {"lead": "@gone"}}, "lead") is None and resolve_fallback(base) is None)

    bad_rigs = [
        {**base, "aliases": []},
        {**base, "aliases": {"BadName": {"provider": "p", "model": "m"}}},
        {**base, "aliases": {"a" * 33: {"provider": "p", "model": "m"}}},
        {**base, "aliases": {f"a{n}": {"provider": "p", "model": "m"} for n in range(MAX_ALIASES + 1)}},
        {**base, "aliases": {"x": {"provider": "p"}}},
        {**base, "aliases": {"x": {"provider": "p", "model": "m", "extra": 1}}},
        {**base, "aliases": {"x": {"provider": "p", "model": secret}}},
        {**base, "aliases": {secret.lower(): {"provider": "p", "model": "m"}}},
        {**base, "aliases": aliases, "roles": {"swarm_worker": "@missing"}},
        {**base, "aliases": aliases, "roles": {"swarm_worker": {"alias": "missing"}}},
        {**base, "aliases": aliases, "roles": {"swarm_worker": {"alias": "flash", "provider": "p"}}},
        {**base, "aliases": aliases, "roles": {"swarm_worker": {"alias": "flash", "model": "m"}}},
        {**base, "aliases": aliases, "roles": {"swarm_worker": "bare-ref"}},
        {**base, "aliases": aliases, "roles": {"swarm_worker": "@" + secret}},
        {**base, "aliases": aliases, "roles": {"swarm_worker": secret}},
        {**base, "aliases": aliases, "fallback": "@missing"},
        {**base, "aliases": aliases, "fallback": {"alias": "missing"}},
        {**base, "aliases": aliases, "fallback": {"alias": "local", "provider": "p"}},
        {**base, "aliases": aliases, "fallback": "@" + secret},
        {**base, "aliases": aliases, "fallback": "bare"},
    ]
    for i, rig in enumerate(bad_rigs):
        problems = validate(rig)
        expect(f"reject alias case #{i}", bool(problems))
        expect(f"no echo alias case #{i}", not any("ghp_" in p or "a1a1a1" in p for p in problems))
    return failed


def alias_cli_checks() -> list[str]:
    """Failed check names for --alias, --role @alias/#variant and --fallback @alias CLI flags."""
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    secret = "ghp_" + "a1" * 12
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "rig.json"
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main([
                "write", "--path", str(path),
                "--alias", "flash=prov/vendor/fast#high",
                "--alias", "strong=prov/smart",
                "--role", "swarm_worker=@flash",
                "--role", "swarm_orchestrator=@strong#medium",
                "--role", "review=p3/m3#high",
                "--fallback", "@strong",
            ])
        expect("cli write alias+role", code == 0 and path.is_file())
        data = json.loads(path.read_text(encoding="utf-8"))
        expect("cli alias shape", data["aliases"]["flash"] == {"provider": "prov", "model": "vendor/fast", "variant": "high"})
        expect("cli role @alias", data["roles"]["swarm_worker"] == "@flash")
        expect("cli role @alias#var", data["roles"]["swarm_orchestrator"] == {"alias": "strong", "variant": "medium"})
        expect("cli role inline#var", data["roles"]["review"] == {"provider": "p3", "model": "m3", "variant": "high"})
        expect("cli fallback @alias", data["fallback"] == "@strong")
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            expect("cli remove used alias fails", main(["write", "--path", str(path), "--merge", "--alias", "flash="]) == 2)
            expect("cli remove role+alias ok", main(["write", "--path", str(path), "--merge", "--role", "swarm_worker=", "--alias", "flash="]) == 0)
            expect("cli switch inline->alias", main(["write", "--path", str(path), "--merge", "--role", "review=@strong"]) == 0)
            expect("cli switch alias->inline", main(["write", "--path", str(path), "--merge", "--role", "review=p4/m4"]) == 0)
        sw = json.loads(path.read_text(encoding="utf-8"))
        expect("cli removed alias cleanly", "flash" not in sw["aliases"] and "swarm_worker" not in sw["roles"])
        expect("cli switched without mixed keys", sw["roles"]["review"] == {"provider": "p4", "model": "m4"})
        for i, bad_args in enumerate([
            ["--alias", "bad"],
            ["--alias", "a=p/m#"],
            ["--role", "swarm_worker=@"],
            ["--role", "swarm_worker=@strong#"],
            ["--fallback", "@"],
        ]):
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                expect(f"cli bad flag #{i}", main(["write", "--path", str(path), "--dry-run", *bad_args]) == 2)
        err2 = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err2):
            sec_code = main(["write", "--path", str(path), "--dry-run", "--alias", f"a=p/{secret}"])
        expect("cli secret alias no-echo", sec_code == 2 and secret not in err2.getvalue())
    return failed


def council_checks() -> list[str]:
    """Failed check names for multi-member roles.council validation, resolution and CLI flags."""
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    secret = "ghp_" + "a1" * 12
    base = {"schema": SCHEMA}
    aliases = {
        "a": {"provider": "prov-a", "model": "vendor/m-a", "variant": "high"},
        "b": {"provider": "prov-b", "model": "vendor/m-b", "variant": "xhigh"},
        "c": {"provider": "prov-c", "model": "vendor/m-c", "variant": "high"},
        "d": {"provider": "prov-d", "model": "vendor/m-d"},
    }
    mixed = ["@a", {"alias": "b", "variant": "xhigh"}, {"provider": "prov-e", "model": "vendor/m-e", "variant": "high"}]
    rig3 = {**base, "aliases": aliases, "roles": {"council": mixed, "lead": "@a"}}
    expect("council 3-list valid", validate(rig3) == [])
    expect("council 2-list valid", validate({**base, "aliases": aliases, "roles": {"council": ["@a", "@b"]}}) == [])
    expect("council 4-list valid", validate({**base, "aliases": aliases, "roles": {"council": ["@a", "@b", "@c", "@d"]}}) == [])
    resolved = resolve_role_list(rig3, "council")
    expect("resolve_role_list len 3", len(resolved) == 3 and [r["model"] for r in resolved] == ["vendor/m-a", "vendor/m-b", "vendor/m-e"])
    expect("resolve_role scalar compat", resolve_role(rig3, "council") == resolved[0])
    expect("resolve_role_list scalar", len(resolve_role_list(rig3, "lead")) == 1 and resolve_role_list(rig3, "design") == [])

    bad_councils = [
        {**base, "aliases": aliases, "roles": {"council": []}},
        {**base, "aliases": aliases, "roles": {"council": ["@a"]}},
        {**base, "aliases": aliases, "roles": {"council": ["@a", "@b", "@c", "@d", "@a"]}},
        {**base, "aliases": aliases, "roles": {"council": ["@a", "@missing"]}},
        {**base, "aliases": aliases, "roles": {"council": ["@a", ["@b"]]}},
        {**base, "aliases": aliases, "roles": {"council": ["@a", secret]}},
        {**base, "aliases": aliases, "roles": {"lead": ["@a", "@b"]}},
    ]
    for i, bad in enumerate(bad_councils):
        problems = validate(bad)
        expect(f"reject council case #{i}", bool(problems))
        expect(f"no echo council case #{i}", not any("ghp_" in p or "a1a1a1" in p for p in problems))

    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        path = Path(tmp) / "rig.json"
        code = main([
            "write", "--path", str(path),
            "--alias", "a=prov-a/vendor/m-a#high",
            "--alias", "b=prov-b/vendor/m-b",
            "--role", "council=@a,@b#xhigh,prov-c/vendor/m-c#high",
        ])
        expect("cli write council list", code == 0 and path.is_file())
        data = json.loads(path.read_text(encoding="utf-8"))
        expect("cli council list shape", data["roles"]["council"] == ["@a", {"alias": "b", "variant": "xhigh"}, {"provider": "prov-c", "model": "vendor/m-c", "variant": "high"}])
        expect("cli council scalar stays scalar", main(["write", "--path", str(path), "--merge", "--role", "council=@a"]) == 0 and json.loads(path.read_text())["roles"]["council"] == "@a")
        expect("cli council trailing comma rejected", main(["write", "--path", str(path), "--merge", "--role", "council=@a,", "--dry-run"]) == 2)
        expect("cli council 5 items rejected", main(["write", "--path", str(path), "--merge", "--role", "council=@a,@b,@a,@b,@a", "--dry-run"]) == 2)
    return failed


def swarm_worker_list_checks() -> list[str]:
    """Failed check names for multi-entry roles.swarm_worker validation, dedup, resolution and CLI flags."""
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    secret = "ghp_" + "a1" * 12
    base = {"schema": SCHEMA}
    aliases = {
        "fast": {"provider": "prov-a", "model": "vendor/m-fast", "variant": "high", "max_concurrent": 8},
        "fast_dup": {"provider": "prov-a", "model": "vendor/m-fast", "variant": "high", "max_concurrent": 4},
        "strong": {"provider": "prov-b", "model": "vendor/m-strong", "variant": "high", "max_concurrent": 1},
        "scout": {"provider": "prov-c", "model": "vendor/m-scout", "variant": "low", "max_concurrent": 8},
        "extra": {"provider": "prov-d", "model": "vendor/m-extra", "variant": "low"},
    }
    rig3 = {**base, "aliases": aliases, "roles": {"swarm_worker": ["@fast", "@strong", "@scout"]}}
    expect("swarm_worker 3-list valid", validate(rig3) == [])
    expect("swarm_worker 2-list valid", validate({**base, "aliases": aliases, "roles": {"swarm_worker": ["@fast", "@strong"]}}) == [])
    expect("swarm_worker 4-list valid", validate({**base, "aliases": aliases, "roles": {"swarm_worker": ["@fast", "@strong", "@scout", "@extra"]}}) == [])
    expect("swarm_worker variant override distinct", validate({**base, "aliases": aliases, "roles": {"swarm_worker": ["@fast", {"alias": "fast", "variant": "low"}]}}) == [])
    resolved = resolve_role_list(rig3, "swarm_worker")
    expect("swarm_worker resolve_role_list len 3", len(resolved) == 3 and [r["model"] for r in resolved] == ["vendor/m-fast", "vendor/m-strong", "vendor/m-scout"])
    expect("swarm_worker resolve_role first", resolve_role(rig3, "swarm_worker") == resolved[0])

    bad_lists = [
        [],
        ["@fast"],
        ["@fast", "@strong", "@scout", "@extra", {"provider": "prov-e", "model": "vendor/m-e"}],
        ["@fast", "@fast"],
        ["@fast", "@fast_dup"],
        ["@fast", {"provider": "prov-a", "model": "vendor/m-fast", "variant": "high"}],
        ["@fast", {"alias": "fast", "max_concurrent": 2}],
        ["@fast", "@missing"],
        ["@fast", secret],
    ]
    for i, items in enumerate(bad_lists):
        problems = validate({**base, "aliases": aliases, "roles": {"swarm_worker": items}})
        expect(f"reject swarm_worker list #{i}", bool(problems))
        expect(f"no echo swarm_worker list #{i}", not any("ghp_" in p or "a1a1a1" in p for p in problems))
    # S9: malformed aliases (non-string model / providers / variant) return errors without TypeError.
    for j, bad_alias in enumerate([
        {"provider": "prov-a", "model": ["not-a-str"]},
        {"provider": "prov-a", "model": "m", "providers": [1, "a"]},
        {"provider": "prov-a", "model": "m", "providers": "not-a-list"},
        {"provider": "prov-a", "model": "m", "variant": ["high"]},
    ]):
        malformed = {**base, "aliases": {**aliases, "bad": bad_alias}, "roles": {"swarm_worker": ["@bad", "@strong"]}}
        expect(f"S9 malformed alias #{j} errors cleanly", bool(validate(malformed)))

    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        path = Path(tmp) / "rig.json"
        code = main([
            "write", "--path", str(path),
            "--alias", "fast=prov-a/vendor/m-fast#high",
            "--alias", "strong=prov-b/vendor/m-strong#high",
            "--role", "swarm_worker=@fast,@strong,prov-c/vendor/m-scout#low",
        ])
        expect("cli write swarm_worker list", code == 0 and path.is_file())
        data = json.loads(path.read_text(encoding="utf-8"))
        expect("cli swarm_worker list shape", data["roles"]["swarm_worker"] == ["@fast", "@strong", {"provider": "prov-c", "model": "vendor/m-scout", "variant": "low"}])
        expect("cli swarm_worker scalar compat", main(["write", "--path", str(path), "--merge", "--role", "swarm_worker=@fast"]) == 0 and json.loads(path.read_text())["roles"]["swarm_worker"] == "@fast")
        expect("cli swarm_worker trailing comma rejected", main(["write", "--path", str(path), "--merge", "--role", "swarm_worker=@fast,", "--dry-run"]) == 2)
        expect("cli swarm_worker dup rejected", main(["write", "--path", str(path), "--merge", "--role", "swarm_worker=@fast,@fast", "--dry-run"]) == 2)
        expect("cli swarm_worker 5 items rejected", main(["write", "--path", str(path), "--merge", "--role", "swarm_worker=@fast,@strong,p1/m1,p2/m2,p3/m3", "--dry-run"]) == 2)
    return failed


def slot_checks(mod: object) -> list[str]:
    """Failed check names for rig, roles, swarm-roles and review-roles slot rendering under OVERLAY_CAP."""
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    long_role = {"provider": "provider-name-long", "model": "vendor/model-name-long-1", "providers": ["prov-a", "prov-b", "prov-c"], "variant": "high", "max_concurrent": 16}
    rig = {
        "schema": SCHEMA,
        "media_uploader": "uploader-command --flag",
        "fallback": {"provider": "provider-name-long", "model": "vendor/model-name-long-1"},
        "lanes": {k: ["tool-name-long-a", "tool-name-long-b"] for k in LANE_TOOLS},
        "roles": {r: dict(long_role) for r in ROLE_NAMES},
        "references": {"upstream": "~/src/upstream-long-name", "docs": "~/src/docs-long-name"},
    }
    expect("full rig valid", validate(rig) == [])
    roles_body = mod.render_slot_body("roles", rig) or ""
    rig_body = mod.render_slot_body("rig", rig) or ""
    swarm_body = mod.render_slot_body("swarm-roles", rig) or ""
    review_body = mod.render_slot_body("review-roles", rig) or ""
    expect("references render in roles slot only", "upstream=" in roles_body and "References" not in rig_body)
    for slot, body in (("rig", rig_body), ("roles", roles_body), ("swarm-roles", swarm_body), ("review-roles", review_body)):
        expect(f"{slot} slot renders under cap", bool(body) and len(body.encode()) <= mod.OVERLAY_CAP)
    expect("rig slot has no roles", "Role " not in rig_body)
    expect("roles slot has all roles and no lanes", "Lane " not in roles_body and all(f"- Role {role}:" in roles_body for role in ROLE_NAMES))
    expect("review-roles slot has no lanes or swarm roles", "Lane " not in review_body and "swarm_" not in review_body)
    override = {**long_role, "variant": "xhigh", "max_concurrent": 12}
    distinct = mod.render_slot_body("roles", {**rig, "roles": {**rig["roles"], "swarm_worker": override}}) or ""
    expect("compact roles preserve worker overrides", "variant xhigh; max 12" in distinct and len(distinct.encode()) <= mod.OVERLAY_CAP)
    expect("roles slot stock without roles or references", mod.render_slot_body("roles", {"schema": SCHEMA}) is None and mod.render_slot_body("roles", {"schema": SCHEMA, "references": {"a": "/x"}}) is not None)
    expect("swarm-roles slot stock when empty", mod.render_slot_body("swarm-roles", {"schema": SCHEMA}) is None)
    expect("review-roles slot stock when empty", mod.render_slot_body("review-roles", {"schema": SCHEMA}) is None)

    aliased = {
        "schema": SCHEMA,
        "aliases": {
            "worker_cheap": {"provider": "prov-a", "model": "vendor/fast", "providers": ["prov-a", "prov-b"], "variant": "high", "max_concurrent": 8},
            "lead": {"provider": "prov-b", "model": "vendor/smart", "variant": "high"},
            "review": {"provider": "prov-c", "model": "vendor/rev", "variant": "xhigh"},
            "fallback": {"provider": "prov-d", "model": "vendor/m-d", "variant": "high", "max_concurrent": 1},
        },
        "fallback": "@fallback",
        "roles": {
            "lead": "@lead",
            "worker_cheap": "@worker_cheap",
            "worker_strong": "@lead",
            "swarm_worker": {"alias": "worker_cheap", "variant": "low", "max_concurrent": 4},
            "review": "@review",
            "council": ["@lead", "@review", "@worker_cheap"],
        },
    }
    expect("aliased rig valid", validate(aliased) == [])
    a_rig = mod.render_slot_body("rig", aliased) or ""
    a_roles = mod.render_slot_body("roles", aliased) or ""
    a_swarm = mod.render_slot_body("swarm-roles", aliased) or ""
    a_review = mod.render_slot_body("review-roles", aliased) or ""
    expect("rig slot resolves alias fallback", "- Fallback model (@fallback): `prov-d/vendor/m-d` (variant high; max 1)" in a_rig)
    expect("roles slot tags alias", "- Role lead (@lead): `prov-b/vendor/smart` (variant high)" in a_roles)
    council_line = "- Role council: @lead `prov-b/vendor/smart` (high), @review `prov-c/vendor/rev` (xhigh), @worker_cheap `prov-a/vendor/fast` (high)"
    expect("roles slot renders council list on one line", council_line in a_roles)
    expect("review-roles renders review xhigh and council list", "- Role review (@review): `prov-c/vendor/rev` (variant xhigh)" in a_review and council_line in a_review)
    expect("swarm-roles includes fallback alias", "- Role fallback (@fallback): `prov-d/vendor/m-d` (variant high; max 1)" in a_swarm)
    fallback_worker = {**aliased, "roles": {"lead": "@lead", "worker_cheap": "@worker_cheap"}}
    for slot, body in (("roles", a_roles), ("swarm-roles", a_swarm)):
        expect(f"{slot} falls back orchestrator->lead", "- Role swarm_orchestrator (@lead): `prov-b/vendor/smart` (variant high)" in body)
        expect(f"{slot} applies worker override", "- Role swarm_worker (@worker_cheap): `prov-a/vendor/fast` (spread prov-a,prov-b; variant low; max 4)" in body)
        default = mod.render_slot_body(slot, fallback_worker) or ""
        expect(f"{slot} falls back worker->worker_cheap", "- Role swarm_worker (@worker_cheap): `prov-a/vendor/fast` (spread prov-a,prov-b; variant high; max 8)" in default)
    expect("aliased slots under cap", all(len(b.encode()) <= mod.OVERLAY_CAP for b in (a_rig, a_roles, a_swarm, a_review)))

    multi = {
        "schema": SCHEMA,
        "aliases": {
            "lead": {"provider": "prov-a", "model": "vendor/orchestrator", "variant": "high"},
            "fast": {"provider": "prov-a", "model": "vendor/fast-worker", "providers": ["prov-a", "prov-b"], "variant": "xhigh", "max_concurrent": 8},
            "writer": {"provider": "prov-b", "model": "vendor/code-writer", "variant": "high", "max_concurrent": 1},
            "scout": {"provider": "prov-c", "model": "vendor/scout-model", "variant": "low", "max_concurrent": 8},
            "review": {"provider": "prov-d", "model": "vendor/reviewer", "variant": "xhigh"},
            "fallback": {"provider": "prov-e", "model": "vendor/local-fallback", "variant": "high", "max_concurrent": 1},
        },
        "fallback": "@fallback",
        "roles": {
            "lead": "@lead",
            "worker_cheap": "@fast",
            "worker_strong": "@review",
            "review": "@review",
            "council": ["@lead", "@review", "@fast"],
            "swarm_worker": ["@fast", "@writer", "@scout"],
        },
    }
    expect("multi swarm_worker rig valid", validate(multi) == [])
    m_roles = mod.render_slot_body("roles", multi) or ""
    m_swarm = mod.render_slot_body("swarm-roles", multi) or ""
    worker_line = (
        "- Role swarm_worker: @fast `prov-a/vendor/fast-worker` (spread prov-a,prov-b; xhigh; max 8), "
        "@writer `prov-b/vendor/code-writer` (high; max 1), @scout `prov-c/vendor/scout-model` (low; max 8)"
    )
    expect("roles renders multi swarm_worker with limits", worker_line in m_roles and len(m_roles.encode()) <= mod.OVERLAY_CAP)
    expect("swarm-roles renders multi swarm_worker with limits", worker_line in m_swarm and len(m_swarm.encode()) <= mod.OVERLAY_CAP)
    skills_dir = Path(__file__).resolve().parents[3] / "skills"
    for skill_name in ("epic", "swarm", "hill-climb"):
        stock = (skills_dir / skill_name / "SKILL.md").read_text(encoding="utf-8")
        rendered = mod.render_text(stock, multi)
        growth = len(rendered.encode("utf-8")) - len(stock.encode("utf-8"))
        expect(f"{skill_name} multi swarm_worker growth < cap", growth < mod.OVERLAY_CAP)
    return failed


def self_test() -> list[str]:
    """Return failed check names. Covers aliases, roles, references, secret rejection, CLI flags and slot size."""
    failed: list[str] = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    base = {"schema": SCHEMA}
    role = {"provider": "<provider>", "model": "<model>"}
    full = {"provider": "prov-a", "model": "vendor/model-1", "providers": ["prov-a", "prov-b"], "variant": "high", "max_concurrent": 4}
    expect("roles optional", validate(base) == [])
    expect("roles ok", validate({**base, "roles": {r: dict(full) for r in ROLE_NAMES}}) == [])
    expect("placeholder ok", validate({**base, "roles": {"lead": role}}) == [])
    bad = [
        {"nope": role},
        {"lead": {"provider": "p"}},
        {"lead": {**role, "extra": "x"}},
        {"lead": {**role, "providers": ["p"] * 9}},
        {"lead": {**role, "providers": []}},
        {"lead": {**role, "max_concurrent": 0}},
        {"lead": {**role, "max_concurrent": 65}},
        {"lead": {**role, "max_concurrent": True}},
        {"lead": {**role, "variant": "bad value!"}},
        {"lead": {**role, "model": "ghp_" + "a1" * 12}},
        {"lead": {**role, "providers": ["sk-" + "a1b2c3d4" * 3]}},
        {"lead": {**role, "variant": "token=abc"}},
        [],
    ]
    for i, roles in enumerate(bad):
        problems = validate({**base, "roles": roles})
        expect(f"reject #{i}", bool(problems))
        expect(f"no echo #{i}", not any("ghp_" in p or "sk-" in p or "abc" in p for p in problems))

    ns = argparse.Namespace(fallback=None, uploader=None, harness=None, lane=None, endpoint=None, role=["lead=prov/vendor/m", "review=p2/m2"])
    rig: dict = {}
    apply_flags(rig, ns)
    expect("--role set", rig["roles"]["lead"] == {"provider": "prov", "model": "vendor/m"} and validate(rig) == [])
    ns.role = ["lead="]
    apply_flags(rig, ns)
    expect("--role clear", set(rig["roles"]) == {"review"})
    ns.role = ["review="]
    apply_flags(rig, ns)
    expect("--role clear all", "roles" not in rig)
    for raw in ("lead", "lead=nomodel"):
        ns.role = [raw]
        try:
            apply_flags({}, ns)
            expect(f"--role bad {raw}", False)
        except ValueError:
            pass
    failed.extend(alias_checks() + alias_cli_checks() + council_checks() + swarm_worker_list_checks() + reference_checks() + reference_noecho_checks())
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        path = Path(tmp) / "rig.json"
        code = main(["write", "--path", str(path), "--role", "lead=p/m", "--dry-run"])
        expect("write dry-run", code == 0 and not path.exists())
        expect("write bad role", main(["write", "--path", str(path), "--role", "bogus=p/m", "--dry-run"]) == 2)
        expect("write secret role", main(["write", "--path", str(path), "--role", "lead=p/ghp_" + "a1" * 12, "--dry-run"]) == 2)
        expect("write real", main(["write", "--path", str(path), "--role", "lead=p/m"]) == 0 and path.stat().st_mode & 0o777 == 0o600)

    # The installer exists only in a repo checkout. An installed skill copy skips the slot-size check.
    install_py = Path(__file__).resolve().parents[3] / "scripts" / "install.py"
    if not install_py.is_file():
        return failed
    install = importlib.util.spec_from_file_location("jstack_install", install_py)
    if install is None or install.loader is None:
        return [*failed, "load install.py"]
    mod = importlib.util.module_from_spec(install)
    sys.modules[install.name] = mod
    keep, sys.dont_write_bytecode = sys.dont_write_bytecode, True
    try:
        install.loader.exec_module(mod)
    finally:
        sys.dont_write_bytecode = keep
    failed.extend(slot_checks(mod))
    return failed


def cmd_self_test(_args: argparse.Namespace) -> int:
    failed = self_test()
    for name in failed:
        print(f"FAIL: {name}", file=sys.stderr)
    if failed:
        return 1
    print("ok: aliases, roles and references validation, secret rejection, CLI write, slot size")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="jstack-rig.py", description="Discover, write and check the jstack rig file.")
    sub = parser.add_subparsers(dest="command", required=True)

    d = sub.add_parser("discover", help="inventory this machine (read-only)")
    d.add_argument("--human", action="store_true", help="print a table instead of JSON")
    d.add_argument("--no-net", action="store_true", help="skip loopback port probes")
    d.add_argument("--no-gh", action="store_true", help="skip the gh auth status check")
    d.add_argument("--home", type=Path, help="home folder to inspect (default: $HOME)")
    d.set_defaults(func=cmd_discover)

    w = sub.add_parser("write", help="validate and atomically write the rig file (mode 0600)")
    w.add_argument("--path", type=Path, help="rig file (default: ~/.config/jstack/rig.json)")
    w.add_argument("--input", metavar="FILE", help="rig or discover JSON; - reads stdin")
    w.add_argument("--from-discover", action="store_true", help="start from discovered harnesses, lanes and endpoints")
    w.add_argument("--merge", action="store_true", help="start from the existing rig file")
    w.add_argument("--fallback", metavar="PROVIDER/MODEL|@ALIAS")
    w.add_argument("--uploader", metavar="COMMAND")
    w.add_argument("--lane", action="append", metavar="NAME=TOOL[,TOOL]", help="set a lane (repeatable)")
    w.add_argument("--endpoint", action="append", metavar="NAME=URL", help="set an endpoint (repeatable)")
    w.add_argument("--alias", action="append", metavar="NAME=PROVIDER/MODEL[#VARIANT]", help="set a model alias; empty value removes it (repeatable)")
    w.add_argument("--role", action="append", metavar="ROLE=@ALIAS[#VARIANT]|PROVIDER/MODEL[#VARIANT]", help="set a role (comma-separated list allowed for council, swarm_worker); empty value clears it (repeatable)")
    w.add_argument("--reference", action="append", metavar="NAME=PATH", help="set a read-only reference clone; empty value removes it (repeatable)")
    w.add_argument("--harness", action="append", metavar="NAME", help="set the harness list (repeatable)")
    w.add_argument("--no-net", action="store_true")
    w.add_argument("--dry-run", action="store_true", help="print the rig; write nothing")
    w.set_defaults(func=cmd_write)

    c = sub.add_parser("check", help="validate the rig file")
    c.add_argument("--path", type=Path)
    c.add_argument("--strict", action="store_true", help="treat warnings as errors")
    c.set_defaults(func=cmd_check)
    t = sub.add_parser("self-test", help="run built-in checks")
    t.set_defaults(func=cmd_self_test)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
