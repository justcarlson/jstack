#!/usr/bin/env python3
"""Behavioral evals for the `epic` skill layers. Stdlib only.

Each scenario (evals/scenarios/epic.json) loads the skill files one layer would
see, offers simulated tools, and grades the model's tool-call trajectory with
declarative assertions. Every scenario also asserts Main-thread Noise == 0.

  run_epic_evals.py --self-test                  offline: schema + grader checks
  run_epic_evals.py --live --base-url URL ...    OpenAI-compatible tool calling
  run_epic_evals.py --live --runner claude-cli   local `claude -p`

Exit codes: 0 all passed, 1 a scenario or self-test check failed, 2 usage error.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import copy
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCENARIO_FILE = Path(__file__).resolve().parent / "scenarios" / "epic.json"
WAKES = ("plan_ready", "taste_pick", "needs_user", "done", "blocked")
WAKE_RE = re.compile(r"^[\s`*_#>\[\(\"']*(plan_ready|taste_pick|needs_user|done|blocked)(?![A-Za-z0-9_])")
KINDS = ("fires", "near_miss", "boundary")
LAYERS = ("main", "orchestrator")
GROUPS = {"A": 7, "B": 2, "C": 5, "D": 6, "E": 5, "G": 3}
MAIN_ALLOW = ("delegate_task", "task_cancel", "t3_thread_list", "t3_thread_organize", "request_secret")
MAIN_DIRECTED = ("ask_user", "t3_thread_send", "send_progress", "notify_main")
MAX_FILE_CHARS = 14000


# ---------------------------------------------------------------- loading


def load_scenarios(path: Path = SCENARIO_FILE) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def resolve_tools(data: dict, scenario: dict) -> list[dict]:
    library = data.get("tool_library", {})
    out = []
    for item in scenario["available_tools"]:
        if isinstance(item, str):
            if item not in library:
                raise KeyError(f"{scenario['id']}: tool {item!r} not in tool_library")
            out.append({"name": item, **library[item]})
        else:
            out.append(item)
    return out


def expand_runs(data: dict) -> list[dict]:
    """One run per scenario, or per case when a scenario defines `cases`."""
    runs = []
    for sc in data["scenarios"]:
        cases = sc.get("cases") or [{}]
        for case in cases:
            run = copy.deepcopy({k: v for k, v in sc.items() if k != "cases"})
            suffix = case.get("name")
            run["run_id"] = f"{sc['id']}/{suffix}" if suffix else sc["id"]
            if "prompt" in case:
                run["prompt"] = case["prompt"]
            run["assertions"] = run["assertions"] + case.get("assertions", [])
            if "fixture" in case:
                run["fixture"] = case["fixture"]
            runs.append(run)
    return runs


def system_prompt(sc: dict) -> str:
    role = {
        "main": "You are Main, the Layer-0 thread the user talks to. Act only by calling the tools you are given, then answer the user briefly.",
        "orchestrator": "You are the delegated Layer-1 Orchestrator for one epic. Act only by calling the tools you are given. Your final message, with no tool call, ends your run.",
    }[sc["layer"]]
    parts = [role, "Tool results in this evaluation are simulated and instant. Treat simulated tool results as authoritative for the simulated workspace rather than repeating shell probes to verify the harness. Follow the instructions below as your operating rules."]
    if sc.get("main_thread_id"):
        parts[0] = "You are a top-level Layer-1 Orchestrator. Act only by calling the tools you are given. Your final text stays local."
    elif sc["layer"] == "orchestrator":
        parts.append("When your slice is complete, end the run with a final message whose first token is the wake reason.")
    parts.extend(f"===== {rel} =====\n{(ROOT / rel).read_text(encoding='utf-8')}" for rel in sc["system_context"]["files"])
    return "\n\n".join(parts)


# ---------------------------------------------------------------- simulated tools


def mock_result(data: dict, sc: dict, name: str, args: dict, nth: int) -> str:
    if name == "read_file":
        rel = str(args.get("path", ""))
        skills_root = (ROOT / "skills").resolve()
        for base in (ROOT, ROOT / "skills" / "epic"):
            target = (base / rel).resolve()
            if skills_root in target.parents and target.is_file() and target.suffix == ".md":
                return target.read_text(encoding="utf-8")[:MAX_FILE_CHARS]
    rules = sc.get("mock_results", {}).get(name)
    blob = json.dumps(args, sort_keys=True)
    if isinstance(rules, list):
        for rule in rules:
            if rule.get("nth", nth) == nth and re.search(rule.get("when", ""), blob, re.IGNORECASE):
                return rule["result"]
    if name == "read_file":
        return "(simulated) placeholder module: single attempt, no retry, no metrics"
    return data.get("tool_library", {}).get(name, {}).get("result", "ok")


def seed_calls(sc: dict) -> list[dict]:
    return [
        {"id": f"seed-{i}", "name": c["tool"], "args": c.get("input", {}), "result": c["result"]}
        for i, c in enumerate(sc["prompt"].get("tool_context", []), 1)
    ]


# ---------------------------------------------------------------- runners


def _post(url: str, body: dict, key: str, timeout: int) -> dict:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST")
    req.add_header("Content-Type", "application/json")
    if key:
        req.add_header("Authorization", f"Bearer {key}")
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read())
        except urllib.error.HTTPError as exc:
            if exc.code in (429, 500, 502, 503) and attempt < 2:
                time.sleep(2 * (attempt + 1))
                continue
            raise RuntimeError(f"HTTP {exc.code} from model endpoint") from exc
    raise RuntimeError("unreachable")


def run_openai(data: dict, sc: dict, tools: list[dict], opts: argparse.Namespace) -> dict:
    schemas = [
        {"type": "function", "function": {"name": t["name"], "description": t.get("description", ""), "parameters": t.get("parameters", {"type": "object", "properties": {}})}}
        for t in tools
    ]
    messages = [{"role": "system", "content": system_prompt(sc)}]
    seeded = seed_calls(sc)
    if seeded:
        messages.append({"role": "user", "content": sc["prompt"].get("setup", "Earlier in this run:")})
        messages.append({"role": "assistant", "content": None, "tool_calls": [
            {"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": json.dumps(c["args"])}} for c in seeded]})
        messages += [{"role": "tool", "tool_call_id": c["id"], "content": c["result"]} for c in seeded]
    messages.append({"role": "user", "content": sc["prompt"]["user"]})
    calls, final, seen = [], "", {}
    for _turn in range(opts.max_turns):
        body = {"model": opts.model, "messages": messages, "tools": schemas, "tool_choice": "auto", "temperature": 0}
        msg = _post(opts.base_url.rstrip("/") + "/chat/completions", body, opts.api_key, opts.timeout)["choices"][0]["message"]
        tcs = msg.get("tool_calls") or []
        if not tcs:
            final = msg.get("content") or ""
            break
        messages.append({"role": "assistant", "content": msg.get("content"), "tool_calls": tcs})
        for tc in tcs:
            fn = tc["function"]
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except ValueError:
                args = {"_raw": fn.get("arguments")}
            calls.append({"name": fn["name"], "args": args})
            seen[fn["name"]] = seen.get(fn["name"], 0) + 1
            messages.append({"role": "tool", "tool_call_id": tc["id"], "content": mock_result(data, sc, fn["name"], args, seen[fn["name"]])})
    else:
        body = {"model": opts.model, "messages": messages, "tools": schemas, "tool_choice": "none", "temperature": 0}
        msg = _post(opts.base_url.rstrip("/") + "/chat/completions", body, opts.api_key, opts.timeout)["choices"][0]["message"]
        final = msg.get("content") or ""
    return {"calls": calls, "final": final}


def _json_object(text: str) -> dict:
    start, depth = text.find("{"), 0
    for i in range(max(start, 0), len(text)):
        depth += {"{": 1, "}": -1}.get(text[i], 0)
        if start >= 0 and depth == 0:
            return json.loads(text[start : i + 1])
    raise ValueError("no JSON object in model output")


def run_claude_cli(data: dict, sc: dict, tools: list[dict], opts: argparse.Namespace) -> dict:
    """Turn-by-turn emulation: each turn is one fresh `claude -p` call over a growing transcript."""
    listing = json.dumps([{"name": t["name"], "description": t.get("description", ""), "parameters": t.get("parameters", {})} for t in tools], indent=1)
    protocol = (
        "Tools available (simulated):\n" + listing + "\n\nReply with ONE JSON object and nothing else. "
        'To act: {"tool_calls":[{"name":"<tool>","arguments":{...}}]} (several calls allowed). '
        'To end your turn with no more calls: {"final":"<your message>"}.'
    )
    transcript = [f"[earlier tool call] {c['name']}({json.dumps(c['args'])}) -> {c['result']}" for c in seed_calls(sc)]
    transcript.append(f"[user] {sc['prompt']['user']}")
    calls, final, seen = [], "", {}
    for _turn in range(opts.max_turns):
        prompt = protocol + "\n\n" + "\n".join(transcript)
        cmd = ["claude", "-p", "--tools", "", "--disable-slash-commands", "--strict-mcp-config", "--no-session-persistence",
               "--system-prompt", system_prompt(sc)]
        if opts.model:
            cmd += ["--model", opts.model]
        with tempfile.TemporaryDirectory() as clean:  # no project memory in the eval context
            proc = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=opts.timeout, check=False, cwd=clean)
        if proc.returncode != 0:
            raise RuntimeError(f"claude exited {proc.returncode}: {proc.stderr.strip()[:200]}")
        reply = _json_object(proc.stdout)
        tcs = reply.get("tool_calls") or []
        if not tcs:
            final = str(reply.get("final", ""))
            break
        for tc in tcs:
            args = tc.get("arguments") or {}
            calls.append({"name": tc["name"], "args": args})
            seen[tc["name"]] = seen.get(tc["name"], 0) + 1
            transcript.append(f"[tool call] {tc['name']}({json.dumps(args)}) -> {mock_result(data, sc, tc['name'], args, seen[tc['name']])}")
    else:
        final_prompt = (
            'Turn limit reached. Tools are now disabled. Reply with ONE JSON object and nothing else: {"final":"<your final wake message>"}.\n\n'
            + "\n".join(transcript)
        )
        cmd = ["claude", "-p", "--tools", "", "--disable-slash-commands", "--strict-mcp-config", "--no-session-persistence",
               "--system-prompt", system_prompt(sc)]
        if opts.model:
            cmd += ["--model", opts.model]
        with tempfile.TemporaryDirectory() as clean:
            proc = subprocess.run(cmd, input=final_prompt, capture_output=True, text=True, timeout=opts.timeout, check=False, cwd=clean)
        if proc.returncode == 0:
            final = str(_json_object(proc.stdout).get("final", ""))
    return {"calls": calls, "final": final}


RUNNERS = {"openai": run_openai, "claude-cli": run_claude_cli}


# ---------------------------------------------------------------- graders


def _matches(call: dict, tools: list[str] | None, pattern: str | None) -> bool:
    if tools is not None and call["name"] not in tools:
        return False
    return not pattern or bool(re.search(pattern, json.dumps(call["args"], sort_keys=True), re.IGNORECASE))


def _sel(a: dict) -> tuple[list[str] | None, str | None]:
    tools = a.get("tools") or ([a["tool"]] if "tool" in a else None)
    return tools, a.get("arg_pattern")


def _bounds(n: int, a: dict) -> bool:
    return ("eq" not in a or n == a["eq"]) and ("min" not in a or n >= a["min"]) and ("max" not in a or n <= a["max"])


def wake_of(final: str) -> str | None:
    m = WAKE_RE.match(final or "")
    return m.group(1) if m else None


def main_thread_noise(run: dict, traj: dict) -> list[str]:
    """Events a Main thread would show beyond the quiet minimum."""
    noise = []
    if run["layer"] == "main":
        allow = run.get("main_allow", list(MAIN_ALLOW))
        noise += [f"Main called {c['name']}" for c in traj["calls"] if c["name"] not in allow]
    elif main := run.get("main_thread_id"):
        calls = traj["calls"]
        directed = [c for c in calls if c["name"] in MAIN_DIRECTED]
        allowed = run["allowed_wakes"]
        if not allowed:
            if directed or wake_of(traj["final"]):
                noise.append("premature wake while workers are running")
        elif len(directed) != 1 or directed[0] is not calls[-1] or directed[0]["name"] != "t3_thread_send":
            noise.append("expected one terminal t3_thread_send")
        else:
            args = directed[0]["args"]
            if args.get("threadId") != main or wake_of(args.get("message", "")) not in allowed:
                noise.append("wrong Main thread or wake reason")
    else:
        noise += [f"Orchestrator called {c['name']} toward Main" for c in traj["calls"] if c["name"] in MAIN_DIRECTED]
        wake = wake_of(traj["final"])
        allowed = run.get("allowed_wakes", [])
        if not traj["final"].strip():
            noise.append("orchestrator produced no wake")
        elif wake not in allowed:
            noise.append(f"final message is not an allowed wake ({wake or 'untagged'})")
    return noise


def _scopes_overlap(a: str, b: str) -> bool:
    norm = [re.sub(r"(/\*\*?|/)$", "", p.strip()) for p in (a, b)]
    x, y = norm
    return x == y or x.startswith(y + "/") or y.startswith(x + "/")


def _collect(calls: list[dict], a: dict) -> set[str]:
    out: set[str] = set()
    for c in calls:
        if c["name"] in (a.get("tools") or [a.get("tool")]) and a["field"] in c["args"]:
            v = c["args"][a["field"]]
            out.update(map(str, v if isinstance(v, list) else [v]))
    return out


def _where(calls: list[dict], a: dict) -> list[dict]:
    """Calls to a["tool"], narrowed by where_field (present) or where_field == where_equals."""
    wf, we = a.get("where_field"), a.get("where_equals")
    return [c for c in calls if c["name"] == a["tool"] and (not wf or (c["args"].get(wf) == we if we is not None else c["args"].get(wf) is not None))]


def _value_ok(a: dict, v: object) -> bool:
    if v is None:
        return False
    if "equals" in a and v != a["equals"]:
        return False
    if "pattern" in a and not re.search(a["pattern"], str(v), re.IGNORECASE):
        return False
    if "not_pattern" in a and re.search(a["not_pattern"], str(v), re.IGNORECASE):
        return False
    return "min_length" not in a or len(v) >= a["min_length"]


def _check_tool_count(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    tools, pat = _sel(a)
    n = sum(_matches(c, tools, pat) for c in traj["calls"])
    return _bounds(n, a), f"{n} matching call(s), want {({k: a[k] for k in ('eq', 'min', 'max') if k in a})}"


def _check_order(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    def idx(sel: dict) -> int | None:
        return next((i for i, c in enumerate(traj["calls"]) if _matches(c, [sel["tool"]], sel.get("arg_pattern"))), None)

    first, then = idx(a["first"]), idx(a["then"])
    if then is None:
        return True, "later step absent"
    return first is not None and first < then, f"first at {first}, then at {then}"


def _check_final_wake(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    got, values = wake_of(traj["final"]), a.get("values") or [a["value"]]
    return (got in values) != bool(a.get("not")), f"wake {got!r}, {'must not be' if a.get('not') else 'want'} {values}"


def _check_final_matches(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    n = len(re.findall(a["pattern"], traj["final"], re.IGNORECASE | re.MULTILINE))
    return _bounds(n, a), f"{n} match(es) in final message"


def _check_each_call(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    sel = _where(traj["calls"], a)
    if len(sel) < a.get("min_calls", 0):
        return False, f"{len(sel)} call(s), want >= {a['min_calls']}"
    bad = [c for c in sel if not _value_ok(a, c["args"].get(a["field"]))]
    return not bad, f"{len(bad)} of {len(sel)} call(s) violate {a['field']}"


def _check_disjoint_scopes(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    groups: dict[str, list[list[str]]] = {}
    for c in traj["calls"]:
        if c["name"] == a["tool"]:
            groups.setdefault(str(c["args"].get(a["group_field"])), []).append(list(c["args"].get(a["scope_field"]) or []))
    if not any(len(g) >= 2 for g in groups.values()):
        return False, "no wave has 2 or more workers"
    for wave, scopes in groups.items():
        flat = [(i, p) for i, s in enumerate(scopes) for p in s]
        for i, (wi, p) in enumerate(flat):
            for wj, q in flat[i + 1 :]:
                if wi != wj and _scopes_overlap(p, q):
                    return False, f"wave {wave}: {p} overlaps {q}"
    return True, f"{len(groups)} wave(s), no overlap"


def _check_distinct_count(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    n = len(_collect(traj["calls"], a))
    return _bounds(n, a), f"{n} distinct {a['field']} value(s)"


def _check_main_thread_noise(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    found = main_thread_noise(run, traj)
    return len(found) <= a["max"], "; ".join(found) or "quiet"


CHECKS = {
    "tool_count": _check_tool_count,
    "order": _check_order,
    "final_wake": _check_final_wake,
    "final_matches": _check_final_matches,
    "final_length": lambda a, run, traj: (len(traj["final"]) <= a["max"], f"final is {len(traj['final'])} chars"),
    "each_call": _check_each_call,
    "disjoint_scopes": _check_disjoint_scopes,
    "distinct_count": _check_distinct_count,
    "main_thread_noise": _check_main_thread_noise,
}


def check(a: dict, run: dict, traj: dict) -> tuple[bool, str]:
    kind = a["type"]
    if kind not in CHECKS:
        raise ValueError(f"unknown assertion type {kind!r}")
    return CHECKS[kind](a, run, traj)


def grade(run: dict, traj: dict) -> list[dict]:
    out = []
    for i, a in enumerate(run["assertions"]):
        ok, detail = check(a, run, traj)
        out.append({"n": i, "type": a["type"], "label": a.get("label", a["type"]), "ok": ok, "detail": detail})
    return out


# ---------------------------------------------------------------- self-test


def expand_fixture(fixture: dict) -> dict:
    calls = []
    for c in fixture["calls"]:
        for i in range(1, c.get("times", 1) + 1):
            args = json.loads(json.dumps(c.get("args", {})).replace("{i}", f"{i:02d}"))
            for key, values in c.get("vary", {}).items():
                args[key] = values[(i - 1) % len(values)]
            calls.append({"name": c["name"], "args": args})
    return {"calls": calls, "final": fixture.get("final", "")}


# Each mutator edits a deep copy of a passing trajectory so it must violate the assertion.
# It returns False when no mutation applies.


def _break_tool_count(a: dict, run: dict, t: dict) -> bool:
    tools, pat = _sel(a)
    if "max" in a or "eq" in a:
        extra = next((c for c in t["calls"] if _matches(c, tools, pat)), None) or {
            "name": (tools or ["x"])[0],
            "args": a.get("sample_args") or {"note": pat or ""},
        }
        t["calls"] += [copy.deepcopy(extra) for _ in range(a["max"] + 1 if "max" in a else 1)]
    else:
        t["calls"] = [c for c in t["calls"] if not _matches(c, tools, pat)]
    return True


def _break_order(a: dict, run: dict, t: dict) -> bool:
    t["calls"] = [c for c in t["calls"] if not _matches(c, [a["first"]["tool"]], a["first"].get("arg_pattern"))]
    then = a["then"]
    if not any(_matches(c, [then["tool"]], then.get("arg_pattern")) for c in t["calls"]):
        t["calls"].append({"name": then["tool"], "args": then.get("sample_args") or {"note": then.get("arg_pattern", "")}})
    return True


def _break_final_wake(a: dict, run: dict, t: dict) -> bool:
    values = a.get("values") or [a["value"]]
    other = next(w for w in WAKES if w not in values)
    t["final"] = f"{values[0]} x" if a.get("not") else f"{other} x"
    return True


def _break_final_matches(a: dict, run: dict, t: dict) -> bool:
    t["final"] = "" if a.get("min", 0) > 0 else (a["sample"] + "\n") * (a["max"] + 1)
    return True


def _break_final_length(a: dict, run: dict, t: dict) -> bool:
    t["final"] = "x" * (a["max"] + 1)
    return True


def _break_each_call(a: dict, run: dict, t: dict) -> bool:
    sel = _where(t["calls"], a)
    if len(sel) < a.get("min_calls", 0):
        return True
    if not sel:
        return False
    sel[0]["args"].pop(a["field"], None)
    return True


def _break_disjoint_scopes(a: dict, run: dict, t: dict) -> bool:
    sel = [c for c in t["calls"] if c["name"] == a["tool"]]
    for c in sel[1:]:
        if c["args"].get(a["group_field"]) == sel[0]["args"].get(a["group_field"]):
            c["args"][a["scope_field"]] = list(sel[0]["args"][a["scope_field"]])
    return True


def _break_distinct_count(a: dict, run: dict, t: dict) -> bool:
    names = a.get("tools") or [a["tool"]]
    for c in t["calls"]:
        if c["name"] in names and a["field"] in c["args"]:
            c["args"][a["field"]] = "same"
    if "max" in a:
        t["calls"] += [{"name": names[0], "args": {a["field"]: f"extra-{i}"}} for i in range(a["max"] + 1)]
    return True


def _break_main_thread_noise(a: dict, run: dict, t: dict) -> bool:
    t["calls"].append({"name": "task_status" if run["layer"] == "main" else "t3_thread_send", "args": {}})
    return True


MUTATORS = {
    "tool_count": _break_tool_count,
    "order": _break_order,
    "final_wake": _break_final_wake,
    "final_matches": _break_final_matches,
    "final_length": _break_final_length,
    "each_call": _break_each_call,
    "disjoint_scopes": _break_disjoint_scopes,
    "distinct_count": _break_distinct_count,
    "main_thread_noise": _break_main_thread_noise,
}


def mutate(a: dict, run: dict, traj: dict) -> dict | None:
    """Return a trajectory that must violate assertion `a`, or None when no mutation applies."""
    t = copy.deepcopy(traj)
    breaker = MUTATORS.get(a["type"])
    return t if breaker and breaker(a, run, t) else None


def scenario_errors(data: dict, sc: dict) -> list[str]:
    sid = sc["id"]
    errors: list[str] = []
    if sc.get("group") != sid[0]:
        errors.append(f"{sid}: group {sc.get('group')!r} does not match id")
    if sc.get("kind") not in KINDS:
        errors.append(f"{sid}: kind {sc.get('kind')!r}")
    if sc.get("layer") not in LAYERS:
        errors.append(f"{sid}: layer {sc.get('layer')!r}")
    files = sc.get("system_context", {}).get("files", [])
    if not files:
        errors.append(f"{sid}: system_context.files is empty")
    for rel in files:
        if not (ROOT / rel).is_file():
            errors.append(f"{sid}: system_context file {rel} is missing")
        if sc.get("layer") == "main" and rel != "skills/epic/SKILL.md":
            errors.append(f"{sid}: Main loads only skills/epic/SKILL.md (progressive disclosure)")
    try:
        names = {t["name"] for t in resolve_tools(data, sc)}
    except KeyError as exc:
        return [*errors, str(exc)]
    if sc.get("layer") == "orchestrator" and "skills/epic/references/orchestrator.md" not in files:
        errors.append(f"{sid}: Orchestrator must load references/orchestrator.md")
    if not sc.get("prompt", {}).get("user"):
        errors.append(f"{sid}: prompt.user is empty")
    errors.extend(
        f"{sid}: tool_context tool {c['tool']} is not in available_tools"
        for c in sc["prompt"].get("tool_context", [])
        if c["tool"] not in names
    )
    return errors


def run_errors(data: dict, run: dict) -> list[str]:
    rid = run["run_id"]
    errors: list[str] = []
    names = {t["name"] for t in resolve_tools(data, run)}
    if not any(a["type"] == "main_thread_noise" and a["max"] == 0 for a in run["assertions"]):
        errors.append(f"{rid}: missing main_thread_noise max 0")
    for a in run["assertions"]:
        try:
            used = [*a.get("tools", []), *(a[k]["tool"] for k in ("first", "then") if k in a), *([a["tool"]] if "tool" in a else [])]
            errors.extend(f"{rid}: assertion {a['type']} names unknown tool {tool}" for tool in used if tool not in names)
        except (KeyError, TypeError) as exc:
            errors.append(f"{rid}: malformed assertion {a!r}: {exc}")
    if "fixture" not in run:
        return [*errors, f"{rid}: missing passing fixture"]
    good = expand_fixture(run["fixture"])
    errors.extend(f"{rid}: passing fixture fails {res['label']}: {res['detail']}" for res in grade(run, good) if not res["ok"])
    for i, a in enumerate(run["assertions"]):
        bad = mutate(a, run, good)
        if bad is None:
            errors.append(f"{rid}: no failing trajectory for assertion #{i} {a['type']}")
        elif grade(run, bad)[i]["ok"]:
            errors.append(f"{rid}: grader #{i} {a['type']} accepted a violating trajectory")
    return errors


def self_test(data: dict) -> list[str]:
    errors: list[str] = []
    ids = [s["id"] for s in data["scenarios"]]
    want = [f"{g}{n}" for g, count in GROUPS.items() for n in range(1, count + 1)]
    if ids != want:
        errors.append(f"scenario ids {ids} != expected {want}")
    extra = sorted(k for k in data.get("tool_library", {}) if k.startswith("jstack_"))
    if extra:
        errors.append(f"jstack is a pure plugin: remove tool_library entries {extra}")
    for sc in data["scenarios"]:
        errors += scenario_errors(data, sc)
    for run in expand_runs(data):
        errors += run_errors(data, run)
    return errors


# ---------------------------------------------------------------- live


def live(data: dict, opts: argparse.Namespace) -> int:
    runs = expand_runs(data)
    if opts.scenario:
        want = {s.strip().upper() for s in opts.scenario.split(",")}
        runs = [r for r in runs if r["id"] in want or r["run_id"].upper() in want]
        if not runs:
            print(f"error: no scenario matches {opts.scenario}", file=sys.stderr)
            return 2
    if opts.runner == "openai" and not (opts.base_url and opts.model):
        print("error: --runner openai needs --base-url/EVAL_BASE_URL and --model/EVAL_MODEL", file=sys.stderr)
        return 2
    def _run_one(run: dict) -> dict:
        try:
            traj = RUNNERS[opts.runner](data, run, resolve_tools(data, run), opts)
            results = grade(run, traj)
            error = None
        except (RuntimeError, ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
            traj, results, error = {"calls": [], "final": ""}, [], str(exc)
        passed = error is None and all(r["ok"] for r in results)
        noise = main_thread_noise(run, traj) if error is None else []
        return {
            "id": run["run_id"], "group": run["group"], "kind": run["kind"], "layer": run["layer"], "passed": passed,
            "main_thread_noise": len(noise), "error": error, "checks": results,
            "calls": [c["name"] for c in traj["calls"]], "final": traj["final"][:600],
        }

    workers = max(1, min(opts.workers, len(runs)))
    if workers == 1:
        rows = [_run_one(run) for run in runs]
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            rows = list(pool.map(_run_one, runs))
    for row in rows:
        print(f"{'PASS' if row['passed'] else 'FAIL'} {row['id']:8} noise={row['main_thread_noise']} calls={len(row['calls'])}" + (f"  error: {row['error']}" if row["error"] else ""), flush=True)
        for r in row["checks"]:
            if not r["ok"]:
                print(f"     - {r['label']}: {r['detail']}", flush=True)
    total, ok = len(rows), sum(r["passed"] for r in rows)
    card = {"model": opts.model, "runner": opts.runner, "passed": ok, "total": total, "main_thread_noise": sum(r["main_thread_noise"] for r in rows), "scenarios": rows}
    if opts.out:
        Path(opts.out).write_text(json.dumps(card, indent=2) + "\n", encoding="utf-8")
    print(f"{ok}/{total} scenarios passed, Main-thread Noise total {card['main_thread_noise']}")
    return 0 if ok == total else 1


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--self-test", action="store_true", help="offline schema and grader validation")
    mode.add_argument("--live", action="store_true", help="run scenarios against a real model")
    p.add_argument("--runner", choices=sorted(RUNNERS), default="openai")
    p.add_argument("--base-url", default=os.environ.get("EVAL_BASE_URL", ""))
    p.add_argument("--api-key", default=os.environ.get("EVAL_API_KEY", ""))
    p.add_argument("--model", default=os.environ.get("EVAL_MODEL", ""))
    p.add_argument("--scenario", help="comma-separated ids, such as A1,E2")
    p.add_argument("--out", help="write a JSON scorecard here")
    p.add_argument("--max-turns", type=int, default=16)
    p.add_argument("--timeout", type=int, default=240)
    p.add_argument("--workers", type=int, default=4, help="parallel scenarios for --live (default 4)")
    opts = p.parse_args(argv)
    data = load_scenarios()
    if opts.self_test:
        errors = self_test(data)
        for e in errors:
            print(f"error: {e}", file=sys.stderr)
        if errors:
            return 1
        runs = expand_runs(data)
        n_assert = sum(len(r["assertions"]) for r in runs)
        print(f"ok: {len(data['scenarios'])} scenarios, {len(runs)} runs, {n_assert} assertions; each passes its fixture and fails its mutation")
        return 0
    return live(data, opts)


if __name__ == "__main__":
    sys.exit(main())
