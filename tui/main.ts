import { OpenTuiHost } from "@effect/ui-opentui"
import { Effect } from "effect"
import { DemoExecutorAppClient } from "../app/ui/ExecutorAppClient"
import { TuiApp } from "./screens"

/**
 * `jstack tui`: the terminal host for the shared UI logic.
 *
 * It runs over the demo client. The live client is the browser bridge from
 * `apps/client`, which a terminal does not have. A terminal build provides its
 * own `ExecutorAppClient` Layer here.
 *
 * Needs Bun 1.3.14+ (no flag) or Node 26.4+ with `--experimental-ffi`.
 */
OpenTuiHost.run(TuiApp, { tab: "inbox", theme: "auto" }).pipe(
  Effect.provide(DemoExecutorAppClient(150)),
  Effect.runPromise,
).then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error)
    process.exit(1)
  },
)
