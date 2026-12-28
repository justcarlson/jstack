# AI linting rules

Static rules turn a one-time cleanup into a permanent ratchet. Fast linters with descriptive messages feed straight back into an agent's edit loop before review or CI.

## 1. Live lookup first

The AI-focused linting ecosystem changes quickly. Before editing lint config:

1. Inspect the repo's existing linter, formatter, typechecker, and CI scripts. Do not add a second linter if the existing one covers the rules.
2. Search current docs and releases for the repo's stack:
   - **TypeScript / JavaScript:** Oxlint type-aware rules (`--type-aware`), `dmmulroy/anti-slop` (vendored Oxlint rules for AI-generated code, including its Effect group), ESLint / `typescript-eslint` strict type-checked presets, Biome, and `knip` for unused files, exports, and dependencies.
   - **Python:** Ruff (`C90` complexity, `PLR` refactor limits, `ANN`/`B`/`E`/`F`/`UP`/`SIM`/`RET`/`ARG`/`PIE`), `mypy --strict` or `pyright`/`ty`, and `vulture` for dead code.
   - **Rust:** `clippy::all`, `clippy::pedantic` (selected complexity and unwrap rules), `clippy::cognitive_complexity`, `clippy::unwrap_used` in non-test code.
   - **Go:** `golangci-lint` with `exhaustive`, `gocyclo` / `cyclop`, `nestif`, `unused`, `errcheck`, `nilerr`.
   - **Cross-language architectural rules:** `ast-grep` for repo-specific bans that generic linters miss.

## 2. Rule categories that matter for AI-generated code

Prioritize fast, high-signal rules that catch real agent shortcuts rather than formatting style:

| Category | What it blocks | Example rules |
| --- | --- | --- |
| Type laundering | `as unknown as T`, `as any`, `any` annotations, unvalidated casts | `no-chained-type-assertions`, `no-explicit-any`, `no-unsafe-type-assertion`, `no-unknown-returns`, `no-unknown-parameters` |
| Exhaustiveness | Unhandled union variants, missing `switch` cases | `switch-exhaustiveness-check`, `noFallthroughCasesInSwitch`, Go `exhaustive`, Rust `match` |
| Branch and nesting ceilings | Deeply nested `if` trees, mega-functions, nested ternaries | `complexity` (cap ~10-15), `max-depth` (cap 3-4), `max-params` (cap 4-5), `no-nested-ternary`, Ruff `C901`/`PLR0912`/`PLR0915` |
| Silent failure and async bugs | Empty `catch`, bare `except`, floating promises, swallowed errors | `no-floating-promises`, `no-empty`, `no-unused-vars`, Ruff `E722`/`BLE001`/`S110`, Go `errcheck` |
| Low-signal AI slop | Conditional empty-object spreads, module-mocking abuse, unreasoned suppressions | `no-conditional-empty-object-spread`, `no-module-mocking`, `require-safety-comment-for-type-assertion`, `@typescript-eslint/ban-ts-comment` |
| Dead code | Orphaned helpers, unused exports, unreachable files | `knip`, Ruff `F401`/`F841`/`ARG`, Rust `dead_code`, Go `unused` |

## 3. Rollout rules

- **Keep error messages actionable.** When authoring custom Oxlint or `ast-grep` rules, state the replacement in the message (for example: "Parse untrusted data with a schema at the boundary instead of casting").
- **Ignore agent folders.** Exclude `.agents/**`, `.claude/**`, `.codex/**`, `.cursor/**`, `.gemini/**`, `.opencode/**` from lint configs so rules target repo source only.
- **Wire into the default check.** Add the new lint and dead-code check to `package.json`, `Justfile`, or `ci-ok` so future sessions cannot bypass it.
- **Fix violations; do not silence them.** Never add blanket disable comments to make a new rule pass. If a single boundary truly requires a cast or escape hatch, document the invariant with an inline `SAFETY:` comment.

## 4. Rules worth vendoring

- **Anti-slop plus Effect rules.** Vendor `dmmulroy/anti-slop` and enable its Effect group: `no-service-constructor-imports`, `no-manual-tag-comparison`, `no-manual-tagged-construction`, `no-manual-effect-error-tag`, `prefer-effect-match`. Each blocks a hand-rolled shortcut that the library already types.
- **Compiler-enforced sans-IO cores.** Build the pure core crate for `wasm32-unknown-unknown` in CI: `cargo clippy --target wasm32-unknown-unknown -- -D warnings`. An accidental OS, file, network or clock import then fails to compile, with no lint to maintain.
- **Test the rules.** Give every custom Oxlint or `ast-grep` rule a positive fixture (must flag) and a negative fixture (must stay quiet). Run them as `test:lint-rules` in CI, so a rule cannot rot into a no-op.
- **Cheap structure checks.** `scripts/guardrails.mjs` (`file-size`, `folder-shape`, `private-strings`, `all`) runs in well under a second with no build. Its exceptions file only ratchets down.
