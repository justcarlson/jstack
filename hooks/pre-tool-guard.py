#!/usr/bin/env python3
"""jstack PreToolUse guard for Antigravity and Claude Code. Stdlib only.

Reads one hook payload on stdin and denies tool calls that skip the jstack
control plane:

- direct PR merges (`gh pr merge`, the GitHub merge API, GraphQL merge
  mutations, T3 `pull_request_merge`, `tools.github.merge_pull_request`);
- ruleset and branch-protection edits;
- `git push` to `main` or `master`;
- Antigravity's native `schedule` tool (use T3 `schedule_task` or
  `watch_pull_request`).

It inspects direct tool calls and wrapper calls (`mcp_*_tool_call`,
`call_mcp_tool`, Executor `call` and `execute`, `run_command`, `Bash`) by
walking nested arguments. Free text such as file contents, comments and PR
bodies is never scanned, so reading or writing a file that mentions
`gh pr merge` is allowed.

Contracts:
- Antigravity (camelCase): input `toolCall.name` and `toolCall.args`; output
  `{"decision": "allow"}` or `{"decision": "deny", "reason": ...}`.
- Claude Code (snake_case): input `tool_name` and `tool_input`; a deny prints
  `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision":
  "deny", "permissionDecisionReason": ...}}`. An allow prints nothing.

A human can export JSTACK_HUMAN_BREAK_GLASS=1 before starting the session to
turn the guard off. A command that mentions the variable is always denied.
Any internal error fails open, as both harnesses expect.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys

MERGE_REASON = (
    "Direct PR merge blocked by the jstack guard. Submit proof with tools.jstack.submit_proof, "
    "then merge a Tier 0 or 1 PR with tools.jstack.merge_guarded. A Tier 2 PR is merged natively "
    "in GitHub by a human."
)
AUTH_TOKEN_REASON = (
    "Printing a gh credential is blocked by the jstack guard. Use gh auth status to check a login; "
    "agents may not read the host token."
)
RULESET_REASON = (
    "Ruleset and branch-protection edits are blocked by the jstack guard. A human changes them in "
    "the GitHub settings."
)
PUSH_REASON = (
    "Pushing to main or master is blocked by the jstack guard. Push a feature branch, open a PR "
    "and merge it with tools.jstack.merge_guarded."
)
SCHEDULE_REASON = (
    "The native schedule tool keeps the turn running. Use T3 schedule_task for a long wait or "
    "watch_pull_request for PR monitoring."
)
BREAK_GLASS_REASON = "A command may not mention JSTACK_HUMAN_BREAK_GLASS. Only a human sets it, before the session."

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
# Runners that start `executor` or `acp-mcp-call` as a script or package.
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

API_MERGE = re.compile(r"/?pulls/[^/\s'\"]+/merge(?![\w-])", re.IGNORECASE)
GRAPHQL_MERGE = re.compile(r"mergePullRequest|enablePullRequestAutoMerge", re.IGNORECASE)
RULESET_MUTATION = re.compile(r"(?:create|update|delete)RepositoryRuleset", re.IGNORECASE)
RULESET_URL = re.compile(r"/(?:rulesets?|branches/[^/\s'\"]+/protection)(?:[/?\s'\"]|$)", re.IGNORECASE)
TOOL_PATH = re.compile(r"^tools[.\[]")
GH_PR_MERGE_LOOSE = re.compile(r"\bgh\b[\"',\s\]\[]+(?:[\w=./-]+[\"',\s\]\[]+)*?pr[\"',\s\]\[]+merge\b")
CODE_TOOL_MERGE = re.compile(
    r"\btools[\w.\-\[\]\"'\s]*?(?:merge_?pull_?request|pull_?request_?merge)\b", re.IGNORECASE
)
CODE_TOOL_RULESET = re.compile(
    r"\btools[\w.\-\[\]\"'\s]*?(?:create|update|delete|set|put|edit)_?\w*?(?:ruleset|branch_?protection)", re.IGNORECASE
)
ANY_MERGE_NAME = re.compile(r"\b(?:merge_?pull_?request|pull_?request_?merge)\b", re.IGNORECASE)
MUTATING_WORD = re.compile(r"\b(?:POST|PUT|PATCH|DELETE)\b", re.IGNORECASE)
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n.*?^\s*\2[ \t]*$", re.DOTALL | re.MULTILINE)


# Tool-name checks -----------------------------------------------------------


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def merge_tool(name: str) -> bool:
    n = _norm(name)
    return n.endswith("mergepullrequest") or n.endswith("pullrequestmerge")


def ruleset_tool(name: str) -> bool:
    n = _norm(name)
    if "ruleset" not in n and "branchprotection" not in n:
        return False
    tail = re.split(r"[.:/]|__", name.lower())[-1]
    tail = re.sub(r"^mcp_[a-z0-9-]+_", "", tail)
    return not tail.startswith(READ_VERBS)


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


def scan_gh(args: list[str]) -> str | None:
    group, verb, rest = gh_subcommand(args)
    if group == "pr" and verb == "merge":
        return MERGE_REASON
    if group == "auth" and (verb == "token" or (verb == "status" and gh_auth_shows_token(args))):
        return AUTH_TOKEN_REASON
    if group == "api":
        blob = " ".join([verb, *rest])
        if API_MERGE.search(blob) or GRAPHQL_MERGE.search(blob):
            return MERGE_REASON
        if RULESET_MUTATION.search(blob):
            return RULESET_REASON
        if RULESET_URL.search(" " + blob) and gh_api_method([verb, *rest]) != "GET":
            return RULESET_REASON
    return None


def scan_http(args: list[str]) -> str | None:
    blob = " ".join(args)
    if API_MERGE.search(blob) or GRAPHQL_MERGE.search(blob):
        return MERGE_REASON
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


def push_destination(refspec: str, branch: str) -> str:
    spec = refspec.lstrip("+")
    dest = spec.split(":", 1)[1] if ":" in spec else spec
    dest = dest.removeprefix("refs/heads/")
    return branch if dest == "HEAD" else dest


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
    for refspec in refspecs:
        if push_destination(refspec, branch) in DEFAULT_BRANCHES:
            return PUSH_REASON
    return None


def scan_command(command: str, cwd: str | None, depth: int = 0) -> str | None:
    if depth > 4:
        return None
    if "JSTACK_HUMAN_BREAK_GLASS" in command:
        return BREAK_GLASS_REASON
    # A heredoc body is data unless a shell reads it.
    text = HEREDOC.sub(lambda m: m.group(0) if re.search(r"\b(?:ba|z|da|k)?sh\b", m.group(0).split("\n", 1)[0]) else "", command)
    text = text.replace("`", " ; ").replace("$(", " ; ( ")
    try:
        lexer = shlex.shlex(text.replace("\n", " ; "), posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:
        return loose_scan(command)
    for words in segments(tokens):
        words = command_word(words)
        if not words:
            continue
        name = os.path.basename(words[0])
        reason = None
        if name == "gh":
            reason = scan_gh(words[1:])
        elif name in HTTP_CLIENTS:
            reason = scan_http(words[1:])
        elif name == "git":
            reason = scan_git(words[1:], cwd)
        elif name in WRAPPER_PROGRAMS:
            reason = scan_wrapper_args(words[1:], cwd)
        elif (start := wrapped_program(words)) is not None:
            reason = scan_wrapper_args(words[start:], cwd)
        elif name in SHELLS:
            for start in range(1, len(words)):
                argument = words[start]
                if " " in argument:
                    reason = scan_command(argument, cwd, depth + 1)
                if not reason and start + 1 < len(words):
                    # `ssh host gh pr merge 12` passes the command as separate words.
                    reason = scan_command(shlex.join(words[start:]), cwd, depth + 1)
                if reason:
                    break
        if reason:
            return reason
    return None


def loose_scan(command: str) -> str | None:
    """Fallback for unbalanced quoting: look for the dangerous shapes in the raw text."""
    if GH_PR_MERGE_LOOSE.search(command) or API_MERGE.search(command) or GRAPHQL_MERGE.search(command):
        return MERGE_REASON
    if RULESET_MUTATION.search(command):
        return RULESET_REASON
    if re.search(r"\bgit\b.*\bpush\b.*(?<![\w/.-])(?:\+?(?:\w+:)?(?:refs/heads/)?)(?:main|master)\b", command):
        return PUSH_REASON
    return None


def scan_code(code: str, cwd: str | None) -> str | None:
    if (
        CODE_TOOL_MERGE.search(code) or ANY_MERGE_NAME.search(code) or GRAPHQL_MERGE.search(code)
        or API_MERGE.search(code) or GH_PR_MERGE_LOOSE.search(code)
    ):
        return MERGE_REASON
    if CODE_TOOL_RULESET.search(code) or RULESET_MUTATION.search(code):
        return RULESET_REASON
    if RULESET_URL.search(code) and MUTATING_WORD.search(code):
        return RULESET_REASON
    return None


def flag_payload(flag: str, value: str, cwd: str | None) -> tuple[str | None, bool]:
    """(reason, handled) for an input flag's value: inline JSON, or a file of JSON or code."""
    text = value
    if flag in FILE_FLAGS:
        try:
            with open(os.path.join(cwd or os.getcwd(), value), encoding="utf-8") as handle:
                text = handle.read(1_000_000)
        except OSError:
            return None, False
    try:
        return walk(json.loads(text), cwd), True
    except ValueError:
        return (scan_code(text, cwd), True) if flag in FILE_FLAGS else (None, False)


