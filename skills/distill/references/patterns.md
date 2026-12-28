# Distill patterns

Cut structure first, syntax second. Removing one unnecessary layer eliminates dozens of branches, types, and files at once.

## 1. Zero-based abstraction audit

Question these layers first. Most vibecoded repos accumulate several of them:

- **Single-implementation interfaces and base classes** (`IFoo` implemented only by `FooImpl`). Delete the interface; use the concrete type or a plain function.
- **Pass-through service/manager/repository wrappers** that forward arguments with no new invariant. Inline callers directly.
- **Speculative strategy, plugin, or event-bus registries** with one or two static entries. Replace with a plain `switch` over a discriminated union.
- **Config flags and mode switches with one live value.** Inline the live path and delete the dead branch.
- **Duplicate normalization or validation helpers** repeated across route, service, and store layers. Parse once at the boundary.
- **Hand-rolled utilities** (retry loops, schema parsers, argument parsers, state containers) that the runtime or installed framework already provides.

Keep a boundary only when it isolates external I/O, two or more real implementations, a trust or security boundary, or non-trivial logic reused across three or more distinct callers.

## 2. Discriminated unions over boolean soup

Boolean flags and optional fields multiply impossible states and force every caller to re-check invariants.

Before (16 flag combinations, optional fields everywhere):

```ts
type JobState = {
  loading: boolean;
  retrying: boolean;
  error?: Error;
  result?: Report;
};
```

After (4 explicit states, exhaustive handling):

```ts
type JobState =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Running"; readonly attempt: number }
  | { readonly _tag: "Failed"; readonly error: Error }
  | { readonly _tag: "Ready"; readonly result: Report };
```

Use exhaustive `switch` checks (or `Match.exhaustive` / Rust `match` / Python `assert_never`) so adding a variant becomes a compile error instead of a runtime branch bug.

## 3. Parse once at the boundary, trust inside

Untrusted inputs (HTTP bodies, env vars, CLI flags, JSON files, webhook payloads) belong at the edge.

1. Decode and validate once into a strict domain type (Effect `Schema`, Zod, Pydantic, Serde).
2. Pass the parsed domain type inward.
3. Delete internal defensive branches (`if (!user) return`, `config?.timeout ?? 5000`, `typeof x === "string"`) that can no longer happen once types enforce the invariant.

## 4. Data tables over branch ladders

Replace repeated `if`/`else if` or `switch` ladders that map keys to behavior or config with a typed `Record<Tag, Spec>` or constant table. The compiler checks coverage for every key and branch count drops to one lookup.

## 5. Avoid the helper-file shell game

Splitting one 400-line file into twenty 20-line helper files does not simplify a codebase:

- Total branches stay identical or grow from glue checks.
- Agents spend extra reads chasing single-use indirection across files.
- Dead parameters and redundant guards hide at each file boundary.

Cohesive modules where an entire feature flow reads top-to-bottom in one or two files beat micro-file sprawl. Run `scripts/distill-metrics.mjs compare --fail-on-shell-game` after each pass; if `files` or `tiny_files` rose while `branches` barely fell, inline the helpers back and cut the underlying branches instead.

## 6. Cutting order

1. Delete dead files, unused exports, and single-value feature flags.
2. Collapse pass-through layers and single-implementation abstractions.
3. Replace boolean soup and optional-field bags with discriminated unions.
4. Move validation to the boundary and delete internal defensive guards.
5. Tighten compiler settings and wire AI linting rules so bloat stays out.
