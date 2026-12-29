---
name: principles
description: "Engineering principle cards: subtract first, model the domain, boundaries, types, reader load, lessons. Use when designing, reviewing or simplifying code, or to name the principle a change breaks."
---

# Principles

| Card | Apply when | File |
| --- | --- | --- |
| Subtract before you add | A change adds a layer, flag, helper or file | [references/subtract-before-you-add.md](references/subtract-before-you-add.md) |
| Smallest change | A fix could land narrow or as a sweep | [references/smallest-change.md](references/smallest-change.md) |
| Model the domain | Data moves as flags, optionals or loose strings | [references/model-the-domain.md](references/model-the-domain.md) |
| Boundary discipline | Input comes from outside the process | [references/boundary-discipline.md](references/boundary-discipline.md) |
| Type system discipline | You reach for a cast, suppression or silent catch | [references/type-system-discipline.md](references/type-system-discipline.md) |
| Minimize reader load | One flow spans many files or names | [references/minimize-reader-load.md](references/minimize-reader-load.md) |
| Fix root causes | A bug, failing check or flaky test arrives | [references/fix-root-causes.md](references/fix-root-causes.md) |
| Migrate callers, then delete | A new path replaces an old one | [references/migrate-callers-then-delete.md](references/migrate-callers-then-delete.md) |
| Test behavior, not implementation | You write or keep a permanent test | [references/test-behavior-not-implementation.md](references/test-behavior-not-implementation.md) |
| Ground in source, not memory | You are about to rely on recalled API or library details | [references/ground-in-source-not-memory.md](references/ground-in-source-not-memory.md) |
| Encode lessons in structure | A mistake or bug class comes back | [references/encode-lessons-in-structure.md](references/encode-lessons-in-structure.md) |
| Build the lever | Comparing build and reuse | [Cost and evidence](references/build-the-lever.md) |
| Model protocols | Before coding durable or concurrent state | [Actions and counterexamples](references/protocol-modeling.md) |
| The fence and debt | Preventing errors or recording exceptions | [Enforcement](references/the-fence-and-debt.md) |

`npx skills add` installs judgment only. For gates run `node bin/jstack.mjs doctor` from the full plugin. Missing runtime? Use `./install.sh` or the Claude/Codex plugin.
