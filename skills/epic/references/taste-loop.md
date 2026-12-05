# Epic: Taste Showcase loop

Models can build the optimal solution but cannot pick taste. You can, in seconds, if you see real options side by side. Use this loop when the work touches UI, UX, layout, copy or interactive feel. Skip it for backend-only refactors: no showcase, no `taste_pick`.

## Loop

1. **Blow up scope.** Build a real artifact first: a playable page, a working screen, a live prototype. Trim by feel afterwards.
2. **Fan out 12–24 interactive variants.** Spread them over at least 2 model families, from the models named in `AGENTS.md` or `CLAUDE.md`. Give each Showcase Designer one distinct direction, a read-only brief and a scratch folder. Designers start no subagents and never message Main.
3. **Render them.** Use `html_render` for standalone pages, or a `/lab` showcase route in the app for variants that need the real runtime. Number them `#01`, `#02` and so on. Make each one interactive, not a screenshot.
4. **Verify headlessly.** Open every variant in a headless browser at 390 px and desktop width. Drop any that fail to load, overflow or error. Inspect the real artifacts.
5. **Wake Main once** by checkpointing the showcase link and options to the plan/workstream and ending the run with `taste_pick`: the showcase link, numbered options with one line each, and your recommended pick.
6. **Take the steer.** Main resumes you in a fresh `delegate_task` with the user's pick (`#04`, `#11`) or voice/screenshot steer ("`#04` with `#11`'s spacing, less chrome"). Run at most one more round, with 3 to 6 variants.
7. **Ship the pick.** Build the real version from the winning variant. Prove it with `prove` as usual.

## With the `jstack` app

When `tools.jstack` is in the MCP catalog, steps 2 to 6 run there. Call `launch_taste_showcase` with the brief and at least 2 model families. It checks each variant at 390x844 and 1280x900. Read the round with `get_taste_round`; families stay hidden until the pick. Pass the user's pick to `pick_taste` by blind key, with any steer. Without the app, use the manual loop above.

## Wake text

Start `taste_pick` with the link. Then give numbered options. End with 3 numbered next-step directions the user can answer with a single digit.

## Rules

- One `taste_pick` wake per showcase round. No progress pings in between.
- Everything reversible and non-visual (build tooling, state shape, file layout) is yours to decide. Do not put it in the showcase.
- Record the winning variant and the steer in the living plan.
