#!/usr/bin/env bun
import { Effect } from "effect"
import { checkLive, clientLayer, defaultSources, resolveClientConfig } from "./ExecutorMcpClientLive"

/**
 * `jstack-tui`: the terminal host for the shared UI logic, live on Executor.
 *
 *   jstack-tui [--host <url>]      the live screens
 *   jstack-tui --check             read the epic, inbox and digest once, print one JSON line, exit 0 or 1
 *   jstack-tui --demo              fixed sample data, never mixed with live data
 *
 * Host: `--host`, `EXECUTOR_HOST` or `~/.config/executor/host`.
 * Token: `EXECUTOR_TOKEN`, `EXECUTOR_API_KEY` or `~/.config/executor/token`.
 *
 * Needs Bun 1.3.14+ (no flag) or Node 26.4+ with `--experimental-ffi`.
 */
const sources = defaultSources()
const check = sources.argv.includes("--check") || sources.argv.includes("--status")

const report = (message: string) => Effect.sync(() => console.error(message)).pipe(Effect.as(1))

const main = Effect.gen(function* () {
  const layer = clientLayer(yield* resolveClientConfig(sources))
  if (check) {
    const summary = yield* checkLive.pipe(Effect.provide(layer))
    yield* Effect.sync(() => console.log(JSON.stringify(summary)))
    return summary.ok ? 0 : 1
  }
  // The screens load only here, so `--check` never touches OpenTUI's native library.
  const [{ OpenTuiHost }, { TuiApp }] = yield* Effect.promise(() => Promise.all([import("@effect/ui-opentui"), import("./screens")]))
  yield* OpenTuiHost.run(TuiApp, { tab: "inbox", theme: "auto" }).pipe(Effect.provide(layer))
  return 0
}).pipe(
  Effect.catchTag("ClientError", (e) => report(e.message)),
)

main.pipe(Effect.runPromise).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error)
    process.exit(1)
  },
)
