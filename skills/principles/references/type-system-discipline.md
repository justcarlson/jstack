# Type system discipline

Apply when: you reach for a cast, `any`, a suppression or a silent catch.

- Turn on the strict compiler and lint modes the stack offers, and keep them on.
- Fix the type instead of casting past it.
- Each suppression names the rule and the reason on the same line.
- An empty or catch-all handler hides a bug. Handle the error or let it go up.

Check: `distill-metrics.mjs` counts suppressions and empty catches as
`slop_signals`; `compare` shows whether they dropped.

Counter-signal: a generated file or a foreign type you cannot change. Wrap it
once at the boundary.
