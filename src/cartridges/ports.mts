import type { Effect, Result } from "effect"
import type { Doc, Options } from "../cli.mts"
export type SnapshotProvider = (
  options: Options,
) => Effect.Effect<Result.Result<{ source: string; snap: Doc }, string>>
export type Receipt = {
  schema: "jstack.receipt/1"
  capability: string
  action: string
  ok: boolean
  exit_code: number
}
export type HostPlugin = { name: string; executable: string }
export type Cartridges = {
  snapshot?: SnapshotProvider
  discover?: (root: string) => HostPlugin[]
  submit?: (receipt: Receipt) => { output: Receipt }
  wait?: (pr: string, env: NodeJS.ProcessEnv) => { tool: "watch_pull_request" | "pr-wait"; pr: string }
  record?: (receipt: Receipt) => void
}
