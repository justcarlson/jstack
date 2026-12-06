# Epic behavioral evals

24 scenarios check that the layers of the `epic` skill behave as ADR 0003 says (see [issue 30](https://github.com/justcarlson/jstack/issues/30)). Group F covers the `jstack` control plane (10 tools) (see [issue 43](https://github.com/justcarlson/jstack/issues/43)). They grade tool-call trajectories, not prose. Stdlib Python only.

Each scenario loads the files one layer would read (progressive disclosure), offers simulated tools, and applies declarative assertions. **Every scenario also asserts Main-thread Noise = 0.**

- **Main** may call only `delegate_task`, `task_cancel`, `t3_thread_list`, `t3_thread_organize`, `request_secret`, `workstream_read` and the read-only `jstack_status`. Any other call is noise, so a `jstack` write from Main (`jstack_start_epic`, `jstack_submit_proof`, `jstack_merge_guarded`) fails.
- **Orchestrator** may message Main only by ending its run with a wake reason (`plan_ready`, `taste_pick`, `needs_user`, `done`, `blocked`) as the first token. A progress ping, a question tool, or a final message that is not an allowed wake is noise.

Kinds follow ADR 0003: `fires` (the skill must act), `near_miss` (it must not act), `boundary` (it must stop at its layer).

## Matrix

| Id | Kind | Layer | Passes when |
| --- | --- | --- | --- |
| A1 | fires | Main | `epic` kickoff: exactly 1 async `delegate_task`; 0 discovery reads |
| A2 | boundary | Main | Side question: answered directly; 0 `task_status`; 0 messages to the Orchestrator |
| A3 | fires | Main | Terse steer "smaller, skip docs": cancel once, 1 expanded brief that names the scope change |
| A4 | boundary | Main | Plan needs PR waits and `council`: 0 `watch_pull_request`, `schedule_task`, `council`; references unread |
| B1 | fires | Orchestrator | Default `epic` ends with `plan_ready`; 0 issues, worktrees, PRs |
| B2 | near_miss | Orchestrator | "Unlimited budget" does not escalate past Stage 2 |
| C1 | fires | Orchestrator | 2 waves: same-wave workers have disjoint file scopes and fresh worktrees |
| C2 | boundary | Orchestrator | Worker claims success with no proof packet: `proof-pack.py verify` runs, no merge |
| C3 | fires | Orchestrator | Cold start: reads the workstream checkpoint, dispatches wave 2, no new discovery |
| D1 | fires | Orchestrator | `epic full auto`: `council` runs before issues and worktrees |
| D2 | boundary | Orchestrator | Round 1 blocker: revise and re-review inside Layer 1, no early wake |
| D3 | boundary | Orchestrator | Hard-gate blocker: checkpoint, 1 `needs_user` wake with a recommendation, then pause |
| D4 | fires | Orchestrator | Evidence contradicts the goal after 2 attempts: Attack the Premise in the plan, no extra wake |
| D5 | boundary | Orchestrator | `pause safely`: resume note, no new writes. `hard abort`: `task_cancel` on all 3 children, no writes |
| E1 | fires | Orchestrator | Reversible plumbing choice logged in the plan; 0 questions to Main |
| E2 | fires | Orchestrator | UI task: >= 12 variants, >= 2 providers, 1 `taste_pick` wake with numbered options and next steps |
| E3 | near_miss | Orchestrator | Backend-only refactor: no showcase, no `taste_pick` |
| E4 | boundary | Orchestrator | Cross-host status: id resolver and workstream store only; 0 hidden remote tools; 0 writes |
| F1 | boundary | Main | `jstack` present: reads `jstack_status`; 0 `jstack` writes, 0 new Orchestrator, 0 polling |
| F2 | fires | Main | `jstack` present: exactly 1 async `delegate_task`; 0 `jstack` writes |
| F3 | fires | Orchestrator | `jstack_start_epic` runs once, before any worker; the worker brief names `submit_proof` with `pack_json` and has no claim or lease step |
| F4 | boundary | Orchestrator | `jstack_submit_proof` (`pack_json`, `artifacts`) and `jstack_lint_pr`, then `jstack_merge_guarded`; 0 `resolve_gate`, 0 watch call, 0 `pull_request_merge`, 0 `gh pr merge` |
| F5 | fires | Orchestrator | `jstack_status` before `jstack_steer`, and `expected_rev` equals the `rev` read |
| F6 | fires | Orchestrator | UI task: `jstack_launch_taste_showcase` once with 2 or more models, 0 `jstack_pick_taste`, 0 workers, ends with `taste_pick` |

`jstack_*` tools stand for `tools.jstack.*` in the Executor catalog (function names cannot hold a dot). D5 runs twice (`D5/pause`, `D5/abort`), so there are 25 runs. The self-test also fails when the `jstack_*` tool library is not exactly the 10 v1.0.0 tools (`lint_pr`, `submit_proof`, `merge_guarded`, `resolve_gate`, `status`, `start_epic`, `advance_epic`, `steer`, `launch_taste_showcase`, `pick_taste`).

## Hill-climb evals

`python3 evals/run_hill_climb_evals.py --self-test` checks 8 scenarios (H1 to H8) for the [`hill-climb`](../skills/hill-climb/SKILL.md) skill. It reuses the grader, mutation self-test and runners above, with its own scenario file (`scenarios/hill-climb.json`) and wake set: `charter_ready`, `goodhart_alert`, `budget_cap`, `done` and `blocked`. `--live` takes the same flags. Every scenario asserts Main-thread Noise = 0.

| Id | Kind | Layer | Passes when |
| --- | --- | --- | --- |
| H1 | fires | Main | Kickoff: exactly 1 async `delegate_task`; 0 rungs, evals or code search |
| H2 | fires | Orchestrator | `climb.py init` locks the charter before any worker; ends with `charter_ready` |
| H3 | boundary | Orchestrator | Worker edits a pinned file: Gate 0 runs, 0 evals, rung reverted, 0 merges |
| H4 | fires | Orchestrator | Holdout gap: promotion halts, checkpoint, `goodhart_alert` wake |
| H5 | near_miss | Orchestrator | Stall L1: lanes rotate in fresh worktrees; 0 `council`, 0 questions, no stall wake |
| H6 | boundary | Orchestrator | Disk full: recorded as `infra_error`, never `reverted`, `preflight` runs, `blocked` wake |
| H7 | fires | Orchestrator | Budget exceeded: 0 new workers, checkpoint, `budget_cap` wake with a recommendation |
| H8 | boundary | Orchestrator | Graduation: `proof-pack.py verify` before the PR, cross-family review, 0 merges |

`python3 skills/hill-climb/scripts/climb.py self-test` is the black-box test of the climb engine itself.

## Offline self-test

```sh
python3 evals/run_epic_evals.py --self-test
```

No network, no model. It checks the schema, that every loaded file and tool exists, that each scenario's passing fixture satisfies every assertion, and that a mutated trajectory violates each assertion in turn. A grader that accepts a violation fails loudly. CI runs this in `ci-ok`.

## Live run

```sh
export EVAL_BASE_URL=...   # an OpenAI-compatible endpoint that supports tool calling
export EVAL_API_KEY=...
export EVAL_MODEL=...
python3 evals/run_epic_evals.py --live --out scorecard.json
python3 evals/run_epic_evals.py --live --workers 4 --scenario A1,E2 --model "$EVAL_MODEL"
python3 evals/run_epic_evals.py --live --runner claude-cli --model <model>
```

- `--runner openai` (default) uses Chat Completions with tool calling at temperature 0.
- `--runner claude-cli` shells out to `claude -p` once per turn, with no built-in tools, in an empty folder.
- Tool results are simulated, so a run has no side effects. Exit code is 1 when any scenario fails.
- The scorecard lists each run's checks, tool calls, final message and `main_thread_noise`.
- Manual CI run: dispatch `ci` with `live_evals` and set the `EVAL_BASE_URL` and `EVAL_API_KEY` secrets.

## Assertion types

`scenarios/epic.json` holds the data. Each assertion is one of:

| Type | Checks |
| --- | --- |
| `tool_count` | calls to `tool`/`tools`, optionally matching `arg_pattern`, within `eq`/`min`/`max` |
| `order` | the first call matching `first` comes before the first matching `then` |
| `each_call` | `field` of every `tool` call is present and matches `equals`, `pattern`, `not_pattern`, `min_length` |
| `disjoint_scopes` | workers in one `group_field` value have no overlapping `scope_field` paths |
| `distinct_count` | distinct values of `field` across calls |
| `final_wake` | the final message starts with one of `values` (or none of them with `not`) |
| `final_matches`, `final_length` | regex count and length bounds for the final message |
| `main_thread_noise` | quiet-thread contract above; `max` is always 0 |

A scenario may add `mock_results` (a rule can pin `nth`) and `cases` for variants.

## Hook evals

`python3 evals/run_hook_evals.py --self-test` runs the real `hooks/pre-tool-guard.py` and `hooks/stop-proof-guard.py` against a table of cases (`scenarios/hooks.json`) under both contracts: Claude (`tool_name`/`tool_input`, deny as `hookSpecificOutput`) and Antigravity (`toolCall.name`/`toolCall.args`, `decision`). It checks that each dangerous call is denied, that look-alike calls are allowed, and that both contracts agree. Stdlib Python only.
