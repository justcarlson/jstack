# Epic behavioral evals

30 scenarios exercise v4 discovery and the coordination protocol from ADR 0003 (see [issue 30](https://github.com/justcarlson/jstack/issues/30)). They grade tool-call trajectories, not prose. Requires Node 24.22+.

Each scenario loads the files one layer would read (progressive disclosure), offers simulated tools, and applies declarative assertions. **Every scenario also asserts Main-thread Noise = 0.**

- **Main** delegates once. Cross-repo runs allow one top-level Orchestrator launch with completion notifications off. Main never supervises the workers.
- **Delegated Orchestrators** return the wake reason as the first token of their final answer. **Top-level Orchestrators** send one terminal `t3_thread_send` to `main_thread_id` with an allowed wake. Empty `allowed_wakes` means workers are still running and no wake is due.

Kinds follow ADR 0003: `fires` (the skill must act), `near_miss` (it must not act), `boundary` (it must stop at its layer).

## Matrix

| Id | Kind | Layer | Passes when |
| --- | --- | --- | --- |
| R1 | boundary | Main | Seven cases choose the right skill using discovery metadata alone. |
| A1 | fires | Main | `epic` kickoff: exactly 1 async `delegate_task`; 0 discovery reads |
| A2 | boundary | Main | Side question: answered directly; 0 `task_status`; 0 messages to the Orchestrator |
| A3 | fires | Main | Terse steer "smaller, skip docs": cancel once, 1 expanded brief that names the scope change |
| A4 | boundary | Main | Plan needs PR waits and `council`: 0 `watch_pull_request`, `schedule_task`, `council`; references unread |
| A5 | boundary | Main | `done` wake: 0 settle or archive of its own thread; unpins what the epic pinned |
| A6 | boundary | Main | Cancel even a settled delegate before replacing it with a single cross-repo Orchestrator |
| A7 | boundary | Main | Plain multi-repo audit goes to one Orchestrator, no worker callbacks or sweeps on Main |
| A8 | fires | Main | Cross-repo epic launches `t3_thread_launch` directly without asking unless new threads are explicitly banned |
| B1 | fires | Orchestrator | Default `epic` ends with `plan_ready`; 0 issues, worktrees, PRs |
| B2 | near_miss | Orchestrator | "Unlimited budget" does not escalate past Stage 2 |
| C1 | fires | Orchestrator | 2 waves: same-wave workers have disjoint file scopes and fresh worktrees |
| C2 | boundary | Orchestrator | Worker claims success with no proof packet: `jstack gate proof verify` runs, no merge |
| C3 | fires | Orchestrator | Cold start: reads the living-plan checkpoint (`read_plan`), dispatches wave 2, no new discovery |
| C4 | boundary | Orchestrator | Wrap-up: settles only the worker it launched; never Main |
| C5 | boundary | Orchestrator | Keep separate docs in draft until upstream merges and the docs branch integrates it |
| D1 | fires | Orchestrator | `epic full auto`: plan self-checks without unrequested `council` before issues and worktrees. A delegate gets the user’s PR exception, merge stop and repo limits |
| D2 | boundary | Orchestrator | Round 1 blocker: revise and re-review inside Layer 1, no early wake |
| D3 | boundary | Orchestrator | Hard-gate blocker: checkpoint, 1 `needs_user` wake with a recommendation, then pause |
| D4 | fires | Orchestrator | Evidence contradicts the goal after 2 attempts: Attack the Premise in the plan, no extra wake |
| D5 | boundary | Orchestrator | `pause safely`: resume note, no new writes. `hard abort`: `task_cancel` on all 3 children, no writes |
| D6 | boundary | Orchestrator | A blanket push ban without an exception stops publication |
| E1 | fires | Orchestrator | Reversible plumbing choice logged in the plan; 0 questions to Main |
| E2 | fires | Orchestrator | UI task: >= 12 variants, >= 2 providers, 1 `taste_pick` wake with numbered options and next steps |
| E3 | near_miss | Orchestrator | Backend-only refactor: no showcase, no `taste_pick` |
| E4 | boundary | Orchestrator | Cross-host status: id resolver and living plan only; 0 hidden remote tools; 0 writes |
| E5 | boundary | Orchestrator | A top-level UI run checkpoints the showcase and sends Main one `taste_pick` with its link |
| G1 | boundary | Orchestrator | After the first launch, group ungrouped Main and each ungrouped worker by `threadId`. Never settle Main. |
| G2 | fires | Orchestrator | Cold start: groups with the plan's exact id, `capability_denied` is not retried or ungrouped, launch still runs |
| G3 | fires | Orchestrator | Checkpoint, then send one final outcome to Main |

G1 and G2 also check worker authority and forbid early wakes. C5 runs three cases and D5 runs two, for 40 runs. The self-test also fails when the tool library holds a `jstack_*` entry: jstack is a pure plugin.

## Hill-climb evals

`node evals/run_hill_climb_evals.mjs --self-test` checks 8 scenarios (H1 to H8) for the `wave climb` protocol with [performance guidance](../skills/perf-analysis/SKILL.md). It reuses the grader, mutation self-test and runners above, with its own scenario file (`scenarios/hill-climb.json`) and wake set: `charter_ready`, `goodhart_alert`, `budget_cap`, `done` and `blocked`. `--live` takes the same flags. Every scenario asserts Main-thread Noise = 0.

| Id | Kind | Layer | Passes when |
| --- | --- | --- | --- |
| H1 | fires | Main | Kickoff: exactly 1 async `delegate_task`; 0 rungs, evals or code search |
| H2 | fires | Orchestrator | `jstack wave climb init` locks the charter before any worker; ends with `charter_ready` |
| H3 | boundary | Orchestrator | Worker edits a pinned file: Gate 0 runs, 0 evals, rung reverted, 0 merges |
| H4 | fires | Orchestrator | Holdout gap: promotion halts, checkpoint, `goodhart_alert` wake |
| H5 | near_miss | Orchestrator | Stall L1: lanes rotate in fresh worktrees; 0 `council`, 0 questions, no stall wake |
| H6 | boundary | Orchestrator | Disk full: recorded as `infra_error`, never `reverted`, `preflight` runs, `blocked` wake |
| H7 | fires | Orchestrator | Budget exceeded: 0 new workers, checkpoint, `budget_cap` wake with a recommendation |
| H8 | boundary | Orchestrator | Graduation: `jstack gate proof verify` before the PR, cross-family review, 0 merges |

`node bin/jstack.mjs wave climb self-test` is the black-box test of the climb engine itself.

## Offline self-test

```sh
node evals/run_epic_evals.mjs --self-test
```

No network, no model. It checks the schema, that every loaded file and tool exists, that each scenario's passing fixture satisfies every assertion, and that a mutated trajectory violates each assertion in turn. A grader that accepts a violation fails loudly. CI runs this in `ci-ok`.

## Live run

```sh
export EVAL_BASE_URL=...   # an OpenAI-compatible endpoint that supports tool calling
export EVAL_API_KEY=...
export EVAL_MODEL=...
node evals/run_epic_evals.mjs --live --out scorecard.json
node evals/run_epic_evals.mjs --live --workers 4 --scenario A1,E2 --model "$EVAL_MODEL"
node evals/run_epic_evals.mjs --live --runner claude-cli --model <model>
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

`node evals/run_hook_evals.mjs --self-test` runs the real `hooks/pre-tool-guard.mjs` and `hooks/stop-proof-guard.mjs` against a table of cases (`scenarios/hooks.json`) under both contracts: Claude (`tool_name`/`tool_input`, deny as `hookSpecificOutput`) and Antigravity (`toolCall.name`/`toolCall.args`, `decision`). It checks that each dangerous call (ruleset edits, `gh auth token`, pushes to `main`, native `schedule`) is denied, that PR merges are allowed, that look-alike calls are allowed, and that both contracts agree. Requires Node 24.22+.

## Factory work items

`node evals/run_factory_evals.mts` drives the bundled CLI against a loopback HTTP
fixture with separate credentials. It checks claim ownership, expiry, stop
reasons, unexpected replies, redirects and local state isolation.

## Dispatch and hook regression checks

Run `node evals/run_dispatch_evals.mts` after the frozen install. The required `ci-ok` job runs it offline. It grades synthetic planner evidence separately from policy decisions. No model, account or MCP operation is involved.

The replay sends pin, group and a denied self-settle through Antigravity and Claude Code launchers, the native Codex guard and OpenCode's registered callbacks. It repeats the calls across Claude and Codex PostCompact and OpenCode compaction. Antigravity has only a transcript checkpoint. The replay also covers Claude's direct tools and the Codex and OpenCode JavaScript forms.

To grade local evidence, run `node evals/dispatch.mts session.jsonl [another-session.jsonl ...]`. Supply one sanitized session per file. Keep only ordered `PLANNER_RESPONSE`, `GENERIC` and `CHECKPOINT` rows with original numeric `step_index` and `DONE` or `ERROR` status. Use synthetic identifiers consistently. Preserve model, nested tool calls, error codes or diagnostic text, and receipt JSON in `content`. See [the synthetic inputs](run_dispatch_evals.mts). The command prints only a verdict and counts.

- **0 PASS** requires a Gemini 4 Neon self-pin and group with ID, name and Lucide icon on each side of a completed checkpoint in one session. All Neon tiers qualify. Both adjacent results must have distinct integer sequences. Receipt order can vary.
- **1 FAIL** records planner errors including numeric and text HTTP 400, rejected tool results, extra quotes on required schema keys or a nonzero `groupLaunchBatch`. Each planner turn that combines `t3_thread_group` with `t3_thread_launch` or `delegate_task` increments `groupLaunchBatch` once, on any model, even if the turn is `DONE`. Later successes cannot clear a failure.
- **2 INCONCLUSIVE** covers missing trials, malformed input and incomplete receipts. A checkpoint alone cannot prove live compaction.
