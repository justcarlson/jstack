# Epic: Taste Showcase loop

Models can build the optimal solution but cannot pick taste. You can, in seconds, if you see real options side by side. Use this loop when the work touches UI, UX, layout, copy or interactive feel. Skip it for backend-only refactors: no showcase, no `taste_pick`.

## Loop

1. **Blow up scope.** Build a real artifact first: a playable page, a working screen, a live prototype. Trim by feel afterwards.
2. **Fan out 12–24 interactive variants.** Spread them over at least 2 model families, from the models named in `AGENTS.md` or `CLAUDE.md`. Give each Showcase Designer one distinct direction, a read-only brief and a scratch folder. Designers start no subagents and never message Main.
3. **Render them.** Use `html_render` for standalone pages, or a `/lab` showcase route in the app for variants that need the real runtime. Number them `#01`, `#02` and so on. Make each one interactive, not a screenshot.
4. **Verify headlessly.** Open every variant in a headless browser at 390 px and desktop width. Drop any that fail to load, overflow or error. Inspect the real artifacts.
5. **Wake Main once.** Checkpoint the link and options. Follow the [wake rules](orchestrator.md#the-5-wake-reasons) for `taste_pick`. A top-level Orchestrator sends it to `mainThreadId` via `t3_thread_send`. A delegate returns it as its final message.
6. **Take the steer.** [Main](../SKILL.md#what-main-does) resumes a launched Orchestrator in place or cancels the old delegate before replacing it. Use the user's pick or feedback for at most one more round of 3 to 6 variants.
7. **Ship the pick.** Build the real version from the winning variant. Prove it with `prove` as usual.

## Wake text

After `taste_pick`, give the link, numbered options and your recommendation. End with 3 choices the user can answer with one digit.

## Rules

- One `taste_pick` wake per showcase round. No progress pings in between.
- Everything reversible and non-visual (build tooling, state shape, file layout) is yours to decide. Do not put it in the showcase.
- Record the winning variant and the steer in the living plan.