def scan_wrapper_args(args: list[str], cwd: str | None) -> str | None:
    """Arguments of `executor call|execute` and `acp-mcp-call`: JSON, tool paths, programs or an input file."""
    for index, arg in enumerate(args):
        flag, equals, value = arg.partition("=")
        reason, handled = None, False
        if flag in FILE_FLAGS or (flag == "--input" and equals):
            if not equals:
                value = args[index + 1] if index + 1 < len(args) else ""
            reason, handled = flag_payload(flag, value, cwd)
        elif arg.lstrip().startswith(("{", "[")):
            try:
                reason, handled = walk(json.loads(arg), cwd), True
            except ValueError:
                pass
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
    if key in ("query", "mutation"):
        if GRAPHQL_MERGE.search(text):
            return MERGE_REASON
        if RULESET_MUTATION.search(text):
            return RULESET_REASON
    return None


def check_tool_name(name: str) -> str | None:
    if name == "schedule":
        return SCHEDULE_REASON
    if merge_tool(name):
        return MERGE_REASON
    if ruleset_tool(name):
        return RULESET_REASON
    return None


def evaluate(tool: str, args, cwd: str | None) -> str | None:
    """Reason to deny this call, or None to allow it."""
    reason = check_tool_name(tool)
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


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            return 0
        contract, tool, args, cwd = parse(payload)
        reason = None if os.environ.get("JSTACK_HUMAN_BREAK_GLASS") == "1" else evaluate(tool, args, cwd)
    except Exception:  # noqa: BLE001 - a broken guard must fail open, as both harnesses expect.
        return 0
    emit(contract, reason)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
