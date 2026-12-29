import { appendFileSync } from "node:fs"
import { dirname } from "node:path"
import { mkdir, ensure } from "../cli.mts"
import type { Receipt, Cartridges } from "./ports.mts"

export function ndjson({ capability, action, ok, exit_code }: Receipt) {
  ensure(
    [capability, action].every((k) => /^[a-z-]{1,32}$/.test(k)) &&
      typeof ok === "boolean" &&
      Number.isSafeInteger(exit_code),
    "invalid event",
  )
  return (
    JSON.stringify({
      schema: "jstack.event/1",
      time: new Date().toISOString(),
      capability,
      action,
      ok,
      exit_code,
    }) + "\n"
  )
}
export const localSink = (file = ".proof/events.jsonl"): Cartridges => ({
  record(receipt) {
    mkdir(dirname(file))
    appendFileSync(file, ndjson(receipt), { mode: 0o600 })
  },
})
