#!/usr/bin/env python3
"""jstack PreToolUse guard for Antigravity and Claude Code. Stdlib only.

Reads one hook payload on stdin and denies:

- further tools for a T3 child that exhausted its worker budget;
- ruleset and branch-protection edits (REST and GraphQL), plus `gh pr merge --admin`;
- `gh auth token` and `--show-token`, which print a credential;
- `git push` to `main` or `master`;
- Antigravity's native `schedule` tool (use T3 `schedule_task` or
  `watch_pull_request`);
- `t3_thread_organize` with `action` `settle` or `archive` that targets the
  caller's own thread (no `threadId`, an empty one, or `T3CODE_THREAD_ID`), or
  that a delegated child aims at a non-`mcp:` thread. `pin`, `unpin`,
  `unsettle`, `snooze`, `unsnooze` and `mark_unread` stay allowed, and so does
  a settle of an `mcp:` worker thread the workflow launched. It is checked on
  direct MCP calls, `tool_call` and `call_mcp_tool` wrappers, Executor `call`
  and `execute`, and `acp-mcp-call` in Bash;
- `t3_thread_group` with `action` `ungroup`, `remove`, or `move`;
- `watch_pull_request` called from a delegated child thread (`T3CODE_THREAD_ID`
  starting with `thread:delegated-task:` or `thread:subagent:`);
- `t3_thread_launch` with `workspaceStrategy.type == "worktree"` and a missing
  or blank `baseRef`.

PR merges are not blocked: an agent merges a ready PR in a repo it owns with
`gh pr merge --squash`.

It inspects direct tool calls and wrapper calls (`mcp_*_tool_call`,
`call_mcp_tool`, `call` and `execute`, `run_command`, `Bash`) by walking
nested arguments. Free text such as file contents, comments and PR bodies is
never scanned, so reading or writing a file that mentions a blocked command is
allowed.

Contracts:
- Antigravity (camelCase): input `toolCall.name` and `toolCall.args`; output
  `{"decision": "allow"}` or `{"decision": "deny", "reason": ...}`.
- Claude Code (snake_case): input `tool_name` and `tool_input`; a deny prints
  `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision":
  "deny", "permissionDecisionReason": ...}}`. An allow prints nothing.

Optional worker scope: when `JSTACK_ALLOWED_GLOBS` holds comma-separated relative
globs, file-writing tools (`Write`, `Edit`, ...) may touch only matching paths
(plus `.proof/`). `**` crosses `/`, `*` stays in one segment. Unset means off.

A human can export JSTACK_HUMAN_BREAK_GLASS=1 before starting the session to
turn the guard off. A command that mentions the variable is always denied.
Any internal error fails open, as both harnesses expect.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import stat
import subprocess
import sys
from datetime import UTC, datetime
from fnmatch import fnmatchcase
from pathlib import Path
from urllib.parse import unquote

AUTH_TOKEN_REASON = (
    "Printing a gh credential is blocked by the jstack guard. Use gh auth status to check a login; "
    "agents may not read the host token."
)
RULESET_REASON = (
    "Ruleset and branch-protection edits are blocked by the jstack guard. A human changes them in "
    "the GitHub settings."
)
PUSH_REASON = (
    "This push can update main or master. For an authorized PR, target only its feature branch."
)
SCHEDULE_REASON = (
    "The native schedule tool keeps the turn running. Use T3 schedule_task for a long wait or "
    "watch_pull_request for PR monitoring."
)
SELF_SETTLE_REASON = (
    "Settle and archive are user actions for this thread. Leave it open for the user to settle in T3."
)
CHILD_SETTLE_REASON = (
    "A delegated child may settle only mcp: worker threads it launched, never a parent or user thread."
)
ADMIN_MERGE_REASON = "Merging with --admin bypasses branch protection and is blocked by the jstack guard."
UNGROUP_REASON = "Ungrouping or moving a thread out of its group is blocked by the jstack guard."
CHILD_WATCH_REASON = "Delegated children may not call watch_pull_request; use skills/babysit-pr/scripts/pr-wait instead."
WORKTREE_BASE_REF_REASON = "Worktree t3_thread_launch requires a non-empty workspaceStrategy.baseRef."
CODEX_MODEL_REASON = (
    "Codex may target only OpenAI models (gpt-*, o1*, o3*, o4*, codex-*). "
    "Non-OpenAI models on codex bypass metered routing guards."
)
LEASE_REASON = (
    "Metered swarm delegation requires a valid, unexpired, target-matching wave lease "
    "(JSTACK_WAVE_LEASE or coordinator-scoped wave state file) with no council exception."
)
BREAK_GLASS_REASON = "A command may not mention JSTACK_HUMAN_BREAK_GLASS. Only a human sets it, before the session."

SCOPE_REASON = "{path} is outside this worker's file scope (JSTACK_ALLOWED_GLOBS). Edit only the files in your brief."
SCOPE_TOOLS = frozenset({
    "write", "edit", "multiedit", "notebookedit", "writefile", "editfile", "writetofile",
    "replacefilecontent", "multireplacefilecontent", "deletefile",
})
SCOPE_PATH_KEYS = frozenset({"filepath", "path", "targetfile", "notebookpath"})

DEFAULT_BRANCHES = frozenset({"main", "master"})
SHELLS = frozenset({"sh", "bash", "zsh", "dash", "ksh", "eval", "ssh", "su", "sc-remote", "mosh"})
WRAPPERS = frozenset({"env", "command", "exec", "sudo", "nohup", "time", "nice", "builtin", "doas", "timeout", "stdbuf", "xargs"})
OPERATORS = frozenset({";", "&&", "||", "|", "&", "|&", "(", ")", "()", "\n", ";;", ";&", ";;&"})
# Compound-command keywords and negation. Only a leading one is skipped, so `echo do gh` stays text.
KEYWORDS = frozenset({"if", "then", "elif", "else", "fi", "do", "done", "while", "until", "{", "}", "!"})
DEFAULT_VALUE_FLAGS = frozenset({"-u", "--unset", "-C", "--chdir", "-g", "-n", "-p", "-s", "-k"})
WRAPPER_VALUE_FLAGS = {
    "xargs": frozenset({
        "-I", "-J", "-L", "-n", "-P", "-d", "-E", "-s", "-a", "-R", "-S",
        "--max-args", "--max-procs", "--max-lines", "--delimiter", "--arg-file", "--max-chars", "--process-slot-var",
    }),
}
MISE_COMMAND_VERBS = frozenset({"exec", "x"})
MISE_GLOBAL_VALUE_FLAGS = frozenset({"-C", "--cd", "-E", "--env", "--profile", "-j", "--jobs"})
GH_VALUE_FLAGS = frozenset({"-R", "--repo", "--hostname", "-h"})
# Runners that start `executor` or `acp-mcp-call` as a script or package (wrapped tool calls).
RUNNERS = frozenset({"node", "nodejs", "npx", "bunx", "pnpx", "uvx", "bun", "pnpm", "yarn", "deno", "tsx", "electron", "t3"})
INPUT_FLAGS = frozenset({"--input", "--input-file", "--file", "-f"})
FILE_FLAGS = INPUT_FLAGS - {"--input"}
RUNNER_VERBS = frozenset({"run", "exec", "x", "dlx"})
WRAPPER_PROGRAMS = frozenset({"executor", "acp-mcp-call"})
HTTP_CLIENTS = frozenset({"curl", "wget", "http", "https", "xh"})
READ_VERBS = ("get", "list", "read", "view", "check", "fetch", "search", "describe", "show")

# Argument keys whose string value is a shell command line.
COMMAND_KEYS = frozenset({"command", "commandline", "cmd", "script", "shell_command", "bash"})
# Keys whose string value is a program (for example Executor `execute`).
CODE_KEYS = frozenset({"code", "program", "source"})
# Keys whose string value names a tool.
NAME_KEYS = frozenset({"name", "tool", "tool_name", "toolname", "function", "tool_path", "toolpath"})
# Keys that hold free text. Never scanned.
CONTENT_KEYS = frozenset(
    {
        "content", "contents", "text", "body", "new_string", "old_string", "file_text", "codecontent",
        "replacementcontent", "targetcontent", "message", "description", "prompt", "comment", "title",
    }
)

ORGANIZE_TOOL = "t3threadorganize"
GROUP_TOOL = "t3threadgroup"
WATCH_TOOL = "watchpullrequest"
LAUNCH_TOOL = "t3threadlaunch"
DELEGATE_TOOL = "delegatetask"
LEASE_SCHEMA = "jstack.wave-lease/1"
STATE_SCHEMA = "jstack.wave-state/1"
OPENAI_MODEL_RE = re.compile(r"^(?:openai/)?(?:gpt-|o1(?:$|[-.])|o3(?:$|[-.])|o4(?:$|[-.])|codex-)", re.IGNORECASE)
LEASE_REQUIRED_KEYS = ("lease_id", "run_id", "wave_id", "seat_id", "coordinator_id", "task_id", "nonce", "expires_at")
SETTLE_ACTIONS = frozenset({"settle", "archive"})
UNGROUP_ACTIONS = frozenset({"ungroup", "remove", "move"})
CHILD_THREAD_PREFIXES = ("thread:delegated-task:", "thread:subagent:")
# Normalized keys of a wrapper call dict: the tool it names and the arguments it passes.
CALL_NAME_KEYS = frozenset({"name", "tool", "toolname", "function", "toolpath", "path"})
CALL_ARG_KEYS = frozenset({"arguments", "args", "input", "params", "parameters", "toolinput", "toolargs", "toolarguments"})
STDIN_WRAPPER = re.compile(r"\bacp-mcp-call\b|\bexecutor\b")
ORGANIZE_CALL = re.compile(r"(?<![A-Za-z0-9_])t3_thread_organize[\"'`\]\s]*\(")
GROUP_CALL = re.compile(r"(?<![A-Za-z0-9_])t3_thread_group[\"'`\]\s]*\(")
WATCH_CALL = re.compile(r"(?<![A-Za-z0-9_])watch_pull_request[\"'`\]\s]*\(")
LAUNCH_CALL = re.compile(r"(?<![A-Za-z0-9_])t3_thread_launch[\"'`\]\s]*\(")
CODE_ACTION = re.compile(r"""["'`]?action["'`]?\s*:\s*["'`](\w+)["'`]""")
CODE_THREAD_ID = re.compile(r"""["'`]?threadId["'`]?\s*:\s*(["'`])(.*?)\1""")
CODE_ENVIRONMENT_ID = re.compile(r"""["'`]?environmentId["'`]?\s*:\s*(?!null\b|undefined\b|["'`]{2})\S""")

RULESET_MUTATION = re.compile(r"(?:create|update|delete)(?:RepositoryRuleset|BranchProtectionRule)", re.IGNORECASE)
RULESET_URL = re.compile(r"/(?:rulesets?|branches/[^/\s'\"]+/protection)(?:[/?\s'\"]|$)", re.IGNORECASE)
TOOL_PATH = re.compile(r"^tools[.\[]")
CODE_TOOL_RULESET = re.compile(
    r"\btools[\w.\-\[\]\"'\s]*?(?:create|update|delete|set|put|edit)_?\w*?(?:ruleset|branch_?protection)", re.IGNORECASE
)
MUTATING_WORD = re.compile(r"\b(?:POST|PUT|PATCH|DELETE)\b", re.IGNORECASE)
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n.*?^\s*\2[ \t]*$", re.DOTALL | re.MULTILINE)


# Tool-name checks -----------------------------------------------------------


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def ruleset_tool(name: str) -> bool:
    n = _norm(name)
    if "ruleset" not in n and "branchprotection" not in n:
        return False
    tail = re.split(r"[.:/]|__", name.lower())[-1]
    tail = re.sub(r"^mcp_[a-z0-9-]+_", "", tail)
    return not tail.startswith(READ_VERBS)


# Thread settle and archive --------------------------------------------------


def _key(name) -> str:
    return re.sub(r"[^a-z0-9]", "", str(name).lower())


def _tool_tail(name) -> str:
    if not isinstance(name, str):
        return ""
    tail = re.split(r"[.:/]|__", name.lower())[-1]
    tail = re.sub(r"^mcp_[a-z0-9-]+_", "", tail)
    return _norm(tail)


def organize_tool(name) -> bool:
    return _tool_tail(name) == ORGANIZE_TOOL


def group_tool(name) -> bool:
    return _tool_tail(name) == GROUP_TOOL


def watch_tool(name) -> bool:
    return _tool_tail(name) == WATCH_TOOL


def launch_tool(name) -> bool:
    return _tool_tail(name) == LAUNCH_TOOL


def delegate_tool(name) -> bool:
    if not isinstance(name, str):
        return False
    if _tool_tail(name) == DELEGATE_TOOL:
        return True
    normed = _norm(name)
    return normed.endswith(DELEGATE_TOOL) and (
        normed == DELEGATE_TOOL or name.lower().startswith(("mcp_", "mcp__", "tools."))
    )


def _is_codex_provider(provider: str, driver: str) -> bool:
    return provider == "codex" or provider.startswith(("codex-", "codex_", "codex:")) or driver == "codex"


def _is_metered_route(provider: str, driver: str, model: str) -> bool:
    low = model.lower()
    if "venice-gateway/swarm-" in low:
        return True
    return (provider.startswith("opencode") or driver == "opencode") and low.startswith("swarm-")


def _parse_iso_utc(raw: object) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    return dt.astimezone(UTC) if dt.tzinfo is not None else None


def _load_wave_lease() -> tuple[dict | None, str | None]:
    raw = os.environ.get("JSTACK_WAVE_LEASE", "").strip()
    if not raw:
        return None, LEASE_REASON
    try:
        data = json.loads(raw) if raw.lstrip().startswith("{") else json.loads(Path(raw).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, LEASE_REASON
    return (data, None) if isinstance(data, dict) else (None, LEASE_REASON)


def _verify_lease_state(lease: dict, now: datetime) -> bool:
    state_raw = os.environ.get("JSTACK_WAVE_STATE", "").strip()
    if not state_raw:
        return True
    try:
        state = json.loads(Path(state_raw).read_text(encoding="utf-8"))
        stored = state["leases"].get(lease["lease_id"]) if isinstance(state, dict) and isinstance(state.get("leases"), dict) else None
    except (OSError, ValueError, KeyError, TypeError):
        return False
    if not isinstance(stored, dict) or stored.get("status") != "active" or stored.get("fenced"):
        return False
    s_exp = _parse_iso_utc(stored.get("expires_at"))
    return stored.get("nonce") == lease.get("nonce") and s_exp is not None and s_exp > now


def _wave_state_path() -> Path:
    if raw := os.environ.get("JSTACK_WAVE_STATE", "").strip():
        return Path(raw)
    if xdg := os.environ.get("XDG_STATE_HOME", "").strip():
        return Path(xdg) / "jstack" / "wave" / "state.json"
    return Path.home() / ".local" / "state" / "jstack" / "wave" / "state.json"


def _lease_valid_for_target(lease: object, provider: str, model: str, options: dict, now: datetime) -> bool:
    if (
        not isinstance(lease, dict)
        or lease.get("schema") != LEASE_SCHEMA
        or lease.get("status") != "active"
        or lease.get("fenced")
        or any(not isinstance(lease.get(k), str) or not str(lease.get(k)).strip() for k in LEASE_REQUIRED_KEYS)
    ):
        return False
    exp = _parse_iso_utc(lease.get("expires_at"))
    lt = _as_dict(lease.get("target"))
    l_provider = str(lt.get("providerInstanceId") or lt.get("provider") or "").strip().lower()
    l_model = str(lt.get("model") or "").strip()
    return (
        exp is not None
        and exp > now
        and bool(provider)
        and bool(model)
        and provider == l_provider
        and model == l_model
        and options == _as_dict(lt.get("options"))
    )


def _read_strict_state_file(path: Path) -> dict | None:
    """Open wave state without following symlinks and verify owner-only regular file."""
    try:
        lst = os.lstat(path)
        if not stat.S_ISREG(lst.st_mode) or lst.st_uid != os.getuid() or (lst.st_mode & 0o077) != 0:
            return None
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or (st.st_mode & 0o077) != 0:
            return None
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            fd = -1
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    finally:
        if fd >= 0:
            os.close(fd)
    if not isinstance(data, dict) or data.get("schema") != STATE_SCHEMA or not isinstance(data.get("leases"), dict):
        return None
    return data


def _verify_state_fallback(provider: str, model: str, options: dict) -> str | None:
    self_thread = unquote(os.environ.get("T3CODE_THREAD_ID", "")).strip()
    if not self_thread:
        return LEASE_REASON
    state = _read_strict_state_file(_wave_state_path())
    if state is None:
        return LEASE_REASON
    now = datetime.now(UTC)
    for lease in state["leases"].values():
        if not _lease_valid_for_target(lease, provider, model, options, now):
            continue
        if unquote(str(lease["coordinator_id"])).strip() != self_thread:
            continue
        return None
    return LEASE_REASON


def _verify_wave_lease(provider: str, model: str, options: dict) -> str | None:
    """Validate JSTACK_WAVE_LEASE (highest priority) or fall back to strict live state file."""
    if "JSTACK_WAVE_LEASE" not in os.environ:
        return _verify_state_fallback(provider, model, options)
    lease, err = _load_wave_lease()
    if err or lease is None:
        return LEASE_REASON
    now = datetime.now(UTC)
    if not _lease_valid_for_target(lease, provider, model, options, now):
        return LEASE_REASON
    return None if _verify_lease_state(lease, now) else LEASE_REASON


def delegate_reason(args) -> str | None:
    flat = {_key(k): v for k, v in _as_dict(args).items()}
    target = _as_dict(flat.get("target"))
    tflat = {_key(k): v for k, v in target.items()}
    provider = str(tflat.get("providerinstanceid") or tflat.get("provider") or "").strip().lower()
    driver = str(tflat.get("driverkind") or "").strip().lower()
    model = str(tflat.get("model") or "").strip()
    options = _as_dict(tflat.get("options"))
    if _is_codex_provider(provider, driver) and model and not OPENAI_MODEL_RE.match(model):
        return CODEX_MODEL_REASON
    enforce = _is_metered_route(provider, driver, model) or "JSTACK_WAVE_LEASE" in os.environ or os.environ.get("JSTACK_WAVE_ENFORCE") == "1"
    if enforce:
        return _verify_wave_lease(provider or driver, model, options)
    return None


def child_thread_id() -> str | None:
    thread = unquote(os.environ.get("T3CODE_THREAD_ID", "")).strip()
    return thread if thread.startswith(CHILD_THREAD_PREFIXES) else None


def group_reason(args) -> str | None:
    flat = {_key(k): v for k, v in _as_dict(args).items()}
    if str(flat.get("action") or "").strip().lower() in UNGROUP_ACTIONS:
        return UNGROUP_REASON
    return None


def launch_reason(args) -> str | None:
    flat = {_key(k): v for k, v in _as_dict(args).items()}
    ws = _as_dict(flat.get("workspacestrategy"))
    ws_flat = {_key(k): v for k, v in ws.items()}
    if str(ws_flat.get("type") or "").strip().lower() == "worktree" and not str(ws_flat.get("baseref") or "").strip():
        return WORKTREE_BASE_REF_REASON
    return None


def tool_call_reason(name, args) -> str | None:
    if organize_tool(name):
        return organize_reason(args)
    if group_tool(name):
        return group_reason(args)
    if watch_tool(name) and child_thread_id():
        return CHILD_WATCH_REASON
    if launch_tool(name):
        return launch_reason(args)
    if delegate_tool(name):
        return delegate_reason(args)
    return None


def _as_dict(value) -> dict:
    if isinstance(value, str) and value.lstrip().startswith("{"):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def call_args(call: dict) -> dict:
    """Arguments of a wrapper call dict (`arguments`, `input`, ...), parsed when stringified."""
    for key, child in call.items():
        if _key(key) in CALL_ARG_KEYS and (found := _as_dict(child)):
            return found
    return {}


def organize_verdict(target_id: str, remote: bool) -> str | None:
    self_id = unquote(os.environ.get("T3CODE_THREAD_ID", "")).strip()
    if not target_id or (self_id and target_id == self_id and not remote):
        return SELF_SETTLE_REASON
    if self_id.startswith(CHILD_THREAD_PREFIXES) and not target_id.startswith("mcp:"):
        return CHILD_SETTLE_REASON
    return None


def organize_reason(args) -> str | None:
    """Reason to deny `t3_thread_organize` arguments that settle or archive the wrong thread."""
    flat = {_key(k): v for k, v in _as_dict(args).items()}
    if str(flat.get("action") or "").strip().lower() not in SETTLE_ACTIONS:
        return None
    return organize_verdict(unquote(str(flat.get("threadid") or "")).strip(), bool(flat.get("environmentid")))


_JS_SIMPLE_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", "v": "\v", "f": "\f", "b": "\b", "0": "\0"}
_JS_ESCAPE_RE = re.compile(r"\\(?:\r\n|[\r\n]|u\{([0-9A-Fa-f]+)\}|u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|(.))")
_JS_NULLISH_END = re.compile(r"^(?:null|undefined)\b\s*(?:[,}]|$)")
_JS_REGEX_KEYWORDS = frozenset(
    {"return", "case", "throw", "in", "of", "typeof", "void", "delete", "new", "yield", "await", "else", "do"}
)
_JS_REGEX_PREV = frozenset("([{,;:=!&|?+-*%^~<>")


def _js_unescape(m: re.Match[str]) -> str:
    if hex_val := (m.group(1) or m.group(2) or m.group(3)):
        code = int(hex_val, 16)
        return chr(code) if code <= 0x10FFFF else ""
    ch = m.group(4)
    return "" if ch is None else _JS_SIMPLE_ESCAPES.get(ch, ch)


def _js_decode_string(lit: str) -> str | None:
    """Decode a JS string/template literal, returning None for templates with `${...}`."""
    if len(lit) < 2 or lit[0] not in "\"'`":
        return None
    inner = lit[1:-1]
    if lit[0] == "`" and re.search(r"(?<!\\)(?:\\\\)*\$\{", inner):
        return None
    return _JS_ESCAPE_RE.sub(_js_unescape, inner)


def _js_skip_comment(code: str, i: int) -> int:
    if code[i : i + 2] == "//":
        nl = code.find("\n", i + 2)
        return len(code) if nl < 0 else nl
    if code[i : i + 2] == "/*":
        end = code.find("*/", i + 2)
        return len(code) if end < 0 else end + 2
    return i


def _js_regex_allowed(code: str, i: int) -> bool:
    """True when `/` at `i` can begin a JS regex literal rather than division."""
    j = i - 1
    while j >= 0 and code[j].isspace():
        j -= 1
    if j < 0:
        return True
    if code[j] in "+-" and j > 0 and code[j - 1] == code[j]:
        return False
    if code[j] in _JS_REGEX_PREV:
        return True
    if code[j].isalnum() or code[j] in "_$":
        k = j
        while k > 0 and (code[k - 1].isalnum() or code[k - 1] in "_$"):
            k -= 1
        return code[k : j + 1] in _JS_REGEX_KEYWORDS
    return False


def _js_regex_end(code: str, start: int, prev: str | None = None) -> int:
    """Index after a JS `/pattern/flags` literal starting at `start`, or `start` if not a regex."""
    src, pos = (code, start) if prev is None else (prev, len(prev))
    if code[start : start + 2] in ("//", "/*") or not _js_regex_allowed(src, pos):
        return start
    i, n, in_class = start + 1, len(code), False
    while i < n:
        ch = code[i]
        if ch in "\r\n":
            return start
        if ch == "\\":
            i += 2
            continue
        if ch == "[":
            in_class = True
        elif ch == "]":
            in_class = False
        elif ch == "/" and not in_class:
            i += 1
            while i < n and code[i].isalpha():
                i += 1
            return i
        i += 1
    return start


def _js_string_end(code: str, start: int) -> int:
    """Index after the closing quote of a JS string or template literal starting at `start`."""
    quote, i, n = code[start], start + 1, len(code)
    while i < n:
        ch = code[i]
        if ch == "\\":
            i += 2
        elif ch == quote:
            return i + 1
        elif quote == "`" and code[i : i + 2] == "${":
            i = _balanced_js_end(code, i + 1)
        else:
            i += 1
    return n


def _balanced_js_end(code: str, start: int) -> int:
    """Index after the matching ), ] or } from `start`, skipping JS comments, strings, and regexes."""
    depth, i, end, seen = 0, start, min(len(code), start + 4000), []
    while i < end:
        nxt = _js_skip_comment(code, i)
        if nxt != i:
            seen.append(" ")
            i = nxt
            continue
        ch = code[i]
        if ch in "\"'`":
            s_end = _js_string_end(code, i)
            seen.append(code[i:s_end])
            i = s_end
            continue
        if ch == "/" and (re_end := _js_regex_end(code, i, "".join(seen))) > i:
            seen.append(code[i:re_end])
            i = re_end
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if depth <= 0:
                return i + 1
        seen.append(ch)
        i += 1
    return end


def _balanced_js(code: str, start: int) -> str:
    return code[start : _balanced_js_end(code, start)]


def _js_template_transform(code: str, start: int, fn, *, blank_text: bool) -> tuple[str, int]:
    """Transform a backtick template literal at `start`, applying `fn` to `${...}` expressions."""
    out = ["`"]
    i, n = start + 1, len(code)
    while i < n:
        ch = code[i]
        if ch == "\\":
            chunk = code[i : i + 2]
            out.append(" " * len(chunk) if blank_text else chunk)
            i += len(chunk)
        elif ch == "`":
            out.append("`")
            return "".join(out), i + 1
        elif code[i : i + 2] == "${":
            end = _balanced_js_end(code, i + 1)
            closed = end > i + 2 and code[end - 1] == "}"
            inner = code[i + 2 : end - 1 if closed else end]
            out.append("${" + fn(inner) + ("}" if closed else ""))
            i = end
        else:
            out.append(" " if blank_text else ch)
            i += 1
    return "".join(out), n


def _js_strip_comments(code: str) -> str:
    """Replace JS // and /* */ comments with spaces while keeping strings and regexes intact."""
    out: list[str] = []
    i, n = 0, len(code)
    while i < n:
        ch = code[i]
        if ch == "`":
            chunk, i = _js_template_transform(code, i, _js_strip_comments, blank_text=False)
            out.append(chunk)
        elif ch in "\"'":
            end = _js_string_end(code, i)
            out.append(code[i:end])
            i = end
        elif (nxt := _js_skip_comment(code, i)) != i:
            out.append(" ")
            i = nxt
        elif ch == "/" and (re_end := _js_regex_end(code, i, "".join(out))) > i:
            out.append(code[i:re_end])
            i = re_end
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _js_outside_strings(code: str) -> str:
    """Blank string/regex/template-text bodies (preserving offsets), keeping `${...}` expressions and bracket keys."""
    out: list[str] = []
    i, n = 0, len(code)
    while i < n:
        ch = code[i]
        if ch in "\"'`":
            end = _js_string_end(code, i)
            if code[i + 1 : end - 1].isidentifier() and code[end:].lstrip().startswith("]"):
                out.append(code[i:end])
                i = end
            elif ch == "`":
                chunk, i = _js_template_transform(code, i, _js_outside_strings, blank_text=True)
                out.append(chunk)
            else:
                tail = code[end - 1] if end - i > 1 else ""
                out.append(ch + " " * max(0, end - i - 2) + tail)
                i = end
        elif ch == "/" and (re_end := _js_regex_end(code, i)) > i:
            out.append("/" + " " * (re_end - i - 1))
            i = re_end
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _js_prop_match(obj: str, i: int, want_low: str) -> tuple[int, bool, str]:
    """Read a JS object key (quoted, identifier, or shorthand) at `i`."""
    if obj[i] in "\"'`":
        end = _js_string_end(obj, i)
        key = _js_decode_string(obj[i:end])
        rest = obj[end:].lstrip()
        if key is not None and key.lower() == want_low and rest.startswith(":"):
            return end, True, rest[1:].lstrip()
        return end, False, ""
    j = i + 1
    while j < len(obj) and (obj[j].isalnum() or obj[j] in "_$"):
        j += 1
    rest = obj[j:].lstrip()
    if obj[i:j].lower() == want_low:
        if rest.startswith(":"):
            return j, True, rest[1:].lstrip()
        if rest[:1] in (",", "}", ""):
            return j, True, obj[i:j]
    return j, False, ""


def _js_top_prop(obj: str, want: str) -> tuple[bool, str]:
    """(found, value_slice) for a top-level property of a comment-stripped JS `{...}` literal."""
    depth, i, want_low, expect_key = 0, 0, want.lower(), False
    while i < len(obj):
        ch = obj[i]
        if depth == 1 and expect_key and (ch in "\"'`" or ch.isalpha() or ch in "_$"):
            i, matched, value = _js_prop_match(obj, i, want_low)
            if matched:
                return True, value
            expect_key = False
            continue
        if ch in "\"'`":
            i = _js_string_end(obj, i)
            continue
        if ch == "/" and (re_end := _js_regex_end(obj, i)) > i:
            i = re_end
            continue
        if ch in "([{":
            depth += 1
            expect_key = expect_key or (depth == 1 and ch == "{")
        elif ch in ")]}":
            depth -= 1
        elif depth == 1 and ch in ",:":
            expect_key = ch == ","
        i += 1
    return False, ""


def _js_launch_reason(call_window: str) -> str | None:
    brace = call_window.find("{")
    if brace < 0:
        return None
    found_ws, ws_rest = _js_top_prop(_balanced_js(call_window, brace), "workspaceStrategy")
    if not found_ws or not ws_rest.startswith("{"):
        return None
    ws_obj = _balanced_js(ws_rest, 0)
    found_type, type_rest = _js_top_prop(ws_obj, "type")
    if not found_type or not type_rest or type_rest[0] not in "\"'`":
        return None
    ws_type = _js_decode_string(type_rest[: _js_string_end(type_rest, 0)])
    if ws_type is None or ws_type.strip().lower() != "worktree":
        return None
    found_ref, ref_rest = _js_top_prop(ws_obj, "baseRef")
    if not found_ref:
        return WORKTREE_BASE_REF_REASON
    if ref_rest and ref_rest[0] in "\"'`":
        end = _js_string_end(ref_rest, 0)
        val = _js_decode_string(ref_rest[:end]) if ref_rest[end:].lstrip()[:1] in (",", "}", "") else None
        return WORKTREE_BASE_REF_REASON if val is not None and not val.strip() else None
    return WORKTREE_BASE_REF_REASON if _JS_NULLISH_END.match(ref_rest) else None


def scan_organize_code(code: str) -> str | None:
    """Literal guarded T3 calls in a program. Dynamic arguments pass."""
    clean = _js_strip_comments(code)
    masked = _js_outside_strings(clean)
    for call in ORGANIZE_CALL.finditer(masked):
        window = _balanced_js(clean, call.end() - 1)
        action = CODE_ACTION.search(window)
        if not action or action.group(1).lower() not in SETTLE_ACTIONS:
            continue
        thread = CODE_THREAD_ID.search(window)
        if not thread and "threadId" in window:
            continue
        reason = organize_verdict(unquote(thread.group(2) if thread else "").strip(), bool(CODE_ENVIRONMENT_ID.search(window)))
        if reason:
            return reason
    for call in GROUP_CALL.finditer(masked):
        action = CODE_ACTION.search(_balanced_js(clean, call.end() - 1))
        if action and action.group(1).lower() in UNGROUP_ACTIONS:
            return UNGROUP_REASON
    if child_thread_id() and WATCH_CALL.search(masked):
        return CHILD_WATCH_REASON
    for call in LAUNCH_CALL.finditer(masked):
        if reason := _js_launch_reason(_balanced_js(clean, call.end() - 1)):
            return reason
    return None


def wrapper_organize_reason(call: dict) -> str | None:
    """A wrapper call dict that names a guarded T3 tool and passes blocked arguments."""
    for key, child in call.items():
        if _key(key) not in CALL_NAME_KEYS or not isinstance(child, str):
            continue
        if _key(key) == "path" and "input" not in call:
            continue
        if reason := tool_call_reason(child, call_args(call)):
            return reason
    return None


# Shell scanning -------------------------------------------------------------


def current_branch(cwd: str | None) -> str:
    try:
        out = subprocess.run(
            ["git", "-C", cwd or os.getcwd(), "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True, text=True, check=False, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return out.stdout.strip() if out.returncode == 0 else ""


def segments(tokens: list[str]):
    current: list[str] = []
    for token in tokens:
        if token in OPERATORS:
            if current:
                yield current
            current = []
        else:
            current.append(token)
    if current:
        yield current


def command_word(words: list[str]) -> list[str]:
    """Words from the real command, skipping assignments and wrappers."""
    index = 0
    while index < len(words):
        word = words[index]
        if ASSIGNMENT.match(word) or word in KEYWORDS:
            index += 1
        elif word == "function":
            index += 1
            if index < len(words) and words[index] not in ("{", "("):
                index += 1
        elif word == "coproc":
            index += 1
            if index + 1 < len(words) and words[index + 1] in ("{", "(", "if", "for", "while", "until", "case"):
                index += 1
        elif os.path.basename(word) == "mise" and (rest := mise_command(words[index + 1 :])) is not None:
            return command_word(rest)
        elif os.path.basename(word) in WRAPPERS:
            wrapper = os.path.basename(word)
            value_flags = WRAPPER_VALUE_FLAGS.get(wrapper, DEFAULT_VALUE_FLAGS)
            index += 1
            while index < len(words) and (words[index].startswith("-") or ASSIGNMENT.match(words[index])):
                if words[index] in value_flags:
                    index += 1
                index += 1
            if wrapper == "timeout" and index < len(words):
                index += 1
        else:
            break
    return words[index:]


def mise_command(args: list[str]) -> list[str] | None:
    """Words of the command that `mise exec|x ...` runs, or None when args are not an exec."""
    index = 0
    while index < len(args) and args[index].startswith("-"):
        if args[index] in MISE_GLOBAL_VALUE_FLAGS:
            index += 1
        index += 1
    if index >= len(args) or args[index] not in MISE_COMMAND_VERBS:
        return None
    rest = args[index + 1 :]
    for position, arg in enumerate(rest):
        if arg == "--":
            return rest[position + 1 :]
        if arg in ("-c", "--command") and position + 1 < len(rest):
            return ["sh", "-c", rest[position + 1]]
        if arg.startswith("--command="):
            return ["sh", "-c", arg.split("=", 1)[1]]
    # No `--`: drop flags and `tool@version` specs; the rest is the command.
    position = 0
    while position < len(rest) and (rest[position].startswith("-") or "@" in rest[position]):
        position += 1
    return rest[position:]


def wrapped_program(words: list[str]) -> int | None:
    """Index after `executor` or `acp-mcp-call` when a runner, `t3` or `$VAR` starts it, else None."""
    if not (os.path.basename(words[0]) in RUNNERS or words[0].startswith("$")):
        return None
    for index, word in enumerate(words[1:], start=1):
        if re.sub(r"\.(?:[cm]?js|ts)$", "", os.path.basename(word)) in WRAPPER_PROGRAMS:
            return index + 1
    return None


def gh_subcommand(args: list[str]) -> tuple[str, str, list[str]]:
    """(group, verb, rest) for gh arguments, ignoring flags and their values."""
    positional: list[str] = []
    skip = False
    for position, arg in enumerate(args):
        if skip:
            skip = False
        elif arg in GH_VALUE_FLAGS:
            skip = True
        elif arg.startswith("-") and (not positional or positional[0] != "api"):
            continue
        else:
            positional.append(arg)
            if len(positional) == 2:
                return positional[0], positional[1], args[position + 1 :]
    return (positional[0] if positional else ""), "", []


def gh_api_method(args: list[str]) -> str:
    method = ""
    mutating_input = False
    for index, arg in enumerate(args):
        if arg in ("-X", "--method") and index + 1 < len(args):
            method = args[index + 1].upper()
        elif arg.startswith("--method="):
            method = arg.split("=", 1)[1].upper()
        elif arg.startswith("-X") and len(arg) > 2:
            method = arg[2:].upper()
        elif arg in ("-f", "-F", "--field", "--raw-field", "--input") or arg.startswith(("-f=", "--field=", "--raw-field=")):
            mutating_input = True
    return method or ("POST" if mutating_input else "GET")


def gh_auth_shows_token(args: list[str]) -> bool:
    for arg in args:
        if arg == "--":
            break
        if arg in ("-t", "--show-token") or arg.startswith("--show-token="):
            if arg.lower() != "--show-token=false":
                return True
        elif arg.startswith("-") and not arg.startswith("--") and "t" in arg[1:]:
            return True
    return False


def gh_has_admin(args: list[str]) -> bool:
    for arg in args:
        if arg == "--":
            break
        if arg == "--admin" or (arg.startswith("--admin=") and arg.lower() != "--admin=false"):
            return True
    return False


def scan_gh(args: list[str]) -> str | None:
    group, verb, rest = gh_subcommand(args)
    if group == "auth" and (verb == "token" or (verb == "status" and gh_auth_shows_token(args))):
        return AUTH_TOKEN_REASON
    if group == "pr" and verb == "merge" and gh_has_admin(args):
        return ADMIN_MERGE_REASON
    if group == "api":
        blob = " ".join([verb, *rest])
        if RULESET_MUTATION.search(blob):
            return RULESET_REASON
        if RULESET_URL.search(" " + blob) and gh_api_method([verb, *rest]) != "GET":
            return RULESET_REASON
    return None


def scan_http(args: list[str]) -> str | None:
    blob = " ".join(args)
    if RULESET_MUTATION.search(blob):
        return RULESET_REASON
    if RULESET_URL.search(" " + blob):
        lowered = [a.lower() for a in args]
        mutating = any(a in ("-d", "--data", "--data-raw", "--data-binary", "--json", "--post-data", "--body-data") for a in lowered)
        for index, arg in enumerate(lowered):
            if arg in ("-x", "--request", "--method") and index + 1 < len(lowered) and lowered[index + 1] not in ("get", "head"):
                mutating = True
        if mutating:
            return RULESET_REASON
    return None


def targets_default(refspec: str, branch: str) -> bool:
    spec = refspec.lstrip("+")
    if spec == ":":  # Update all matching branches.
        return True
    dest = spec.split(":", 1)[1] if ":" in spec else spec
    if dest == "HEAD":
        return branch in DEFAULT_BRANCHES
    if not dest.startswith("refs/"):
        dest = "refs/heads/" + dest
    return any(fnmatchcase("refs/heads/" + name, dest) for name in DEFAULT_BRANCHES)


def scan_git(args: list[str], cwd: str | None) -> str | None:
    index = 0
    while index < len(args) and args[index].startswith("-"):
        if args[index] == "-C" and index + 1 < len(args):
            cwd = os.path.join(cwd or os.getcwd(), args[index + 1])
        index += 2 if args[index] in ("-C", "-c", "--git-dir", "--work-tree", "--namespace") else 1
    if index >= len(args) or args[index] != "push":
        return None
    positional: list[str] = []
    remote_flag = False
    rest = args[index + 1 :]
    position = 0
    while position < len(rest):
        arg = rest[position]
        position += 1
        if arg in ("-o", "--push-option", "--receive-pack", "--exec"):
            position += 1
        elif arg in ("--all", "--branches", "--mirror"):
            return PUSH_REASON
        elif arg == "--repo" or arg.startswith("--repo="):
            remote_flag = True
            position += arg == "--repo"
        elif not arg.startswith("-"):
            positional.append(arg)
    # First positional is the remote (unless --repo names it); the rest are refspecs.
    refspecs = positional if remote_flag else positional[1:]
    branch = ""
    if not refspecs or "HEAD" in refspecs or any(r.lstrip("+") in ("HEAD",) or r.endswith(":HEAD") for r in refspecs):
        branch = current_branch(cwd)
    if not refspecs:
        return PUSH_REASON if branch in DEFAULT_BRANCHES and "--tags" not in args else None
    return PUSH_REASON if any(targets_default(ref, branch) for ref in refspecs) else None


def strip_heredocs(command: str) -> tuple[str, list[str]]:
    """The command with heredoc bodies removed, plus the bodies a stdin wrapper reads.

    A heredoc body is data unless a shell reads it. A wrapper (`acp-mcp-call ... -`) reads it as stdin JSON.
    """
    stdin_docs: list[str] = []

    def heredoc(match: re.Match) -> str:
        head = match.group(0).split("\n", 1)[0]
        if re.search(r"\b(?:ba|z|da|k)?sh\b", head):
            return match.group(0)
        line = command[command.rfind("\n", 0, match.start()) + 1 :].split("\n", 1)[0]
        if STDIN_WRAPPER.search(line):
            stdin_docs.append(match.group(0).split("\n", 1)[1].rsplit("\n", 1)[0])
        # Keep the rest of the header line: `cat <<EOF | acp-mcp-call tool -` pipes into a wrapper.
        return re.sub(r"^<<-?\s*(['\"]?)(\w+)\1", "", head)

    return HEREDOC.sub(heredoc, command), stdin_docs


def scan_shell_args(words: list[str], cwd: str | None, depth: int) -> str | None:
    """Arguments of a shell or remote runner (`bash -c "..."`, `ssh host gh pr merge 12`)."""
    for start in range(1, len(words)):
        reason = scan_command(words[start], cwd, depth + 1) if " " in words[start] else None
        if not reason and start + 1 < len(words):
            # `ssh host gh pr merge 12` passes the command as separate words.
            reason = scan_command(shlex.join(words[start:]), cwd, depth + 1)
        if reason:
            return reason
    return None


def _codex_flag_model(args: list[str], index: int) -> tuple[str | None, int]:
    arg = args[index]
    if arg in ("-m", "--model") and index + 1 < len(args):
        return args[index + 1], 2
    if arg.startswith("--model="):
        return arg.split("=", 1)[1], 1
    if arg.startswith("-m="):
        return arg.split("=", 1)[1], 1
    if arg.startswith("-m") and len(arg) > 2:
        return arg[2:], 1
    if arg in ("-c", "--config") and index + 1 < len(args) and args[index + 1].startswith("model="):
        return args[index + 1].split("=", 1)[1].strip("\"'"), 2
    if arg.startswith(("-c=", "--config=")) and arg.split("=", 1)[1].startswith("model="):
        return arg.split("=", 2)[2].strip("\"'"), 1
    return None, 1


def scan_codex(args: list[str]) -> str | None:
    index = 0
    while index < len(args):
        if args[index] == "--":
            break
        model, step = _codex_flag_model(args, index)
        if model is not None and model.strip() and not OPENAI_MODEL_RE.match(model.strip()):
            return CODEX_MODEL_REASON
        index += step
    return None


def scan_words(words: list[str], cwd: str | None, depth: int, stdin_docs: list[str]) -> str | None:
    """Dispatch one simple command (its words after any env/prefix) to the scanner for its program."""
    name = os.path.basename(words[0])
    if name == "gh":
        return scan_gh(words[1:])
    if name == "codex":
        return scan_codex(words[1:])
    if name in HTTP_CLIENTS:
        return scan_http(words[1:])
    if name == "git":
        return scan_git(words[1:], cwd)
    if name in WRAPPER_PROGRAMS:
        return scan_wrapper_args(words[1:], cwd, stdin_docs)
    if (start := wrapped_program(words)) is not None:
        return scan_wrapper_args(words[start:], cwd, stdin_docs)
    if name in SHELLS:
        return scan_shell_args(words, cwd, depth)
    return None


def scan_command(command: str, cwd: str | None, depth: int = 0) -> str | None:
    if depth > 4:
        return None
    if "JSTACK_HUMAN_BREAK_GLASS" in command:
        return BREAK_GLASS_REASON
    text, stdin_docs = strip_heredocs(command)
    text = text.replace("`", " ; ").replace("$(", " ; ( ")
    try:
        lexer = shlex.shlex(text.replace("\n", " ; "), posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:
        return loose_scan(command)
    # Stdin payloads for `acp-mcp-call ... -` and `executor ... -`: heredoc bodies plus non-operator
    # tokens (covers JSON objects/arrays and piped JS programs via echo/printf/here-string).
    stdin_docs += [t for t in tokens if t not in OPERATORS]
    for words in segments(tokens):
        words = command_word(words)
        if words and (reason := scan_words(words, cwd, depth, stdin_docs)):
            return reason
    return None


def loose_scan(command: str) -> str | None:
    """Fallback for unbalanced quoting: look for the dangerous shapes in the raw text."""
    if RULESET_MUTATION.search(command):
        return RULESET_REASON
    if re.search(r"\bgit\b.*\bpush\b.*(?<![\w/.-])(?:\+?(?:\w+:)?(?:refs/heads/)?)(?:main|master)\b", command):
        return PUSH_REASON
    return None


def scan_code(code: str, cwd: str | None) -> str | None:
    if CODE_TOOL_RULESET.search(code) or RULESET_MUTATION.search(code):
        return RULESET_REASON
    if reason := scan_organize_code(code):
        return reason
    if RULESET_URL.search(code) and MUTATING_WORD.search(code):
        return RULESET_REASON
    return None


def flag_payload(flag: str, value: str, cwd: str | None, tool_name: str = "") -> tuple[str | None, bool]:
    """(reason, handled) for an input flag's value: inline JSON, or a file of JSON or code."""
    text = value
    if flag in FILE_FLAGS:
        try:
            with open(os.path.join(cwd or os.getcwd(), value), encoding="utf-8") as handle:
                text = handle.read(1_000_000)
        except OSError:
            return None, False
    try:
        data = json.loads(text)
    except ValueError:
        return (scan_code(text, cwd), True) if flag in FILE_FLAGS else (None, False)
    return (tool_call_reason(tool_name, data) if tool_name else None) or walk(data, cwd), True


def _wrapper_tool_name(args: list[str]) -> str:
    for a in args:
        if not a.startswith("-") and not a.lstrip().startswith(("{", "[")) and (
            organize_tool(a) or group_tool(a) or watch_tool(a) or launch_tool(a) or delegate_tool(a)
        ):
            return a
    return ""


def scan_wrapper_args(args: list[str], cwd: str | None, stdin_docs: list[str] = ()) -> str | None:
    """Arguments of `executor call|execute` and `acp-mcp-call`: JSON, tool paths, programs or an input file."""
    # `acp-mcp-call t3_thread_organize '{"action":"settle"}'` pairs a tool word with a JSON argument.
    tool_name = _wrapper_tool_name(args)
    if "-" in args or any(a.startswith("-") and a.endswith("=-") for a in args):
        for doc in stdin_docs:
            try:
                data = json.loads(doc)
            except ValueError:
                if reason := scan_code(doc, cwd):
                    return reason
                continue
            if reason := (tool_call_reason(tool_name, data) if tool_name else None) or walk(data, cwd):
                return reason
    for index, arg in enumerate(args):
        flag, equals, value = arg.partition("=")
        reason, handled = None, False
        if flag in FILE_FLAGS or (flag == "--input" and equals):
            if not equals:
                value = args[index + 1] if index + 1 < len(args) else ""
            reason, handled = flag_payload(flag, value, cwd, tool_name)
        elif arg.lstrip().startswith(("{", "[")):
            try:
                data = json.loads(arg)
            except ValueError:
                pass
            else:
                reason, handled = (tool_call_reason(tool_name, data) if tool_name else None) or walk(data, cwd), True
        if not handled:
            reason = (None if arg.startswith("-") else check_tool_name(arg)) or scan_code(arg, cwd)
        if reason:
            return reason
    return None


# Payload walking ------------------------------------------------------------


def walk(value, cwd: str | None, depth: int = 0) -> str | None:
    if depth > 12:
        return None
    if isinstance(value, dict):
        # A `{path, input}` call object names its tool in `path`, with or without a `tools.` prefix.
        if isinstance(value.get("path"), str) and "input" in value:
            reason = check_tool_name(value["path"])
            if reason:
                return reason
        reason = wrapper_organize_reason(value)
        if reason:
            return reason
        for key, child in value.items():
            lowered = str(key).lower()
            if lowered in CONTENT_KEYS:
                continue
            if isinstance(child, str):
                reason = scan_string(lowered, child, cwd)
                if not reason and child.lstrip().startswith(("{", "[")):
                    # Wrappers often pass their arguments as a JSON string.
                    try:
                        reason = walk(json.loads(child), cwd, depth + 1)
                    except ValueError:
                        reason = None
            else:
                reason = walk(child, cwd, depth + 1)
            if reason:
                return reason
    elif isinstance(value, list):
        for child in value:
            reason = walk(child, cwd, depth + 1)
            if reason:
                return reason
    return None


def scan_string(key: str, text: str, cwd: str | None) -> str | None:
    if key in COMMAND_KEYS:
        return scan_command(text, cwd)
    if key in CODE_KEYS:
        return scan_code(text, cwd) or (scan_command(text, cwd) if "\n" not in text.strip() else None)
    if key in NAME_KEYS or (key == "path" and TOOL_PATH.match(text)):
        return check_tool_name(text)
    if key in ("query", "mutation") and RULESET_MUTATION.search(text):
        return RULESET_REASON
    return None


def check_tool_name(name: str) -> str | None:
    if name == "schedule":
        return SCHEDULE_REASON
    if watch_tool(name) and child_thread_id():
        return CHILD_WATCH_REASON
    if ruleset_tool(name):
        return RULESET_REASON
    return None


# Optional worker file scope ---------------------------------------------------


def glob_regex(glob: str) -> re.Pattern[str]:
    """`**` crosses `/` (and may match zero segments), `*` stays in one segment, `?` is one non-`/` char."""
    out, index = "", 0
    while index < len(glob):
        if glob.startswith("**/", index):
            out += "(?:.*/)?"
            index += 3
        elif glob.startswith("/**", index) and index + 3 == len(glob):
            out += "(?:/.*)?"
            index += 3
        elif glob.startswith("**", index):
            out += ".*"
            index += 2
        elif glob[index] == "*":
            out += "[^/]*"
            index += 1
        elif glob[index] == "?":
            out += "[^/]"
            index += 1
        else:
            out += re.escape(glob[index])
            index += 1
    return re.compile(out + r"\Z", re.DOTALL)


def scope_reason(tool: str, args, cwd: str | None) -> str | None:
    """Deny a file-mutating call outside `JSTACK_ALLOWED_GLOBS`. No-op when the variable is unset or blank."""
    raw = os.environ.get("JSTACK_ALLOWED_GLOBS", "")
    if not raw.strip() or _norm(tool) not in SCOPE_TOOLS or not isinstance(args, dict):
        return None
    globs = [g.strip().replace("\\", "/").removeprefix("./") for g in raw.split(",") if g.strip()]
    base = os.path.realpath(cwd or os.getcwd())
    try:
        top = subprocess.run(["git", "-C", base, "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=False, timeout=5)
        root = os.path.realpath(top.stdout.strip()) if top.returncode == 0 and top.stdout.strip() else base
    except (OSError, subprocess.SubprocessError):
        root = base
    for key, value in args.items():
        if _key(key) not in SCOPE_PATH_KEYS or not isinstance(value, str) or not value.strip():
            continue
        target = os.path.realpath(os.path.join(base, os.path.expanduser(value.strip())))
        rel = os.path.relpath(target, root).replace(os.sep, "/")
        if rel == ".." or rel.startswith("../"):
            return SCOPE_REASON.format(path=value)
        if rel == ".proof" or rel.startswith(".proof/"):
            continue
        if not any(glob_regex(g).match(rel) for g in globs):
            return SCOPE_REASON.format(path=rel)
    return None


def evaluate(tool: str, args, cwd: str | None) -> str | None:
    """Reason to deny this call, or None to allow it."""
    reason = check_tool_name(tool) or scope_reason(tool, args, cwd) or tool_call_reason(tool, args)
    if reason:
        return reason
    if tool.lower() in ("bash", "run_command", "shell", "exec_command") and isinstance(args, str):
        return scan_command(args, cwd)
    return walk(args, cwd)


# Contracts ------------------------------------------------------------------

ANTIGRAVITY_KEYS = ("toolCall", "conversationId", "hookEventName", "workspacePaths", "continuationActive")


def parse(payload: dict) -> tuple[str, str, object, str | None]:
    """(contract, tool, args, cwd)."""
    cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else None
    paths = payload.get("workspacePaths")
    if not cwd and isinstance(paths, list) and paths and isinstance(paths[0], str):
        cwd = paths[0]
    call = payload.get("toolCall")
    if isinstance(call, dict) or (not payload.get("tool_name") and any(k in payload for k in ANTIGRAVITY_KEYS)):
        call = call if isinstance(call, dict) else {}
        return "antigravity", str(call.get("name") or ""), call.get("args") or {}, cwd
    return "claude", str(payload.get("tool_name") or ""), payload.get("tool_input") or {}, cwd


def emit(contract: str, reason: str | None) -> None:
    if contract == "antigravity":
        print(json.dumps({"decision": "deny", "reason": reason} if reason else {"decision": "allow"}))
    elif reason:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }}))


def worker_reason(*, compacted: bool = False) -> str | None:
    worker = child_thread_id()
    if not worker:
        return None
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skills/swarm/scripts"))
    try:
        from worker_guard import record

        return record(worker, compacted=compacted)
    except (ImportError, OSError):
        return None
    finally:
        sys.path.pop(0)


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            return 0
        contract, tool, args, cwd = parse(payload)
        reason = None
        if os.environ.get("JSTACK_HUMAN_BREAK_GLASS") != "1":
            if not tool and payload.get("hook_event_name") == "PostCompact":
                worker_reason(compacted=True)
                return 0
            reason = evaluate(tool, args, cwd)
            if tool and not reason:
                reason = worker_reason()
    except Exception:
        return 0
    emit(contract, reason)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
