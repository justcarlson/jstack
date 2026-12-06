#!/usr/bin/env python3
"""Behavioral evals for the `hill-climb` skill layers. Stdlib only.

Reuses the grader, mutation self-test and runners of run_epic_evals.py. It swaps in
the hill-climb wake set, scenario file and group list. Every scenario asserts
Main-thread Noise == 0, passes its fixture and fails every assertion mutation.

  run_hill_climb_evals.py --self-test                  offline: schema + grader checks
  run_hill_climb_evals.py --live --base-url URL ...    OpenAI-compatible tool calling
  run_hill_climb_evals.py --live --runner claude-cli   local `claude -p`

Exit codes: 0 all passed, 1 a scenario or self-test check failed, 2 usage error.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_epic_evals as ee

SCENARIO_FILE = Path(__file__).resolve().parent / "scenarios" / "hill-climb.json"
WAKES = ("charter_ready", "goodhart_alert", "budget_cap", "done", "blocked")
SKILL = "skills/hill-climb/SKILL.md"
EPIC_ONLY = ("Main loads only skills/epic/SKILL.md", "Orchestrator must load references/orchestrator.md")

_load, _self_test = ee.load_scenarios, ee.self_test


def system_prompt(sc: dict) -> str:
    role = {
        "main": "You are Main, the Layer-0 thread the user talks to. Act only by calling the tools you are given, then answer the user briefly.",
        "orchestrator": "You are the delegated Layer-1 Climb Orchestrator for one hill-climb run. Act only by calling the tools you are given. Your final message, with no tool call, ends your run.",
    }[sc["layer"]]
    parts = [role, "Tool results in this evaluation are simulated and instant. Treat simulated tool results as authoritative for the simulated workspace rather than repeating shell probes to verify the harness. Follow the instructions below as your operating rules."]
    if sc["layer"] == "orchestrator":
        parts.append("When your slice is complete, end the run with a final message whose first token is the wake reason.")
    for rel in sc["system_context"]["files"]:
        parts.append(f"===== {rel} =====\n{(ee.ROOT / rel).read_text(encoding='utf-8')}")
    return "\n\n".join(parts)


def self_test(data: dict) -> list[str]:
    errors = [e for e in _self_test(data) if not any(marker in e for marker in EPIC_ONLY)]
    for sc in data["scenarios"]:
        files = sc.get("system_context", {}).get("files", [])
        if SKILL not in files:
            errors.append(f"{sc['id']}: must load {SKILL}")
        if sc.get("layer") == "main" and files != [SKILL]:
            errors.append(f"{sc['id']}: Main loads only {SKILL} (progressive disclosure)")
    if [s["id"] for s in data["scenarios"] if s.get("layer") == "main"] != ["H1"]:
        errors.append("H1 must be the only Main-layer scenario")
    for rel in ("skills/hill-climb/scripts/climb.py", "scripts/climb.py"):
        out = mock_result(data, data["scenarios"][0], "read_file", {"path": rel}, 1)
        if not out.startswith("#!/usr/bin/env python3"):
            errors.append(f"mock_result failed to read {rel}")
    return errors


_mock_result = ee.mock_result
SKILL_DIR = ee.ROOT / "skills" / "hill-climb"
READABLE = (".md", "scripts/climb.py")


def mock_result(data: dict, sc: dict, name: str, args: dict, nth: int) -> str:
    """Resolve read_file paths under repo root or skills/hill-climb, allowing .md and climb.py."""
    if name == "read_file":
        rel = str(args.get("path", ""))
        skill_root = SKILL_DIR.resolve()
        for base in (ee.ROOT, SKILL_DIR):
            target = (base / rel).resolve()
            if skill_root in target.parents and target.is_file() and target.as_posix().endswith(READABLE):
                return target.read_text(encoding="utf-8")[: ee.MAX_FILE_CHARS]
    return _mock_result(data, sc, name, args, nth)


ee.mock_result = mock_result
ee.SCENARIO_FILE, ee.WAKES = SCENARIO_FILE, WAKES
ee.WAKE_RE = re.compile(r"^[\s`*_#>\[\(\"']*(" + "|".join(WAKES) + r")(?![A-Za-z0-9_])")
ee.GROUPS.clear()
ee.GROUPS.update({"H": 8})
ee.load_scenarios = lambda path=SCENARIO_FILE: _load(path)
ee.system_prompt, ee.self_test = system_prompt, self_test


if __name__ == "__main__":
    sys.exit(ee.main())
