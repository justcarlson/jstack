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
TOP_KEYS = ("schema", "harnesses", "endpoints", "lanes", "media_uploader", "fallback", "roles", "references")
ROLE_NAMES = ("lead", "worker_cheap", "worker_strong", "review", "council", "design", "fallback")
ROLE_KEYS = {"provider", "model", "providers", "variant", "max_concurrent"}
MAX_PROVIDERS = 8
MAX_CONCURRENT = 64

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


def _validate_fallback(fb: object, errors: list[str]) -> None:
    if not isinstance(fb, dict) or set(fb) != {"provider", "model"}:
        errors.append("fallback: must be an object with exactly provider and model")
        return
    _check("fallback.provider", fb["provider"], NAME_RE, errors)
    _check("fallback.model", fb["model"], NAME_RE, errors)


def _validate_roles(roles: object, errors: list[str]) -> None:
    if not isinstance(roles, dict):
        errors.append("roles: must be an object")
        return
    for i, (role, entry) in enumerate(roles.items()):
        if role not in ROLE_NAMES:
            errors.append(f"roles: name #{i + 1} is not one of {', '.join(ROLE_NAMES)}")
            continue
        if not isinstance(entry, dict) or not {"provider", "model"} <= set(entry) or set(entry) - ROLE_KEYS:
            errors.append(f"roles.{role}: must be an object with provider, model and optional {', '.join(sorted(ROLE_KEYS - {'provider', 'model'}))}")
            continue
        for key in ("provider", "model", "variant"):
            if key in entry:
                _check(f"roles.{role}.{key}", entry[key], NAME_RE, errors)
        if "providers" in entry:
            many = entry["providers"]
            if not isinstance(many, list) or not 1 <= len(many) <= MAX_PROVIDERS:
                errors.append(f"roles.{role}.providers: must be a list of 1 to {MAX_PROVIDERS} names")
            else:
                for j, name in enumerate(many):
                    _check(f"roles.{role}.providers[{j}]", name, NAME_RE, errors)
        if "max_concurrent" in entry:
            n = entry["max_concurrent"]
            if isinstance(n, bool) or not isinstance(n, int) or not 1 <= n <= MAX_CONCURRENT:
                errors.append(f"roles.{role}.max_concurrent: must be an integer from 1 to {MAX_CONCURRENT}")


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
    if "fallback" in rig:
        _validate_fallback(rig["fallback"], errors)
    if "roles" in rig:
        _validate_roles(rig["roles"], errors)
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
        provider, sep, model = args.fallback.partition("/")
        if not sep or not provider or not model:
            raise ValueError("error: --fallback must look like PROVIDER/MODEL")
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
    for raw in args.role or []:
        role, spec = split_pair(raw, "--role", allow_empty=True)
        roles = dict(rig.get("roles") or {})
        if spec:
            provider, sep, model = spec.partition("/")
            if not sep or not provider or not model:
                raise ValueError("error: --role must look like ROLE=PROVIDER/MODEL")
            roles[role] = {**roles.get(role, {}), "provider": provider, "model": model}
        else:
            roles.pop(role, None)
        if roles:
            rig["roles"] = roles
        else:
            rig.pop("roles", None)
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


def self_test() -> list[str]:
    """Return failed check names. Covers roles, references, secret rejection, --role, --reference and slot size."""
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
    failed.extend(reference_checks() + reference_noecho_checks())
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
    expect("references render in roles slot only", "upstream=" in (mod.render_slot_body("roles", rig) or "") and "References" not in (mod.render_slot_body("rig", rig) or ""))
    for slot in ("rig", "roles"):
        body = mod.render_slot_body(slot, rig)
        expect(f"{slot} slot renders", body is not None and len(body.encode()) <= mod.OVERLAY_CAP)
    expect("rig slot has no roles", "Role " not in (mod.render_slot_body("rig", rig) or ""))
    expect("roles slot has no lanes", "Lane " not in (mod.render_slot_body("roles", rig) or ""))
    expect("roles slot stock without roles or references", mod.render_slot_body("roles", {"schema": SCHEMA}) is None and mod.render_slot_body("roles", {"schema": SCHEMA, "references": {"a": "/x"}}) is not None)
    return failed


def cmd_self_test(_args: argparse.Namespace) -> int:
    failed = self_test()
    for name in failed:
        print(f"FAIL: {name}", file=sys.stderr)
    if failed:
        return 1
    print("ok: roles and references validation, secret rejection, --role and --reference write, slot size")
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
    w.add_argument("--fallback", metavar="PROVIDER/MODEL")
    w.add_argument("--uploader", metavar="COMMAND")
    w.add_argument("--lane", action="append", metavar="NAME=TOOL[,TOOL]", help="set a lane (repeatable)")
    w.add_argument("--endpoint", action="append", metavar="NAME=URL", help="set an endpoint (repeatable)")
    w.add_argument("--role", action="append", metavar="ROLE=PROVIDER/MODEL", help="set a role; empty value clears it (repeatable)")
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
